"""Validate the shared agent entry point and local Markdown destinations."""

import os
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


def markdown_lines(content, *, keep_code=False):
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
            yield number, line if keep_code else CODE_SPAN.sub("", line)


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
    definitions = {reference_key(m[1]) for _, line in lines if (m := DEFINITION.match(line))}
    for number, line in lines:
        for label, ref in REFERENCE.findall(line):
            if reference_key(ref or label) not in definitions:
                yield f"{source}:{number}: undefined Markdown reference"
        for angled, plain in DESTINATION.findall(line):
            location = f"{source}:{number}"
            try:
                url = urlsplit(angled or plain)
                if url.scheme or url.netloc:
                    continue
                target = source.parent / unquote(url.path) if url.path else source
                if targets is not None:
                    targets.add(Path(os.path.normpath(target)))
                if url.path and not target.exists():
                    yield f"{location}: missing local target {url.path}"
                elif url.fragment and target.suffix.lower() == ".md":
                    page = content if target == source else target.read_text(encoding="utf-8")
                    if unquote(url.fragment) not in heading_ids(page):
                        yield f"{location}: missing heading {url.path}#{url.fragment}"
            except (OSError, ValueError):
                yield f"{location}: invalid Markdown destination"


def overrides():
    # Include local, untracked overrides too. Never scan other checkouts or build caches.
    skip = {".git", ".worktree", ".handoff", ".cache", ".venv", "node_modules", "target", "dist"}
    for base, dirs, files in os.walk("."):
        dirs[:] = sorted(set(dirs) - skip)
        if "AGENTS.override.md" in files:
            yield Path(base) / "AGENTS.override.md"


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
    sources = [guide, *overrides(), Path("docs/architecture.md"), *indexes,
               *sorted(Path("docs/agents").rglob("*.md")),
               *sorted(Path(".agents/skills").rglob("*.md"))]
    for source in dict.fromkeys(sources):
        if not source.is_file():
            errors.append(f"{source} is missing")
            continue
        content = source.read_text(encoding="utf-8")
        if not content.strip():
            errors.append(f"{source} is empty")
        targets = set() if source in indexes else None
        errors.extend(check_links(source, content, targets=targets))
        for folder in indexes.get(source, ()):
            for page in sorted(Path(folder).glob("*.md")):
                if page != source and page.name != "README.md" and page not in targets:
                    errors.append(f"{source}: missing entry for {page}")
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
