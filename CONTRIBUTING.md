# Contributing to pr-rebase

Thanks for helping maintain `LLazyEmail/pr-rebase`.

## Guidelines

1. **Small, single-purpose PRs.** One feature or fix per PR.
2. **Pin third-party Actions** to a full commit SHA with a `# vX.Y.Z` comment.
3. **Edit the manifest, run the generator.** When changing inputs on `actions/auto-rebase/action.yml` or `actions/close-superseded/action.yml`, update `workflows.manifest.yml` (and root `action.yml` if auto-rebase inputs changed) and run `python3 scripts/gen-workflows.py`.
4. **Add unit tests** under `tests/` for any behavior change.
5. **Add a `.changelog/` entry** in the same PR (do not hand-edit `CHANGELOG.md`). Use the `skip-changelog` or `no-changelog` label for pure docs/chore PRs.
6. **Do not merge or close PRs** unless the repository owner asks.

## Commit trailer

When working for the maintainer, include:

```text
Co-authored-by: petroved <arthur.tkachenko.netweight@gmail.com>
```

## Local checks

```bash
yamllint .
python3 scripts/gen-workflows.py --check
bash tests/run-unit.sh
```
