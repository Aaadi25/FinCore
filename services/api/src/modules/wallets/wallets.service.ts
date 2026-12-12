import type { PoolClient } from 'pg';
import { pool, type Db } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { Decimal, fmt } from '../../lib/money.js';

export async function createWalletWithAccount(c: PoolClient, tenantId: string, customerId: string, currency: string, nickname: string) {
  const w = await c.query(
    `INSERT INTO wallets(tenant_id, customer_id, currency, nickname) VALUES ($1,$2,$3,$4) RETURNING *`,
    [tenantId, customerId, currency, nickname],
  );
  await c.query(`INSERT INTO ledger_accounts(tenant_id, code, type, currency, wallet_id) VALUES ($1,$2,'liability',$3,$4)`, [
    tenantId,
    `WALLET:${w.rows[0].id}`,
    currency,
    w.rows[0].id,
  ]);
  return w.rows[0];
}

export function presentWallet(w: any) {
  return {
    id: w.id,
    customerId: w.customer_id,
    currency: w.currency,
    nickname: w.nickname,
    status: w.status,
    ledgerBalance: fmt(w.ledger_balance),
    heldAmount: fmt(w.held_amount),
    availableBalance: fmt(new Decimal(w.ledger_balance).minus(w.held_amount)),
    simulated: true, // every balance in FinCore is simulated money
    createdAt: w.created_at,
  };
}

export async function listWallets(tenantId: string, customerId: string) {
  const { rows } = await pool.query(`SELECT * FROM wallets WHERE tenant_id = $1 AND customer_id = $2 ORDER BY created_at`, [tenantId, customerId]);
  return rows.map(presentWallet);
}

/** Resource-level authorization: customers can only reach their own wallets; staff any wallet in tenant. */
export async function getWalletForActor(db: Db, walletId: string, actor: { tenantId: string; customerId: string | null; staff: boolean }, lock = false) {
  const { rows } = await db.query(`SELECT * FROM wallets WHERE id = $1 AND tenant_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [walletId, actor.tenantId]);
  const w = rows[0];
  if (!w || (!actor.staff && w.customer_id !== actor.customerId)) throw new AppError('NOT_FOUND', 'Wallet not found');
  return w;
}

export async function setWalletStatus(walletId: string, tenantId: string, status: 'active' | 'frozen') {
  const r = await pool.query(`UPDATE wallets SET status = $3 WHERE id = $1 AND tenant_id = $2 AND status <> 'closed' RETURNING *`, [walletId, tenantId, status]);
  if (!r.rowCount) throw new AppError('NOT_FOUND', 'Wallet not found');
  return presentWallet(r.rows[0]);
}
