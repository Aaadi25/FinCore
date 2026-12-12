import bcrypt from 'bcryptjs';
import { randomInt, randomUUID } from 'node:crypto';
import { pool, withTx, type Db } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';
import { sandboxTransport } from '../notifications/notifications.service.js';
import { createWalletWithAccount } from '../wallets/wallets.service.js';
import {
  newOpaqueToken,
  sha256,
  signAccess,
  signMfaPending,
  signReauth,
  verifyMfaPending,
} from './tokens.js';
import type { Role } from './permissions.js';

const BCRYPT_ROUNDS = config.NODE_ENV === 'test' ? 4 : 12;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Constant-time-ish defence: compare against a dummy hash when the user does not exist.
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 4);

export interface Ctx {
  requestId?: string;
  ip?: string;
}

export async function hashPassword(pw: string) {
  return bcrypt.hash(pw, BCRYPT_ROUNDS);
}

export async function registerCustomer(input: { email: string; password: string; fullName: string; tenantId: string; currency: string }, ctx: Ctx) {
  return withTx(async (c) => {
    const exists = await c.query('SELECT 1 FROM users WHERE email = $1', [input.email]);
    if (exists.rowCount) throw new AppError('CONFLICT', 'An account with this email already exists');
    const hash = await hashPassword(input.password);
    const u = await c.query(
      `INSERT INTO users(tenant_id, email, password_hash, role) VALUES ($1,$2,$3,'customer') RETURNING id`,
      [input.tenantId, input.email, hash],
    );
    const cust = await c.query(`INSERT INTO customers(tenant_id, user_id, full_name) VALUES ($1,$2,$3) RETURNING id`, [
      input.tenantId,
      u.rows[0].id,
      input.fullName,
    ]);
    const wallet = await createWalletWithAccount(c, input.tenantId, cust.rows[0].id, input.currency, 'Main wallet');
    await audit(c, { tenantId: input.tenantId, actorId: u.rows[0].id, actorRole: 'customer', action: 'user.registered', resourceType: 'user', resourceId: u.rows[0].id, requestId: ctx.requestId, ip: ctx.ip });
    return { userId: u.rows[0].id as string, customerId: cust.rows[0].id as string, walletId: wallet.id as string };
  });
}

async function createChallenge(db: Db, userId: string, purpose: 'login' | 'reauth' | 'transaction', context: Record<string, unknown> = {}) {
  const id = randomUUID();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await db.query(
    `INSERT INTO mfa_challenges(id, user_id, purpose, code_hash, context, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '5 minutes')`,
    [id, userId, purpose, sha256(`${id}:${code}`), context],
  );
  // SIMULATED MFA: OTP is delivered through the SMS sandbox; the code itself is never persisted.
  await sandboxTransport.send('sms', userId, `otp_${purpose}`, {});
  return { challengeId: id, ...(config.DEV_EXPOSE_OTP ? { devOtp: code } : {}) };
}

export async function verifyChallenge(db: Db, challengeId: string, userId: string, code: string, purpose: string) {
  const { rows } = await db.query(`SELECT * FROM mfa_challenges WHERE id = $1 AND user_id = $2 AND purpose = $3 FOR UPDATE`, [
    challengeId,
    userId,
    purpose,
  ]);
  const ch = rows[0];
  if (!ch || ch.consumed_at || new Date(ch.expires_at) < new Date() || ch.attempts >= 5)
    throw new AppError('MFA_INVALID', 'Verification code is invalid or expired');
  if (sha256(`${challengeId}:${code}`) !== ch.code_hash) {
    await db.query('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = $1', [challengeId]);
    throw new AppError('MFA_INVALID', 'Verification code is invalid or expired');
  }
  await db.query('UPDATE mfa_challenges SET consumed_at = now() WHERE id = $1', [challengeId]);
  return ch.context as Record<string, unknown>;
}

async function checkPassword(email: string, password: string, ctx: Ctx) {
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const u = rows[0];
  const valid = await bcrypt.compare(password, u?.password_hash ?? DUMMY_HASH);
  if (!u) throw new AppError('INVALID_CREDENTIALS', 'Email or password is incorrect');
  if (u.locked_until && new Date(u.locked_until) > new Date())
    throw new AppError('ACCOUNT_LOCKED', 'Account temporarily locked after repeated failures');
  if (!valid) {
    const failed = u.failed_logins + 1;
    const lock = failed >= MAX_FAILED;
    await pool.query(
      `UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE NULL END WHERE id = $1`,
      [u.id, lock ? 0 : failed, lock, LOCK_MINUTES],
    );
    await audit(pool, { tenantId: u.tenant_id, actorId: u.id, action: 'auth.login_failed', resourceType: 'user', resourceId: u.id, requestId: ctx.requestId, ip: ctx.ip, metadata: { failed } });
    throw new AppError('INVALID_CREDENTIALS', 'Email or password is incorrect');
  }
  await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
  return u;
}

/** Step 1: password. Returns an MFA challenge (simulated SMS OTP). */
export async function loginStart(email: string, password: string, ctx: Ctx) {
  const u = await checkPassword(email, password, ctx);
  const ch = await createChallenge(pool, u.id, 'login');
  return { mfaRequired: true, mfaToken: signMfaPending(u.id, ch.challengeId), ...('devOtp' in ch ? { devOtp: ch.devOtp } : {}) };
}

/** Step 2: OTP. Issues access token + rotating refresh token. */
export async function loginVerify(mfaToken: string, code: string, ctx: Ctx) {
  let pending: { sub: string; ch: string };
  try {
    pending = verifyMfaPending(mfaToken);
  } catch {
    throw new AppError('MFA_INVALID', 'Verification session expired, sign in again');
  }
  return withTx(async (c) => {
    await verifyChallenge(c, pending.ch, pending.sub, code, 'login');
    const tokens = await issueTokens(c, pending.sub, randomUUID());
    await audit(c, { tenantId: tokens.user.tenantId, actorId: pending.sub, actorRole: tokens.user.role, action: 'auth.login', resourceType: 'user', resourceId: pending.sub, requestId: ctx.requestId, ip: ctx.ip });
    return tokens;
  });
}

async function issueTokens(db: Db, userId: string, familyId: string) {
  const { rows } = await db.query(
    `SELECT u.id, u.tenant_id, u.role, u.token_version, u.email, c.id AS customer_id, c.full_name
       FROM users u LEFT JOIN customers c ON c.user_id = u.id WHERE u.id = $1`,
    [userId],
  );
  const u = rows[0];
  const accessToken = signAccess({ sub: u.id, tid: u.tenant_id, role: u.role as Role, cid: u.customer_id, tv: u.token_version, amr: ['pwd', 'otp'] });
  const refreshToken = newOpaqueToken();
  await db.query(
    `INSERT INTO refresh_tokens(user_id, family_id, token_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))`,
    [u.id, familyId, sha256(refreshToken), config.REFRESH_TOKEN_TTL_SEC],
  );
  return {
    accessToken,
    refreshToken,
    expiresIn: config.ACCESS_TOKEN_TTL_SEC,
    user: { id: u.id, email: u.email, role: u.role, tenantId: u.tenant_id, customerId: u.customer_id, fullName: u.full_name },
  };
}

/** Rotation with reuse detection: presenting an already-rotated token revokes the entire family. */
export async function refresh(refreshToken: string, ctx: Ctx) {
  return withTx(async (c) => {
    const { rows } = await c.query('SELECT * FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [sha256(refreshToken)]);
    const t = rows[0];
    if (!t) throw new AppError('UNAUTHENTICATED', 'Invalid refresh token');
    if (t.rotated_at || t.revoked_at) {
      await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [t.family_id]);
      await audit(c, { actorId: t.user_id, action: 'auth.refresh_reuse_detected', resourceType: 'user', resourceId: t.user_id, requestId: ctx.requestId, ip: ctx.ip });
      return { reuse: true as const };
    }
    if (new Date(t.expires_at) < new Date()) throw new AppError('UNAUTHENTICATED', 'Refresh token expired');
    await c.query('UPDATE refresh_tokens SET rotated_at = now() WHERE id = $1', [t.id]);
    return { reuse: false as const, tokens: await issueTokens(c, t.user_id, t.family_id) };
  }).then((r) => {
    if (r.reuse) throw new AppError('UNAUTHENTICATED', 'Refresh token reuse detected; session revoked');
    return r.tokens;
  });
}

export async function logout(refreshToken: string) {
  const { rows } = await pool.query('SELECT family_id FROM refresh_tokens WHERE token_hash = $1', [sha256(refreshToken)]);
  if (rows[0]) await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [rows[0].family_id]);
}

/** Revoke every session: bump token_version (access tokens) and revoke all refresh tokens. */
export async function logoutAll(userId: string, ctx: Ctx) {
  await withTx(async (c) => {
    await c.query('UPDATE users SET token_version = token_version + 1, updated_at = now() WHERE id = $1', [userId]);
    await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    await audit(c, { actorId: userId, action: 'auth.logout_all', resourceType: 'user', resourceId: userId, requestId: ctx.requestId, ip: ctx.ip });
  });
}

/** Step-up: password -> OTP challenge -> short-lived reauth token. */
export async function reauthStart(userId: string, password: string) {
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash)))
    throw new AppError('INVALID_CREDENTIALS', 'Password is incorrect');
  return createChallenge(pool, userId, 'reauth');
}

export async function reauthVerify(userId: string, challengeId: string, code: string, ctx: Ctx) {
  return withTx(async (c) => {
    await verifyChallenge(c, challengeId, userId, code, 'reauth');
    await audit(c, { actorId: userId, action: 'auth.reauth', resourceType: 'user', resourceId: userId, requestId: ctx.requestId, ip: ctx.ip });
    return { reauthToken: signReauth(userId), expiresIn: config.REAUTH_TTL_SEC };
  });
}

export async function createTransactionChallenge(db: Db, userId: string, transferId: string) {
  return createChallenge(db, userId, 'transaction', { transferId });
}

export async function changeRole(adminId: string, tenantId: string, targetUserId: string, role: Role, ctx: Ctx) {
  return withTx(async (c) => {
    const r = await c.query(
      `UPDATE users SET role = $3, token_version = token_version + 1, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id, role`,
      [targetUserId, tenantId, role],
    );
    if (!r.rowCount) throw new AppError('NOT_FOUND', 'User not found');
    if (targetUserId === adminId) throw new AppError('FORBIDDEN', 'Administrators cannot change their own role');
    await audit(c, { tenantId, actorId: adminId, actorRole: 'platform_admin', action: 'user.role_changed', resourceType: 'user', resourceId: targetUserId, requestId: ctx.requestId, ip: ctx.ip, metadata: { role } });
    return r.rows[0];
  });
}
