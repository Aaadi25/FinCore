import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors.js';
import { pool } from '../db/pool.js';
import { verifyAccess, verifyReauth, type AccessClaims } from '../modules/auth/tokens.js';
import { can, type Permission } from '../modules/auth/permissions.js';

export interface AuthContext {
  userId: string;
  tenantId: string;
  role: AccessClaims['role'];
  customerId: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}

/** Verifies the bearer JWT and checks token_version so logout-all / role change revokes instantly. */
export const authenticate: RequestHandler = async (req, _res, next) => {
  try {
    const h = req.header('authorization');
    if (!h?.startsWith('Bearer ')) throw new AppError('UNAUTHENTICATED', 'Missing bearer token');
    let claims: AccessClaims;
    try {
      claims = verifyAccess(h.slice(7));
    } catch (e: any) {
      throw new AppError(e?.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED', 'Invalid or expired token');
    }
    const { rows } = await pool.query('SELECT token_version, role, locked_until FROM users WHERE id = $1', [claims.sub]);
    const u = rows[0];
    if (!u || u.token_version !== claims.tv || u.role !== claims.role)
      throw new AppError('UNAUTHENTICATED', 'Session revoked');
    req.auth = { userId: claims.sub, tenantId: claims.tid, role: claims.role, customerId: claims.cid };
    next();
  } catch (e) {
    next(e);
  }
};

export const requirePermission =
  (perm: Permission): RequestHandler =>
  (req, _res, next) => {
    if (!req.auth) return next(new AppError('UNAUTHENTICATED', 'Not authenticated'));
    if (!can(req.auth.role, perm)) return next(new AppError('FORBIDDEN', 'Role is not permitted to perform this action'));
    next();
  };

/** Sensitive actions (add beneficiary, reversal, role change) need a fresh X-Reauth-Token. */
export const requireReauth: RequestHandler = (req, _res, next) => {
  const t = req.header('x-reauth-token');
  if (!req.auth || !t || !verifyReauth(t, req.auth.userId))
    return next(new AppError('REAUTH_REQUIRED', 'Re-authentication required for this action'));
  next();
};

export function requireCustomer(req: { auth?: AuthContext }): { customerId: string; tenantId: string; userId: string } {
  if (!req.auth?.customerId) throw new AppError('FORBIDDEN', 'Customer profile required');
  return { customerId: req.auth.customerId, tenantId: req.auth.tenantId, userId: req.auth.userId };
}
