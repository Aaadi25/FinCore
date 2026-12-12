# RUN.md: FinCore on Windows (PowerShell)

Every command below is for **Windows PowerShell** (or PowerShell 7), run from the repo folder.
You need only **Docker Desktop**. Node and Python are optional.

---

## 0. One-time prerequisites

1. Install **Docker Desktop** (WSL 2 backend). Start it and wait until it says "Engine running".
2. Install **Git for Windows**.
3. Check both:

```powershell
docker version
docker compose version     # needs v2.20 or newer
git --version
```

> If PowerShell blocks scripts (`.ps1`), allow them for this window only:
> `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`

---

## 1. Unzip and enter the folder

```powershell
Expand-Archive -Path .\FinCore.zip -DestinationPath C:\dev
cd C:\dev\fincore
```

> Keep the path short (for example `C:\dev\fincore`) to avoid Windows long-path issues with `node_modules`.

---

## 2. Run the app (dev stack)

```powershell
Copy-Item .env.example .env
docker compose up -d --build
```

The first build takes about 5 to 10 minutes. Check status:

```powershell
docker compose ps
```

> `.env` can stay exactly as `.env.example` (every value has a safe default). No Redis? Set `REDIS_URL=` empty in `.env`; the queue runs inline.

Everything should show `running (healthy)`. `migrate` and `ingest` show `exited (0)`, which is correct because they are one-shot jobs.

Open:

| What | URL |
|---|---|
| Web app | http://localhost:3000 |
| API docs (Swagger) | http://localhost:4000/docs |
| API health | http://localhost:4000/health/ready |
| Postgres (for DBeaver/psql) | `localhost:5433`, user `fincore`, password `fincore`, db `fincore` |

**Login:** `alice@demo.fincore.test` / `FinCore-Demo-2026!`. The 6-digit code is shown on screen ("Demo mode code").
Other users: `bob@…`, `support@…`, `analyst@…`, `finance@…`, `admin@…` (all `@demo.fincore.test`, same password).

Logs and stop:

```powershell
docker compose logs -f api            # Ctrl+C to exit
docker compose down                   # stop (keeps data)
docker compose down -v                # stop + wipe the database (fresh seed next time)
```

---

## 3. Run all tests (inside containers)

```powershell
docker compose -p fincore-test -f docker-compose.test.yml run --rm api-tests
docker compose -p fincore-test -f docker-compose.test.yml run --rm analytics-tests
docker compose -p fincore-test -f docker-compose.test.yml run --rm web-tests
docker compose -p fincore-test -f docker-compose.test.yml down -v
```

Expected results:
- `api-tests`: `Tests 102 passed`, then the assistant eval passes, then `ALL CHECKS PASSED` (incident simulation)
- `analytics-tests`: `51 passed`, then a JSON eval report where every gate is `true`
- `web-tests`: `Tests 24 passed`

### E2E browser tests (optional, needs Node 22 and the dev stack from step 2 running)

```powershell
cd apps\web
npm ci
npx playwright install chromium
npx playwright test
cd ..\..
```

---

## 4. Try the API with Postman

Import `postman\FinCore.postman_collection.json`. Run **Auth → login**, then **Auth → mfa/verify**. The OTP and tokens are captured
automatically. Then run **Wallets → GET /v1/wallets** and **Beneficiaries → GET** to capture ids, and try **Transfers → POST**.

---

## 5. Production-like stack (HTTPS, Docker secrets, backups)

```powershell
docker compose down                                   # free ports first
.\scripts\gen-secrets.ps1                             # creates secrets\*.txt (git-ignored)
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env up -d --build
```

Open **https://fincore.localhost**. The browser warns about the certificate because it comes from Caddy's local CA. Choose "Advanced → continue".
Only ports 80 and 443 are open. The API, database and Redis are not reachable from the host.

```powershell
# HTTPS check from PowerShell (curl.exe, not the Invoke-WebRequest alias)
curl.exe -k --resolve fincore.localhost:443:127.0.0.1 https://fincore.localhost/health/ready

# take an encrypted backup now
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env run --rm backup once

# restore drill (restores the newest backup into a scratch DB and verifies the ledger)
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env run --rm --entrypoint /bin/sh backup /backup/restore-drill.sh

# monitoring (Prometheus at http://localhost:9090)
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env --profile monitoring up -d prometheus

# stop
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env down
```

> Ports 80/443 already in use (IIS or Skype)? Stop that service, or change the `caddy` ports in `docker-compose.prod.yml`.

---

## 6. AI features

* The default is a **deterministic mock model**: offline, free, and the same answer every time.
* To use a real OpenAI-compatible model, edit `.env` and then run `docker compose up -d api worker`:

```
LLM_PROVIDER=openai_compatible
LLM_BASE_URL=https://api.openai.com/v1        # or http://host.docker.internal:11434/v1 for Ollama
LLM_MODEL=gpt-4o-mini
LLM_FALLBACK_MODEL=
LLM_API_KEY=<your key - never commit>
```

* **Turn the AI off safely:** log in as `admin@…` → Operations → AI controls → switch `ai.assistant` off. Transfers keep working.
* **Prompt rollback (emergency):** add `PROMPT_OVERRIDE_ASSISTANT_GROUNDED_ANSWER=v1` to `.env`, then run `docker compose up -d api`.
* **Evals only:** `docker compose -p fincore-test -f docker-compose.test.yml run --rm api-tests` (it includes `npm run eval`).

---

## 7. Push to your GitHub

The zip already contains the full git history (semantic commits plus tag `v1.0.0`). Create an **empty** repository on GitHub (no README), then:

```powershell
git status                       # should be clean; .env and secrets\ are ignored
git remote add origin https://github.com/<your-user>/fincore.git
git branch -M main
git push -u origin main
git push origin --tags           # pushes v1.0.0 (this triggers the CD workflow)
```

After the push:
1. **Actions** tab: `ci` runs automatically, which is your CI evidence.
2. **Settings → Branches**: protect `main` as listed in `docs/GOVERNANCE.md`.
3. Edit `.github/CODEOWNERS`: replace the `@fincore/...` teams with your GitHub username.
4. Optional: **Settings → Environments**: create `staging` and `production` (add yourself as a required reviewer on production).

> Before pushing, run `git log --format='%an <%ae>' | Sort-Object -Unique` to see the commit author. To use your own name for
> future commits: `git config user.name "Your Name"; git config user.email "you@example.com"`.

---

## 8. Native development (optional)

```powershell
# a test Postgres (pgvector) + Redis on host ports 55432/56379
docker compose -p fincore-test -f docker-compose.test.yml up -d testdb testredis

# API (Node 22)
cd services\api; npm ci
$env:DATABASE_URL = "postgres://fincore:fincore@localhost:55432/fincore_test"
npm test; npm run eval; npm run incident:sim
cd ..\..

# Analytics (Python 3.13)
cd services\analytics
py -3.13 -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
$env:ANALYTICS_DATABASE_URL = "postgresql://fincore:fincore@localhost:55432/fincore_pytest"
python -m pytest -q; python -m app.evals
deactivate; cd ..\..

# Web (Node 22)
cd apps\web; npm ci; npm run typecheck; npm test; cd ..\..
```

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `port is already allocated` (3000/4000) | Another app uses the port. Stop it, or change `ports:` in `docker-compose.yml`. |
| `migrate` exited with 1 | `docker compose logs migrate`. Usually old data from another version: `docker compose down -v`, then `up -d --build` again. |
| Login says "Too many requests" | Wait 1 minute (auth rate limit, 60/min in dev via `AUTH_RATE_LIMIT_PER_MIN`). |
| Build fails on `npm ci` / `pip install` | Check the internet or proxy connection in Docker Desktop → Settings → Resources → Proxies. |
| Slow first start on Windows | Normal. Docker Desktop with WSL 2 needs 4 GB or more of RAM (Settings → Resources). |
| `password authentication failed` after changing `POSTGRES_PASSWORD` | The volume keeps the old password: `docker compose down -v`, then `up -d --build`. |
| Port 5433 busy | Change `127.0.0.1:5433` in `docker-compose.override.yml`. |
| Line-ending errors in `.sh` files | `git config core.autocrlf false`, then re-checkout. The repo's `.gitattributes` forces LF for scripts. |
