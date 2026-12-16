"""Run each browser write scenario with a new memory store and loopback proxy."""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time

from replay_env import memory_environment, process_environment


WEB = Path(__file__).resolve().parents[2] / "web"


@contextmanager
def listener(command, cwd, env, log, pattern):
    with log.open("wb") as output:
        process = subprocess.Popen(command, cwd=cwd, env=env, stdout=output, stderr=output)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f"{log.stem} exited during startup ({process.returncode})")
            match = re.search(pattern, log.read_text(errors="replace"))
            if match:
                yield match.group(0)
                return
            time.sleep(0.05)
        raise TimeoutError(f"{log.stem} did not announce the expected loopback listener")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def replay(binary, width, directory, results):
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    environment = memory_environment()
    environment["PUBLIC_ORIGIN"] = origin
    with listener(
        [binary, "serve", "--port", "0"], directory, environment,
        directory / "server.log", r"(?<=Listening on )127\.0\.0\.1:\d+\b",
    ) as address:
        preview = process_environment()
        preview.update(NO_COLOR="1", WEARBASE_ADMIN_API_TARGET=f"http://{address}")
        with listener(
            ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1",
             "--port", str(port), "--strictPort"],
            WEB, preview, directory / "preview.log", re.escape(origin + "/"),
        ):
            browser = process_environment()
            if "PLAYWRIGHT_BROWSERS_PATH" in os.environ:
                browser["PLAYWRIGHT_BROWSERS_PATH"] = os.environ["PLAYWRIGHT_BROWSERS_PATH"]
            browser.update(WEARBASE_LIVE_TEST_URL=origin, WEARBASE_LIVE_WIDTH=str(width))
            subprocess.run(
                ["./node_modules/.bin/playwright", "test", "--config", "playwright.wearbase.config.ts",
                 "--output", results / str(width)],
                cwd=WEB / "astryx", env=browser, check=True,
            )


if __name__ == "__main__":
    binary = Path(os.environ.get("WEARBASE_BINARY", "")).resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise SystemExit("Set WEARBASE_BINARY to the executable built for this test")
    if not (WEB / "dist/index.html").is_file():
        raise SystemExit("Build apps/web before running this test")
    output = WEB / "astryx/test-results/wearbase-live"
    output.mkdir(parents=True, exist_ok=True)
    results = Path(tempfile.mkdtemp(prefix="run-", dir=output))
    print(f"Browser evidence: {results}", flush=True)
    for width in (1440, 390, 320):
        with tempfile.TemporaryDirectory(prefix=f"wearbase-web-{width}-") as directory:
            replay(binary, width, Path(directory), results)
