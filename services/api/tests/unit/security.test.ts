import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../../src/modules/payments/simpay.js';
import { can, PERMISSIONS } from '../../src/modules/auth/permissions.js';
import { loadConfig } from '../../src/config/index.js';
import { canonical } from '../../src/modules/audit/audit.service.js';

describe('webhook signatures', () => {
  const body = '{"id":"evt_1"}';
  it('verifies a correct signature', () => expect(verifySignature(body, signPayload(body))).toBe(true));
  it('rejects modified body', () => expect(verifySignature(body + ' ', signPayload(body))).toBe(false));
  it('rejects outside tolerance (replay)', () => {
    const old = Math.floor(Date.now() / 1000) - 301;
    expect(verifySignature(body, signPayload(body, undefined, old))).toBe(false);
  });
  it.each([undefined, '', 'garbage', 't=abc,v1=zz', 't=1'])('rejects malformed header %s', (h) => expect(verifySignature(body, h as any)).toBe(false));
});

describe('RBAC matrix', () => {
  it('customers cannot reverse, refund, approve agents or administer', () => {
    for (const p of ['transfer:reverse', 'refund:create', 'ai:agent_approve', 'admin:users', 'audit:read'] as const) expect(can('customer', p)).toBe(false);
  });
  it('support agents triage disputes but cannot resolve them', () => {
    expect(can('support_agent', 'dispute:manage')).toBe(true);
    expect(can('support_agent', 'dispute:resolve')).toBe(false);
  });
  it('every permission has at least one role', () => {
    for (const roles of Object.values(PERMISSIONS)) expect(roles.length).toBeGreaterThan(0);
  });
});

describe('config', () => {
  const base = { DATABASE_URL: 'postgres://x', JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_REFRESH_SECRET: 'b'.repeat(32), WEBHOOK_SECRET_SIMPAY: 'c'.repeat(16), INTERNAL_SERVICE_TOKEN: 'd'.repeat(16) };
  it('fails fast on short secrets', () => expect(() => loadConfig({ ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/));
  it('refuses DEV_EXPOSE_OTP in production', () => expect(() => loadConfig({ ...base, NODE_ENV: 'production', DEV_EXPOSE_OTP: 'true' })).toThrow());
  it('starts with an EMPTY environment in development (safe defaults, empty values ignored)', () => {
    const c = loadConfig({ JWT_ACCESS_SECRET: '', REDIS_URL: '', DATABASE_URL: '' });
    expect(c.DATABASE_URL).toContain('localhost:5433');
    expect(c.JWT_ACCESS_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(c.TRANSFER_FEE_BPS).toBe(50);
    expect(c.AI_ENABLED).toBe(true);
  });
  it('Redis is optional: no REDIS_URL => jobs run inline', () => {
    expect(loadConfig({}).QUEUE_INLINE).toBe(true);
    expect(loadConfig({ REDIS_URL: 'redis://redis:6379' }).QUEUE_INLINE).toBe(false);
  });
  it('production requires real secrets and refuses the dev placeholders', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/required in production/);
    const dev = loadConfig({});
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', JWT_ACCESS_SECRET: dev.JWT_ACCESS_SECRET })).toThrow(/placeholder/);
  });
});

describe('canonical JSON', () => {
  it('is key-order independent', () => expect(canonical({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canonical({ a: [1, { c: 3, d: 2 }], b: 1 })));
});
