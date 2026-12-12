import type pg from 'pg';
import bcrypt from 'bcryptjs';

/** Synthetic seed data only — no real people, no real accounts. Password for all demo users below. */
export const DEMO_PASSWORD = 'FinCore-Demo-2026!';

export const DEMO_USERS = [
  { email: 'alice@demo.fincore.test', role: 'customer', name: 'Alice Demo' },
  { email: 'bob@demo.fincore.test', role: 'customer', name: 'Bob Demo' },
  { email: 'support@demo.fincore.test', role: 'support_agent' },
  { email: 'analyst@demo.fincore.test', role: 'operations_analyst' },
  { email: 'finance@demo.fincore.test', role: 'finance_admin' },
  { email: 'admin@demo.fincore.test', role: 'platform_admin' },
] as const;

export async function seedBase(c: pg.Client | pg.Pool, rounds = 10) {
  const hash = await bcrypt.hash(DEMO_PASSWORD, rounds);
  const t = await c.query(`INSERT INTO tenants(name) VALUES ('fincore-demo') ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`);
  const other = await c.query(`INSERT INTO tenants(name) VALUES ('other-tenant') ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`);
  const tenantId = t.rows[0].id;
  const ids: Record<string, { userId: string; customerId?: string; walletId?: string }> = {};
  for (const u of DEMO_USERS) {
    const r = await c.query(
      `INSERT INTO users(tenant_id, email, password_hash, role) VALUES ($1,$2,$3,$4)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash RETURNING id`,
      [tenantId, u.email, hash, u.role],
    );
    ids[u.email] = { userId: r.rows[0].id };
    if (u.role === 'customer') {
      const cu = await c.query(`INSERT INTO customers(tenant_id, user_id, full_name) VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`, [tenantId, r.rows[0].id, u.name]);
      const w = await c.query(`SELECT id FROM wallets WHERE customer_id = $1`, [cu.rows[0].id]);
      let walletId = w.rows[0]?.id;
      if (!walletId) {
        walletId = (await c.query(`INSERT INTO wallets(tenant_id, customer_id, currency, nickname) VALUES ($1,$2,'USD','Main wallet') RETURNING id`, [tenantId, cu.rows[0].id])).rows[0].id;
        await c.query(`INSERT INTO ledger_accounts(tenant_id, code, type, currency, wallet_id) VALUES ($1,$2,'liability','USD',$3)`, [tenantId, `WALLET:${walletId}`, walletId]);
      }
      ids[u.email] = { userId: r.rows[0].id, customerId: cu.rows[0].id, walletId };
    }
  }
  // a customer in ANOTHER tenant, used to prove tenant isolation
  const eve = await c.query(
    `INSERT INTO users(tenant_id, email, password_hash, role) VALUES ($1,'eve@other.fincore.test',$2,'customer') ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
    [other.rows[0].id, hash],
  );
  const eveCust = await c.query(`INSERT INTO customers(tenant_id, user_id, full_name) VALUES ($1,$2,'Eve Other') ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`, [other.rows[0].id, eve.rows[0].id]);
  ids['eve@other.fincore.test'] = { userId: eve.rows[0].id, customerId: eveCust.rows[0].id };
  return { tenantId, otherTenantId: other.rows[0].id as string, ids };
}
