# Targeted branch updates and conflict rebases

Call `reusable-auto-rebase-prs.yml@v1` after this change is released. Pass
`pr-numbers: '351,371'` to select only those PRs. An empty value retains bulk
processing of open PRs. Inputs are validated before changes are attempted.

The workflow fetches each PR separately, retrying unknown mergeability up to
six times. Behind branches use GitHub's update-branch API (a merge update,
not a git rebase). Other mergeable branches need no changes. Each PR gets a
job-summary result, and one failed PR makes the job fail without skipping
later PRs.

`rebase-conflicts: true` opts in to a real git rebase for conflicting PRs.
Unresolved conflicts are aborted and listed in a PR comment. Pushes use an
explicit expected-head SHA lease; identical-to-base results and default/main
branches are refused. This mode rewrites history: obtain owner approval.
The token needs write access to the head repository; the caller's default
GITHUB_TOKEN usually cannot write forks. Failures are reported, not bypassed.
No untrusted PR scripts are run; git hooks are disabled. Concurrent executions
in a repository are serialized. Failure comments require PR write permission.

```yaml
jobs:
  rebase:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-auto-rebase-prs.yml@v1
    with:
      pr-numbers: '351,371'
      rebase-conflicts: true
    secrets: inherit
```

Keep `contents: write` and `pull-requests: write` in the caller. Do not use
`pull_request_target` with untrusted code execution. Never pass PR input directly
into shell commands. The implementation uses argv arrays and environment values.
A green update request means accepted, not necessarily completed: inspect the
PR's final mergeability and CI after the job.

## Run on every push to main

Callers can run the bulk mode after each merge so nobody has to ask for a
rebase. Copy [`examples/auto-rebase-prs.yml`](../examples/auto-rebase-prs.yml):

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      pr-numbers: {type: string, default: ''}
      rebase-conflicts: {type: boolean, default: false}
jobs:
  rebase:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-auto-rebase-prs.yml@v1
    with:
      pr-numbers: ${{ inputs.pr-numbers || '' }}
      rebase-conflicts: ${{ inputs.rebase-conflicts || false }}
      report-conflicts: true
      comment-on-update: ${{ github.event_name != 'push' }}
    secrets: inherit
```

| Input | Default | Effect |
| --- | --- | --- |
| `report-conflicts` | `false` | When `rebase-conflicts` is off, a conflicting PR gets a trial rebase in a throwaway clone (never pushed) and **one** comment per head SHA listing the conflicting files. The job does not fail for reported conflicts. |
| `comment-on-update` | `true` | Set `false` on push runs to avoid a "branch updated" comment on every merge. |
| `merge-fallback` | `false` | Only with `rebase-conflicts: true`. When the git rebase conflicts (for example the branch already merged `main` and the replayed commit clashes with adjacent lines) but GitHub reports the PR as mergeable, request a normal merge update (update-branch API, no force-push) instead of failing. Needs the DA release that adds it: on an older tag the caller run fails with an invalid-input error, so pass it only after the `@v2` tag includes it. |
| secret `AUTO_REBASE_TOKEN` | unset | Optional fine-grained PAT or GitHub App token. Branch updates made with the default `GITHUB_TOKEN` do **not** re-trigger `pull_request` CI, so required checks can look stale. Add the secret yourself in repo settings; the workflow falls back to `GITHUB_TOKEN`. Scopes: see [Token permissions](#auto_rebase_token-permissions). |

Notes:

- GitHub only reports `mergeable_state: behind` when branch protection
  requires up-to-date branches. Without that rule, a behind PR reads `clean`
  and is left alone (it is still mergeable), which avoids re-running CI on
  every open PR after each merge.
- A PR with failing or pending required checks reads `unstable` or `blocked`
  even when it is also behind. For those two states the action compares the
  branch with its base and requests a branch update when it is behind, since
  the failure may already be fixed on the base. `clean` PRs are still left alone.
- In `rebase-conflicts` mode the action first compares the branch with its
  base. If the branch is not behind (`behind_by: 0`, e.g. `main` was already
  merged in), it logs "Already up to date with main; no rebase needed" and
  succeeds without rebasing. If the comparison API fails it warns and tries the
  rebase as before. This check is always on and applies to every caller.
- With `merge-fallback: true`, a conflicting rebase re-reads the PR; if GitHub
  says it is mergeable the action calls update-branch with the current head SHA
  (a merge commit, history is not rewritten). If GitHub says it is not
  mergeable the PR still fails with the conflicting files listed.
- After a conflict comment, fix the files manually or dispatch the workflow
  with `pr-numbers` and `rebase-conflicts: true` (owner approval required).
- Concurrent runs are serialized per repository; a burst of merges queues at
  most one pending run.

## Contributor (fork) PRs: supersede instead of rebase

A PR from a fork is often impossible to fix in place:

- the default `GITHUB_TOKEN` (and most App tokens) cannot push to a fork, even
  with "Allow edits from maintainers" on, so `rebase-conflicts` fails there;
- when the fork PR conflicts, GitHub's update-branch API refuses it and
  `merge-fallback` is skipped ("GitHub reports the PR as not mergeable").

`supersede-fork-prs: true` (opt-in, off by default) handles those PRs by opening
a new PR in the base repository instead:

1. It fetches the PR commits from the **base** repo's `refs/pull/<N>/head`
   (the fork is never contacted, nothing from the PR is executed, git hooks are off).
2. It creates `supersede/pr-<N>` from the base branch and cherry-picks the
   contributor's non-merge commits with `-x`. The original commit authors are
   kept and the PR author is credited with
   `Co-authored-by: <login> <<id>+<login>@users.noreply.github.com>`.
3. It opens a PR (a draft unless `supersede-draft: false`) titled
   `<original title> (supersedes #N)`, whose body starts with `Supersedes #N`, and comments
   on #N with a link. The close-superseded workflow below closes #N when the new PR merges.
4. On later runs it reuses the open supersede PR. New commits pushed to #N are
   fast-forwarded onto `supersede/pr-<N>`, and a behind supersede PR gets a merge update.
   It never force-pushes. A hidden `<!-- supersede-of:#N head:SHA -->` marker in the body
   records which contributor commit is already included.
5. If the contributor **rewrites** #N (rebase, amend or squash, then force-push), the
   old commits can no longer be fast-forwarded. The action takes the contributor's
   current net change (PR head tree against its merge-base with the base branch),
   applies it to the base branch (same `supersede-union-paths` rules), and records
   the result as **one** `Sync with #N after the contributor rewrote the branch`
   commit on top of `supersede/pr-<N>`. That commit's parents are the old supersede
   head and, if needed, the base branch, so the push is still a fast-forward and the
   PR diff shows exactly the contributor's current change. Files the contributor
   dropped are dropped. The commit keeps the contributor as author plus the
   `Co-authored-by` trailer. The marker is updated. If the rewritten change no longer
   applies cleanly, nothing is pushed and #N gets the "needs a maintainer" comment (see below).
6. Whenever new or rewritten contributor commits are synced (steps 4 and 5), the
   contributor gets **one** thank-you comment on #N per head SHA, and the supersede PR
   gets a short technical note. The thank-you text is the `supersede-sync-message`
   input. Default:

   > Thanks for the update @{author}! Your updated branch ({sha}) was synced into
   > #{supersede}, and you're still credited as co-author. Nothing to do on your side;
   > this PR will be closed when #{supersede} merges.

   Placeholders: `{author}` (PR author login), `{sha}` (short contributor head SHA),
   `{supersede}` (supersede PR number), `{number}` (original PR number). An empty value
   uses the default. When the supersede PR is first created, #N gets the existing
   welcome comment ("Thanks @author! … Nothing to do on your side …"). Runs that push
   nothing post nothing.

Conflicts: by default any cherry-pick conflict stops the flow for that PR. Nothing is
pushed, the original PR gets **one** comment per head SHA with the conflicting files,
and the run logs a warning (`Needs a maintainer (commented on #N): …`). States like this,
which a re-run can't fix (a conflict, a leftover `supersede/pr-N` branch without a
PR, changes already on the base), don't turn the run red, because the PR comment is the
signal. Real errors (API or permission failures, a PR that can't be created) still fail the job. Awesome lists conflict mostly because
two PRs append to the same list, so `supersede-union-paths` (for example
`README.md website/docs/**/*.md`) resolves a conflict by keeping both sides,
**only** when the contributor's change to that file adds lines and deletes none.
Edits to existing lines are never auto-resolved.

When it runs: for fork PRs that are `dirty` (conflicting), or behind with
update-branch refused, in scheduled sweeps as well as targeted dispatches.

The same globs also apply to **same-repo** updates (sweeps, `rebase-conflicts`,
`merge-fallback`). A supersede PR that later conflicts in the same list file
keeps both entries, instead of stopping with "Needs a person".

Requirements: "Allow GitHub Actions to create and approve pull requests" must
be enabled (repository or organization Actions settings), or PR creation fails
with a clear error. PRs opened with the default `GITHUB_TOKEN` do not start
`pull_request` CI. Set `AUTO_REBASE_TOKEN` so checks run, or push an empty
commit to the supersede branch.

```yaml
jobs:
  rebase:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-auto-rebase-prs.yml@v1
    with:
      merge-fallback: true
      supersede-fork-prs: true
      supersede-union-paths: 'README.md website/docs/**/*.md'
    secrets: inherit
```

The new inputs need the DA release that adds them. On an older `@v2` tag,
passing them fails the caller with an invalid-input error.

## Conflict types and deleted files

Every conflict is reported with its type: in the job log and summary, in the trial-rebase
comment (`report-conflicts`), and in the conflict report on the PR.

| Type | Message |
| --- | --- |
| `deleted-on-main` | `main` deleted this file; the PR still edits it |
| `deleted-in-pr` | the PR deletes this file; `main` changed it |
| `content` | both the PR and `main` changed the same lines |
| `both-added` | both added this file with different content |
| `rename-or-add` | added or renamed on one side while the other renamed, moved or deleted it |
| `both-deleted` | renamed or removed in different ways |

Example (awesome-email-marketing #457, November 2026): the PR edited
`.github/workflows/comment-readme-only.yml`, and #456 deleted that workflow on `main`.
The rebase stopped with a modify/delete conflict. GitHub reported the PR as not mergeable,
so `merge-fallback` was skipped and the job went red.

**Conflict report on the PR.** An unresolvable conflict in `rebase-conflicts` mode gets
**one** comment per PR, edited in place on later runs instead of a new comment each run.
It lists each file with its type and what to do. Failures that aren't conflicts keep the
plain `Auto-rebase: Failed: …` comment.

**`resolve-deleted-on-main: true`** (opt-in, off by default):

- During the rebase, a conflict where `main` deleted a file and the PR only modified it
  is resolved by accepting the deletion (`git rm`). This applies only when **every**
  conflict in that step is of this kind and the file matches `resolve-deleted-paths`
  (default `.github/workflows/**`). Otherwise the rebase is aborted exactly as before.
  Commits that become empty are dropped.
- The reverse case (the PR deleted a file, `main` changed it) is never resolved automatically.
- With `merge-fallback: true`, GitHub's "not mergeable" flag no longer skips the fallback
  for same-repo PRs. The action tries a local `git merge` of `main` with the same resolver
  and pushes the merge commit as a fast-forward (no force-push).
- After an update that dropped files, the PR gets a comment listing them.

**`fail-on-conflict: false`** turns unresolvable conflicts from a `rebase-conflicts`
attempt into a warning: the job stays green, and the PR still gets the report. The
default `true` keeps today's red job. If `fail-on-skipped-conflicts` is also on, the
run still goes red: the PR has an open conflict. That combination is how awesome-email-marketing
was set up, and a dispatch with `rebase-conflicts: true` on 4 December 2026 still ended
green for [PR #488](https://github.com/LLazyEmail/awesome-email-marketing/pull/488)
([run](https://github.com/LLazyEmail/awesome-email-marketing/actions/runs/47392330739/job/145248717845))
after both the rebase and the merge-fallback stopped on an addition-only conflict in
`website/docs/tools/deliverability-tools.md`.
**`conflict-label`** (for example `has-conflicts`, the label `reusable-label-conflicts` uses)
is added to PRs with unresolvable conflicts and removed after a successful update or
once the PR no longer conflicts. Since the release after v2.15.3 it's also added to
conflicting PRs that a scheduled sweep **skips** (and the `report-conflicts` path). Before,
those returned early and never got the label.

## Generated files (`generated-paths`)

Case: atherdon/fuck-ecoflow, run 45990681130 (27 November 2026, 13:28 Kyiv time). The
sweep went red (`fail-on-skipped-conflicts: true`) because three PRs (#171, #174, #175)
were `dirty`, and the log only said `Skipped: conflicts need a manual rebase…`. A local
merge of `main` showed why: every PR had committed its own copy of `docs/pages-index.md`,
which the docs-index job rewrites on `main` after every merge, so parallel PRs always
conflict there. #174 and #175 also added redirects at the same spot in `docusaurus.config.js`.

`generated-paths` (opt-in, off by default) names such files:

- A conflict in a matching file is resolved by taking the base branch's version (or
  dropping the file if the base has none). That's safe for generated output: the base
  branch regenerates it after the PR merges.
- In a scheduled sweep, a conflicting **same-repo** PR whose conflicts are **all** in
  `generated-paths` is merge-updated: `main` is merged into the branch locally and the merge
  commit is pushed as a fast-forward (no force-push, existing commits stay reviewable).
  `resolve-deleted-on-main` is not applied in sweeps. Mixed conflicts are never partially
  resolved: the PR is skipped as before, and the skip message names every conflicting file.
- With `rebase-conflicts: true`, each replayed commit takes the base version of generated
  files; with `merge-fallback: true`, the local merge fallback uses the same resolver.
- `regenerate-command` (optional) then runs in the updated checkout, e.g.
  `node ./scripts/generate-docs-index.mjs`. Changed files matching `generated-paths` are
  committed as one extra `chore: regenerate generated files…` commit; anything else the
  command touches is discarded. Dependencies are not installed, so use a dependency-free
  script or include the install in the command. Tokens and `INPUT_*` variables are removed
  from its environment, and it never runs for fork PRs. If it fails, nothing is pushed and
  the job reports `regenerate-command failed`.

Even without `generated-paths`, a sweep now names the conflicting files of each PR it skips
(`list-skipped-conflicts`, default `true`), found with a throwaway local merge that pushes
nothing. For the run above the annotation would read:

```text
#175: Skipped: conflicts need a manual rebase or a dispatch with rebase-conflicts: true
Conflicting files:
- docs/pages-index.md: both the PR and `main` changed the same lines
- docusaurus.config.js: both the PR and `main` changed the same lines
```

```yaml
jobs:
  rebase:
    uses: LLazyEmail/pr-rebase/.github/workflows/reusable-auto-rebase.yml@v1
    with:
      conflict-label: has-conflicts
      fail-on-skipped-conflicts: true
      generated-paths: docs/pages-index.md
      regenerate-command: node ./scripts/generate-docs-index.mjs
    secrets: inherit
```

Branch updates pushed with `GITHUB_TOKEN` don't re-run `pull_request` CI; pass
`AUTO_REBASE_TOKEN` (see below) so the merged branch gets fresh checks.

## AUTO_REBASE_TOKEN permissions

A fine-grained personal access token limited to the one repository (Settings → Developer
settings → Fine-grained tokens), saved as the repository secret `AUTO_REBASE_TOKEN`
(repo Settings → Secrets and variables → Actions → New repository secret). Repository permissions:

| Permission | Access | Used for |
| --- | --- | --- |
| Contents | Read and write | `update-branch`, rebase and merge pushes, `supersede/pr-N` branches |
| Pull requests | Read and write | reading PRs, opening supersede PRs, PR labels and comments |
| Issues | Read and write | labels (`has-conflicts`, `checks-failing`) and comments, which go through the issues API |
| Checks | Read | failing check names for `report-failing-checks` |
| Commit statuses | Read | failing commit statuses for `report-failing-checks` |
| Workflows | Read and write | only if PRs edit `.github/workflows/**`; without it, pushing such a rebased branch is rejected |
| Metadata | Read | added automatically |

Branch updates made with this token re-run `pull_request` CI. Updates made with
`GITHUB_TOKEN` don't. Never commit the token; rotate it before it expires.

## Workflows permission failures (`fail-on-workflows-permission`)

When a PR edits `.github/workflows/**`, GitHub's `update-branch` API returns 403 unless the token has `workflows: write`. This is a common cause of red scheduled sweeps (see awesome-email-marketing PR #570).

- Default `fail-on-workflows-permission: true` keeps the job red so the missing permission is visible.
- Set `fail-on-workflows-permission: false` to treat that specific 403 as a warning. The rest of the sweep can succeed; the PR still needs a properly scoped `AUTO_REBASE_TOKEN` (or a manual update) before its branch will move.

Grant `Workflows: Read and write` on the fine-grained token (see the table above) and store it as `AUTO_REBASE_TOKEN`.
