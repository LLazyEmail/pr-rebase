# LLazyEmail/pr-rebase

Standalone GitHub Action and reusable workflows for automated pull request rebasing, conflict reporting, manual squashing, failing-check reporting, and fork PR superseding.

Extracted from [LLazyEmail/documentation-actions](https://github.com/LLazyEmail/documentation-actions) (see its git history for prior commits and design evolution).

## Quick start

### Option 1 — Reusable workflow (recommended for scheduled & push sweeps)

Create `.github/workflows/auto-rebase-prs.yml` in your repository:

```yaml
name: Auto-rebase open PRs

on:
  schedule:
    - cron: '0 */6 * * *'
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  rebase:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-auto-rebase.yml@v1
    with:
      conflict-label: has-conflicts
      fail-on-skipped-conflicts: true
      report-failing-checks: true
      failing-checks-label: checks-failing
    secrets: inherit
```

See [`examples/auto-rebase-prs.yml`](examples/auto-rebase-prs.yml) for a full template including `workflow_dispatch` inputs for targeted conflict rebases and manual squashing.

### Option 2 — GitHub Marketplace Action (root `action.yml`)

Use directly as a step in any workflow job:

```yaml
steps:
  - name: Auto-rebase open PRs
    uses: LLazyEmail/pr-rebase@v1
    with:
      github-token: ${{ secrets.AUTO_REBASE_TOKEN || github.token }}
      report-conflicts: 'true'
      conflict-label: has-conflicts
```

Sub-action paths `LLazyEmail/pr-rebase/actions/auto-rebase@v1` and `LLazyEmail/pr-rebase/actions/close-superseded@v1` are also supported.

### Companion workflow — Close superseded PRs

When using `supersede-fork-prs: true`, pair with [`examples/close-superseded-prs.yml`](examples/close-superseded-prs.yml) so merged `Supersedes #N` PRs automatically close the original fork PR with a thank-you comment:

```yaml
jobs:
  close:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-close-superseded.yml@v1
```

## Available workflows & actions

| Entry point | Purpose |
|-------------|---------|
| `LLazyEmail/pr-rebase@v1` (root `action.yml`) | Marketplace composite action wrapping `actions/auto-rebase` |
| `actions/auto-rebase` | Core composite action (branch updates, rebase, squash, supersede, conflict & failing-check reporting) |
| `actions/close-superseded` | Closes PRs referenced by `Supersedes #N` when a superseding PR merges |
| `.github/workflows/reusable-auto-rebase.yml` | Short-name reusable workflow alias for `reusable-auto-rebase-prs.yml` |
| `.github/workflows/reusable-auto-rebase-prs.yml` | Long-name reusable workflow for `actions/auto-rebase` |
| `.github/workflows/reusable-close-superseded.yml` | Short-name reusable workflow alias for `reusable-close-superseded-prs.yml` |
| `.github/workflows/reusable-close-superseded-prs.yml` | Long-name reusable workflow for `actions/close-superseded` |

## Key inputs (`auto-rebase`)

| Input | Default | Description |
|-------|---------|-------------|
| `pr-numbers` | `''` | Comma-separated PR numbers; empty selects all open PRs |
| `rebase-conflicts` | `false` | Opt in to `git rebase` + `--force-with-lease` for conflicting PRs |
| `squash` | `false` | Opt in (manual `workflow_dispatch` + `pr-numbers`) to squash PR commits into one commit on top of base |
| `report-conflicts` | `false` | Comment conflicting files once per head SHA without rebasing |
| `comment-on-update` | `true` | Comment on PRs after a successful branch update |
| `merge-fallback` | `false` | With `rebase-conflicts`, fall back to merge-update when GitHub reports mergeable |
| `supersede-fork-prs` | `false` | Replay conflicting/un-updatable fork PRs into `supersede/pr-N` and open a PR with `Supersedes #N` |
| `supersede-union-paths` | `''` | Globs where addition-only conflicts keep both sides |
| `supersede-draft` | `true` | Open supersede PRs as drafts |
| `resolve-deleted-on-main` | `false` | Accept base-branch deletions on paths matching `resolve-deleted-paths` |
| `fail-on-conflict` | `true` | Fail the job on unresolvable conflicts |
| `fail-on-skipped-conflicts` | `false` | Fail the job if any open PR is left with merge conflicts |
| `conflict-label` | `''` | Label applied to conflicting PRs and removed when resolved |
| `report-failing-checks` | `false` | Report PRs whose latest CI checks are failing |
| `failing-checks-label` | `''` | Label applied to PRs with failing checks |
| `delegate-bot-rebase` | `false` | Delegate Renovate/Dependabot PR rebases to the bot itself |
| `generated-paths` / `regenerate-command` | `''` | Auto-regenerate generated files when they conflict |
| `list-skipped-conflicts` | `true` | Print a summary table of skipped conflicting PRs |

Note: `list-skipped-conflicts` defaults to `true` (this README previously listed `false`). The default is `true` in both [`action.yml`](action.yml) and [`actions/auto-rebase/action.yml`](actions/auto-rebase/action.yml), as well as in [`reusable-auto-rebase.yml`](.github/workflows/reusable-auto-rebase.yml) and [`reusable-auto-rebase-prs.yml`](.github/workflows/reusable-auto-rebase-prs.yml). By default, a throwaway local merge that pushes nothing names the conflicting files of skipped PRs in the log, annotation, and job summary. Set it to `false` to skip that clone.

For the complete input reference and behavioral details, see [`docs/auto-rebase.md`](docs/auto-rebase.md) and [`docs/actions/auto-rebase.md`](docs/actions/auto-rebase.md).

## Permissions & token checklist

- **Caller workflow permissions:** `contents: write` and `pull-requests: write`.
- **`AUTO_REBASE_TOKEN` secret (recommended):** A fine-grained PAT or GitHub App token so updated branches re-trigger CI workflows and `report-failing-checks` can read check runs. See [`docs/auto-rebase.md#auto_rebase_token-permissions`](docs/auto-rebase.md#auto_rebase_token-permissions).
- **Fork supersede:** Enable **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** in the target repository.
- **Organization policy:** Ensure `LLazyEmail/pr-rebase` is allowed in your organization's GitHub Actions reusable-workflow policy.

## Documentation

- [Auto-rebase guide](docs/auto-rebase.md)
- [Action reference: auto-rebase](docs/actions/auto-rebase.md)
- [Action reference: close-superseded](docs/actions/close-superseded.md)
- [Naming & short-name aliases](docs/naming.md)
- [Pinning & supply chain](docs/pinning.md)
- [PR hygiene checklist](skills/pr-hygiene/SKILL.md)
- [Changelog process](.changelog/README.md)
- [Guide for AI agents](AGENTS.md)

## Release & changelog process

This repository uses the same `.changelog/` + `dottics/actions-changelog` release loop as `LLazyEmail/documentation-actions`:

1. Every PR adds a flat markdown fragment in `.changelog/` with `semver: major|minor|patch` (validated by `validate-changelog-entries.yml`).
2. Merging to `main` triggers `release-changelog-pr.yml`, which opens/updates a release PR folding fragments into `CHANGELOG.md`.
3. Merging the release PR triggers `tag-release.yml`, which creates `vX.Y.Z` (optionally pinning internal `@main` refs via `RELEASE_PIN_TOKEN`), publishes a GitHub Release, and moves the floating major tag (`v1`).

## License

[MIT](LICENSE)
