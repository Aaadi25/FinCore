# Prompt, agent and model lifecycle (Assessment 10 AI extension)

Prompts, agent workflows, tool schemas, eval datasets, thresholds and model configuration are **versioned artifacts**,
reviewed like ledger code.

| Artifact | Location | Owner (CODEOWNERS) | Changed by |
|---|---|---|---|
| Prompt templates | `services/api/prompts/assistant/…`, `services/analytics/prompts/agent/…` (`<id>.v<N>.yaml`) (immutable once approved) | `@fincore/ai-owners` | A new file `v<N+1>` and never an edit of an approved version |
| Active versions per environment | `services/<service>/prompts/registry.yaml` (each service owns its prompts, so its Docker image builds from its own folder) | `@fincore/ai-owners` | A one-line PR |
| Agent graph | `services/analytics/app/agent/graph.py` (`WORKFLOW_VERSION`) | `@fincore/ai-owners` + `@fincore/ledger-owners` | PR. Runs store their workflow version. |
| Tool schemas | Pydantic models in `app/agent/tools.py`, exported to [tool-schemas.json](tool-schemas.json) | `@fincore/ai-owners` | PR. `test_tool_schemas_are_complete` |
| Golden datasets | `evals/datasets/*_v<N>` | `@fincore/ai-owners` | PR (new version file) |
| Release thresholds | `evals/thresholds.yaml` | `@fincore/ai-owners` | PR |
| Model or provider | env (`LLM_PROVIDER`, `LLM_MODEL`, `LLM_FALLBACK_MODEL`) in `deploy/env/*.env` | platform | PR to the env files |

## Change flow

1. Add `grounded_answer.v3.yaml` with `status: candidate`, an `owner`, and a `rationale` (what changed and why).
2. Point **development** or **test** at `v3` in `registry.yaml`. Keep staging and production on the approved version.
3. Open a PR. `prompt-review.yml` runs `scripts/validate_prompts.py` (schema, no secrets, required placeholders,
   every registry version exists and the approved list is consistent) plus both eval suites. The PR fails if any threshold is missed.
4. Review by `@fincore/ai-owners`, using `evals/HUMAN_REVIEW_RUBRIC.md` on a sample of outputs.
5. After approval, set `status: approved`, add `v3` to `approved:`, and promote staging, then production, in separate PRs.

Every `ai.llm_requests` row records `prompt_id` and `prompt_version`, so any answer can be traced to the exact prompt.

## Rollback

| Urgency | Action | Time |
|---|---|---|
| Normal | PR: set `production: v1` in `registry.yaml` and deploy through CD | minutes, reviewed |
| Emergency | Set `PROMPT_OVERRIDE_ASSISTANT_GROUNDED_ANSWER=v1` in the environment and restart api (`docker compose up -d api`). Only versions in `approved:` load, and an unapproved value makes startup fail loudly. | about 1 min |
| Stop all AI | `PUT /v1/ops/ai/flags/ai.assistant {"enabled": false}` (platform_admin) or the Ops UI → AI flags. Takes effect immediately, with no restart. Core banking keeps working. | seconds |
| Model rollback | Set `LLM_MODEL` to the previous model (or `LLM_PROVIDER=mock`) and restart | about 1 min |

Rehearse locally (already run once; result in `evals/reports/assistant-rollback-v1.json`, all gates passed):

```powershell
cd services/api
$env:PROMPT_OVERRIDE_ASSISTANT_GROUNDED_ANSWER="v1"; npm run eval; Remove-Item Env:PROMPT_OVERRIDE_ASSISTANT_GROUNDED_ANSWER
```
