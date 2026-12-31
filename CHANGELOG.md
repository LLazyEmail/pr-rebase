# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.3] - 2026-12-31

### Fixed

- Clearer error messages when pulls.updateBranch fails due to missing Workflows: write permission or empty API error responses.

## [1.0.2] - 2026-12-29

### Added

- Added unit tests for workflow and composite-action schemas, permissions, pinned references, and release pinning behavior.

## [1.0.1] - 2026-12-29

### Fixed

- Added unit tests for manual squash selection, fork skipping, and Git push safety.
- Added unit tests for keep-both-sides rebase conflicts, skipped-conflict listings, and sweep decisions.

## [1.0.0] - 2026-12-27

### Added

- Extract `auto-rebase` and `close-superseded` from `LLazyEmail/documentation-actions` into the standalone `LLazyEmail/pr-rebase` repository, including a GitHub Marketplace-ready root `action.yml`, reusable workflows (`reusable-auto-rebase.yml`, `reusable-auto-rebase-prs.yml`, `reusable-close-superseded.yml`, `reusable-close-superseded-prs.yml`), full unit test suite, CI, and changelog/release automation.

## [Unreleased]

[1.0.3]: https://github.com/LLazyEmail/pr-rebase/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/LLazyEmail/pr-rebase/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/LLazyEmail/pr-rebase/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/LLazyEmail/pr-rebase/releases/tag/v1.0.0
