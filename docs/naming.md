# Naming guide

## Convention

- Root Marketplace action: `action.yml` (delegates to `actions/auto-rebase`)
- Composite actions: `actions/<short-name>/`
- Reusable workflows: `.github/workflows/reusable-<name>.yml`
- Examples: `examples/<name>.yml` (thin callers)

## Short-name aliases

<!-- generated: alias table from workflows.manifest.yml (scripts/gen-workflows.py); edit the manifest, not this table -->

| Long name (still works) | Prefer |
|-------------------------|--------|
| `reusable-auto-rebase-prs` | `reusable-auto-rebase` |
| `reusable-close-superseded-prs` | `reusable-close-superseded` |

<!-- end generated -->

**Check names.** A caller of an alias sees one more level in the check name (for example
`rebase / call / auto-rebase` instead of `rebase / auto-rebase`). If a branch protection
rule requires the old check name, update the rule when you switch the caller.

Short-name aliases are generated from `workflows.manifest.yml` by `scripts/gen-workflows.py`.
`tests/short-name-aliases.test.sh` reads this table and fails CI if a listed workflow file
is missing or an alias does not accept every input and secret of its long name.
