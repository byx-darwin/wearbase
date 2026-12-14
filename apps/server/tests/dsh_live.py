"""Offline end-to-end test with a synthetic repository, model and administrator."""
import os
from pathlib import Path
import secrets
import shutil
import subprocess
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
        self.post("ingest", dict(event_id=key, category="server.restart", summary="restart"))
        host, port = self.address
        self.assertEqual(host, "127.0.0.1")
        self.client = subprocess.Popen(
            [shutil.which("node"), "test/replay.js"], cwd=Path(__file__).resolve().parents[2] / "dsh-agent",
            env={k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ} | {
                "WEARBASE_AGENT_URL": f"ws://127.0.0.1:{port}/api/v1/agent/stream",
                "WEARBASE_AGENT_TOKEN": self.token, "WEARBASE_REPLAY_SECONDS": "75"})
        self.addCleanup(self.client.wait, 10)
        self.addCleanup(self.client.terminate)
        self.wait_status("awaiting_review")
        headers, secret = pg.PgAcceptanceTest._bind_step_up_admin(self, self.address)
        base = "/api/admin/v1/AuditService/"

        def call(method, data):
            response, body = pg.http_request("POST", base + method, data, headers, address=self.address)
            self.assertEqual(response.status, 200)
            return pg.envelope(body)["data"]

        detail = call("GetIncident", {"id": key})
        self.assertEqual(detail["incident"]["status"], "awaiting_review")
        self.assertEqual(agent_ops.digest(detail["patch"]), detail["patchSha256"])
        call("ReviewIncident", dict(id=key, expectedRevision=detail["incident"]["revision"],
                                    decision="approve", patchSha256=detail["patchSha256"],
                                    code=pg.totp_code(secret, time.time()), reviewNote="fixture"))
        self.wait_status("prepared")
        result = call("GetIncident", {"id": key})
        self.assertEqual(result["reviewerId"], "admin")
        for field in ["report", "mrTitle", "mrBody"]:
            self.assertTrue(result[field])
        self.client.terminate()
        self.assertEqual(self.client.wait(10), 0)


if __name__ == "__main__":
    unittest.main(argv=["dsh_live", "DshLive.test_approval_to_isolated_mr"])
