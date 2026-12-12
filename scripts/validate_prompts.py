"""Validates services/*/prompts/ as reviewed artefacts (each service owns its prompts): every file has id/version/owner/status/rationale,
every registry version exists and is approved, and no secrets are embedded."""
import re
import sys
from pathlib import Path

import yaml

repo = Path(__file__).resolve().parents[1]
errors = []
for root in [repo / "services" / "api" / "prompts", repo / "services" / "analytics" / "prompts"]:
    registry = yaml.safe_load((root / "registry.yaml").read_text())
    for f in root.rglob("*.yaml"):
        if f.name == "registry.yaml":
            continue
        p = yaml.safe_load(f.read_text())
        for k in ("id", "version", "owner", "status", "rationale", "system"):
            if not p.get(k):
                errors.append(f"{f}: missing {k}")
        # assistant prompts must render the question and the sources, otherwise the model gets an empty turn
        if p.get("id", "").startswith("assistant."):
            ut = p.get("user_template") or ""
            for ph in ("{{sources}}", "{{question}}"):
                if ph not in ut:
                    errors.append(f"{f}: user_template missing {ph}")
        if re.search(r"(sk|pk)_(live|test)_[A-Za-z0-9]{8,}|api[_-]?key\s*[:=]\s*\S{12,}", f.read_text(), re.I):
            errors.append(f"{f}: looks like it contains a secret")
    for pid, envs in registry.items():
        group, name = pid.split(".")
        for env in ("development", "test", "staging", "production"):
            v = envs.get(env)
            if v not in envs.get("approved", []):
                errors.append(f"{pid}@{env}: version {v} not approved")
            if not (root / group / f"{name}.{v}.yaml").exists():
                errors.append(f"{pid}@{env}: file for {v} missing")
print("\n".join(errors) or "prompts OK")
sys.exit(1 if errors else 0)
