"""Cheap layout and import checks. Rust privacy enforces repository visibility."""

import re
import sys
from pathlib import Path


DECLARATION = re.compile(r"^\s*(?:pub(?:\(crate\))?\s+)?mod\s+(\w+)\s*;", re.M)
DATABASE = re.compile(r"\b(?:sqlx|db\s*::|laravel\s*::\s*(?:\{[^;]*?\b)?db\b)")
REPOSITORY = re.compile(r"\b(\w+)\s*::\s*(?:\{[^;{}:]*?\b)?repository\b")
NON_CODE = re.compile(
    r'//[^\n]*|/\*|(?<!\w)(?:br|cr|r)(?P<hashes>#*)"'
    r'|"(?:\\.|[^"\\])*"'  # also matches the quoted portion of byte/C strings
    r"|'(?:\\(?:x[0-9a-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\\n])'",
    re.S,
)
BLOCK_MARKER = re.compile(r"/\*|\*/")


def rust_code(path):
    """Mask comments and literals, keeping lifetimes and token boundaries intact."""
    text = path.read_text(encoding="utf-8")
    start = 0
    parts = []
    while match := NON_CODE.search(text, start):
        parts.append(text[start:match.start()])
        start = match.end()
        if match[0] == "/*":
            depth = 1
            for marker in BLOCK_MARKER.finditer(text, start):
                depth += 1 if marker[0] == "/*" else -1
                if depth == 0:
                    start = marker.end()
                    break
            else:
                start = len(text)
        elif match["hashes"] is not None:
            closing = '"' + match["hashes"]
            end = text.find(closing, start)
            start = len(text) if end == -1 else end + len(closing)
        parts.append(" ")
    parts.append(text[start:])
    return "".join(parts)


def violations(src):
    modules = src / "modules"
    registry = modules / "mod.rs"
    if not registry.is_file():
        yield f"{registry}: missing business module registry"
        return
    registered = set(DECLARATION.findall(rust_code(registry)))
    for name in sorted(registered):
        entry = modules / name / "mod.rs"
        if not entry.is_file():
            yield f"{entry}: missing module entry"
    for path in sorted(src.rglob("*.rs")):
        parts = path.relative_to(src).parts
        if parts[0] in {"service", "domain", "store", "sql_store", "integrations",
                         "service.rs", "domain.rs", "store.rs", "sql_store.rs", "short_term.rs"}:
            yield f"{path}: place business code in modules and adapters in infrastructure"
            continue
        if parts[0] == "shared" and re.search(r"\b(?:notification|storage)\s*::", rust_code(path)):
            yield f"{path}: keep notification and storage workflows in their owning modules"
        if parts[0] != "modules" or path == registry:
            continue
        owner = parts[1]
        if owner not in registered:
            yield f"{path}: module not registered in {registry}"
            continue
        source = rust_code(path)
        # The opt-in enterprise fixture inspects its own disposable DB under cfg(test).
        adapter = Path(parts[2]).stem == "repository"
        fixture = parts[1:] == ("identity", "enterprise", "acceptance.rs")
        if not (adapter or fixture) and DATABASE.search(source):
            yield f"{path}: move direct database access to the owner's repository"
        for other in REPOSITORY.findall(source):
            if other != owner and other in registered:
                yield f"{path}: use the {other} module interface instead of its repository"
        if path == modules / owner / "mod.rs" and re.search(
            r"(?m)^\s*pub(?:\([^)]*\))?\s+mod\s+repository\b", source
        ):
            yield f"{path}: keep repository modules private"


if __name__ == "__main__":
    errors = list(violations(Path("apps/server/src")))
    for error in errors:
        print(error, file=sys.stderr)
    sys.exit(int(bool(errors)))
