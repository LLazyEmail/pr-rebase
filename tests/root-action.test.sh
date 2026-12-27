#!/usr/bin/env bash
# Verify root action.yml is Marketplace-ready and stays in sync with actions/auto-rebase/action.yml.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

python3 - <<'PY'
import pathlib, sys, yaml

root_doc = yaml.safe_load(pathlib.Path("action.yml").read_text())
ar_doc = yaml.safe_load(pathlib.Path("actions/auto-rebase/action.yml").read_text())

assert root_doc.get("branding", {}).get("icon"), "root action.yml missing branding.icon"
assert root_doc.get("branding", {}).get("color"), "root action.yml missing branding.color"
assert root_doc.get("author"), "root action.yml missing author"

root_inputs = set((root_doc.get("inputs") or {}).keys())
ar_inputs = set((ar_doc.get("inputs") or {}).keys())
if root_inputs != ar_inputs:
    sys.exit(f"root action.yml inputs differ from actions/auto-rebase/action.yml: "
             f"missing={sorted(ar_inputs - root_inputs)}, extra={sorted(root_inputs - ar_inputs)}")

step = root_doc["runs"]["steps"][0]
assert step.get("uses") == "./actions/auto-rebase", f"unexpected uses: {step.get('uses')}"
passed = set((step.get("with") or {}).keys())
if passed != ar_inputs:
    sys.exit(f"root action.yml does not forward every input: missing={sorted(ar_inputs - passed)}")

print(f"root-action: ok ({len(root_inputs)} inputs, branding={root_doc['branding']})")
PY
