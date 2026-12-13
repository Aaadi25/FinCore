#!/bin/sh
# Render start: forward-only migrations + idempotent demo seed, then the API.
set -e
npx tsx scripts/seed.ts
exec node dist/server.js
