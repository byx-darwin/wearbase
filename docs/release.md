# Release Process

Each WearBase release includes Linux server archives and a matching admin Web archive. The [deployment guide](./deployment.md) describes how to run the pair behind one HTTPS origin.

## Prerequisites

- Permission to push release tags to the project repository.
- `git-cliff` for checking release notes locally.

## Release Checklist

1. **Confirm the approved release commit.** Verify that its tree contains the server and Web changes and that the commit has passed the PR checks.

2. **Verify the candidate.** Follow the [verification checklist](agents/verification.md) for Rust, Web, protocol compatibility, isolated data upgrades and supply-chain checks. Record any missing evidence. Check the release notes with `git cliff --unreleased --preview`.

3. **Confirm the exact target.** Review version and changelog changes before tagging. Confirm the approved commit SHA, a new `v*` tag, and permission to push that tag. Stop on an existing tag or a mismatch. Keep unrelated local changes out of the release.

4. **Publish only the approved tag.** Create the tag at the approved SHA, verify its peeled commit, and push only that tag. Verify the remote tag and the [release workflow](../.github/workflows/build.yml) for the same commit. No branch push or automatic commit is required.

5. **Verify artifacts.** Confirm the release contains `wearbase-server-<version>-<target>.tar.gz`, `wearbase-web-<version>.tar.gz`, and `checksums.sha256`. Check both archives. The Web archive contains `dist/`, the Nginx routing fragment and the deployment guide. Test the matching archives only in the authorized environment.

## Conventional Commits

This project uses [Conventional Commits](https://www.conventionalcommits.org/) for machine-readable changelogs.

| Type       | Usage                                      | Semver Bump |
|------------|--------------------------------------------|-------------|
| `feat:`    | New feature                                | MINOR       |
| `fix:`     | Bug fix                                    | PATCH       |
| `docs:`    | Documentation only                         | none        |
| `style:`   | Formatting, no code change                 | none        |
| `refactor:`| Code change, no feature/fix                | PATCH       |
| `perf:`    | Performance improvement                    | PATCH       |
| `test:`    | Adding or fixing tests                     | none        |
| `chore:`   | CI, deps, tooling                          | none        |
| `revert:`  | Revert a previous commit                   | PATCH       |

Breaking changes: add `!` after the type/scope or add `BREAKING CHANGE:` in the footer. This triggers a MAJOR bump.

Examples:

```
feat: add support for JSON output
fix(config): handle missing config directory gracefully
docs: add CLI patterns guide
chore(deps): bump clap to 4.5
feat!: drop support for legacy TOML format
```
