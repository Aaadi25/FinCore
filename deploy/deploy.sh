#!/usr/bin/env bash
# Usage: ./deploy/deploy.sh <version-tag> <staging|production>
# Runs on the target VM from /opt/fincore (a checkout of this repo). Checks out the tag, takes a
# pre-deploy encrypted backup, runs forward-only migrations, rolls services, waits for health,
# and records the version so CD can roll back with ./deploy/deploy.sh <previous> <env>.
set -euo pipefail
VERSION="${1:?version tag required, e.g. v1.0.0}"
ENVIRONMENT="${2:?environment required: staging|production}"
case "$ENVIRONMENT" in staging|production) ;; *) echo "unknown environment $ENVIRONMENT"; exit 2;; esac
cd "$(dirname "$0")/.."

ENV_FILE="deploy/env/${ENVIRONMENT}.env"
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file "$ENV_FILE")
STATE_DIR=/var/lib/fincore; mkdir -p "$STATE_DIR"
PREVIOUS="$(cat "$STATE_DIR/current_version" 2>/dev/null || echo none)"

echo "==> deploying $VERSION to $ENVIRONMENT (previous: $PREVIOUS)"
git fetch --tags --quiet
git -c advice.detachedHead=false checkout --quiet "$VERSION"
test -f secrets/jwt_access_secret.txt || { echo "secrets/ missing: run scripts/gen-secrets.sh on this host"; exit 1; }

echo "==> pre-deploy backup"
"${COMPOSE[@]}" run --rm backup once || { echo "backup failed; aborting deploy"; exit 1; }

echo "==> build + migrate (forward-only, checksummed, advisory-locked)"
"${COMPOSE[@]}" build
"${COMPOSE[@]}" up -d postgres redis
"${COMPOSE[@]}" run --rm migrate

echo "==> roll services"
"${COMPOSE[@]}" up -d --remove-orphans analytics api worker web caddy

echo "==> wait for health"
for i in $(seq 1 30); do
  if "${COMPOSE[@]}" exec -T api wget -qO- http://127.0.0.1:4000/health/ready >/dev/null 2>&1; then
    echo "$VERSION" > "$STATE_DIR/current_version"
    echo "$PREVIOUS" > "$STATE_DIR/previous_version"
    echo "==> $VERSION healthy on $ENVIRONMENT"
    exit 0
  fi
  sleep 5
done
echo "!! $VERSION failed health checks; roll back with: ./deploy/deploy.sh $PREVIOUS $ENVIRONMENT"
exit 1
