"""Validate the shared agent entry point and local Markdown destinations."""

import os
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
CODE_SPAN = re.compile(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)")
REFERENCE = re.compile(r"(?<!\\)\[([^]\n]+)\](?:\[([^]\n]*)\]|(?![\[(]))")
DEFINITION = re.compile(r"^ {0,3}\[([^\]]+)\]:\s*\S")
# Check inline destinations and reference definitions at their source lines.
DESTINATION = re.compile(
    r"(?:\[[^]\n]*\]\(\s*|^ {0,3}\[[^]\n]+\]:\s*)"
    r"(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))"
)


def markdown_lines(content, *, keep_code=False):
    fence = None
    comment = False
    for number, line in enumerate(content.splitlines(), 1):
        if fence:
            if fence.fullmatch(line):
                fence = None
            continue
        match = None if comment else FENCE.match(line)
        if match:
            marker = match[1]
            fence = re.compile(rf" {{0,3}}{marker}{marker[0]}*\s*")
        elif comment or not line.startswith(("    ", "\t")):
            if not keep_code:
                line = CODE_SPAN.sub("", line)
            if comment:
                _, closing, line = line.partition("-->")
                if not closing:
                    continue
                comment = False
            while "<!--" in line:
                before, _, rest = line.partition("<!--")
                _, closing, after = rest.partition("-->")
                line = before + after
                if not closing:
                    comment = True
                    break
            yield number, line


def heading_ids(content):
    """Resolve the ATX headings used by the repository's Markdown guides."""
    ids = set()
    for _, line in markdown_lines(content, keep_code=True):
        match = re.match(r"^ {0,3}#{1,6}\s+(.+?)\s*$", line)
        if not match:
            continue
        title = re.sub(r"\s+#+$", "", match[1])
        title = re.sub(r"\[([^]]+)\]\([^)]+\)", r"\1", title)
        base = re.sub(r"[^\w -]", "", title.lower()).replace(" ", "-")
        slug, suffix = base, 0
        while slug in ids:
            suffix += 1
            slug = f"{base}-{suffix}"
        ids.add(slug)
    return ids


def reference_key(label):
    return " ".join(label.split()).casefold()


def check_links(source, content, *, targets=None):
    lines = list(markdown_lines(content))
    definitions = {}
    for number, line in lines:
        if match := DEFINITION.match(line):
            # Markdown resolves duplicates to the first definition.
            definitions.setdefault(reference_key(match[1]), number)
    used = set()
    for number, line in lines:
        if DEFINITION.match(line):
            continue
        for match in REFERENCE.finditer(line):
            key = reference_key(match[2] or match[1])
            if key in definitions:
                if not match.start() or line[match.start() - 1] != "!":
                    used.add(definitions[key])
            elif match[2] is not None:
                yield f"{source}:{number}: undefined Markdown reference"
    for number, line in lines:
        # Validate every destination, but only navigable links count as index entries.
        for match in DESTINATION.finditer(line):
            angled, plain = match.groups()
            location = f"{source}:{number}"
            try:
                url = urlsplit(angled or plain)
                if url.scheme or url.netloc:
                    continue
                target = source.parent / unquote(url.path) if url.path else source
                visible = number in used if DEFINITION.match(line) else not (
                    match.start() and line[match.start() - 1] in "!\\"
                )
                if targets is not None and visible:
                    targets.add(Path(os.path.normpath(target)))
                if url.path and not target.exists():
                    yield f"{location}: missing local target {url.path}"
                elif url.fragment and target.suffix.lower() == ".md":
                    page = content if target == source else target.read_text(encoding="utf-8")
                    if unquote(url.fragment) not in heading_ids(page):
                        yield f"{location}: missing heading {url.path}#{url.fragment}"
            except (OSError, ValueError):
                yield f"{location}: invalid Markdown destination"


def local_guides():
    # Include local, untracked overrides too. Never scan other checkouts or build caches.
    skip = {".git", ".worktree", ".handoff", ".cache", ".venv", "node_modules", "target", "dist"}
    for base, dirs, files in os.walk("."):
        dirs[:] = sorted(set(dirs) - skip)
        for name in ("AGENTS.md", "AGENTS.override.md"):
            if name in files:
                yield Path(base) / name


def main():
    guide = Path("AGENTS.md")
    claude = Path("CLAUDE.md")
    errors = []
    imports = claude.read_text(encoding="utf-8").splitlines() if claude.is_file() else []
    if imports != ["@AGENTS.md"]:
        errors.append("CLAUDE.md must contain only @AGENTS.md")
    indexes = {
        Path("docs/index.md"): ("docs", "docs/agents"),
        Path("specs/index.md"): ("specs",),
    }
    architecture = Path("docs/architecture.md")
    sources = [guide, *local_guides(), architecture, *indexes,
               *sorted(Path("docs/agents").rglob("*.md")),
               *sorted(Path(".agents/skills").rglob("*.md"))]
    for source in dict.fromkeys(sources):
        if not source.is_file():
            errors.append(f"{source} is missing")
            continue
        content = source.read_text(encoding="utf-8")
        if not content.strip():
            errors.append(f"{source} is empty")
        targets = set()
        errors.extend(check_links(source, content, targets=targets))
        if source == architecture:
            for entry in sorted(Path("apps/server/src/modules").glob("*/mod.rs")):
                if entry not in targets:
                    errors.append(f"{source}: missing entry for {entry}")
        for folder in indexes.get(source, ()):
            for page in sorted(Path(folder).glob("*.md")):
                if page != source and page.name != "README.md" and page not in targets:
                    errors.append(f"{source}: missing entry for {page}")
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
