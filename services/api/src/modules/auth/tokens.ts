import jwt from 'jsonwebtoken';
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config/index.js';
import type { Role } from './permissions.js';

export interface AccessClaims {
  sub: string;
  tid: string;
  role: Role;
  cid: string | null; // customer id for customer role
  tv: number; // token version (revocation)
  amr: string[]; // auth methods used: pwd, otp
}

const ISSUER = 'fincore-api';

export function signAccess(c: AccessClaims): string {
  return jwt.sign(c, config.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: config.ACCESS_TOKEN_TTL_SEC,
    issuer: ISSUER,
    audience: 'fincore',
  });
}

export function verifyAccess(token: string): AccessClaims {
  return jwt.verify(token, config.JWT_ACCESS_SECRET, {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: 'fincore',
  }) as AccessClaims;
}

/** Step-up token proving the user re-entered credentials + OTP within REAUTH_TTL_SEC. */
export function signReauth(userId: string): string {
  return jwt.sign({ sub: userId, purpose: 'reauth' }, config.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: config.REAUTH_TTL_SEC,
    issuer: ISSUER,
    audience: 'fincore-reauth',
  });
}

export function verifyReauth(token: string, userId: string): boolean {
  try {
    const p = jwt.verify(token, config.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: 'fincore-reauth',
    }) as { sub: string; purpose: string };
    return p.sub === userId && p.purpose === 'reauth';
  } catch {
    return false;
  }
}

/** Intermediate token between password step and OTP step of login. */
export function signMfaPending(userId: string, challengeId: string): string {
  return jwt.sign({ sub: userId, ch: challengeId }, config.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: 300,
    issuer: ISSUER,
    audience: 'fincore-mfa',
  });
}

export function verifyMfaPending(token: string): { sub: string; ch: string } {
  return jwt.verify(token, config.JWT_ACCESS_SECRET, {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: 'fincore-mfa',
  }) as { sub: string; ch: string };
}

export const newOpaqueToken = () => randomBytes(32).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
