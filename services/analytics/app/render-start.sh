#!/bin/sh
# Render start: load the help-centre knowledge base (retry while the API finishes migrations), then serve.
for i in 1 2 3 4 5 6 7 8 9 10; do
  python -m app.pipeline.ingest --dataset data/sample_v1 --tenant fincore-demo && break
  echo "ingest not ready yet (attempt $i), retrying in 20s"
  sleep 20
done
exec uvicorn app.main:create_app --factory --host 0.0.0.0 --port "${PORT:-8000}" --proxy-headers --timeout-graceful-shutdown 15
