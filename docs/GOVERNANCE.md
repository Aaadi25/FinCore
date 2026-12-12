# Git and change governance (Assessments 10 and 11)

## Branching

* `main` is protected and always releasable. Feature work goes on `feat/<topic>`, fixes on `fix/<topic>`, urgent fixes on `hotfix/<version>-<topic>`.
* No direct pushes to `main`. A PR needs green CI and an approving review from the CODEOWNERS of every touched path.

### Branch protection to configure on GitHub (Settings → Branches → Add rule for `main`)

| Setting | Value |
|---|---|
| Require a pull request before merging | ✅, 1 approval (2 for `services/api/migrations/**` and ledger paths, via CODEOWNERS) |
| Require review from Code Owners | ✅ |
| Dismiss stale approvals on new commits | ✅ |
| Require status checks | `ci / api`, `ci / analytics`, `ci / web`, `ci / security`, `ci / images`, `prompt-review / validate-prompts` (when prompts change) |
| Require branches to be up to date | ✅ |
| Require conversation resolution | ✅ |
| Require signed commits | recommended |
| Require linear history | ✅ (squash merge) |
| Restrict who can push / force pushes / deletions | ✅ / ❌ / ❌ |
| Environments `staging` and `production` | `production` → required reviewers (manual approval in CD), deployment branch/tag rule `v*.*.*` |

`.github/CODEOWNERS` routes **ledger, transfers, payments, migrations and Decimal calc** to `@fincore/ledger-owners`
(+ `@fincore/dba` for migrations), AI artifacts to `@fincore/ai-owners`, and workflows to `@fincore/platform`.
Replace these team names with your own GitHub users or teams after you push.

## Commits

[Conventional Commits](https://www.conventionalcommits.org): `type(scope): summary`.

| type | use |
|---|---|
| `feat` | new behaviour |
| `fix` | bug fix |
| `perf`, `refactor` | no behaviour change |
| `test`, `docs`, `ci`, `build`, `chore` | as named |
| `feat!` / `BREAKING CHANGE:` | API contract break → major version |

Scopes: `api`, `ledger`, `payments`, `auth`, `analytics`, `ai`, `agent`, `web`, `infra`, `ci`, `docs`, `prompts`, `evals`.

## Migration review

* Migrations are **forward-only** files `NNN_description.sql`. The runner stores a SHA-256 per file and **refuses to start**
  if an applied file was edited, so a fix needs a new migration.
* The PR template has a migration checklist: lock impact on large tables, `CONCURRENTLY` for indexes, backfill plan,
  compatibility with the previous app version (expand → migrate → contract), and a rollback note (a compensating migration).
* CI applies every migration to an empty database on each PR.

## Versioning and releases

* SemVer tags `vMAJOR.MINOR.PATCH` on `main`. A tag triggers CD (build, sign, staging, approval, production).
* `CHANGELOG.md` is updated in the release PR.
* The API path version (`/v1`) changes only on breaking contract changes.

## Hotfix flow (demonstrated)

```powershell
git switch -c hotfix/1.0.1-fee-rounding v1.0.0       # branch from the released tag
# fix + regression test
git commit -m "fix(ledger): round fee half-even before adding to debit"
git push -u origin hotfix/1.0.1-fee-rounding         # PR -> main, CODEOWNERS review, CI green
# after merge:
git switch main; git pull
git tag -a v1.0.1 -m "v1.0.1 hotfix: fee rounding"; git push origin v1.0.1   # CD deploys; rollback = redeploy v1.0.0
```

Rollback is always possible because images are immutable per tag and migrations are backward-compatible for one version.

## AI artifacts

Prompts, tool schemas, the agent graph, eval datasets and thresholds follow the same rules. See [ai/PROMPTS_AND_ROLLBACK.md](ai/PROMPTS_AND_ROLLBACK.md).
