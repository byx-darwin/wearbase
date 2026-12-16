"""Only an unconfigured workspace may skip the optional cargo-vet gate."""

import json
from pathlib import Path
import shutil
import subprocess
import sys


def main():
    result = subprocess.run(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"],
        stdout=subprocess.PIPE, check=True,
    )
    metadata = json.loads(result.stdout)["metadata"] or {}
    store = Path("supply-chain")
    if "vet" not in metadata and not store.exists() and not store.is_symlink():
        print("SKIP cargo vet (no supply-chain configuration)")
        return 0
    if not shutil.which("cargo-vet"):
        print("cargo-vet is required for the configured supply chain", file=sys.stderr)
        return 1
    return subprocess.call(["cargo", "vet", "--locked"])


if __name__ == "__main__":
    sys.exit(main())
