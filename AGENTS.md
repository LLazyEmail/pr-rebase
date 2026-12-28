# AGENTS.md — LLazyEmail/pr-rebase

Guidance for AI coding agents working on this repository. It provides standalone GitHub Actions and reusable workflows for updating pull request branches, reporting conflicts, and superseding fork PRs. It was extracted from [LLazyEmail/documentation-actions](https://github.com/LLazyEmail/documentation-actions). Start with [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md), and the [PR hygiene checklist](skills/pr-hygiene/SKILL.md).

## Repository layout

| Path | Purpose |
| --- | --- |
| `action.yml` | Root Marketplace composite action; forwards inputs to `./actions/auto-rebase`. Keep its inputs in sync with the core action. |
| `actions/auto-rebase/` | Core composite action: `action.yml` maps inputs to environment variables and calls `rebase.js` through `actions/github-script`. |
| `actions/auto-rebase/rebase.js` | Branch updates, opt-in rebases and squashing, conflict detection, labels, and job summaries. |
| `actions/auto-rebase/supersede.js` | Opt-in replay of contributor fork PRs into branches in the base repository. |
| `actions/close-superseded/` | `close.js` closes open PRs referenced by `Supersedes #N` when the superseding PR merges. It reads only the event payload and the API. |
| `workflows.manifest.yml` | Source of truth for reusable-workflow layout, inputs, secrets, and aliases. |
| `scripts/gen-workflows.py` | Generates aliases and input sections; checks hand-written workflows against the manifest. Requires PyYAML. |
| `scripts/pin-release-refs.sh` | Rewrites internal `@main` references at release time. |
| `examples/` | Thin caller workflows for consumer repositories. |
| `tests/` | JavaScript and Bash tests. |

The actions are CommonJS modules using Node built-ins. There is no `package.json` or npm dependency to install; run the test commands below directly instead of `npm test`. CI uses Node.js 26.

## Workflows

| Workflow in `.github/workflows/` | Purpose |
| --- | --- |
| `reusable-auto-rebase-prs.yml` | Long-name reusable workflow that calls `actions/auto-rebase`. Needs `contents: write` and `pull-requests: write`. |
| `reusable-auto-rebase.yml` | Generated short-name alias for `reusable-auto-rebase-prs.yml` with the same inputs and secrets. This is the preferred caller entry point. |
| `reusable-close-superseded-prs.yml` | Long-name reusable workflow for `actions/close-superseded`. Needs `pull-requests: write`. |
| `reusable-close-superseded.yml` | Generated short-name alias for `reusable-close-superseded-prs.yml`. |
| `ci.yml` | On pushes to `main`, pull requests, and manual dispatch: runs `yamllint`, `actionlint`, and the unit tests. |
| `self-test.yml` | Reruns unit tests for pull requests touching `actions/`, `fixtures/`, `tests/`, or this workflow. |
| `validate-changelog-entries.yml` | Validates changelog fragments on pull requests. |
| `release-changelog-pr.yml` | After a push to `main`, opens or updates a release PR that folds changelog fragments into `CHANGELOG.md`. |
| `tag-release.yml` | After the release PR merges, creates the version tag, optionally pins internal refs, publishes the GitHub Release, and moves the floating major tag. |
| `release.yml` | Moves the floating major tag for releases published manually or with a PAT. |

When adding or changing an input:

1. Edit `actions/auto-rebase/action.yml` or `actions/close-superseded/action.yml`, including the mapping to the JavaScript implementation.
2. Mirror auto-rebase inputs in root `action.yml`, both in `inputs` and in the forwarded `with` block.
3. Update `workflows.manifest.yml`, run `python3 scripts/gen-workflows.py`, and commit the regenerated files. Do not hand-edit generated aliases or generated sections; see [docs/naming.md](docs/naming.md).
4. Update the input tables in [README.md](README.md), [docs/auto-rebase.md](docs/auto-rebase.md), and the relevant file in `docs/actions/`.

Make new behavior opt-in and off by default, and keep both long and short workflow names working so existing consumers are unaffected.

## rebase.js

`run()` processes a comma-separated `pr-numbers` list or, when it is empty, all open PRs. `details()` retries unknown mergeability up to six times.

- By default, behind branches are updated with GitHub's `updateBranch` API, which merges the base into the PR. This includes `behind` PRs and `unstable` or `blocked` PRs that are behind their base. Up-to-date PRs are left alone.
- Bulk sweeps skip conflicting PRs unless another option handles them. `list-skipped-conflicts` defaults to `true`: a throwaway local merge names the conflicting files in the log, annotation, and summary without pushing. `report-conflicts` posts one conflict comment per head SHA.
- `rebase-conflicts: true` opts into a real git rebase. Unresolved conflicts abort the rebase. Pushes use an expected-head SHA lease; refuse default branches and results identical to the base. `merge-fallback` can fall back to a merge update.
- `squash: true` is a separate manual mode. It requires `pr-numbers` and skips fork PRs.
- Other opt-ins delegate Renovate/Dependabot rebases to those bots (`delegate-bot-rebase`), resolve specified generated-file, union, or deleted-file conflicts, and report failing checks.
- `finish()` records each PR's result, updates conflict labels, and adds a summary row. One failed PR does not stop processing of later PRs.

Parse git status output with `statusEntries()`, which uses NUL-separated output, so quoted or non-ASCII paths remain correct. During a git rebase, "ours" is the base branch and "theirs" is the PR commit; during a merge these are reversed. Use argument arrays and environment variables instead of interpolating PR input into shell commands, keep git hooks disabled, and do not run untrusted PR scripts.

## supersede.js

`supersede-fork-prs` (default `false`) replays conflicting or non-updatable fork PRs into the base-repository branch `supersede/pr-N`. The resulting PR is a draft by default (`supersede-draft`), starts with `Supersedes #N`, and links the original PR.

- The implementation fetches `refs/pull/<n>/head` from the base repository and uses git plumbing with hooks disabled. It never checks out or runs fork code, never pushes to the fork, and never force-pushes.
- It preserves original commit authors and adds the contributor's GitHub noreply `Co-authored-by` trailer.
- `supersede-union-paths` allows addition-only conflicts in matching files to keep both sides. Other conflicts are reported for a maintainer.
- An HTML comment marker, `<!-- supersede-of:#N head:<sha> -->`, tracks the source head. Keep it intact when changing the PR body. If the contributor rewrites history, the current change is synced as one fast-forward commit.
- After syncing new or rewritten commits, `commentSync()` automatically posts a thank-you message, customizable with `supersede-sync-message`, at most once per contributor head SHA. Do not replace this automated message with manual comments.
- When the superseding PR merges, the close-superseded workflow closes the original PR. GitHub's `Closes #N` only closes issues.

## Tests and local checks

Run all tests, including Bash tests, with the same command as CI:

```bash
bash tests/run-unit.sh
```

Run individual tests or all JavaScript tests:

```bash
node tests/auto-rebase.test.js
node tests/auto-rebase-supersede.test.js
node --test tests/*.test.js
bash tests/gen-workflows.test.sh
```

Additional checks:

```bash
python3 -m pip install pyyaml   # if PyYAML is missing
python3 scripts/gen-workflows.py --check
yamllint .
actionlint -no-color
bash scripts/changelog-check.sh
bash scripts/pin-release-refs.sh --check v1.0.0
```

Add tests under `tests/` for behavior changes; `tests/run-unit.sh` discovers new `*.test.js` and `*.test.sh` files automatically. JavaScript tests use `node:assert/strict` with mocked GitHub APIs, and git tests use temporary repositories or a fake git executable. They do not need real tokens. The Bash tests are not included in `node --test`, so always finish with `bash tests/run-unit.sh`.

## Pinning and tokens

### SHA pinning and RELEASE_PIN_TOKEN

- Pin third-party Actions to a full commit SHA with a `# vX.Y.Z` comment. Renovate (`renovate.json`) updates them.
- On `main`, keep internal reusable-workflow references in the form `LLazyEmail/pr-rebase/actions/<name>@main`. Do not commit release-pinned internal references to `main`.
- When the `RELEASE_PIN_TOKEN` secret exists in this repository, `tag-release.yml` runs `scripts/pin-release-refs.sh vX.Y.Z`. It rewrites internal references in `.github/workflows/` and `actions/*/action.yml` to `@vX.Y.Z` on a separate commit that is never pushed to a branch, then tags that commit.
- `RELEASE_PIN_TOKEN` is a fine-grained PAT or GitHub App token with **Contents: write** and **Workflows: write** on `LLazyEmail/pr-rebase`. Without it, the release tags the `main` commit unchanged and logs a dry run.
- Consumers can use `@v1`, an immutable `@vX.Y.Z` tag, or a full commit SHA. Use a full commit SHA when a consumer's rules require it. See [docs/pinning.md](docs/pinning.md).

### AUTO_REBASE_TOKEN

`AUTO_REBASE_TOKEN` is an optional secret in the **consumer** repository. The reusable auto-rebase workflow uses `secrets.AUTO_REBASE_TOKEN || github.token`; callers typically pass it with `secrets: inherit`. Direct action users pass it through the `github-token` input.

Updates made with this token re-trigger `pull_request` CI; updates made with `GITHUB_TOKEN` do not. It needs Contents, Pull requests, and Issues read/write access, Checks and Commit statuses read access for failing-check reports, and Workflows read/write access when PRs change `.github/workflows/**`. Without it, `report-failing-checks` in the reusable workflow falls back to GitHub's `mergeable_state`. See [AUTO_REBASE_TOKEN permissions](docs/auto-rebase.md#auto_rebase_token-permissions).

Never commit or print tokens. If a secret is missing, document which secret the owner must add.

## Commit and PR conventions

- Use short, descriptive commit subjects with a prefix matching the change, for example `docs: add AGENTS.md` or `fix: ...`. Open one small, single-purpose PR at a time.
- When working for the maintainer, end commits with this trailer. Preserve existing contributor trailers.

```text
Co-authored-by: petroved <arthur.tkachenko.netweight@gmail.com>
```

- Target `main` and open PRs as drafts. Review ownership is defined in [`.github/CODEOWNERS`](.github/CODEOWNERS) (`@atherdon`).
- Check open PRs before starting. Group edits to the same file into one PR and keep unrelated changes in separate files. If a PR depends on another, put `Merge after #X` on the first line of its description.
- When replacing a contributor PR, start the new PR body with `Supersedes #N` and link the original. Do not push to contributor forks or close the original by hand.
- For rebase requests, first use the repository's auto-rebase workflow with targeted `pr-numbers`. Fall back to a manual rebase only if unresolved conflicts remain, and get the owner's approval before force-pushing.
- Add one flat `.changelog/<short-slug>.md` fragment for user-visible changes, starting with `semver: major`, `minor`, or `patch` and an optional `type:`. Do not hand-edit `CHANGELOG.md`. For pure docs or chore PRs, use the `skip-changelog` or `no-changelog` label. See [`.changelog/README.md`](.changelog/README.md).
- Keep documentation in sync with the code. Extend or annotate existing documentation; archive older material rather than deleting it.
- Do not merge or close PRs, push directly to `main`, or create tags or releases by hand unless the owner asks.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
