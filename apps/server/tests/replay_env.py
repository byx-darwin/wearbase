"""Explicit process settings for local WearBase acceptance tests."""

import base64
import os
from urllib.parse import urlsplit


def process_environment():
    """Inherit OS and tool locations, never a developer's deployment settings."""
    keys = ("PATH", "HOME", "USER", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT",
            "LANG", "LC_ALL", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME",
            "RUSTUP_TOOLCHAIN", "DEVELOPER_DIR", "SDKROOT")
    return {key: os.environ[key] for key in keys if key in os.environ}


def local_redis():
    """Only explicit Redis tests can opt in to a disposable loopback instance."""
    url = os.environ.get("REDIS_URL", "")
    if url:
        try:
            parsed = urlsplit(url)
            valid = (parsed.scheme == "redis" and parsed.hostname in ("127.0.0.1", "localhost")
                     and parsed.port != 0)
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("REDIS_URL must point to an isolated local Redis")
    return url


def memory_environment(**settings):
    """JSON and PB use the same in-memory stores, even on a configured host."""
    return dict(
        process_environment(),
        APP_ENV="testing",
        SERVER_ADDR="127.0.0.1:0",
        APP_KEY="base64:" + base64.b64encode(os.urandom(32)).decode("ascii"),
        STORE_DRIVER="memory",
        RATE_LIMIT_STORE="memory",
        SESSION_DRIVER="memory",
        CACHE_STORE="memory",
        QUEUE_CONNECTION="sync",
        SESSION_SECURE_COOKIE="false",
        PUBLIC_ORIGIN="https://admin.example.test",
        ENTERPRISE_PROVIDER="mock",
        **settings,
    )
