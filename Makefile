.DEFAULT_GOAL := help

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-22s\033[0m %s\n", $$1, $$2}'

build: ## Compile the project
	@cargo build --workspace

check: ## Fast compile check (no codegen)
	@cargo check --workspace --all-targets --all-features

run: run-server ## Build and start the HTTP server
run-server: ## Build and start the HTTP server
	@cargo run --package wearbase-server

.PHONY: run-server
test: ## Run tests with nextest and run doctests
	@cargo nextest run --workspace --all-features
	@cargo test --workspace --all-features --doc

fmt: ## Check code formatting with nightly rustfmt
	@cargo +nightly fmt -- --check

clippy: ## Lint with pedantic clippy rules
	@cargo clippy --all-targets --all-features -- -D warnings -W clippy::pedantic

lint: fmt clippy ## Run fmt and clippy

audit: ## Run security audit (deps + supply chain)
	@cargo deny check
	@cargo audit
	@cargo vet check 2>/dev/null || echo "cargo-vet not configured; run 'cargo vet init' to set up"

ci: lint test audit ## Run lint, tests, and dependency audit

install-tools: ## Install development toolchain
	@pip install pre-commit 2>/dev/null || echo "Install pre-commit manually"
	@cargo install cargo-deny --locked 2>/dev/null || true
	@cargo install cargo-audit --locked 2>/dev/null || true
	@cargo install cargo-nextest --locked 2>/dev/null || true
	@cargo install cargo-vet --locked 2>/dev/null || true
	@cargo install typos-cli 2>/dev/null || true
	@cargo install cargo-release --locked 2>/dev/null || true
	@which gitleaks >/dev/null 2>&1 || echo "Install gitleaks: https://github.com/gitleaks/gitleaks#installing"
	@pre-commit install
	@echo "Run 'pre-commit run --all-files' to verify."

install: build ## Install the server binary locally
	@cargo install --path apps/server
watch: ## Watch for changes and check (requires cargo-watch)
	@cargo watch -x check

test-watch: ## Watch for changes and run tests (TDD mode)
	@cargo watch -x "nextest run --all-features"

bench: ## Run benchmarks
	@cargo bench --workspace

coverage: ## Generate test coverage report
	@cargo llvm-cov --html --open

docs: ## Generate and open API documentation
	@cargo doc --no-deps --open

release-dry-run: ## Preview release without executing
	@cargo release --dry-run

update-submodule: ## Update git submodules recursively
	@git submodule update --init --recursive --remote

check-agent-sync: ## Verify shared agent instructions and the Claude import
	@test -s AGENTS.md || { \
		echo "AGENTS.md must contain the shared project instructions." >&2; \
		exit 1; \
	}
	@test -f CLAUDE.md && grep -Fxq '@AGENTS.md' CLAUDE.md || { \
		echo "CLAUDE.md must import the shared guide with @AGENTS.md." >&2; \
		exit 1; \
	}

release: ## Tag and publish a release
	@cargo release tag --execute
	@git cliff -o CHANGELOG.md
	@git commit -a -n -m "chore: update CHANGELOG.md" || true
	@git push origin main
	@cargo release push --execute

.PHONY: help build check run test test-watch fmt clippy lint audit ci install-tools install \
        watch bench coverage docs release-dry-run \
        update-submodule check-agent-sync release
