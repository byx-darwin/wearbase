# Contributing to wearbase

## Prerequisites

- Rust toolchain: see `rust-toolchain.toml`
- Pre-commit: `pre-commit install`
- Development tools: run `make install-tools`

## Workflow

1. Confirm the repository, base branch, and working tree using the [Git workflow](docs/agents/git-workflow.md).
2. Make your changes, following the code style in [AGENTS.md](AGENTS.md).
3. Follow the [verification checklist](docs/agents/verification.md) for all affected layers.
4. Review the diff and report any failed or skipped checks.
5. Commit using conventional commits (`feat:`, `fix:`, `docs:`, `chore:`, etc.).
6. Target the requested branch or verify the remote default. The [PR checks](.github/workflows/build.yml) cover `dev` and `main`.

## Release Process

Only maintainers can trigger releases. Follow the [release checklist](docs/release.md) for the exact approved commit.
