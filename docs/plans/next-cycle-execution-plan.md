# Next-cycle execution plan

Status: proposed for Arthur's approval. Snapshot taken on 2026-12-29 from `main` at `d21107a`.
This is a planning document only; it changes no workflow or action behavior.

## 1. Current state snapshot

- **Default branch:** `main`. The repository is public. It was extracted from `LLazyEmail/documentation-actions` ([#1](https://github.com/LLazyEmail/pr-rebase/pull/1)).
- **Releases and tags:** `v1.0.0` is the latest GitHub Release (published 2026-12-27). The tags `v1.0.0`, `v1`, and `v.1.0.0` all point to `d21107a`, the current `main`. The extra `v.1.0.0` release was published manually by @atherdon one minute after `v1.0.0`; [#5](https://github.com/LLazyEmail/pr-rebase/issues/5) lists cleaning it up as optional.
- **Release pinning gap:** both long-name reusable workflows at `v1.0.0` call their composite actions at `@main` (`actions/auto-rebase@main` and `actions/close-superseded@main`). `RELEASE_PIN_TOKEN` is not configured, so pinning `@v1`, `@v1.0.0`, or even the commit SHA still runs the action code from `main`. Tracked in [#5](https://github.com/LLazyEmail/pr-rebase/issues/5).
- **Open PRs:** none at the time of this snapshot.
- **Open issues:**
  - [#5](https://github.com/LLazyEmail/pr-rebase/issues/5): configure `RELEASE_PIN_TOKEN` so release tags pin internal action refs.
  - [#3](https://github.com/LLazyEmail/pr-rebase/issues/3): Renovate Dependency Dashboard; an update of `actions/setup-node` from v7.1.0 to v7.2.0 is awaiting its schedule.
- **Repository layout:** no `package.json` and no `AGENTS.md`. Contribution rules are in [`CONTRIBUTING.md`](../../CONTRIBUTING.md) and [`skills/pr-hygiene/SKILL.md`](../../skills/pr-hygiene/SKILL.md). [`.github/CODEOWNERS`](../../.github/CODEOWNERS) assigns all paths to @atherdon.

### Reusable workflows and composite actions

| Entry point | Current role |
| --- | --- |
| `.github/workflows/reusable-auto-rebase-prs.yml` | Long-name reusable workflow; calls `actions/auto-rebase@main` with `AUTO_REBASE_TOKEN`, falling back to `github.token`. Requests `contents: write` and `pull-requests: write`. |
| `.github/workflows/reusable-auto-rebase.yml` | Generated short-name alias; adds one level to check names. |
| `.github/workflows/reusable-close-superseded-prs.yml` and `reusable-close-superseded.yml` | Long name and generated alias for closing original PRs when a `Supersedes #N` PR merges. |
| `actions/auto-rebase` | Core composite action: `rebase.js` updates branches and reports conflicts; `supersede.js` implements the fork-PR supersede flow. |
| `action.yml` (root) | Composite wrapper around the local `./actions/auto-rebase`. |
| `actions/close-superseded` | Comments on and closes open PRs named by `Supersedes #N`. |

`scripts/gen-workflows.py` generates the aliases and input wiring from `workflows.manifest.yml` and the action definitions.

Default updates use GitHub's update-branch API (a merge, no force-push). The action updates `behind` PRs and `unstable` or `blocked` PRs that are behind their base; `clean` PRs are left alone. `rebase-conflicts`, `squash`, `merge-fallback`, `supersede-fork-prs`, `delegate-bot-rebase`, and `resolve-deleted-on-main` default to false. Fork superseding and configurable thank-you comments already exist: `supersede.js` posts one `supersede-sync-message` per contributor head SHA, and `close.js` posts a closing thank-you when the superseding PR merges.

### CI, tests, and releases

| Workflow | What it does |
| --- | --- |
| `ci.yml` | On every PR and push to `main`: yamllint 1.38.0, actionlint 1.7.12, and `bash tests/run-unit.sh` on Node 26. |
| `self-test.yml` | Runs the same unit tests for PRs touching `actions/**`, `fixtures/**`, `tests/**`, or the workflow itself. |
| `validate-changelog-entries.yml` | Requires a `.changelog/` entry on PRs unless labeled `no-changelog`, `skip-changelog`, or `dependencies`; skips `release/` and `rel/` branches. |
| `release-changelog-pr.yml` | On push to `main`, opens or refreshes a release PR from pending changelog entries. |
| `tag-release.yml` | Creates the version tag and GitHub Release after a new changelog version lands, optionally pins internal refs, and moves `v1`. |
| `release.yml` | Moves the major tag for manually or PAT-published releases. |

`tests/run-unit.sh` runs 11 `tests/*.test.js` files and 7 `tests/*.test.sh` files. `tests/gen-workflows.test.sh` runs `python3 scripts/gen-workflows.py --check`, so generated-workflow drift fails CI even though `ci.yml` has no separate step for it. `tests/root-action.test.sh` checks the root action against `actions/auto-rebase`, and `tests/short-name-aliases.test.sh` checks aliases.

Release automation already exists; this cycle should complete it rather than replace it. `CHANGELOG.md` contains only 1.0.0, and `.changelog/` contains only its README. Two practical gaps:

- The documented `skip-changelog` and `no-changelog` labels (and Renovate's `dependencies` label) do not currently exist among this repository's labels.
- `release-changelog-pr.yml` does not pass a custom token to `dottics/actions-changelog`. It uses the default token, so generated release PRs may not start their own PR checks.

### Documentation drift

- The [`README.md`](../../README.md) input table lists `list-skipped-conflicts` as default `false`; `action.yml`, `actions/auto-rebase/action.yml`, the reusable workflows, and `docs/auto-rebase.md` say `true`.
- `docs/auto-rebase.md` still contains notes inherited from `documentation-actions`, such as "Needs the DA release that adds it" and references to `@v2`.
- Both files in `examples/` call the long workflow names, while `docs/naming.md` prefers the short names.
- `SECURITY.md` describes release tags as pinning a version, which is not yet true for reusable-workflow callers because of #5.

## 2. Rollout and caller matrix

Scope: default branches of all non-archived `LLazyEmail` repositories with a default branch (72 repositories, excluding the empty `tasks` repository), plus `atherdon/assemblya` and `atherdon/fuck-ecoflow`. Nine `LLazyEmail` repositories call `pr-rebase`. No open PR in the scanned repositories currently adds or edits an auto-rebase or close-superseded caller workflow.

### Existing callers

All callers below use `.github/workflows/auto-rebase-prs.yml`.

| Repository | Called entry point | Triggers | Notable options |
| --- | --- | --- | --- |
| `LLazyEmail/_trying_simple_tags` | `reusable-auto-rebase.yml@v1` | push to `main`, 6-hourly, manual | `report-conflicts`, `delegate-bot-rebase` |
| `LLazyEmail/markdown-regex` | `reusable-auto-rebase.yml@v1` | push to `main`, 6-hourly, manual | `report-conflicts`, `delegate-bot-rebase` |
| `LLazyEmail/template-runtime-display` | `reusable-auto-rebase.yml@d21107a…` (`# v1.0.0`) | push to `main`, 6-hourly, manual | `report-conflicts`, `delegate-bot-rebase`; needs its pin updated to pick up a new release |
| `LLazyEmail/awesome-email-marketing` | `reusable-auto-rebase.yml@v1` | 6-hourly, manual | Only caller with `supersede-fork-prs: true`; also has `close-superseded-prs.yml` calling `reusable-close-superseded.yml@v1` |
| `LLazyEmail/awesome-newsletters` | `reusable-auto-rebase.yml@v1` | 6-hourly, manual | Default inputs |
| `LLazyEmail/assemblya`, `LLazyEmail/fuck-ecoflow` | `reusable-auto-rebase-prs.yml@v1` (long name) | 6-hourly, manual | Default inputs |
| One private `LLazyEmail` repository | `reusable-auto-rebase.yml@v1` | 6-hourly, manual | Default inputs |
| `LLazyEmail/content-marketing` | Composite `actions/auto-rebase@v1` | 6-hourly, manual | Explicitly passes `secrets.GITHUB_TOKEN`; grants `checks: read` and `statuses: read` |
| `atherdon/assemblya`, `atherdon/fuck-ecoflow` | `LLazyEmail/documentation-actions/.github/workflows/reusable-auto-rebase.yml@v2` | 6-hourly, manual | Only remaining callers of the legacy `documentation-actions` rebase workflow found in this scan |

`LLazyEmail/documentation-actions` still hosts its original reusable rebase workflows. Its own `auto-rebase-prs.yml` is an inline `actions/github-script` workflow that attempts `updateBranch` for `behind`, `dirty`, and `unknown` PRs. `LLazyEmail/pr-rebase` has no auto-rebase caller for itself.

### Repositories without auto-rebase

| Repository | Default branch | Open PRs at snapshot |
| --- | --- | --- |
| `LLazyEmail/nomoretogo_email_template` | `main` | 26 |
| `LLazyEmail/generator-markdown-to-html` | `master` | 10 |
| `LLazyEmail/email-template-editor-reactjs` | `master` | 7 |
| `LLazyEmail/_playing_with_lit` | `main` | 7 |
| `LLazyEmail/documentation` | `main` | 6 |
| `LLazyEmail/email-template-editor-nodejs` | `main` | 6 |
| `LLazyEmail/free-email-templates-to-try` | `main` | 6 |
| `LLazyEmail/hn_email_template` | `main` | 5 |
| `LLazyEmail/markup-generator` | `main` | 2 |
| `LLazyEmail/render-template` | `main` | 2 |
| `LLazyEmail/generate-template` | `main` | 1 |

The remaining active `LLazyEmail` repositories also have no auto-rebase caller; leave those for a later wave unless they become active.

### Recent failed caller runs

- `awesome-newsletters`, [run 52323925364](https://github.com/LLazyEmail/awesome-newsletters/actions/runs/52323925364): fork PRs LLazyEmail/awesome-newsletters#145, LLazyEmail/awesome-newsletters#146, and LLazyEmail/awesome-newsletters#152 failed to update because the token cannot update `.github/workflows/auto-rebase-prs.yml` without `workflows` permission. The message appended to these errors suggests enabling maintainer edits on the fork.
- `awesome-email-marketing`, [run 52395370498](https://github.com/LLazyEmail/awesome-email-marketing/actions/runs/52395370498): already-superseded fork PRs (LLazyEmail/awesome-email-marketing#569, LLazyEmail/awesome-email-marketing#570, LLazyEmail/awesome-email-marketing#573, LLazyEmail/awesome-email-marketing#577) were retried with update-branch and hit the same workflow-permission error before falling through to the existing supersede PR. LLazyEmail/awesome-email-marketing#597 still needs a person to resolve conflicts.
- `markdown-regex`, [run 52390351048](https://github.com/LLazyEmail/markdown-regex/actions/runs/52390351048): LLazyEmail/markdown-regex#492 failed because the expected head SHA no longer matched the current head.
- `_trying_simple_tags`, [run 52328711519](https://github.com/LLazyEmail/_trying_simple_tags/actions/runs/52328711519): failed on reported conflicts in LLazyEmail/_trying_simple_tags#136, LLazyEmail/_trying_simple_tags#139, LLazyEmail/_trying_simple_tags#147, and LLazyEmail/_trying_simple_tags#158 because `fail-on-skipped-conflicts: true`. That is the configured behavior.

### `AUTO_REBASE_TOKEN` versus `GITHUB_TOKEN`

| | `AUTO_REBASE_TOKEN` | `GITHUB_TOKEN` |
| --- | --- | --- |
| Setup | Fine-grained PAT or GitHub App token that Arthur must create, store, and rotate. | Built in; no setup or rotation. |
| CI after an update | Branch updates and newly opened supersede PRs trigger `pull_request` CI. | Updates and supersede PRs do **not** trigger `pull_request` CI, so required checks can remain stale. |
| Failing-check details | With Checks and Commit statuses read access, `report-failing-checks` names failing checks. | The reusable workflow cannot request those permissions and falls back to `mergeable_state`. A direct composite-action caller can grant them, as `content-marketing` does. |
| Workflow-file changes | Can update branches that change `.github/workflows/**` only if granted Workflows write. | Cannot update workflow files; see the `awesome-newsletters` failures above. |

The reusable workflow selects `secrets.AUTO_REBASE_TOKEN || github.token`, and `secrets: inherit` only forwards a secret if it exists. At the time of this snapshot, none of the existing callers listed above had a repository-level `AUTO_REBASE_TOKEN`, and `LLazyEmail` had no organization-level Actions secrets. `content-marketing` passes `GITHUB_TOKEN` explicitly. Therefore all current callers fall back to, or explicitly use, `GITHUB_TOKEN`.

Recommendation: use a GitHub App installation token, or repository-scoped fine-grained tokens, for active callers, with the permissions in [`docs/auto-rebase.md`](../auto-rebase.md#auto_rebase_token-permissions). Keep `GITHUB_TOKEN` as the default fallback. `RELEASE_PIN_TOKEN` is a separate secret used only by this repository's release workflow.

## 3. Next-cycle execution milestones

Open every PR as a draft, following `skills/pr-hygiene/SKILL.md` and `CONTRIBUTING.md`. Each implementation PR adds its own uniquely named `.changelog/` entry; docs-only PRs use `skip-changelog`. Where two PRs must touch the same file, the later one waits for the earlier one and starts its description with `Merge after #X`. Recheck open PRs before starting each item.

### M1 — Complete release and changelog automation

1. **Arthur (settings, no PR):** create `RELEASE_PIN_TOKEN` for this repository with Contents and Workflows write, as described in #5. Also create the missing `skip-changelog`, `no-changelog`, and `dependencies` labels.
2. **PR 1 — CI and changelog gate:** update `.github/workflows/validate-changelog-entries.yml` so PRs that change only `docs/**` or `README.md` pass without a changelog entry, while code changes still require one. Update `.changelog/README.md` and add a test. Add an explicit `python3 scripts/gen-workflows.py --check` step to `.github/workflows/ci.yml`.
3. **PR 2 — Release PR checks:** update `.github/workflows/release-changelog-pr.yml` to optionally use a separate release token for opening release PRs, falling back to the current default token. Document the choice in `docs/pinning.md`. Keep the default unchanged.
4. **Release:** after PR 1 and PR 2 merge, Arthur merges the generated release PR. Verify that the new tag's reusable workflows reference the new version, that `v1` moved, and then close #5. Leave the extra `v.1.0.0` release in place unless Arthur decides otherwise.

### M2 — Opt-in behavior guarantees

5. **PR 3 — Defaults contract test:** add `tests/opt-in-defaults.test.js`, which records the current defaults and checks that the root action, `actions/auto-rebase`, and both auto-rebase reusable workflows agree. It should fail when a new input is added without an explicit default, or when an existing default changes. Also verify that a default run leaves `clean` PRs untouched and does not force-push, squash, or supersede.

### M3 — Fork-PR supersede and thank-you automation

The core flow already exists, so this cycle hardens and extends it.

6. **PR 4 — Supersede and update-failure handling:** combine the related changes to `actions/auto-rebase/rebase.js` into one PR, with separate opt-in inputs, each off by default:
   - For a fork PR that already has an open supersede PR, sync the existing supersede PR directly instead of first retrying update-branch on the original.
   - Report workflow-permission failures with a message naming the missing `workflows` permission, instead of the generic fork-edits message.
   - Treat an expected-head mismatch as a warning that the next run will retry.

   Preserve the existing thank-you behavior: one configurable `supersede-sync-message` per synced contributor head SHA, and no comment when nothing was synced. Update `action.yml`, `actions/auto-rebase/action.yml`, `workflows.manifest.yml`, regenerate workflows, and add tests. Merge after PR 3 so the new defaults can be added to its contract test.
7. **PR 5 — `awesome-newsletters` supersede rollout:** in that repository, add `close-superseded-prs.yml` and enable `supersede-fork-prs: true` with `supersede-draft: true`. Before enabling, confirm that Actions may create pull requests there. Verify on the three fork PRs above that supersede PRs start with `Supersedes #N`, and that a later contributor update produces exactly one automated thank-you.

### M4 — Test coverage

8. **PR 6 — Manual squash tests:** add `tests/auto-rebase-squash.test.js`. No current test mentions `squash`. Cover refusal without `pr-numbers`, skipping fork PRs, and a successful squash that pushes with an expected-head lease.
9. **PR 7 — Close-superseded retry tests:** add `tests/close-superseded-retry.test.js` covering the case where the closing comment succeeds but closing the PR fails, and record whether a retry duplicates the comment. If it does, fix it in this same PR in `actions/close-superseded/close.js`.

### M5 — Documentation and agent guide

10. **PR 8 — Documentation consistency:** correct the `list-skipped-conflicts` default in `README.md`, link this plan from the README, annotate (without deleting) the legacy `documentation-actions` notes in `docs/auto-rebase.md`, switch both `examples/` callers to the short workflow names, and add `AGENTS.md` pointing to `CONTRIBUTING.md` and `skills/pr-hygiene/SKILL.md`. Update `SECURITY.md` only after the pinned release is verified. PR 4 should document its new inputs; merge this PR after PR 4.

### M6 — Rollout waves

Start after the pinned release. One PR per repository: add `.github/workflows/auto-rebase-prs.yml` based on `examples/auto-rebase-prs.yml`, using the short name and that repository's default branch, and add a short README note. Use `report-conflicts: true`, `delegate-bot-rebase: true`, and `comment-on-update` disabled for push runs. Keep conflict rebasing and fork superseding off. Dispatch each new workflow once and confirm that an updated PR starts CI when `AUTO_REBASE_TOKEN` is configured.

11. **Wave 1 — largest queues:** `nomoretogo_email_template` as the pilot; after one successful run, `generator-markdown-to-html` (`master`) and `email-template-editor-reactjs` (`master`).
12. **Wave 2 — other active repositories:** `_playing_with_lit`, `documentation`, `email-template-editor-nodejs`, `free-email-templates-to-try`, `hn_email_template`, `markup-generator`, `render-template`, `generate-template`, and `pr-rebase` itself.
13. **Wave 3 — legacy migration:** replace the inline workflow in `LLazyEmail/documentation-actions` with a `pr-rebase` caller. Migrate `atherdon/assemblya` and `atherdon/fuck-ecoflow` from `documentation-actions@v2` only if Arthur approves. Keep the legacy workflows in `documentation-actions`; mark them as legacy rather than deleting them.
14. **Existing pinned caller:** after the pinned release, open one PR in `template-runtime-display` to move its SHA pin to the new release commit.

**Done when:** the new release is pinned, all new defaults are covered by the contract test, each wave-1 and wave-2 repository has completed a manual run, and no existing caller's default behavior has changed.

## 4. Open decisions for Arthur

1. **Release pinning:** will you configure `RELEASE_PIN_TOKEN` before the next release? (Recommended: yes.)
2. **Caller tokens:** should active callers get a GitHub App or fine-grained `AUTO_REBASE_TOKEN`, including Workflows write, so updated PRs re-run CI? (Recommended: yes.)
3. **Fork superseding:** should `awesome-newsletters` enable draft fork-PR superseding with the close-superseded workflow, keeping the current thank-you wording? (Recommended: yes.)
4. **Rollout:** approve waves 1 and 2 with the conservative settings above, starting with `nomoretogo_email_template`? (Recommended: yes.)
5. **Legacy forks:** should `atherdon/assemblya` and `atherdon/fuck-ecoflow` migrate to `pr-rebase` in wave 3? (Recommended: yes, after the pinned release.)

Reply with five answers, for example "1 yes, 2 yes, 3 yes, 4 yes, 5 no".
