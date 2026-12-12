#!/bin/sh
# Encrypted logical backups: pg_dump (custom format) | AES-256 (openssl, PBKDF2) -> /backups.
# Key comes from the backup_key Docker secret; backups are useless without it.
set -eu
export PGPASSWORD="$(cat /run/secrets/db_password)"
KEY_FILE=/run/secrets/backup_key
while true; do
  TS=$(date -u +%Y%m%dT%H%M%SZ)
  OUT="/backups/fincore-$TS.dump.enc"
  pg_dump -Fc --no-owner | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass file:$KEY_FILE -out "$OUT"
  sha256sum "$OUT" > "$OUT.sha256"
  echo "{\"event\":\"backup_completed\",\"file\":\"$OUT\",\"bytes\":$(wc -c < "$OUT")}"
  find /backups -name 'fincore-*.dump.enc*' -mtime +"${BACKUP_RETENTION_DAYS:-14}" -delete
  [ "${1:-}" = "once" ] && exit 0   # used by deploy/deploy.sh for a pre-deploy backup
  sleep "${BACKUP_INTERVAL_SEC:-86400}"
done
