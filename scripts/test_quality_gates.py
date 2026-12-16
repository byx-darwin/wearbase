"""Exercise the audit recipe without a registry, network or real credentials."""

from pathlib import Path
import subprocess
import tempfile
import unittest


MAKEFILE = Path(__file__).resolve().parents[1] / "Makefile"


class VetGate(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "scripts").symlink_to(MAKEFILE.parent / "scripts")
        (self.root / "workspace.json").write_text('{"metadata":null}')
        cargo = self.root / "cargo"
        cargo.write_text("""#!/bin/sh
case "$*" in
  "deny check"|audit) exit 0 ;;
  "metadata --locked --no-deps --format-version 1") cat workspace.json ;;
  "vet --locked") echo "vet executed" >&2; exit "$VET_STATUS" ;;
  *) exit 99 ;;
esac
""")
        cargo.chmod(0o755)

    def audit(self, status=0):
        return subprocess.run(
            ["make", "-f", str(MAKEFILE), "audit"], cwd=self.root,
            env={"PATH": f"{self.root}:/usr/bin:/bin", "VET_STATUS": str(status)},
            capture_output=True, text=True,
        )

    def test_unconfigured_is_explicitly_skipped(self):
        result = self.audit()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("SKIP cargo vet", result.stdout)

    def test_missing_tool_fails_even_with_incomplete_config(self):
        (self.root / "supply-chain").mkdir()
        result = self.audit()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cargo-vet", result.stderr)

    def test_vet_failure_is_visible_and_fatal(self):
        (self.root / "supply-chain").mkdir()
        (self.root / "cargo-vet").symlink_to("cargo")
        result = self.audit(status=7)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("vet executed", result.stderr)

    def test_broken_metadata_cannot_skip_the_gate(self):
        (self.root / "workspace.json").unlink()
        result = self.audit()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("SKIP", result.stdout)

    def test_custom_store_uses_locked_check(self):
        (self.root / "workspace.json").write_text('{"metadata":{"vet":{"store":{"path":"audit"}}}}')
        (self.root / "cargo-vet").symlink_to("cargo")
        result = self.audit()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("vet executed", result.stderr)


if __name__ == "__main__":
    unittest.main()
