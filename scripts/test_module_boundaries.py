"""Check the real module registry and exercise representative violations offline."""

import tempfile
import unittest
from pathlib import Path

from check_module_boundaries import violations


class ModuleTests(unittest.TestCase):
    def test_only_live_rust_tokens_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp)
            owner = src / "modules/identity"
            owner.mkdir(parents=True)
            registry = owner.parent / "mod.rs"
            registry.write_text("/* nested /* example */\npub(crate) mod identity;\n*/")
            entry = owner / "mod.rs"
            entry.write_text("mod handler;")
            self.assertTrue(any("not registered" in e for e in violations(src)))
            registry.write_text("pub(crate) mod /* owner */ identity;")
            entry.write_text(r'''
                mod handler; // laravel::db
                /* pub mod repository; /* fake */ db::query!() */
                const NAME: &str = "sqlx";
                const EXAMPLE: &str = r##"includes "# and db::query!()"##;
                const TEXT: &[u8] = b"\"sqlx";
                fn quote<'a>(x: &'a str) { let _ = '"'; }
            ''')
            self.assertEqual(list(violations(src)), [])
            for statement in ("use laravel /* adapter */ :: db as sql;",
                              "use sqlx::Row;", "pub /* hidden */ mod repository;"):
                with self.subTest(statement=statement):
                    entry.write_text("fn f<'a>(_: &'a str) { let _ = '\"'; }\n" + statement)
                    self.assertTrue(list(violations(src)))

    def test_shared_queries_do_not_import_delivery_or_storage(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp)
            (src / "modules").mkdir()
            (src / "modules/mod.rs").write_text("")
            (src / "shared").mkdir()
            path = src / "shared/channels.rs"
            for code in ("use crate::modules::{notification::service::refresh_result};",
                         "use crate::modules::storage::service;"):
                path.write_text(code)
                self.assertTrue(list(violations(src)))
            path.write_text('let label = "notification::service";')
            self.assertEqual(list(violations(src)), [])

    def test_registered_modules(self):
        src = Path(__file__).resolve().parents[1] / "apps/server/src"
        self.assertTrue((src / "modules/mod.rs").is_file(), "missing module registry")
        self.assertEqual(list(violations(src)), [])

    def test_reject_bypasses_and_unregistered_modules(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp)
            modules = src / "modules"
            account = modules / "identity"
            account.mkdir(parents=True)
            (modules / "mod.rs").write_text("pub(crate) mod identity;\npub(crate) mod iam;\n")
            (modules / "iam").mkdir()
            (modules / "iam/mod.rs").write_text("mod repository;")
            (account / "mod.rs").write_text("mod service;\n")
            (account / "service.rs").write_text("use crate::modules::iam::service;")
            self.assertEqual(list(violations(src)), [])
            for path, code in [
                ("modules/identity/mod.rs", "pub(crate) mod repository;"),
                ("service/auth.rs", "fn legacy() {}"),
                ("modules/member/mod.rs", "mod handler;"),
                ("modules/identity/handler.rs", "use laravel::db;"),
                ("modules/identity/access.rs", "use laravel::{config::Env, db};"),
                ("modules/identity/handler.rs", "fn load() { db::query!(sql); }"),
                ("modules/identity/domain/claims.rs", "use sqlx::Row;"),
                ("modules/identity/service.rs", "use crate::modules::iam::repository;"),
                ("modules/identity/service.rs", "use crate::modules::{iam::repository::read};"),
            ]:
                with self.subTest(path=path):
                    file = src / path
                    file.parent.mkdir(parents=True, exist_ok=True)
                    original = file.read_text() if file.exists() else None
                    file.write_text(code)
                    self.assertTrue(any(path in error for error in violations(src)))
                    if original is None:
                        file.unlink()
                    else:
                        file.write_text(original)
                    self.assertEqual(list(violations(src)), [])


if __name__ == "__main__":
    unittest.main()
