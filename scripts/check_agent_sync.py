"""Validate the shared agent entry point and local Markdown destinations."""

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
CODE_SPAN = re.compile(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)")
REFERENCE = re.compile(r"\[([^\]]+)\]\[([^\]]*)\]")
DEFINITION = re.compile(r"^ {0,3}\[([^\]]+)\]:\s*\S")
# Check inline destinations and reference definitions at their source lines.
DESTINATION = re.compile(
    r"(?:\[[^]\n]*\]\(\s*|^ {0,3}\[[^]\n]+\]:\s*)"
    r"(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))"
)


def markdown_lines(content):
    fence = None
    for number, line in enumerate(content.splitlines(), 1):
        if fence:
            if fence.fullmatch(line):
                fence = None
            continue
        match = FENCE.match(line)
        if match:
            marker = match[1]
            fence = re.compile(rf" {{0,3}}{marker}{marker[0]}*\s*")
        elif not line.startswith(("    ", "\t")):
            yield number, CODE_SPAN.sub("", line)


def reference_key(label):
    return " ".join(label.split()).casefold()


def check_links(source, content):
    lines = list(markdown_lines(content))
    definitions = {reference_key(m[1]) for _, line in lines if (m := DEFINITION.match(line))}
    for number, line in lines:
        for label, ref in REFERENCE.findall(line):
            if reference_key(ref or label) not in definitions:
                yield f"{source}:{number}: undefined Markdown reference"
        for angled, plain in DESTINATION.findall(line):
            location = f"{source}:{number}"
            try:
                url = urlsplit(angled or plain)
                if url.scheme or url.netloc or not url.path:
                    continue
                target = source.parent / unquote(url.path)
                if not target.exists():
                    yield f"{location}: missing local target {url.path}"
            except (OSError, ValueError):
                yield f"{location}: invalid Markdown destination"


def main():
    guide = Path("AGENTS.md")
    claude = Path("CLAUDE.md")
    errors = []
    imports = claude.read_text(encoding="utf-8").splitlines() if claude.is_file() else []
    if imports != ["@AGENTS.md"]:
        errors.append("CLAUDE.md must contain only @AGENTS.md")
    for source in [guide, *sorted(Path("docs/agents").glob("*.md"))]:
        if not source.is_file():
            errors.append(f"{source} is missing")
            continue
        content = source.read_text(encoding="utf-8")
        if not content.strip():
            errors.append(f"{source} is empty")
        errors.extend(check_links(source, content))
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
