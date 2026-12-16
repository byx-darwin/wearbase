# TDD (Test-Driven Development)

Use this cycle for WearBase features and bug fixes.

```
RED → GREEN → REFACTOR
```

## The Cycle

1. **RED** — Write a failing test that describes the behavior you want
2. **GREEN** — Write the minimal code to make the test pass
3. **REFACTOR** — Clean up the code while keeping tests green

## Existing work

Preserve existing implementations and user changes. When code already exists, demonstrate the failure on an isolated matching baseline or through an independent reproduction. Never discard working files to recreate a test sequence. If red evidence is unavailable, document the gap and the checks that actually ran. Derive the test boundary from the approved contract and existing tests.

## Tooling

| Command | Purpose |
|---|---|
| `make test` | Run Rust tests and doctests once |
| `make test-watch` | Watch for file changes and re-run tests automatically |
| `make coverage` | Generate test coverage report |

## Test Patterns

### Unit tests (`#[test]`)

```rust
#[test]
fn test_should_reject_empty_input() {
    let result = parse("");
    assert!(result.is_err());
}
```

### Parameterized tests (`rstest`)

```rust
use rstest::rstest;

#[rstest]
#[case("valid", true)]
#[case("", false)]
fn test_should_validate(#[case] input: &str, #[case] expected: bool) {
    assert_eq!(validate(input), expected);
}
```

### Property-based tests (`proptest`)

```rust
use proptest::prelude::*;

proptest! {
    #[test]
    fn test_should_always_reject_absolute_paths(
        rest in "[a-zA-Z0-9/._-]{0,32}"
    ) {
        let path = format!("/{rest}");
        assert!(SafePath::new(&path).is_err());
    }
}
```

## CI Integration

The [build workflow](../.github/workflows/build.yml) defines which branches, tags, and pull requests trigger tests. Check the run for the exact commit under review.

## TDD Workflow

```bash
# Terminal 1: start test watcher
make test-watch

# Terminal 2: write code
# 1. Write a failing test
# 2. Watch it fail in terminal 1
# 3. Write the implementation
# 4. Watch it pass
# 5. Refactor
```

## For AI Agents

Start with [AGENTS.md](../AGENTS.md). Choose a failing test at the affected layer, rerun it after the fix, then use the [verification checklist](./agents/verification.md) for the full scope of the change.
