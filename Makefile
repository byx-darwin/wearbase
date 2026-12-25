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
	@cargo nextest run --locked --workspace --all-features
	@cargo test --locked --workspace --all-features --doc

fmt: ## Check code formatting with nightly rustfmt
	@cargo +nightly fmt -- --check

clippy: ## Lint with pedantic clippy rules
	@cargo clippy --all-targets --all-features -- -D warnings -W clippy::pedantic

lint: fmt clippy ## Run fmt and clippy

audit: ## Run security audit (deps + supply chain)
	@cargo deny check
	@cargo audit
	@python3 -B scripts/check_cargo_vet.py

ci: check-agent-sync test-guards lint test audit ## Run lint, tests, and dependency audit

install-tools: ## Install development toolchain
	@pip install pre-commit 2>/dev/null || echo "Install pre-commit manually"
	@cargo install cargo-deny --locked 2>/dev/null || true
	@cargo install cargo-audit --locked 2>/dev/null || true
	@cargo install cargo-nextest --locked 2>/dev/null || true
	@cargo install cargo-vet --locked 2>/dev/null || true
	@cargo install typos-cli 2>/dev/null || true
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

update-submodule: ## Update git submodules recursively
	@git submodule update --init --recursive --remote

check-agent-sync: ## Verify agent guides, module boundaries and documentation indexes
	@python3 scripts/check_agent_sync.py
	@python3 -B scripts/check_module_boundaries.py

test-agent-stream: ## Replay the Agent WebSocket against a fresh loopback server
	@python3 -B apps/server/tests/agent_socket.py

test-monitor: ## Exercise the monitor and mock notification receiver
	@python3 -B -m unittest discover -s apps/monitor -p 'test_*.py'

test-dsh-agent: ## Exercise the DSH plugin with the offline host fixture
	@npm --prefix apps/dsh-agent test

test-web-live: ## Exercise desktop and mobile writes against isolated Rust processes
	@python3 -B apps/server/tests/web_live.py

test-agent-live: ## Requires an explicit candidate, disposable local PG/Redis and Docker
	@python3 -B apps/server/tests/agent_ops.py
	@python3 -B apps/server/tests/monitor_live.py
	@python3 -B apps/server/tests/dsh_live.py

test-traceway-signals: ## Replay JSON/PB spans and logs against a loopback OTLP receiver
	@python3 -B apps/server/tests/traceway_signals.py

test-traceway-signals-live: ## Read back spans and logs from disposable local Traceway
	@python3 -B apps/server/tests/traceway_signals_live.py

test-traceway-datastores: ## Check SQL and Redis spans with isolated local stores
	@python3 -B apps/server/tests/traceway_datastores.py

test-traceway-datastores-live: ## Read back a database trace from disposable Traceway
	@python3 -B apps/server/tests/traceway_datastores.py -v DatastoreReadback

.PHONY: test-traceway-datastores test-traceway-datastores-live

test-observability-live: ## Verify native JSON/PB, trace correlation and alerts using isolated PG, Redis and Traceway
	@python3 -B apps/server/tests/observability_alerts.py
	@python3 -B apps/server/tests/observability_live.py

.PHONY: test-observability-live

test-traceway-live: ## Exercise real OTLP, Postgres and Redis via disposable local Traceway
	@python3 -B apps/server/tests/traceway_live.py

.PHONY: test-agent-stream test-agent-live test-monitor test-dsh-agent test-traceway-live test-traceway-signals test-traceway-signals-live test-web-live

test-guards: ## Test agent instructions and process isolation without external services
	@python3 -B scripts/test_agent_checks.py
	@python3 -B scripts/test_module_boundaries.py
	@python3 -B scripts/test_quality_gates.py
	@python3 -B apps/server/tests/test_replay_safety.py

.PHONY: help build check run test test-watch fmt clippy lint audit ci install-tools install \
        watch bench coverage docs test-guards \
        update-submodule check-agent-sync
