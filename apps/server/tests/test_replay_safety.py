"""Exercise replay guards without starting a server or connecting to a database."""

import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from replay_env import local_redis

import admin_api
import pg_concurrency as pg

with patch.object(sys, "argv", ["pb_api.py", sys.executable]):
    import pb_api


class ReplayGuardTests(unittest.TestCase):
    def test_should_refuse_user_tables_even_in_default_maintenance_databases(self):
        for database in ("postgres", "template1", "other"):
            with self.subTest(database=database), patch.object(
                pg, "fetch", side_effect=[database, "1:1", "12"]
            ), self.assertRaisesRegex(pg.TargetRefused, "12 user tables"):
                pg.preflight("fixture")

    def test_should_accept_empty_maintenance_database_with_required_privileges(self):
        with patch.object(pg, "fetch", side_effect=["postgres", "1:1", "0"]):
            self.assertEqual(pg.preflight("fixture"), "postgres")

    def test_should_isolate_memory_replays_from_parent_settings(self):
        ambient = dict(STORE_DRIVER="sql", RATE_LIMIT_STORE="redis", DATABASE_URL="unused",
                       REDIS_URL="unused", WEARBASE_INTEGRATION_PROFILES="unused",
                       WEARBASE_TEST_PG_ADMIN_URL="unused", WEARBASE_BINARY="unused")
        for case in (admin_api.AdminApiTest, pb_api.PbApiTest):
            with self.subTest(case=case), patch.dict(os.environ, ambient, clear=True), \
                    patch.object(admin_api, "BINARY", sys.executable, create=True), \
                    patch.object(subprocess, "Popen", side_effect=InterruptedError) as launch:
                test = case()
                try:
                    with self.assertRaises(InterruptedError):
                        test.start_server()
                    env = launch.call_args.kwargs["env"]
                    self.assertEqual(env.get("STORE_DRIVER"), "memory")
                    self.assertEqual(env.get("RATE_LIMIT_STORE"), "memory")
                    self.assertFalse((ambient.keys() - {"STORE_DRIVER", "RATE_LIMIT_STORE"}) & env.keys())
                finally:
                    test.doCleanups()

    def test_should_restrict_redis_to_local_test_instances(self):
        for value in ("redis://example.org/0", "http://localhost/0", "redis://localhost:99999/0"):
            with self.subTest(value=value), patch.dict(os.environ, REDIS_URL=value):
                with self.assertRaises(ValueError):
                    local_redis()
        with patch.dict(os.environ, REDIS_URL="redis://127.0.0.1:6379/0"):
            self.assertEqual(local_redis(), os.environ["REDIS_URL"])

    def test_should_reject_conflicting_candidate_before_database_access(self):
        result = subprocess.run([sys.executable, pg.__file__, "new-build"],
                                env={"WEARBASE_BINARY": "old-build"}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("conflict", result.stderr)

    def test_should_report_each_disabled_provider_as_skipped(self):
        with patch.dict(os.environ, {}, clear=True):
            for name in ("DINGTALK", "FEISHU", "WECOM"):
                with self.subTest(provider=name), self.assertRaisesRegex(unittest.SkipTest, name):
                    pg.PgBootstrapTest().run_admission_fixture(name, "unused")

    def test_should_not_allow_candidate_as_upgrade_baseline(self):
        result = subprocess.run([sys.executable, pg.__file__, sys.executable],
                                env={"WEARBASE_PREVIOUS_BINARY": str(Path(sys.executable).resolve())},
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("previous", result.stderr)


if __name__ == "__main__":
    unittest.main()
