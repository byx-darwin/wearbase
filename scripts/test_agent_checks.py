"""Offline regression tests for the shared agent entry point."""

import tempfile
import unittest
from pathlib import Path
from subprocess import run
from sys import executable

from check_agent_sync import check_links


class GuideTests(unittest.TestCase):
    def test_should_require_the_single_import_and_nonempty_guide(self):
        script = Path(__file__).with_name("check_agent_sync.py").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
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
        content = """`[a](gone.md)` [live](../../AGENTS.md#setup)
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
