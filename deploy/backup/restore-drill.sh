#!/bin/sh
# Restore drill: decrypt the newest backup into a SCRATCH database and verify ledger invariants.
# Usage (from repo root):
#   docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm --entrypoint /bin/sh backup /backup/restore-drill.sh
set -eu
export PGPASSWORD="$(cat /run/secrets/db_password)"
LATEST=$(ls -1t /backups/fincore-*.dump.enc | head -1)
echo "Restoring $LATEST"
sha256sum -c "$LATEST.sha256"
psql -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS fincore_restore_drill" -c "CREATE DATABASE fincore_restore_drill"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:/run/secrets/backup_key -in "$LATEST" | pg_restore --no-owner -d fincore_restore_drill
psql -v ON_ERROR_STOP=1 -d fincore_restore_drill -At <<'SQL'
\echo '--- verification ---'
SELECT 'journals=' || count(*) FROM journal_transactions;
SELECT 'entries=' || count(*) FROM ledger_entries;
SELECT 'debits_equal_credits=' || (SUM(CASE WHEN direction='D' THEN amount ELSE 0 END) = SUM(CASE WHEN direction='C' THEN amount ELSE 0 END)) FROM ledger_entries;
SELECT 'wallet_drift=' || count(*) FROM (
  SELECT w.id FROM wallets w JOIN ledger_accounts a ON a.wallet_id = w.id LEFT JOIN ledger_entries e ON e.account_id = a.id
  GROUP BY w.id HAVING w.ledger_balance <> COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount ELSE -e.amount END),0)) d;
SQL
echo "Restore drill completed at $(date -u +%FT%TZ)"
