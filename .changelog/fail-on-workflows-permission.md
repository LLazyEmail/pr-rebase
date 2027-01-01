---
semver: minor
type: Added
---

Add `fail-on-workflows-permission` input (default `true`).

When a PR edits `.github/workflows/**`, GitHub's update-branch API requires the token to have `workflows: write`. Without it the call returns 403. With the new input set to `false`, that specific failure is logged as a warning instead of failing the whole job, so the rest of a scheduled sweep can still succeed. The PR still needs a properly scoped `AUTO_REBASE_TOKEN` (or a manual update) to actually move the branch.

See `docs/auto-rebase.md` for the required token permissions.
