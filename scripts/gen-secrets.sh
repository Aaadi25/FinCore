#!/bin/sh
set -eu
mkdir -p secrets
for n in db_password app_db_password analytics_db_password jwt_access_secret jwt_refresh_secret webhook_secret_simpay internal_service_token backup_key; do
  [ -f "secrets/$n.txt" ] || { openssl rand -base64 48 | tr -d '\n=+/' > "secrets/$n.txt"; echo "created secrets/$n.txt"; }
done
