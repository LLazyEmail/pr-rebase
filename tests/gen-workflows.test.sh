#!/usr/bin/env bash
# Tests for scripts/gen-workflows.py: committed alias files must match
# workflows.manifest.yml, and checks must catch drift in hand-written workflows.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

py=python3
if ! python3 -c 'import yaml' 2>/dev/null; then
  python3 -m venv "$tmp/venv" >/dev/null
  "$tmp/venv/bin/pip" install --quiet 'pyyaml==6.0.2'
  py="$tmp/venv/bin/python"
fi
gen=("$py" "$root/scripts/gen-workflows.py")

# 1. The repo itself is up to date.
"${gen[@]}" --check || fail "generated files are out of date: run python3 scripts/gen-workflows.py"

copy() {
  rm -rf "$tmp/r"
  mkdir -p "$tmp/r/.github" "$tmp/r/docs"
  cp -R "$root/.github/workflows" "$tmp/r/.github/workflows"
  cp -R "$root/actions" "$tmp/r/actions"
  cp "$root/docs/naming.md" "$tmp/r/docs/naming.md"
  cp "$root/workflows.manifest.yml" "$tmp/r/workflows.manifest.yml"
}
expect_fail() {
  local what="$1" pattern="$2"
  if "${gen[@]}" --check --root "$tmp/r" >"$tmp/out" 2>&1; then
    fail "$what was not caught"
  fi
  grep -q -- "$pattern" "$tmp/out" || { cat "$tmp/out"; fail "$what: expected '$pattern' in output"; }
}

# 2. A hand edit to a generated alias is caught, and regenerating fixes it.
copy
echo "# hand edit" >>"$tmp/r/.github/workflows/reusable-auto-rebase.yml"
expect_fail "hand-edited alias" "out of date"
"${gen[@]}" --root "$tmp/r" >/dev/null
"${gen[@]}" --check --root "$tmp/r" >/dev/null || fail "regenerating did not fix the alias"

# 3. A reusable workflow missing from the manifest fails.
copy
printf 'name: x\non:\n  workflow_call:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n' \
  >"$tmp/r/.github/workflows/reusable-unlisted.yml"
expect_fail "unlisted workflow" "reusable-unlisted.yml is not in workflows.manifest.yml"

# 4. Own refs must stay @main so pin-release-refs.sh can pin them at release.
copy
sed -i 's#actions/close-superseded@main#actions/close-superseded@v1#' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml"
expect_fail "own ref not on @main" "must use @main"

# 5. Passing an input the action does not declare fails.
copy
sed -i 's#^          comment: ${{ inputs.comment }}#          comment: ${{ inputs.comment }}\n          not-an-input: x#' \
  "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml"
expect_fail "unknown action input" "does not declare"

# 6. Renaming a job (a caller-visible check name) fails.
copy
sed -i 's/^    name: close-superseded$/    name: close/' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml"
expect_fail "renamed check" "check names are caller-visible"

# 7. The alias table in docs/naming.md is generated.
copy
sed -i '/`reusable-auto-rebase`/d' "$tmp/r/docs/naming.md"
expect_fail "row removed from docs/naming.md" "docs/naming.md"
"${gen[@]}" --root "$tmp/r" >/dev/null
grep -q '| `reusable-auto-rebase-prs` | `reusable-auto-rebase` |' "$tmp/r/docs/naming.md" || fail "naming table not regenerated"

# 8. A new action input must be exposed or listed in not-exposed; exposing it generates the declaration.
copy
printf '  extra-option:\n    description: New option\n    required: false\n    default: "x"\n' >"$tmp/extra"
sed -i "/^inputs:/r $tmp/extra" "$tmp/r/actions/close-superseded/action.yml"
expect_fail "new action input not exposed" "neither exposed"
sed -i 's/^      comment: string$/      comment: string\n      extra-option: string/' "$tmp/r/workflows.manifest.yml"
"${gen[@]}" --root "$tmp/r" >"$tmp/out" 2>&1 || grep -q "unused inputs \['extra-option'\]" "$tmp/out" || { cat "$tmp/out"; fail "unexpected error"; }
grep -q '^      extra-option:$' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml" || fail "exposed input not generated"
grep -q '^          extra-option: ${{ inputs.extra-option }}$' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml" \
  || fail "exposed input not forwarded in the step's with: block"
"${gen[@]}" --check --root "$tmp/r" >/dev/null || fail "exposing a new action input still fails after regenerating"

# 9. Dropped pass-through line is caught and regenerated.
copy
sed -i '/^          comment: ${{ inputs.comment }}$/d' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml"
expect_fail "dropped pass-through line" "reusable-close-superseded-prs"
"${gen[@]}" --root "$tmp/r" >/dev/null
grep -q '^          comment: ${{ inputs.comment }}$' "$tmp/r/.github/workflows/reusable-close-superseded-prs.yml" \
  || fail "dropped pass-through line not regenerated"

# 10. pin-release-refs dry run succeeds.
bash "$root/scripts/pin-release-refs.sh" --check v9.9.9 >/dev/null || fail "pin-release-refs dry run failed"

echo "gen-workflows: ok"
