"""Offline regression tests for the shared agent entry point."""

import tempfile
import unittest
from pathlib import Path
from subprocess import run
from sys import executable

from check_agent_sync import check_links


class GuideTests(unittest.TestCase):
    def test_should_check_override_links_and_both_indexes(self):
        script = Path(__file__).with_name("check_agent_sync.py").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def write(relative, text):
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")

            def scan():
                return run([executable, str(script)], cwd=root, capture_output=True, text=True)

            write("AGENTS.md", "# Guide")
            write("CLAUDE.md", "@AGENTS.md")
            write("docs/architecture.md", "# Architecture")
            write("docs/index.md", "[Architecture](architecture.md#architecture)")
            write("specs/index.md", "# Specs")
            for folder in (".git", ".worktree/old", "apps/web/node_modules/pkg", "target"):
                write(f"{folder}/AGENTS.override.md", "[ignored](missing.md)")
            clean = scan()
            self.assertEqual(clean.returncode, 0, clean.stderr)

            entry = "apps/server/src/modules/identity/mod.rs"
            write(entry, "mod service;")
            result = scan()
            self.assertIn(f"missing entry for {entry}", result.stderr)
            for unused in ("", "`[id]`", "[id](index.md)", "[other][more]\n[more]: index.md"):
                write("docs/architecture.md", f"# Architecture\n{unused}\n\n[id]: ../{entry}")
                self.assertIn(f"missing entry for {entry}", scan().stderr)
            for used in ("[Identity][ID]", "[id][]", "[id]"):
                write("docs/architecture.md", f"# Architecture\n{used}\n\n[id]: ../{entry}")
                self.assertEqual(scan().returncode, 0)
            write("docs/architecture.md", f"[id]\n\n[id]: index.md\n[id]: ../{entry}")
            self.assertIn(f"missing entry for {entry}", scan().stderr)
            write("docs/architecture.md", f"# Architecture\n[Identity](../{entry})")
            clean = scan()
            self.assertEqual(clean.returncode, 0, clean.stderr)

            write("specs/extra.md", "# Extra")
            write("specs/index.md", "# Specs\n`[example](extra.md)`")
            result = scan()
            self.assertIn("specs/index.md: missing entry for specs/extra.md", result.stderr)
            write("specs/index.md", "# Specs\n[Extra][more]\n[more]: ./extra.md#extra")
            clean = scan()
            self.assertEqual(clean.returncode, 0, clean.stderr)

            broken = ("AGENTS.override.md", "apps/server/AGENTS.override.md",
                      "docs/index.md", "specs/index.md")
            for relative in broken:
                write(relative, "# Guide\n[stale](#missing)")
            result = scan()
            self.assertEqual(result.returncode, 1)
            for relative in broken:
                self.assertIn(f"{relative}:2: missing heading #missing", result.stderr)

            write("AGENTS.override.md", "  ")
            write("apps/server/AGENTS.override.md", "[Guide](../../AGENTS.md#guide)")
            (root / "specs/index.md").unlink()
            result = scan()
            self.assertIn("AGENTS.override.md is empty", result.stderr)
            self.assertIn("specs/index.md is missing", result.stderr)
            self.assertNotIn("apps/server/AGENTS.override.md", result.stderr)

    def test_should_check_skills_and_architecture_in_the_repository_scan(self):
        script = Path(__file__).with_name("check_agent_sync.py").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "AGENTS.md").write_text("# Guide")
            (root / "CLAUDE.md").write_text("@AGENTS.md")
            for relative in (".agents/skills/test/SKILL.md", "docs/architecture.md",
                             "apps/server/src/modules/identity/AGENTS.md"):
                page = root / relative
                page.parent.mkdir(parents=True)
                page.write_text("[broken](missing.md)")
            result = run([executable, str(script)], cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn(".agents/skills/test/SKILL.md:1", result.stderr)
            self.assertIn("docs/architecture.md:1", result.stderr)
            self.assertIn("modules/identity/AGENTS.md:1", result.stderr)

    def test_should_resolve_local_and_cross_file_heading_fragments(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "guide.md"
            (source.parent / "other.md").write_text(
                "## 接口 `API`！\n## 接口 API\n```md\n# Example\n```\n"
            )
            content = ("# Set up\n[local](#set-up) [cross](other.md#%E6%8E%A5%E5%8F%A3-api)\n"
                       "[again](other.md#接口-api-1) [external](https://example.org/#intro)\n"
                       "[bad](#typo)\n[example]: other.md#example\n")
            errors = list(check_links(source, content))
            self.assertEqual(len(errors), 2, errors)
            self.assertIn("guide.md:4", errors[0])
            self.assertIn("guide.md:5", errors[1])

    def test_only_rendered_links_count_as_navigation(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "index.md"
            target = source.with_name("overview.md")
            target.touch()
            for text in ("<!-- [overview](overview.md) -->", "<!--\n[entry]\n-->",
                         "![illustration][entry]", "![illustration](overview.md)",
                         r"\[entry]", r"\[overview](overview.md)"):
                with self.subTest(text=text):
                    targets = set()
                    content = text + "\n\n[entry]: overview.md"
                    self.assertEqual(list(check_links(source, content, targets=targets)), [])
                    self.assertEqual(targets, set())
            targets = set()
            content = "<!-- [example](missing.md) --> [real](overview.md)"
            self.assertEqual(list(check_links(source, content, targets=targets)), [])
            self.assertEqual(targets, {target})

    def test_should_require_the_single_import_and_nonempty_guide(self):
        script = Path(__file__).with_name("check_agent_sync.py").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs").mkdir()
            (root / "specs").mkdir()
            (root / "docs/index.md").write_text("# Docs\n[Architecture](architecture.md)")
            (root / "specs/index.md").write_text("# Specs")
            (root / "docs/architecture.md").write_text("# Architecture")
            for guide, claude, expected in [
                ("# Guide", "@AGENTS.md\n", 0),
                ("  ", "@AGENTS.md", 1),
                ("# Guide", "@AGENTS.md\nextra", 1),
                ("# Guide", "@AGENTS.md\n@AGENTS.md", 1),
            ]:
                with self.subTest(guide=guide, claude=claude):
                    (root / "AGENTS.md").write_text(guide)
                    (root / "CLAUDE.md").write_text(claude)
                    result = run([executable, str(script)], cwd=root, capture_output=True)
                    self.assertEqual(result.returncode, expected, result.stderr)

    def test_should_report_missing_destinations_with_line_numbers(self):
        for link in [
            "[guide](gone.md)", '[guide](gone.md "title")',
            "[guide](<gone file.md>)", "[Guide][ref]\n[ref]: gone.md",
            "[guide][]\n[GUIDE]: <gone file.md> 'Title'",
        ]:
            with self.subTest(link=link):
                errors = list(check_links(Path("AGENTS.md"), "# Guide\n" + link))
                self.assertEqual(len(errors), 1)
                self.assertIn("AGENTS.md:", errors[0])
                self.assertIn("gone", errors[0])

    def test_should_flag_explicit_references_with_missing_definitions(self):
        source = Path("AGENTS.md")
        self.assertEqual(list(check_links(source, "[see][topic]\n[TOPIC]: docs/index.md")), [])
        for line in ("[see][topic]", "[topic][]"):
            self.assertTrue(list(check_links(source, line)))

    def test_should_ignore_examples_and_resolve_relative_paths(self):
        source = Path("docs/agents/test.md")
        content = """## Intro
`[a](gone.md)` [live](../../AGENTS.md)
```md
[bad](gone.md)
```
~~~md
[bad]: gone.md
~~~
[external](https://example.org/) [heading](#intro) [index][docs]
[docs]: ../index.md
"""
        self.assertEqual(list(check_links(source, content)), [])


if __name__ == "__main__":
    unittest.main()
