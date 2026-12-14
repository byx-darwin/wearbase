# Security Policy

## Supported Versions

Only the latest release is actively supported with security patches.

## Reporting a Vulnerability

**Keep suspected vulnerabilities and exposed credentials private.** Exclude sensitive details from public issues, PRs, comments, logs and screenshots.

1. Prepare a redacted report for the maintainers. Agents must obtain explicit authorization before sending it by private email. If no verified private contact is available, ask the user for the destination.
2. Allow up to 7 days for an initial response.
3. We will coordinate disclosure after a fix is released.

## Security Expectations

Follow the shared [WearBase guidelines](AGENTS.md) and the [Rust security rules](docs/agents/rust.md).

- Never committing `.env` files or secrets.
- Running `cargo audit` and `cargo deny check` on dependency changes.
- Applying the principle of least privilege in CI permissions.
- Validating all external input at trust boundaries.
