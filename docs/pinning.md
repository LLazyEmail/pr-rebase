# Pinning and supply chain

## Third-party Actions

Every `uses:` of a third-party Action must be pinned to a full commit SHA with a `# vX.Y.Z` comment.

```yaml
uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

Renovate (`renovate.json`) keeps these current. Never leave them on a floating tag or branch.

## Pinning this repository

- Production consumers: pin `LLazyEmail/pr-rebase@v1` (floating major), an immutable release tag `@vX.Y.Z`, or a full commit SHA.
- Prefer full commit SHA + Renovate for the strongest supply-chain guarantee.

## Per-release pinning of this repo's own refs

On `main`, reusable workflows call composite actions as
`LLazyEmail/pr-rebase/actions/<name>@main`, so `main` stays testable and CI exercises the code on the branch.

When a release is cut, `tag-release.yml`:

1. Takes the merged release commit on `main`.
2. When the `RELEASE_PIN_TOKEN` secret is configured (a fine-grained PAT or GitHub App token with **Contents: write** and **Workflows: write** on `LLazyEmail/pr-rebase`), runs `scripts/pin-release-refs.sh vX.Y.Z`, rewriting every `LLazyEmail/pr-rebase/...@main` in `.github/workflows/` and `actions/*/action.yml` to `@vX.Y.Z` on a detached tag commit (never pushed to `main`).
3. Tags `vX.Y.Z`, publishes the GitHub Release, and moves the floating `v1` major tag to that commit.

Without `RELEASE_PIN_TOKEN`, `tag-release.yml` still tags `main`, publishes the GitHub Release, moves `v1`, and logs a dry-run warning.
