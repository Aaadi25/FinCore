import type { PoolClient } from 'pg';
import { Decimal } from '../../lib/money.js';
import type { Db } from '../../db/pool.js';

export type SystemAccount = 'PROVIDER_CLEARING' | 'SETTLEMENT_BANK' | 'FEE_REVENUE' | 'PROVIDER_FEES' | 'SUSPENSE';
const SYSTEM_TYPES: Record<SystemAccount, string> = {
  PROVIDER_CLEARING: 'asset', // money the provider owes us after a successful card payment
  SETTLEMENT_BANK: 'asset', // money settled into our (simulated) bank account
  FEE_REVENUE: 'revenue',
  PROVIDER_FEES: 'expense',
  SUSPENSE: 'liability', // unexplained differences parked for investigation
};

export interface EntryInput {
  accountId: string;
  direction: 'D' | 'C';
  amount: Decimal;
  currency: string;
}

export async function systemAccount(c: Db, tenantId: string, name: SystemAccount, currency: string): Promise<string> {
  const code = `SYS:${name}:${currency}`;
  const r = await c.query(
    `INSERT INTO ledger_accounts(tenant_id, code, type, currency) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING id`,
    [tenantId, code, SYSTEM_TYPES[name], currency],
  );
  return r.rows[0].id;
}

export async function walletAccount(c: Db, walletId: string): Promise<string> {
  const r = await c.query('SELECT id FROM ledger_accounts WHERE wallet_id = $1', [walletId]);
  if (!r.rows[0]) throw new Error(`ledger account missing for wallet ${walletId}`);
  return r.rows[0].id;
}

/**
 * Post a balanced journal. MUST be called inside a transaction in which the caller already holds
 * row locks (SELECT ... FOR UPDATE) on every wallet touched. Wallet balance projections are updated
 * in the same transaction; the DB constraint trigger re-checks balance at COMMIT.
 */
export async function postJournal(
  c: PoolClient,
  j: { tenantId: string; kind: string; description: string; referenceType: string; referenceId: string; reversesId?: string; entries: EntryInput[] },
): Promise<string> {
  const debit = j.entries.filter((e) => e.direction === 'D').reduce((s, e) => s.plus(e.amount), new Decimal(0));
  const credit = j.entries.filter((e) => e.direction === 'C').reduce((s, e) => s.plus(e.amount), new Decimal(0));
  if (!debit.eq(credit) || j.entries.length < 2) throw new Error('UNBALANCED_JOURNAL (application check)');

  const jr = await c.query(
    `INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id, reverses_id)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [j.tenantId, j.kind, j.description, j.referenceType, j.referenceId, j.reversesId ?? null],
  );
  const journalId = jr.rows[0].id;
  for (const e of j.entries) {
    if (e.amount.lte(0)) continue;
    await c.query(`INSERT INTO ledger_entries(journal_id, account_id, direction, amount, currency) VALUES ($1,$2,$3,$4,$5)`, [
      journalId,
      e.accountId,
      e.direction,
      e.amount.toFixed(4),
      e.currency,
    ]);
    // Wallet accounts are liabilities: credit increases what we owe the customer.
    const delta = e.direction === 'C' ? e.amount : e.amount.neg();
    await c.query(
      `UPDATE wallets w SET ledger_balance = ledger_balance + $2, version = version + 1
         FROM ledger_accounts a WHERE a.id = $1 AND a.wallet_id = w.id`,
      [e.accountId, delta.toFixed(4)],
    );
  }
  return journalId;
}

/** Ledger invariants used by ops endpoint, tests and the incident simulation. */
export async function checkInvariants(db: Db, tenantId?: string) {
  const tf = tenantId ? 'AND a.tenant_id = $1' : '';
  const args = tenantId ? [tenantId] : [];
  const totals = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN e.direction='D' THEN e.amount END),0) AS debits,
            COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount END),0) AS credits
       FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE true ${tf}`,
    args,
  );
  const unbalancedJournals = await db.query(
    `SELECT e.journal_id FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE true ${tf}
      GROUP BY e.journal_id HAVING SUM(CASE WHEN e.direction='D' THEN e.amount ELSE -e.amount END) <> 0`,
    args,
  );
  const driftedWallets = await db.query(
    `SELECT w.id, w.ledger_balance, COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount ELSE -e.amount END),0) AS ledger_sum
       FROM wallets w JOIN ledger_accounts a ON a.wallet_id = w.id
       LEFT JOIN ledger_entries e ON e.account_id = a.id
      WHERE true ${tf}
      GROUP BY w.id HAVING w.ledger_balance <> COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount ELSE -e.amount END),0)`,
    args,
  );
  const holdDrift = await db.query(
    `SELECT w.id FROM wallets w LEFT JOIN holds h ON h.wallet_id = w.id AND h.status = 'active'
      WHERE true ${tenantId ? 'AND w.tenant_id = $1' : ''}
      GROUP BY w.id HAVING w.held_amount <> COALESCE(SUM(h.amount),0)`,
    args,
  );
  const t = totals.rows[0];
  return {
    balanced: new Decimal(t.debits).eq(t.credits) && unbalancedJournals.rowCount === 0,
    totalDebits: new Decimal(t.debits).toFixed(4),
    totalCredits: new Decimal(t.credits).toFixed(4),
    unbalancedJournals: unbalancedJournals.rows.map((r) => r.journal_id),
    walletsWithDrift: driftedWallets.rows.map((r) => r.id),
    walletsWithHoldDrift: holdDrift.rows.map((r) => r.id),
    ok: new Decimal(t.debits).eq(t.credits) && !unbalancedJournals.rowCount && !driftedWallets.rowCount && !holdDrift.rowCount,
  };
}
