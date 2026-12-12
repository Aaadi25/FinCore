import { pool } from '../../db/pool.js';
import { Decimal, fmt } from '../../lib/money.js';

/**
 * Statement = opening balance + every ledger entry in [from, to) with running balance + closing.
 * Derived from immutable ledger entries (not the cached projection) so it is reproducible.
 */
export async function buildStatement(walletId: string, from: Date, to: Date) {
  const acct = await pool.query('SELECT id FROM ledger_accounts WHERE wallet_id = $1', [walletId]);
  const accountId = acct.rows[0].id;
  const opening = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN direction='C' THEN amount ELSE -amount END),0) AS bal FROM ledger_entries WHERE account_id = $1 AND created_at < $2`,
    [accountId, from],
  );
  const { rows } = await pool.query(
    `SELECT e.id, e.direction, e.amount, e.created_at, j.kind, j.description, j.reference_type, j.reference_id
       FROM ledger_entries e JOIN journal_transactions j ON j.id = e.journal_id
      WHERE e.account_id = $1 AND e.created_at >= $2 AND e.created_at < $3 ORDER BY e.created_at, e.id`,
    [accountId, from, to],
  );
  let running = new Decimal(opening.rows[0].bal);
  let credits = new Decimal(0);
  let debits = new Decimal(0);
  const lines = rows.map((r) => {
    const amt = new Decimal(r.amount);
    if (r.direction === 'C') {
      running = running.plus(amt);
      credits = credits.plus(amt);
    } else {
      running = running.minus(amt);
      debits = debits.plus(amt);
    }
    return {
      entryId: String(r.id),
      postedAt: r.created_at,
      kind: r.kind,
      description: r.description,
      referenceType: r.reference_type,
      referenceId: r.reference_id,
      direction: r.direction === 'C' ? 'credit' : 'debit',
      amount: fmt(amt),
      runningBalance: fmt(running),
    };
  });
  return {
    walletId,
    periodStart: from.toISOString(),
    periodEnd: to.toISOString(),
    openingBalance: fmt(opening.rows[0].bal),
    totalCredits: fmt(credits),
    totalDebits: fmt(debits),
    closingBalance: fmt(running),
    lines,
    simulated: true,
  };
}

const csvCell = (v: string) => {
  // neutralise spreadsheet formula injection and quote
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function statementToCsv(s: Awaited<ReturnType<typeof buildStatement>>): string {
  const header = ['posted_at', 'kind', 'description', 'direction', 'amount', 'running_balance', 'reference_type', 'reference_id'];
  const lines = s.lines.map((l) =>
    [new Date(l.postedAt).toISOString(), l.kind, l.description, l.direction, l.amount, l.runningBalance, l.referenceType, l.referenceId].map((x) => csvCell(String(x))).join(','),
  );
  return [`# FinCore SIMULATED statement wallet=${s.walletId} period=${s.periodStart}..${s.periodEnd}`, `# opening=${s.openingBalance} closing=${s.closingBalance}`, header.join(','), ...lines].join('\n') + '\n';
}

export async function walletTransactions(walletId: string, limit: number, cursor: { ts: string; id: string } | null, kind?: string) {
  const args: unknown[] = [walletId, limit + 1];
  let where = '';
  if (kind) {
    args.push(kind);
    where += ` AND j.kind = $${args.length}`;
  }
  if (cursor) {
    args.push(cursor.ts, cursor.id);
    where += ` AND (e.created_at, j.id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`;
  }
  const { rows } = await pool.query(
    `SELECT j.id, e.created_at, e.direction, e.amount, j.kind, j.description, j.reference_type, j.reference_id
       FROM ledger_entries e JOIN journal_transactions j ON j.id = e.journal_id JOIN ledger_accounts a ON a.id = e.account_id
      WHERE a.wallet_id = $1 ${where} ORDER BY e.created_at DESC, j.id DESC LIMIT $2`,
    args,
  );
  return rows;
}
