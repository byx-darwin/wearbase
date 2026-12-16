"""Offline end-to-end test with a synthetic repository, model and administrator."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import time
import unittest

import agent_ops
import pg_concurrency as pg


class DshLive(agent_ops.IncidentTest):
    def wait_status(self, expected):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            status = pg.fetch(self.db.dsn, "SELECT status FROM wearbase_incidents")
            if status == expected:
                return
            if status == "failed" or self.client.poll() is not None:
                break
            time.sleep(0.4)
        self.fail(f"Expected {expected}, got {status}")

    def test_approval_to_isolated_mr(self):
        pg.seed(self.db)
        key = secrets.token_hex(16)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        commit_file = Path(directory.name) / "commit"
        deliveries = Path(directory.name) / "deliveries.jsonl"
        host, port = self.address
        self.assertEqual(host, "127.0.0.1")
        self.client = subprocess.Popen(
            [shutil.which("node"), "test/replay.js"], cwd=Path(__file__).resolve().parents[2] / "dsh-agent",
            env={k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ} | {
                "WEARBASE_AGENT_URL": f"ws://127.0.0.1:{port}/api/v1/agent/stream",
                "WEARBASE_REPLAY_COMMIT_FILE": str(commit_file),
                "WEARBASE_REPLAY_DELIVERY_FILE": str(deliveries),
                "WEARBASE_NOTIFY_TOKEN": self.notify,
                "WEARBASE_AGENT_TOKEN": self.token, "WEARBASE_REPLAY_SECONDS": "75"})
        self.addCleanup(self.client.wait, 10)
        self.addCleanup(self.client.terminate)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and self.client.poll() is None:
            if commit_file.exists() and commit_file.stat().st_size in (40, 64):
                break
            time.sleep(0.05)
        else:
            self.fail("Replay did not publish its fixture commit")
        version = commit_file.read_text()
        self.assertRegex(version, r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
        self.post("ingest", dict(event_id=key, category="server.restart", summary="restart", version=version))
        self.wait_status("awaiting_review")
        headers, secret = pg.PgAcceptanceTest._bind_step_up_admin(self, self.address)
        base = "/api/admin/v1/AuditService/"

        def call(method, data):
            response, body = pg.http_request("POST", base + method, data, headers, address=self.address)
            self.assertEqual(response.status, 200)
            return pg.envelope(body)["data"]

        detail = call("GetIncident", {"id": key})
        self.assertEqual(detail["incident"]["status"], "awaiting_review")
        self.assertEqual(detail["baseCommit"], version)
        self.assertEqual(agent_ops.digest(detail["patch"]), detail["patchSha256"])
        call("ReviewIncident", dict(id=key, expectedRevision=detail["incident"]["revision"],
                                    decision="approve", patchSha256=detail["patchSha256"],
                                    code=pg.totp_code(secret, time.time()), reviewNote="fixture"))
        self.wait_status("prepared")
        result = call("GetIncident", {"id": key})
        self.assertEqual(result["reviewerId"], "admin")
        for field in ["report", "mrTitle", "mrBody"]:
            self.assertTrue(result[field])
        self.wait_notifications_drained(timeout=15)
        attempts = [json.loads(line) for line in deliveries.read_text().splitlines()]
        self.assertEqual([(m["key"], m["failed"]) for m in attempts], [
            (f"incident:{key}:{revision}", failed)
            for revision, failed in [(1, False), (2, False), (3, False), (4, True),
                                     (4, False), (5, False), (6, False)]
        ])
        self.assertEqual([i for i, m in enumerate(attempts) if "可能重复" in m["text"]], [4])
        sent = [m["text"].splitlines()[0] for m in attempts if not m["failed"]]
        self.assertEqual(sent, [f"WearBase · 服务已重启 · {status}" for status in
                                ["等待诊断", "诊断中", "等待审批", "已批准", "验证中", "已准备变更"]])
        self.client.terminate()
        self.assertEqual(self.client.wait(10), 0)


if __name__ == "__main__":
    unittest.main(argv=["dsh_live", "DshLive.test_approval_to_isolated_mr"])
