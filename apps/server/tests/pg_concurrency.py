"""PostgreSQL acceptance for the v0.1 confirmation preview and transport parity.

Safety first: this script never uses the generic ``DATABASE_URL`` as a test
target. It requires ``WEARBASE_TEST_PG_ADMIN_URL``, pointing at an empty
maintenance database whose role may ``CREATEDB``/``CREATEROLE``. For every run
the script creates a throw-away database and a throw-away login role with a
random password, records a random run id in ``wearbase_test_run``, and verifies
both the database, the role, and that marker before every migration, truncate,
or trigger change. A target that already contains user tables is refused before
anything is created or altered.

On top of that isolated target the script runs the SQL concurrency scenarios and
then the HTTP/PB parity scenarios against the same candidate binary:

* an expired/unknown confirmation token recovering to a full 40901 while the
  target revision is still current;
* a target revision changed by another transaction before the sensitive write
  commits -> 40902 and no write;
* an authorization revoked by another transaction before the sensitive write
  commits -> 403, with the target, its revision, and the confirmation token
  unchanged;
* dependency failures while issuing the confirmation -> 50301, never 50001;
* the same 40901/40902/50301 scenarios driven through both the HTTP/JSON and
  the protobuf entry points, checking the full diff (40901), the absence of
  confirmation details (40902/50301), and that business data, revisions, and
  pending confirmations were not changed by the failed write;
* console-managed OSS and COS writes without extra TOTP across transports,
  encrypted PostgreSQL persistence, and mock cloud operations after restart.

Environment:
    WEARBASE_TEST_PG_ADMIN_URL  admin connection to an empty maintenance DB
    WEARBASE_BINARY            candidate binary (or pass it as argv[1])
    WEARBASE_PREVIOUS_BINARY   optional older server for the migration upgrade test
    PSQL                       psql executable (default: psql)
    WEARBASE_TEST_DINGTALK_FLOW Run DingTalk's Volo/JSON/PB fixture flow when set to 1
    WEARBASE_TEST_FEISHU_FLOW   Run Feishu's Volo/JSON/PB fixture flow when set to 1
    WEARBASE_TEST_WECOM_FLOW    Run WeCom's Volo/JSON/PB fixture flow when set to 1
                               These flows require isolated local Redis in REDIS_URL

``--preflight-only`` checks the admin target and exits without creating
anything; it is used by the negative regressions that prove a shared database is
refused before migration or truncation.
"""

import base64
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit, urlunsplit


from admin_api import totp_code
from replay_env import local_redis, process_environment

ARG_BINARY = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else ""
ENV_BINARY = os.environ.get("WEARBASE_BINARY", "")
BINARY_REQUESTED = bool(ARG_BINARY or ENV_BINARY)
BINARY = Path(ARG_BINARY or ENV_BINARY).resolve()
PREVIOUS = os.environ.get("WEARBASE_PREVIOUS_BINARY", "")
ADMIN_URL = os.environ.get("WEARBASE_TEST_PG_ADMIN_URL", "")
LEGACY_DATABASE_URL = os.environ.get("DATABASE_URL", "")
PSQL = os.environ.get("PSQL", "psql")
ORIGIN = "https://admin.example.test"
ADVISORY_KEY = 0x5745415242415345
ADMIN_TOKEN = "sess-admin-pg"
ADMIN_CSRF = "csrf-admin-pg"
ADMIN_PERMISSIONS = [
    "user:read",
    "user:manage",
    "role:read",
    "permission:read",
    "access:review",
    "department:manage",
    "user:role:assign",
    "role:permission:write",
    "security:policy:manage",
    "audit:read",
    "rate-limit:manage",
    "storage:configure",
    "storage:test",
    "storage:read",
    "notification:configure",
    "notification:template",
    "notification:test",
    "observability:dashboard:read",
    "observability:metrics:read",
    "observability:traces:read",
    "observability:logs:read",
    "observability:postgres:read",
    "observability:redis:read",
    "observability:alerts:read",
    "observability:alerts:manage",
    "notification:read",
]
RESERVED_DATABASE_PREFIX = "wearbase_it_"
ROLE_STATE_SQL = (
    "SELECT revision || ':' || COALESCE(string_agg(permission_code, ',' "
    "ORDER BY permission_code), '') FROM roles r LEFT JOIN role_permissions rp "
    "ON rp.role_id = r.id WHERE r.id = 'viewer' GROUP BY r.revision;"
)

# Installed by PgAcceptanceTest.setUpClass once the isolated target is live.
SERVER_ADDRESS = None


class TargetRefused(RuntimeError):
    """The configured PostgreSQL target is not safe for this test run."""


# ── DSN and psql plumbing ────────────────────────────────────────────────────


def _split(url):
    parts = urlsplit(url)
    if parts.scheme not in ("postgres", "postgresql"):
        raise TargetRefused("the test target must use a postgres:// or postgresql:// URL")
    if not parts.hostname:
        raise TargetRefused("the test target URL must include a host")
    if parts.query or parts.fragment:
        raise TargetRefused("the test target URL must not include connection query parameters or a fragment")
    return parts


def _host_port(parts):
    host = parts.hostname or "localhost"
    if ":" in host:
        host = f"[{host}]"
    port = f":{parts.port}" if parts.port else ""
    return f"{host}{port}"


def _database_name(url):
    parts = _split(url)
    name = unquote(parts.path.lstrip("/"))
    if not name:
        raise TargetRefused("the test target URL must include a database name")
    return name


def build_dsn(url, user, password, database):
    """Builds a URL for a dedicated login role without leaking the password."""
    parts = _split(url)
    netloc = f"{quote(user, safe='')}:{quote(password, safe='')}@{_host_port(parts)}"
    return urlunsplit((parts.scheme, netloc, "/" + quote(database, safe=""), parts.query, ""))


def replace_database(url, database):
    """Returns the same server/credentials pointed at another database."""
    parts = _split(url)
    return urlunsplit((parts.scheme, parts.netloc, "/" + quote(database, safe=""), parts.query, ""))


def quote_ident(name):
    return '"' + name.replace('"', '""') + '"'


def sql_literal(value):
    return "'" + value.replace("'", "''") + "'"


def _last_line(text):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return lines[-1] if lines else "no diagnostic"


def psql_argv(url):
    """Builds psql argv with the password and SQL kept out of the command line."""
    parts = _split(url)
    command = [
        PSQL,
        "-X",
        "-q",
        "-A",
        "-t",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        parts.hostname or "localhost",
    ]
    if parts.port:
        command += ["-p", str(parts.port)]
    if parts.username:
        command += ["-U", unquote(parts.username)]
    command += ["-d", unquote(parts.path.lstrip("/"))]
    return command


def psql_environment(url):
    parts = _split(url)
    environment = process_environment()
    if parts.password:
        environment["PGPASSWORD"] = unquote(parts.password)
    return environment


def run_psql(url, sql, check=True, timeout=90):
    """Runs SQL over psql stdin so credentials never enter argv or logs."""
    result = subprocess.run(
        psql_argv(url),
        input=sql,
        env=psql_environment(url),
        text=True,
        capture_output=True,
        timeout=timeout,
    )
    if check and result.returncode != 0:
        raise AssertionError(f"psql failed: {_last_line(result.stderr)}")
    return result


def psql_popen(url, sql, **kwargs):
    """Starts a long-running psql statement (e.g. one holding a lock)."""
    process = subprocess.Popen(
        psql_argv(url),
        stdin=subprocess.PIPE,
        env=psql_environment(url),
        text=True,
        **kwargs,
    )
    if process.stdin is not None:
        process.stdin.write(sql)
        process.stdin.close()
        # `communicate()` must not try to flush the already closed pipe; the
        # SQL is fully written and psql has received EOF.
        process.stdin = None
    return process


def fetch(url, sql):
    return run_psql(url, sql).stdout.strip()


# ── Target preflight and isolated database lifecycle ────────────────────────


def preflight(admin_url):
    """Rejects an unsafe admin target before any create/migrate/truncate.

    Require an empty maintenance database regardless of its name. This check
    covers only the connected database. Independently confirm the cluster is
    disposable before allowing the harness to create databases and roles.
    """
    if not admin_url:
        raise TargetRefused(
            "WEARBASE_TEST_PG_ADMIN_URL is required; DATABASE_URL is never used as a test target"
        )
    current = fetch(admin_url, "SELECT current_database();")
    if not current:
        raise TargetRefused("the admin target did not report a current database")
    privileges = fetch(
        admin_url,
        "SELECT rolcreatedb::int || ':' || rolcreaterole::int FROM pg_roles "
        "WHERE rolname = current_user;",
    )
    if privileges != "1:1":
        raise TargetRefused("the admin role must have CREATEDB and CREATEROLE")
    # information_schema.tables omits tables the test role cannot access.
    tables = int(
        fetch(
            admin_url,
            "SELECT count(*) FROM pg_catalog.pg_class c "
            "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') "
            "AND c.relkind IN ('r', 'p', 'f', 'm');",
        )
    )
    if tables:
        raise TargetRefused(
            f"refusing to use database {current!r}: it already contains {tables} "
            "user tables; point WEARBASE_TEST_PG_ADMIN_URL at an empty maintenance database"
        )
    return current


class IsolatedDatabase:
    """A per-run database and login role with an ownership marker."""

    def __init__(self, admin_url, dsn, database, role, run_id):
        self.admin_url = admin_url
        self.dsn = dsn
        self.database = database
        self.role = role
        self.run_id = run_id

    @classmethod
    def create(cls, admin_url):
        preflight(admin_url)
        token = secrets.token_hex(8)
        database = f"{RESERVED_DATABASE_PREFIX}{token}"
        role = f"wb_it_{token}"
        password = secrets.token_urlsafe(24)
        run_id = f"wearbase-run-{token}"
        collision = fetch(
            admin_url,
            f"SELECT count(*) FROM pg_database WHERE datname = {sql_literal(database)};",
        )
        if collision != "0":
            raise TargetRefused(f"refusing to reuse existing database {database!r}")
        run_psql(
            admin_url,
            f"CREATE ROLE {quote_ident(role)} LOGIN PASSWORD {sql_literal(password)};",
            check=True,
        )
        try:
            run_psql(
                admin_url,
                f"CREATE DATABASE {quote_ident(database)} OWNER {quote_ident(role)};",
                check=True,
            )
        except Exception:
            run_psql(admin_url, f"DROP ROLE IF EXISTS {quote_ident(role)};", check=False)
            raise
        instance = cls(admin_url, build_dsn(admin_url, role, password, database), database, role, run_id)
        try:
            instance._verify_identity()
            run_psql(
                instance.dsn,
                "CREATE TABLE wearbase_test_run (run_id text PRIMARY KEY, "
                "created_at timestamptz NOT NULL DEFAULT now());",
            )
            run_psql(
                instance.dsn,
                f"INSERT INTO wearbase_test_run (run_id) VALUES ({sql_literal(run_id)});",
            )
            instance.verify_target()
        except Exception:
            instance.drop()
            raise
        return instance

    def _verify_identity(self):
        actual = fetch(self.dsn, "SELECT current_user || ':' || current_database();")
        expected = f"{self.role}:{self.database}"
        if actual != expected:
            raise TargetRefused(
                f"refusing to use target {actual!r}; expected the run-owned {expected!r}"
            )
        if not self.database.startswith(RESERVED_DATABASE_PREFIX) or self.run_id.rsplit("-", 1)[-1] not in self.database:
            raise TargetRefused(
                f"refusing to use database {self.database!r}; it lacks this run's reserved name"
            )

    def verify_target(self):
        """Fails closed unless the connection is this run's marked database."""
        self._verify_identity()
        result = run_psql(
            self.dsn,
            "SELECT run_id FROM wearbase_test_run ORDER BY run_id;",
            check=False,
        )
        if result.returncode != 0:
            raise TargetRefused(
                f"refusing to use database {self.database!r}: the run ownership marker is missing"
            )
        markers = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        if markers != [self.run_id]:
            raise TargetRefused(
                f"refusing to use database {self.database!r}: marker {markers!r} "
                f"does not belong to run {self.run_id!r}"
            )
        return self

    def drop(self):
        if (
            not self.database.startswith(RESERVED_DATABASE_PREFIX)
            or self.run_id.rsplit("-", 1)[-1] not in self.database
        ):
            raise TargetRefused(f"refusing to drop non-run database {self.database!r}")
        database = quote_ident(self.database)
        run_psql(
            self.admin_url,
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
            f"WHERE datname = {sql_literal(self.database)} AND pid <> pg_backend_pid();",
            check=False,
        )
        run_psql(self.admin_url, f"DROP DATABASE IF EXISTS {database};", check=False)
        run_psql(
            self.admin_url,
            f"DROP ROLE IF EXISTS {quote_ident(self.role)};",
            check=False,
        )


# ── Server lifecycle ────────────────────────────────────────────────────────


def clean_environment(**overrides):
    """Builds a subprocess environment without ambient database credentials."""
    environment = process_environment()
    environment["PSQL"] = PSQL
    environment.update({key: str(value) for key, value in overrides.items()})
    return environment


def server_environment(dsn):
    return clean_environment(
        APP_ENV="testing",
        APP_KEY="base64:" + base64.b64encode(os.urandom(32)).decode("ascii"),
        SERVER_ADDR="127.0.0.1:0",
        DATABASE_URL=dsn,
        REDIS_URL=local_redis(),
        STORE_DRIVER="sql",
        SESSION_DRIVER="memory",
        CACHE_STORE="memory",
        QUEUE_CONNECTION="sync",
        RATE_LIMIT_STORE="memory",
        RATE_LIMIT="1000",
        SESSION_SECURE_COOKIE="false",
        PUBLIC_ORIGIN=ORIGIN,
        ENTERPRISE_PROVIDER="mock",
    )


def migrate(database, binary=BINARY):
    database.verify_target()
    result = subprocess.run(
        [str(binary), "migrate", "--force"],
        env=server_environment(database.dsn),
        text=True,
        capture_output=True,
        timeout=120,
    )
    if result.returncode != 0:
        raise AssertionError(f"migrate failed: {_last_line(result.stderr)}")
    database.verify_target()


def seed(database, *, protect_role_permissions=False):
    database.verify_target()
    run_psql(
        database.dsn,
        """
        TRUNCATE admin_profile_emails, admin_departments, access_applications, users, roles, permissions, role_permissions,
                 user_roles, totp_bindings, totp_challenge_consumptions,
                 admin_sessions, admin_confirmations, admin_audit_events,
                 admin_endpoint_limits, admin_default_limit, admin_personal_limits, admin_menu_rules, admin_integration_configs,
                 admin_sms_scene_challenges, admin_sms_scenes, admin_notification_templates, admin_integration_results, admin_storage_locations, admin_storage_buckets;
        UPDATE admin_storage_catalog SET revision = 0;
        UPDATE admin_step_up_policies SET revision = 1, ttl_seconds = 120,
            required = operation = 'ASSIGN_ROLE' OR %s;
        INSERT INTO roles (id, name, revision) VALUES
            ('viewer', 'Viewer', 1), ('admin', 'Admin', 1);
        INSERT INTO permissions (code, name) VALUES
            ('user:read', '查看用户'), ('user:manage', '管理用户'), ('role:read', '查看角色'),
            ('permission:read', '查看权限'), ('access:review', '审批申请'),
            ('department:manage', '管理部门'),
            ('user:role:assign', '分配角色'), ('role:permission:write', '配置角色权限'),
            ('security:policy:manage', '管理二次验证策略'), ('audit:read', '读取审计记录'),
            ('rate-limit:manage', '管理限流规则'), ('storage:configure', '配置测试对象存储'),
            ('storage:test', '执行对象存储测试'), ('storage:read', '查看对象存储测试结果'),
            ('notification:configure', '配置通知沙箱'), ('notification:template', '管理通知模板'),
            ('notification:test', '执行通知沙箱测试'), ('notification:read', '查看通知测试结果'),
            ('observability:dashboard:read', '查看监控总览'),
            ('observability:metrics:read', '查看接口指标'),
            ('observability:traces:read', '查看调用链'),
            ('observability:logs:read', '查看日志'),
            ('observability:postgres:read', '查看数据库监控'),
            ('observability:redis:read', '查看缓存监控'),
            ('observability:alerts:read', '查看告警规则'),
            ('observability:alerts:manage', '管理告警规则');
        INSERT INTO role_permissions (role_id, permission_code)
            SELECT 'admin', code FROM permissions;
        INSERT INTO role_permissions (role_id, permission_code) VALUES ('viewer', 'user:read');
        INSERT INTO users (id, subject, display_name, status, revision) VALUES
            ('admin', 'admin', '管理员', 'ACTIVE', 1),
            ('uA', 'uA', '测试 A', 'ACTIVE', 1);
        INSERT INTO user_roles (user_id, role_id) VALUES ('admin', 'admin'), ('uA', 'viewer');
        INSERT INTO admin_sessions
            (token, public_id, user_id, permissions, csrf_token, expires_at)
            VALUES ('%s', 'pub-admin', 'admin', '%s', '%s', 4102444800);
        """
        % ("TRUE" if protect_role_permissions else "FALSE", ADMIN_TOKEN, ",".join(ADMIN_PERMISSIONS), ADMIN_CSRF),
    )


def start_server(database, directory, **overrides):
    log = Path(directory) / "server.log"
    errors = Path(directory) / "stderr.log"
    with log.open("wb") as output, errors.open("wb") as stderr:
        process = subprocess.Popen(
            [str(BINARY), "serve", "--port", "0"],
            cwd=directory,
            env={**server_environment(database.dsn), **overrides},
            stdout=output,
            stderr=stderr,
        )
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise AssertionError(f"server exited early: {_last_line(errors.read_text())}")
        for line in log.read_text().splitlines():
            if line.startswith("Listening on "):
                host, port = line.removeprefix("Listening on ").rsplit(":", 1)
                return process, (host, int(port))
        time.sleep(0.05)
    process.kill()
    raise AssertionError("server did not announce a listener")


# ── Minimal protobuf codec and transport helpers ────────────────────────────


def varint(value):
    value &= (1 << 64) - 1
    out = bytearray()
    while True:
        bits = value & 0x7F
        value >>= 7
        if value:
            out.append(bits | 0x80)
        else:
            out.append(bits)
            return bytes(out)


def tag_varint(number, value):
    return varint((number << 3) | 0) + varint(value)


def tag_bytes(number, data):
    return varint((number << 3) | 2) + varint(len(data)) + data


def message(fields):
    return b"".join(fields)


def parse_varint(data, pos):
    value = 0
    shift = 0
    while True:
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7


def parse(data):
    fields = []
    pos = 0
    while pos < len(data):
        key, pos = parse_varint(data, pos)
        number = key >> 3
        wire = key & 0x7
        if wire == 0:
            value, pos = parse_varint(data, pos)
        elif wire == 2:
            length, pos = parse_varint(data, pos)
            value = data[pos:pos + length]
            pos += length
        elif wire == 1:
            value = data[pos:pos + 8]
            pos += 8
        elif wire == 5:
            value = data[pos:pos + 4]
            pos += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
        fields.append((number, wire, value))
    return fields


def first_varint(fields, number, default=None):
    return next((value for field, _, value in fields if field == number), default)


def first_bytes(fields, number):
    return next((value for field, _, value in fields if field == number), None)


def first_str(fields, number, default=None):
    value = first_bytes(fields, number)
    return value.decode() if value is not None else default


def str_fields(fields, number):
    return [value for field, wire, value in fields if field == number and wire == 2]


def http_request(method, route, body=None, session_headers=None, *, address=None):
    connection = http.client.HTTPConnection(*(address or SERVER_ADDRESS), timeout=20)
    try:
        headers = {"Content-Type": "application/json", "Origin": ORIGIN}
        headers["Cookie"] = f"wb_session={ADMIN_TOKEN}"
        headers["X-CSRF-Token"] = ADMIN_CSRF
        headers.update(session_headers or {})
        connection.request(method, route, body=json.dumps(body or {}), headers=headers)
        response = connection.getresponse()
        return response, response.read()
    finally:
        connection.close()


def pb_request(route, body=b"", session_headers=None, *, address=None):
    connection = http.client.HTTPConnection(*(address or SERVER_ADDRESS), timeout=20)
    try:
        headers = {
            "Origin": ORIGIN,
            "Cookie": f"wb_session={ADMIN_TOKEN}",
            "X-CSRF-Token": ADMIN_CSRF,
            "Content-Type": "application/x-protobuf",
        }
        headers.update(session_headers or {})
        connection.request("POST", route, body=body, headers=headers)
        response = connection.getresponse()
        return response, response.read()
    finally:
        connection.close()


def set_role_permissions(token=None, permissions=None, revision=1):
    payload = {
        "roleId": "viewer",
        "permissions": permissions or ["user:read", "role:read"],
        "expectedRevision": revision,
    }
    if token:
        payload["confirmationToken"] = token
    return http_request("POST", "/api/admin/v1/IamService/SetRolePermissions", payload)


def pb_set_role_permissions(token=None, permissions=None, revision=1):
    fields = [tag_bytes(1, b"viewer")]
    fields += [tag_bytes(2, item.encode()) for item in (permissions or ["user:read", "role:read"])]
    fields.append(tag_varint(3, revision))
    if token:
        fields.append(tag_bytes(4, token.encode()))
    return pb_request("/pb/admin/v1/IamService/SetRolePermissions", message(fields))


def assign_role_request(assignment, headers=None, *, pb=False):
    if not pb:
        return http_request("POST", "/api/admin/v1/IamService/AssignRole", assignment, headers)
    fields = [tag_bytes(1, assignment["userId"].encode()), tag_bytes(2, assignment["roleId"].encode()),
              tag_varint(3, int(assignment["expectedRevision"]))]
    for field, key in ((4, "confirmationToken"), (5, "stepUpToken")):
        if assignment.get(key):
            fields.append(tag_bytes(field, assignment[key].encode()))
    return pb_request("/pb/admin/v1/IamService/AssignRole", message(fields), headers)


def verify_step_up_request(operation, code, headers=None, *, pb=False):
    if not pb:
        return http_request("POST", "/api/admin/v1/SecurityService/VerifyStepUp",
                            {"assignRole": operation, "code": code}, headers)
    target = message([tag_bytes(1, operation["userId"].encode()), tag_bytes(2, operation["roleId"].encode()),
                      tag_varint(3, int(operation["expectedRevision"]))])
    return pb_request("/pb/admin/v1/SecurityService/VerifyStepUp",
                      message([tag_bytes(1, code.encode()), tag_bytes(2, target)]), headers)


def pb_managed_storage_draft(draft, provider, connection_field):
    connection = draft["storageConnection"]
    credentials = connection["credentials"]
    connection_wire = message([
        tag_bytes(1, connection["region"].encode()),
        tag_bytes(2, connection["bucket"].encode()),
        tag_bytes(3, connection["objectPrefix"].encode()),
        tag_bytes(4, message([
            tag_bytes(1, credentials["accessKeyId"].encode()),
            tag_bytes(2, credentials["secretAccessKey"].encode()),
            tag_bytes(3, credentials["sessionToken"].encode()),
        ])),
    ])
    return message([
        tag_varint(1, provider),
        tag_bytes(2, draft["credentialRef"].encode()),
        tag_varint(3, int(draft["expectedRevision"])),
        tag_bytes(connection_field, connection_wire),
    ])


def cookies_of(response):
    jar = SimpleCookie()
    for header, value in response.getheaders():
        if header.lower() == "set-cookie":
            jar.load(value)
    return {key: morsel.value for key, morsel in jar.items()}


def envelope(raw):
    return json.loads(raw.decode())


def pb_business(raw):
    """Decodes google.rpc.Status + BusinessError from a PB error response."""
    status = parse(raw)
    details = str_fields(status, 3)
    if not details:
        raise AssertionError(f"PB error has no typed detail: {raw!r}")
    any_message = parse(details[0])
    business = parse(first_bytes(any_message, 2) or b"")
    confirmation = None
    confirmation_raw = first_bytes(business, 4)
    if confirmation_raw is not None:
        detail = parse(confirmation_raw)
        diff_raw = first_bytes(detail, 3)
        diff = None
        if diff_raw is not None:
            diff_fields = parse(diff_raw)
            diff = {
                "target": first_str(diff_fields, 1, ""),
                "before": first_str(diff_fields, 2, "{}"),
                "after": first_str(diff_fields, 3, "{}"),
            }
        confirmation = {
            "confirmationToken": first_str(detail, 1, ""),
            "expiresAt": first_str(detail, 2, ""),
            "diff": diff,
        }
    return {
        "rpc": first_varint(status, 1),
        "message": first_str(status, 2, ""),
        "code": first_varint(business, 1),
        "msg": first_str(business, 2, ""),
        "confirmation": confirmation,
    }


# ── Negative regressions for the isolation entry ────────────────────────────


class IsolationGuardTest(unittest.TestCase):
    """Proves the entry refuses unsafe targets before it can destroy data."""

    @classmethod
    def setUpClass(cls):
        if not ADMIN_URL:
            raise unittest.SkipTest("set WEARBASE_TEST_PG_ADMIN_URL to run the isolation guard")
        preflight(ADMIN_URL)

    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.shared_database = f"wearbase_shared_{secrets.token_hex(6)}"
        run_psql(
            ADMIN_URL,
            f"CREATE DATABASE {quote_ident(self.shared_database)};",
            check=True,
        )
        self.shared_dsn = replace_database(ADMIN_URL, self.shared_database)
        self.addCleanup(self._drop_shared)
        run_psql(
            self.shared_dsn,
            "CREATE TABLE sentinel_accounts (id text PRIMARY KEY, note text NOT NULL);"
            "INSERT INTO sentinel_accounts (id, note) VALUES "
            "('sentinel-1', 'must survive'), ('sentinel-2', 'must survive');",
        )

    def _drop_shared(self):
        run_psql(
            ADMIN_URL,
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
            f"WHERE datname = {sql_literal(self.shared_database)} "
            "AND pid <> pg_backend_pid();",
            check=False,
        )
        run_psql(
            ADMIN_URL,
            f"DROP DATABASE IF EXISTS {quote_ident(self.shared_database)};",
            check=False,
        )

    def _entry(self, **overrides):
        environment = clean_environment(**overrides)
        return subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--preflight-only"],
            env=environment,
            text=True,
            capture_output=True,
            timeout=90,
        )

    def _acceptance_entry(self, *arguments, **overrides):
        return subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), *arguments],
            env=clean_environment(**overrides),
            text=True,
            capture_output=True,
            timeout=90,
        )

    def _assert_candidate_refused(self, result, candidate):
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("refusing", output.lower())
        self.assertIn("candidate binary", output.lower())
        self.assertIn(str(candidate), output)
        self.assertIn("was not started", output.lower())
        self.assertNotIn("Ran ", output, "no test may run when the candidate is unusable")
        self._assert_untouched()

    def _assert_untouched(self):
        self.assertEqual(
            fetch(self.shared_dsn, "SELECT count(*) FROM sentinel_accounts;"),
            "2",
            "sentinel rows must survive a refused entry",
        )
        self.assertEqual(
            fetch(
                self.shared_dsn,
                "SELECT count(*) FROM sentinel_accounts WHERE note = 'must survive';",
            ),
            "2",
        )
        self.assertEqual(
            fetch(self.shared_dsn, "SELECT to_regclass('public.admin_sessions') IS NULL;"),
            "t",
            "the entry must not migrate a shared database",
        )
        self.assertEqual(
            fetch(self.shared_dsn, "SELECT to_regclass('public.wearbase_test_run') IS NULL;"),
            "t",
            "the entry must not claim a shared database as its own",
        )

    def test_should_refuse_a_shared_database_before_touching_it(self):
        result = self._entry(WEARBASE_TEST_PG_ADMIN_URL=self.shared_dsn)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        output = result.stdout + result.stderr
        self.assertIn("refusing", output.lower())
        self.assertIn(self.shared_database, output)
        self.assertIn("user tables", output)
        self._assert_untouched()

    def test_should_refuse_connections_with_query_parameters(self):
        result = self._entry(WEARBASE_TEST_PG_ADMIN_URL=f"{self.shared_dsn}?application_name=fixture")
        self.assertEqual(result.returncode, 2)
        self.assertIn("connection query parameters", result.stderr)
        self._assert_untouched()

    def test_should_not_fall_back_to_a_generic_database_url(self):
        environment = clean_environment(DATABASE_URL=self.shared_dsn)
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--preflight-only"],
            env=environment,
            text=True,
            capture_output=True,
            timeout=90,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        output = result.stdout + result.stderr
        self.assertIn("refusing", output.lower())
        self.assertIn("WEARBASE_TEST_PG_ADMIN_URL", output)
        self._assert_untouched()

    def test_should_refuse_a_missing_candidate_binary_before_sql_acceptance(self):
        candidate = Path(self.scratch.name) / "missing-candidate"
        result = self._acceptance_entry(
            str(candidate), WEARBASE_TEST_PG_ADMIN_URL=self.shared_dsn
        )
        self._assert_candidate_refused(result, candidate)
        self.assertIn("does not exist", (result.stdout + result.stderr).lower())

    def test_should_refuse_a_non_executable_candidate_binary_before_sql_acceptance(self):
        candidate = Path(self.scratch.name) / "candidate-not-executable"
        candidate.write_text("#!/bin/sh\nexit 0\n")
        candidate.chmod(0o644)
        result = self._acceptance_entry(
            WEARBASE_TEST_PG_ADMIN_URL=self.shared_dsn,
            WEARBASE_BINARY=str(candidate),
        )
        self._assert_candidate_refused(result, candidate)
        self.assertIn("not executable", (result.stdout + result.stderr).lower())

    def test_should_refuse_when_the_isolated_factory_is_pointed_at_a_shared_target(self):
        # The factory is the actual entry used by PgAcceptanceTest.setUpClass;
        # it must run the same preflight and never create/migrate/truncate first.
        with self.assertRaises(TargetRefused):
            IsolatedDatabase.create(self.shared_dsn)
        self._assert_untouched()

    def test_should_refuse_a_marker_that_belongs_to_another_run(self):
        database = IsolatedDatabase.create(ADMIN_URL)
        try:
            run_psql(
                database.dsn,
                "UPDATE wearbase_test_run SET run_id = 'wearbase-run-other';",
            )
            with self.assertRaises(TargetRefused):
                database.verify_target()
        finally:
            database.drop()
        self.assertEqual(
            fetch(
                ADMIN_URL,
                f"SELECT count(*) FROM pg_database WHERE datname = {sql_literal(database.database)};",
            ),
            "0",
        )


# ── Isolated real-PostgreSQL acceptance ─────────────────────────────────────


@unittest.skipUnless(PREVIOUS, "set WEARBASE_PREVIOUS_BINARY to exercise a real schema upgrade")
class PgUpgradeTest(unittest.TestCase):
    def test_should_preserve_existing_accounts_grants_and_applications(self):
        database = IsolatedDatabase.create(ADMIN_URL)
        self.addCleanup(database.drop)
        migrate(database, Path(PREVIOUS).resolve())
        run_psql(database.dsn, """
            INSERT INTO users (id, subject, display_name, status, revision)
                VALUES ('upgrade-user', 'upgrade-member', 'Member', 'ACTIVE', 7);
            INSERT INTO roles (id, name, revision) VALUES ('upgrade-role', 'Member role', 4);
            INSERT INTO role_permissions (role_id, permission_code) VALUES ('upgrade-role', 'user:read');
            INSERT INTO user_roles (user_id, role_id) VALUES ('upgrade-user', 'upgrade-role');
            INSERT INTO access_applications (id, subject, display_name, status, revision)
                VALUES ('upgrade-request', 'upgrade-applicant', 'Applicant', 'PENDING', 3);
        """)
        snapshot = """
            SELECT u.subject, u.display_name, u.status, u.revision, r.id, r.name, r.revision, rp.permission_code
            FROM users u JOIN user_roles ur ON ur.user_id = u.id
            JOIN roles r ON r.id = ur.role_id JOIN role_permissions rp ON rp.role_id = r.id
            WHERE u.id = 'upgrade-user' ORDER BY r.id, rp.permission_code;
            SELECT subject, display_name, status, revision FROM access_applications WHERE id = 'upgrade-request';
        """
        has_audit = fetch(database.dsn, "SELECT to_regclass('admin_audit_events') IS NOT NULL;") == "t"
        if has_audit:
            run_psql(database.dsn, """
                INSERT INTO admin_audit_events (request_id, actor_user_id, method, occurred_at, outcome, business_code)
                VALUES ('old-role', 'upgrade-user', 'AUDIT_METHOD_ASSIGN_ROLE', 1, 'AUDIT_OUTCOME_SUCCEEDED', 200);
            """)
        before = fetch(database.dsn, snapshot)
        self.assertEqual(len(before.splitlines()), 2)
        applied = "SELECT count(*) FROM migrations;"
        initial_count = int(fetch(database.dsn, applied))
        # An older PR base may predate incident capture altogether.
        legacy_incidents = fetch(database.dsn, """
            SELECT to_regclass('wearbase_incidents') IS NOT NULL;
        """) == "t"
        if legacy_incidents:
            run_psql(database.dsn, """
                INSERT INTO wearbase_incidents (id, category, summary, version, created_at,
                    updated_at, revision, status, occurrences, notify_pending)
                VALUES (repeat('a',32),'server.down','private','legacy',1,5,4,'approved',2,true),
                       (repeat('b',32),'server.down','private','legacy',1,6,6,'prepared',1,false);
            """)
        migrate(database)
        if legacy_incidents:
            self.assertEqual(fetch(database.dsn, """
                SELECT id, revision, status, occurrences, failures, queued_at<=now(), retry_at<=now()
                FROM wearbase_incident_notifications
            """), "a" * 32 + "|4|approved|2|0|t|t")
        self.assertGreater(int(fetch(database.dsn, applied)), initial_count, "baseline has no pending migrations")
        self.assertEqual(fetch(database.dsn, snapshot), before)
        if has_audit:
            self.assertEqual(fetch(database.dsn, """
                SELECT actor_user_id, method, business_code FROM admin_audit_events WHERE request_id = 'old-role';
            """), "upgrade-user|AUDIT_METHOD_ASSIGN_ROLE|200")
        run_psql(database.dsn, """
            INSERT INTO admin_audit_events (request_id, actor_user_id, method, occurred_at, outcome, business_code)
            VALUES ('new-review', 'upgrade-user', 'AUDIT_METHOD_REVIEW_APPLICATION', 2, 'AUDIT_OUTCOME_SUCCEEDED', 200);
        """)
        self.assertEqual(fetch(database.dsn, """
            SELECT grantable_role_ids IS NULL AND allowed_rpcs IS NULL FROM roles WHERE id = 'upgrade-role';
        """), "t")


class PgBootstrapTest(unittest.TestCase):
    def setUp(self):
        self.database = IsolatedDatabase.create(ADMIN_URL)
        self.addCleanup(self.database.drop)
        migrate(self.database)

    def bootstrap(self, user_id, display_name="首位管理员", **overrides):
        self.database.verify_target()
        env = server_environment(self.database.dsn)
        env.update(
            ENTERPRISE_PROVIDER="wecom",
            WECOM_CORP_ID="test-corp",
            WECOM_AGENT_ID="1000004",
            WECOM_APP_SECRET="test-secret-no-network",
        )
        env.update(overrides)
        return subprocess.run(
            [str(BINARY), "admin:bootstrap", "--wecom-user-id", user_id,
             "--display-name", display_name],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_should_bootstrap_one_wecom_admin_without_creating_a_login(self):
        self.assertEqual(fetch(self.database.dsn,
            "SELECT operation || ':' || required || ':' || ttl_seconds "
            "FROM admin_step_up_policies ORDER BY operation;"),
            "ASSIGN_ROLE:true:120\nSET_ALIYUN_SMS_CONFIG:true:120\nSET_AMAZON_SES_CONFIG:true:120\n"
            "SET_AWS_SMS_CONFIG:true:120\n"
            "SET_COS_CONFIG:true:120\nSET_OSS_CONFIG:true:120\nSET_ROLE_PERMISSIONS:true:120\n"
            "SET_SMTP_CONFIG:true:120\nSET_TENCENT_SMS_CONFIG:true:120")
        self.assertEqual(fetch(self.database.dsn, "SELECT revision FROM roles WHERE id = 'admin';"), "8")
        self.assertEqual(fetch(self.database.dsn, """
            SELECT role_id || ':' || count(*) FROM role_permissions
            WHERE permission_code LIKE 'observability:%' GROUP BY role_id;
        """), "admin:8")
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "0")
        self.assertNotEqual(self.bootstrap("first-admin", STORE_DRIVER="memory").returncode, 0)
        self.assertNotEqual(self.bootstrap("first-admin", ENTERPRISE_PROVIDER="mock").returncode, 0)
        self.assertNotEqual(self.bootstrap("invalid\nadmin").returncode, 0)
        result = self.bootstrap("first-admin")
        self.assertEqual(result.returncode, 0, _last_line(result.stderr))

        self.assertEqual(
            fetch(self.database.dsn, "SELECT subject || ':' || display_name || ':' || status "
                  "FROM users;"),
            "wecom:test-corp:first-admin:首位管理员:ACTIVE",
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT role_id FROM user_roles JOIN users "
                  "ON users.id = user_roles.user_id;"),
            "admin",
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT id FROM roles ORDER BY id;"),
            "admin\nreviewer\nviewer",
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT count(*) FROM permissions;"),
            str(len(ADMIN_PERMISSIONS)),
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT permission_code FROM role_permissions "
                  "WHERE role_id = 'admin' ORDER BY permission_code;"),
            "\n".join(sorted(ADMIN_PERMISSIONS)),
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT count(*) FROM totp_bindings UNION ALL "
                  "SELECT count(*) FROM admin_sessions;"),
            "0\n0",
        )

        # A successful retry must preserve changes made by subsequent administration.
        run_psql(self.database.dsn, "DELETE FROM user_roles WHERE role_id = 'admin'; "
                 "UPDATE users SET display_name = 'Updated' WHERE subject = "
                 "'wecom:test-corp:first-admin';")
        self.assertEqual(self.bootstrap("first-admin").returncode, 0)
        self.assertNotEqual(self.bootstrap("another-admin").returncode, 0)
        self.assertEqual(fetch(self.database.dsn, "SELECT display_name FROM users;"), "Updated")
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM user_roles;"), "0")

    def test_should_bind_only_the_configured_dingtalk_first_admin(self):
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "0")
        self.database.verify_target()
        env = server_environment(self.database.dsn)
        env.update(
            ENTERPRISE_PROVIDER="dingtalk",
            DINGTALK_CORP_ID="ding-tenant",
            DINGTALK_CLIENT_ID="fixture-client",
            DINGTALK_CLIENT_SECRET="fixture-secret-for-acceptance",
        )

        def bootstrap(user_id, option="--dingtalk-user-id", **overrides):
            return subprocess.run(
                [str(BINARY), "admin:bootstrap", option, user_id,
                 "--display-name", "钉钉首位管理员"],
                env={**env, **overrides}, capture_output=True, text=True, timeout=30,
            )

        self.assertNotEqual(bootstrap("first-admin", option="--wecom-user-id").returncode, 0)
        self.assertNotEqual(bootstrap("first-admin", DINGTALK_CLIENT_SECRET="").returncode, 0)
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "0")
        result = bootstrap("first-admin")
        self.assertEqual(result.returncode, 0, _last_line(result.stderr))
        self.assertEqual(bootstrap("first-admin").returncode, 0)
        self.assertNotEqual(bootstrap("another-admin").returncode, 0)
        self.assertEqual(
            fetch(self.database.dsn, "SELECT subject || ':' || role_id FROM users JOIN user_roles "
                  "ON users.id = user_roles.user_id;"),
            "dingtalk:ding-tenant:first-admin:admin",
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT count(*) FROM totp_bindings UNION ALL "
                  "SELECT count(*) FROM admin_sessions;"),
            "0\n0",
        )

        with self.subTest(admission="DINGTALK"):
            self.run_admission_fixture(
                "DINGTALK", "test_should_run_dingtalk_admission_from_bootstrap_to_logout_over_http_and_pb"
            )

    def test_should_bind_only_the_configured_feishu_first_admin(self):
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "0")
        self.database.verify_target()
        env = server_environment(self.database.dsn)
        env.update(
            ENTERPRISE_PROVIDER="feishu",
            FEISHU_TENANT_KEY="feishu-tenant",
            FEISHU_APP_ID="cli_fixture",
            FEISHU_APP_SECRET="feishu-fixture-credential",
        )

        def bootstrap(user_id, option="--feishu-user-id", **overrides):
            return subprocess.run(
                [str(BINARY), "admin:bootstrap", option, user_id,
                 "--display-name", "飞书首位管理员"],
                env={**env, **overrides}, capture_output=True, text=True, timeout=30,
            )

        self.assertNotEqual(bootstrap("first-admin", option="--wecom-user-id").returncode, 0)
        self.assertNotEqual(bootstrap("first-admin", option="--dingtalk-user-id").returncode, 0)
        self.assertNotEqual(bootstrap("first admin").returncode, 0)
        self.assertNotEqual(bootstrap("first-admin", FEISHU_TENANT_KEY="").returncode, 0)
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "0")
        result = bootstrap("first-admin")
        self.assertEqual(result.returncode, 0, _last_line(result.stderr))
        self.assertEqual(bootstrap("first-admin").returncode, 0)
        self.assertNotEqual(bootstrap("another-admin").returncode, 0)
        self.assertEqual(
            fetch(self.database.dsn, "SELECT subject || ':' || role_id FROM users JOIN user_roles "
                  "ON users.id = user_roles.user_id;"),
            "feishu:feishu-tenant:first-admin:admin",
        )
        self.assertEqual(
            fetch(self.database.dsn, "SELECT count(*) FROM totp_bindings UNION ALL "
                  "SELECT count(*) FROM admin_sessions;"),
            "0\n0",
        )
        with self.subTest(admission="FEISHU"):
            self.run_admission_fixture(
                "FEISHU", "test_should_run_feishu_admission_and_returning_totp_over_http_and_pb"
            )

    def test_should_replay_wecom_admission_and_session(self):
        if os.environ.get("WEARBASE_TEST_WECOM_FLOW") != "1":
            self.skipTest("enable the WeCom fixture with WEARBASE_TEST_WECOM_FLOW=1")
        result = self.bootstrap("first-admin")
        self.assertEqual(result.returncode, 0, _last_line(result.stderr))
        self.run_admission_fixture(
            "WECOM", "test_should_replay_wecom_admission_and_sessions_over_http_and_pb"
        )

    def run_admission_fixture(self, provider, test):
        flag = f"WEARBASE_TEST_{provider}_FLOW"
        if os.environ.get(flag) != "1":
            self.skipTest(f"enable the {provider} fixture with {flag}=1")
        self.database.verify_target()
        redis = local_redis()
        self.assertIn(urlsplit(redis).hostname, ("127.0.0.1", "localhost"),
                      f"{provider} fixtures require an isolated local Redis URL")
        env = clean_environment(**{
            f"WEARBASE_{provider}_TEST_DATABASE_URL": self.database.dsn,
            f"WEARBASE_{provider}_TEST_REDIS_URL": redis,
            f"WEARBASE_{provider}_TEST_RUN_ID": self.database.run_id,
        })
        result = subprocess.run(
            ["cargo", "test", "--offline", "--locked", "-p", "wearbase-server", "--lib",
             test, "--", "--ignored"],
            cwd=Path(__file__).resolve().parents[3], env=env, check=True, timeout=180,
            stdout=subprocess.PIPE, text=True,
        )
        self.assertIn("1 passed; 0 failed", result.stdout, f"{provider} library fixture did not run")

    def test_should_allow_only_one_concurrent_first_admin(self):
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(self.bootstrap, ("first-admin", "another-admin")))
        self.assertEqual(sum(result.returncode == 0 for result in results), 1,
                         [_last_line(result.stderr) for result in results])
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM users;"), "1")
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM user_roles;"), "1")


class PgAcceptanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global SERVER_ADDRESS
        if not ADMIN_URL:
            raise unittest.SkipTest("set WEARBASE_TEST_PG_ADMIN_URL to run the PostgreSQL acceptance")
        candidate_problem = _candidate_binary_problem()
        if candidate_problem is not None:
            raise AssertionError(f"cannot start the PostgreSQL acceptance: {candidate_problem}")
        cls.database = IsolatedDatabase.create(ADMIN_URL)
        try:
            migrate(cls.database)
            cls.directory = tempfile.TemporaryDirectory()
            cls.process, SERVER_ADDRESS = start_server(cls.database, cls.directory.name)
        except Exception:
            cls.database.drop()
            raise

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "process", None) is not None:
            cls.process.terminate()
            try:
                cls.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                cls.process.kill()
                cls.process.wait()
        if getattr(cls, "directory", None) is not None:
            cls.directory.cleanup()
        if getattr(cls, "database", None) is not None:
            cls.database.drop()

    def setUp(self):
        self.database.verify_target()
        seed(self.database)

    def test_should_persist_only_keyed_test_sms_digests_and_consume_failed_attempts(self):
        key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name,
            WEARBASE_INTEGRATION_FIXTURES="true", APP_KEY=key)
        self.addCleanup(self.stop_quota_process, process)

        def sms(method, fields, status=200):
            response, raw = http_request("POST", f"/api/admin/v1/NotificationService/{method}", fields, address=address)
            self.assertEqual(response.status, status, envelope(raw))
            return envelope(raw).get("data")

        sms("SetChannelConfig", {"provider": "ALIYUN_SMS", "credentialRef": "fixture", "expectedRevision": "0"})
        sms("SaveTemplate", {"expectedRevision": "0", "template": {
            "provider": "ALIYUN_SMS", "templateId": "fixture-otp", "providerTemplateId": "SMS_123456",
            "text": "验证码 {{code}}", "variables": ["code"],
        }})
        scene = sms("SaveSmsScene", {"expectedRevision": "0", "scene": {
            "name": "测试验证码", "provider": "ALIYUN_SMS", "templateId": "fixture-otp",
            "ttlSeconds": 300, "resendSeconds": 60, "maxAttempts": 2,
        }})
        self.assertTrue(sms("ListSmsScenes", {}).get("fixtureTestsAvailable"))
        target = "13800000000"
        payload = {"sceneId": scene["id"], "target": target}
        issued = sms("StartSmsSceneTest", payload)
        self.assertEqual(set(issued.keys()), {"challengeId", "expiresAt", "resendAt"})
        challenge_id = issued["challengeId"]
        stored = fetch(self.database.dsn,
            "SELECT target_digest || ':' || code_digest FROM admin_sms_scene_challenges "
            f"WHERE id = {sql_literal(challenge_id)};")
        target_digest, code_digest = stored.split(":")
        self.assertNotIn(target, stored)
        self.assertRegex(target_digest, r"^[0-9a-f]{64}$")
        self.assertRegex(code_digest, r"^[0-9a-f]{64}$")

        def digest(code):
            payload = "\0".join(["sms-scene-code-v1", scene["id"], challenge_id, code, ""]).encode()
            return hmac.new(key.encode(), payload, hashlib.sha256).hexdigest()
        wrong = "000001" if hmac.compare_digest(code_digest, digest("000000")) else "000000"
        verify = {"sceneId": scene["id"], "challengeId": challenge_id, "code": wrong}
        sms("VerifySmsSceneTest", verify, 400)
        sms("VerifySmsSceneTest", verify, 401)
        self.assertEqual(fetch(self.database.dsn,
            f"SELECT attempts FROM admin_sms_scene_challenges WHERE id = {sql_literal(challenge_id)};"), "0")
        sms("StartSmsSceneTest", {**payload, "target": "13900000000"}, 503)
        sms("StartSmsSceneTest", {**payload, "target": "13900000000"}, 429)
        run_psql(self.database.dsn, """
            DELETE FROM role_permissions WHERE role_id='admin' AND permission_code='notification:test';
        """)
        self.assertFalse(sms("ListSmsScenes", {}).get("fixtureTestsAvailable"))
        sms("StartSmsSceneTest", payload, 403)

    def test_should_persist_sms_scene_metadata_and_distinct_audit(self):
        root = "/api/admin/v1/NotificationService/"
        response, raw = http_request("POST", root + "SaveTemplate", {"expectedRevision": "0", "template": {
            "provider": "TENCENT_SMS", "templateId": "login-otp", "providerTemplateId": "123456",
            "text": "验证码 {{code}}", "variables": ["code"],
        }})
        self.assertEqual(response.status, 200, envelope(raw))
        response, raw = http_request("POST", root + "SaveSmsScene", {"expectedRevision": "0", "scene": {
            "name": "设备验证", "provider": "TENCENT_SMS", "templateId": "login-otp",
            "ttlSeconds": 300, "resendSeconds": 60, "maxAttempts": 5,
        }})
        self.assertEqual(response.status, 200, envelope(raw))
        scene = envelope(raw)["data"]
        request_id = response.getheader("X-Request-Id")
        self.assertEqual(fetch(self.database.dsn,
            f"SELECT method FROM admin_audit_events WHERE request_id = {sql_literal(request_id)};"),
            "AUDIT_METHOD_SAVE_SMS_SCENE")

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name)
        self.addCleanup(self.stop_quota_process, process)
        response, raw = http_request("POST", root + "ListSmsScenes", {}, address=address)
        self.assertEqual(response.status, 200, envelope(raw))
        data = envelope(raw)["data"]
        self.assertEqual(data["items"], [scene])
        self.assertEqual([template["templateId"] for template in data["templates"]], ["login-otp"])

    def test_should_persist_named_storage_locations_and_audit_across_processes(self):
        def save(change, expected=200):
            response, raw = http_request("POST", "/api/admin/v1/StorageService/SaveTopology", change)
            self.assertEqual(response.status, expected, envelope(raw))
            return response, envelope(raw).get("data")

        response, catalog = save({"expectedRevision": "0", "bucket": {
            "provider": "COS", "name": "archive-1250000000", "region": "ap-guangzhou",
        }})
        bucket = catalog["buckets"][0]["id"]
        _, catalog = save({"expectedRevision": "1", "location": {
            "name": "设备日志", "bucketId": bucket, "prefix": "devices",
        }})
        location = catalog["locations"][0]["id"]
        self.assertEqual(fetch(self.database.dsn, f"SELECT prefix FROM admin_storage_locations WHERE id = {sql_literal(location)};"), "devices/")
        request_id = response.getheader("X-Request-Id")
        self.assertEqual(fetch(self.database.dsn,
            f"SELECT method FROM admin_audit_events WHERE request_id = {sql_literal(request_id)};"),
            "AUDIT_METHOD_SET_STORAGE_CONFIG")

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name)
        self.addCleanup(self.stop_quota_process, process)
        response, raw = pb_request("/pb/admin/v1/StorageService/GetTopology", address=address)
        self.assertEqual(response.status, 200)
        self.assertEqual(first_str(parse(str_fields(parse(raw), 3)[0]), 1), location)
        save({"expectedRevision": "2", "deleteBucketId": bucket}, 400)
        save({"expectedRevision": "2", "deleteLocationId": location})
        save({"expectedRevision": "3", "deleteBucketId": bucket})

    def test_should_disable_and_reenable_user_without_reusing_sessions(self):
        run_psql(self.database.dsn, """
            INSERT INTO admin_sessions (token, public_id, user_id, permissions, csrf_token, expires_at)
            VALUES ('user-directory-session', 'user-directory-public', 'uA', 'user:read',
                    'user-directory-csrf', 4102444800);
        """)
        response, raw = pb_request("/pb/admin/v1/IamService/UpdateUser",
            tag_bytes(1, b"uA") + tag_bytes(2, b"Edited User") + tag_bytes(5, b"DISABLED") + tag_varint(6, 1))
        self.assertEqual(response.status, 200)
        item = parse(raw)
        self.assertEqual(first_str(item, 2), "Edited User")
        self.assertEqual(first_str(item, 3), "DISABLED")
        self.assertEqual(first_varint(item, 5), 2)
        request_id = sql_literal(response.getheader("X-Request-Id"))
        self.assertEqual(fetch(self.database.dsn, f"SELECT method FROM admin_audit_events WHERE request_id = {request_id};"),
                         "AUDIT_METHOD_UPDATE_USER")
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM admin_sessions WHERE user_id = 'uA';"), "0")
        response, raw = http_request("POST", "/api/admin/v1/IamService/UpdateUser",
            {"userId": "uA", "displayName": "Edited User", "status": "ACTIVE", "expectedRevision": "2"})
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(envelope(raw)["data"]["roleIds"], ["viewer"])
        response, _ = http_request("GET", "/api/admin/v1/session",
            session_headers={"Cookie": "wb_session=user-directory-session"})
        self.assertEqual(response.status, 401)

    def test_should_order_reapplications_and_audit_initial_role_atomically(self):
        dsn = self.database.dsn

        def call(method, body, headers=None, status=200):
            response, raw = http_request("POST", "/api/admin/v1/" + method, body, headers)
            self.assertEqual(response.status, status, envelope(raw).get("msg"))
            return response, envelope(raw).get("data", {})

        def proof():
            response, start = call("AuthService/StartLogin", {"purpose": "APPLY"})
            _, profile = call("AuthService/CompleteEnterpriseLogin",
                {"state": start["state"], "code": "reviewer-code"},
                {"Cookie": "wb_login_nonce=" + cookies_of(response)["wb_login_nonce"]})
            return profile["applicationProof"]

        def apply(status=200):
            _, result = call("AccessService/Apply", {"applicationProof": proof(), "displayName": "New member"},
                             status=status)
            return result.get("applicationId")

        first = apply()
        self.assertEqual(apply(), first)
        response, _ = call("AccessService/Review", {"applicationId": first, "decision": "REJECT", "expectedRevision": "1"})
        _, events = call("AuditService/ListEvents", {"requestId": response.getheader("X-Request-Id")})
        self.assertEqual([row["method"] for row in events["items"]], ["AUDIT_METHOD_REVIEW_APPLICATION"])
        run_psql(dsn, "UPDATE access_applications SET created_at = NULL WHERE status = 'REJECTED'")
        second = apply()
        _, latest = call("AccessService/GetApplication", {"applicationProof": proof()}, {"Cookie": ""})
        self.assertEqual(latest["applicationId"], second)
        _, listing = call("AccessService/ListApplications", {"pageSize": 1})
        self.assertEqual(listing["items"][0]["applicationId"], second)
        self.assertTrue(listing["items"][0].get("submittedAt"))
        approve = tag_bytes(1, second.encode()) + tag_varint(2, 1) + tag_bytes(3, b"viewer") + tag_varint(5, 1)
        review = "/pb/admin/v1/AccessService/Review"
        run_psql(dsn, """ALTER TABLE admin_audit_events ADD CONSTRAINT fail_application_audit
            CHECK (method <> 'AUDIT_METHOD_REVIEW_APPLICATION' OR business_code <> 200) NOT VALID""")
        try:
            self.assertEqual(pb_request(review, approve)[0].status, 503)
            self.assertEqual(fetch(dsn, "SELECT count(*) FROM users WHERE subject='admin_reviewer'"), "0")
            self.assertEqual(fetch(dsn, "SELECT count(*) FROM user_roles WHERE user_id='admin_reviewer'"), "0")
            self.assertEqual(fetch(dsn, "SELECT revision FROM access_applications WHERE status='PENDING'"), "1")
        finally:
            run_psql(dsn, "ALTER TABLE admin_audit_events DROP CONSTRAINT fail_application_audit")
        response, _ = pb_request(review, approve)
        self.assertEqual(response.status, 200)
        request_id = response.getheader("X-Request-Id")
        self.assertTrue(request_id)
        _, events = call("AuditService/ListEvents", {"requestId": request_id})
        self.assertEqual([(row["method"], row["businessCode"]) for row in events["items"]],
                         [("AUDIT_METHOD_REVIEW_APPLICATION", 200)])
        _, users = call("IamService/ListUsers", {})
        user = next(row for row in users["items"] if row["userId"] == "admin_reviewer")
        self.assertEqual((user["revision"], user["roleIds"]), ("2", ["viewer"]))
        apply(409)
        change = {"userId": "admin_reviewer", "displayName": "New member", "status": "DISABLED"}
        call("IamService/UpdateUser", {**change, "expectedRevision": "1"}, status=409)
        call("IamService/UpdateUser", {**change, "expectedRevision": "2"})
        apply(409)

    def test_should_reject_stale_provisioning_but_allow_closing_legacy_application(self):
        dsn = self.database.dsn
        run_psql(dsn, """
            UPDATE users SET status='DISABLED' WHERE id='uA';
            INSERT INTO access_applications(id, subject, display_name, status, revision)
            SELECT 'legacy', subject, 'Legacy', 'PENDING', 1 FROM users WHERE id='uA';
        """)
        route = "/api/admin/v1/AccessService/Review"
        decision = {"applicationId": "legacy", "expectedRevision": "1"}
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name, REVIEW_CONFIRMATION="true")
        self.addCleanup(self.stop_quota_process, process)
        for server in (address, SERVER_ADDRESS):
            response, raw = http_request("POST", route, {**decision, "decision": "APPROVE", "roleId": "viewer"},
                                         address=server)
            self.assertEqual((response.status, envelope(raw)["code"]), (409, 40902))
        self.assertEqual(fetch(dsn, "SELECT count(*) FROM admin_confirmations"), "0")
        self.assertEqual(fetch(dsn, "SELECT status FROM users WHERE id='uA'"), "DISABLED")
        self.assertEqual(fetch(dsn, "SELECT status FROM access_applications WHERE id='legacy'"), "PENDING")
        reject = {**decision, "decision": "REJECT"}
        response, raw = http_request("POST", route, reject, address=address)
        self.assertEqual((response.status, envelope(raw)["code"]), (409, 40901))
        preview_id = sql_literal(response.getheader("X-Request-Id"))
        self.assertEqual(fetch(dsn, f"SELECT count(*) FROM admin_audit_events WHERE request_id={preview_id}"), "0")
        reject["confirmationToken"] = envelope(raw)["data"]["confirmationToken"]
        self.assertEqual(http_request("POST", route, reject, address=address)[0].status, 200)
        self.assertEqual(fetch(dsn, "SELECT status FROM access_applications WHERE id='legacy'"), "REJECTED")

    def test_should_list_and_provision_departments_through_json_and_protobuf(self):
        base = "/api/admin/v1/"
        response, raw = http_request("POST", base + "AccessService/SaveDepartment", {"name": "Operations"})
        self.assertEqual(response.status, 200, raw)
        department_id = envelope(raw)["data"]["id"]
        audit_id = response.getheader("X-Request-Id")
        response, raw = http_request("POST", base + "AuditService/ListEvents", {"requestId": audit_id})
        self.assertEqual(response.status, 200, raw)
        result = envelope(raw)["data"]["items"]
        self.assertEqual([row["method"] for row in result], ["AUDIT_METHOD_SAVE_DEPARTMENT"])

        department = sql_literal(department_id)
        run_psql(self.database.dsn, f"""
            INSERT INTO access_applications(id, subject, display_name, status, revision, department_id, created_at)
            VALUES ('dept-app-1', 'dept-fixture', 'Department Fixture', 'PENDING', 1, {department}, now()),
                   ('dept-app-2', 'other-fixture', 'Other Fixture', 'PENDING', 1, NULL, now());
        """)
        response, raw = http_request("POST", base + "AccessService/ListApplications",
                                     {"status": "PENDING", "search": "Department", "pageSize": 1})
        self.assertEqual(response.status, 200, raw)
        listed = envelope(raw)["data"]["items"]
        self.assertEqual([(row["applicationId"], row["departmentId"]) for row in listed], [("dept-app-1", department_id)])
        self.assertTrue(listed[0]["submittedAt"])
        response, raw = http_request("POST", base + "AccessService/Review",
                                     {"applicationId": "dept-app-1", "expectedRevision": "1", "decision": "APPROVE"})
        self.assertEqual(response.status, 200, raw)
        response, raw = pb_request("/pb/admin/v1/AccessService/Review",
                                   tag_bytes(1, b"dept-app-1") + tag_varint(2, 1) + tag_varint(5, 1))
        self.assertEqual(response.status, 409)
        self.assertEqual(pb_business(raw)["code"], 40902)
        conflict_id = sql_literal(response.getheader("X-Request-Id"))
        self.assertEqual(fetch(self.database.dsn, f"""
            SELECT method, actor_user_id, business_code FROM admin_audit_events WHERE request_id={conflict_id}
        """), "AUDIT_METHOD_REVIEW_APPLICATION|admin|40902")
        self.assertEqual(fetch(self.database.dsn,
            "SELECT revision FROM access_applications WHERE id = 'dept-app-1'"), "2")
        self.assertEqual(fetch(self.database.dsn, "SELECT department_id FROM users WHERE id = 'dept-fixture'"), department_id)

        response, raw = pb_request("/pb/admin/v1/AccessService/ListDepartments")
        self.assertEqual(response.status, 200)
        listed = parse(first_bytes(parse(raw), 1))
        self.assertEqual(first_str(listed, 1), department_id)
        self.assertEqual(first_varint(listed, 5), 1)
        response, raw = http_request("POST", base + "AccessService/SaveDepartment",
                                     {"id": department_id, "expectedRevision": "1", "delete": True})
        self.assertEqual(response.status, 409, raw)

    def test_should_persist_smtp_relay_acceptance_separately(self):
        overrides = {
            "APP_KEY": "base64:" + base64.b64encode(os.urandom(32)).decode("ascii"),
            "WEARBASE_INTEGRATION_FIXTURES": "true",
        }
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name, **overrides)
        self.addCleanup(self.stop_quota_process, process)

        def rpc(method, fields, status=200):
            response, raw = http_request("POST", f"/api/admin/v1/NotificationService/{method}", fields, address=address)
            self.assertEqual(response.status, status, method)
            self.assertNotIn("smtp-db-fixture", raw.decode())
            return envelope(raw).get("data")

        settings = {
            "host": "smtp.example.test", "port": 465, "sender": "mailer@example.test",
            "allowedTestEmails": ["success@smtp.example.test"],
        }
        draft = {"provider": "SMTP", "credentialRef": "console-managed", "expectedRevision": "0"}
        replacement = {"settings": settings, "credentials": {
            "username": "smtp-db-fixture-user", "password": "smtp-db-fixture-password",
        }}
        config = rpc("SetChannelConfig", {**draft, "smtpConnection": replacement})
        self.assertEqual(config["managedSmtp"], settings)
        where = " FROM admin_integration_configs WHERE provider = 7"
        sealed = fetch(self.database.dsn, "SELECT managed_smtp_ciphertext" + where)
        self.assertTrue(sealed)
        self.assertNotIn("smtp-db-fixture", sealed)

        self.stop_quota_process(process)
        process, address = start_server(self.database, directory.name, **overrides)
        self.addCleanup(self.stop_quota_process, process)
        config = rpc("GetChannelConfig", {"provider": "SMTP"})
        self.assertEqual(config["managedSmtp"], settings)

        draft["expectedRevision"] = "1"
        rpc("SetChannelConfig", {**draft, "smtpConnection": {
            "settings": {**settings, "port": 2465},
        }}, 400)
        pb_settings = b"".join((
            tag_bytes(1, settings["host"].encode()), tag_varint(2, settings["port"]),
            tag_bytes(3, settings["sender"].encode()), tag_bytes(4, b"WearBase"),
            tag_bytes(5, settings["allowedTestEmails"][0].encode()),
        ))
        response, body = pb_request("/pb/admin/v1/NotificationService/SetChannelConfig",
                                    tag_varint(1, 7) + tag_bytes(2, b"console-managed") + tag_varint(3, 1)
                                    + tag_bytes(6, tag_bytes(1, pb_settings)), address=address)
        self.assertEqual(response.status, 200)
        self.assertEqual(first_varint(parse(body), 3), 2)
        self.assertNotIn(b"smtp-db-fixture", body)
        self.assertEqual(rpc("GetChannelConfig", {"provider": "SMTP"})["managedSmtp"]["senderName"], "WearBase")

        rpc("SaveTemplate", {"expectedRevision": "0", "template": {
            "provider": "SMTP", "templateId": "smtp-preview", "subject": "Hello {{name}}",
            "text": "Hello {{name}}", "html": "<p>Hello {{name}}</p>", "variables": ["name"],
        }})
        target = "success@smtp.example.test"
        rpc("SendTest", {"provider": "SMTP", "templateId": "smtp-preview",
                         "variables": {"name": "WearBase"}, "target": "outside@example.test"}, 400)
        result = rpc("SendTest", {"provider": "SMTP", "templateId": "smtp-preview",
                                "variables": {"name": "WearBase"}, "target": target})
        self.assertEqual(result["status"], "ACCEPTED")
        self.assertNotIn(target, json.dumps(result))
        record = sql_literal(result["recordId"])
        self.assertEqual(fetch(self.database.dsn, f"SELECT status FROM admin_integration_results WHERE id = {record};"), "ACCEPTED")
        legacy = {"provider": "SMTP", "templateId": "smtp-preview",
                  "variables": {"name": "WearBase"}, "target": target}
        self.assertEqual(rpc("SendTest", legacy)["recordId"], result["recordId"])
        run_psql(self.database.dsn, f"UPDATE admin_integration_results SET occurred_at = occurred_at - 61 WHERE id = {record};")
        self.assertNotEqual(rpc("SendTest", legacy)["recordId"], result["recordId"])
        response, body = pb_request("/pb/admin/v1/NotificationService/GetResult",
                                    tag_bytes(1, result["recordId"].encode()), address=address)
        self.assertEqual(response.status, 200)
        self.assertEqual(first_str(parse(body), 4), "ACCEPTED")
        self.assertNotIn(target.encode(), body)

    def test_should_clear_domestic_sms_number_after_final_receipt(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        settings = {"WEARBASE_INTEGRATION_FIXTURES": "true",
                    "APP_KEY": "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")}
        process, address = start_server(self.database, directory.name, **settings)
        self.addCleanup(self.stop_quota_process, process)
        second_dir = tempfile.TemporaryDirectory()
        self.addCleanup(second_dir.cleanup)
        second, second_address = start_server(self.database, second_dir.name, **settings)
        self.addCleanup(self.stop_quota_process, second)

        def rpc(method, fields, expected=200):
            response, raw = http_request("POST", f"/api/admin/v1/NotificationService/{method}", fields, address=address)
            self.assertEqual(response.status, expected, method)
            return envelope(raw)

        for provider, template_id, number, terminal in (
            ("ALIYUN_SMS", "SMS_123456", "13800000000", "SUCCEEDED"),
            ("TENCENT_SMS", "123456", "+8613900000000", "FAILED"),
        ):
            with self.subTest(provider=provider):
                rpc("SetChannelConfig", {"provider": provider, "credentialRef": "fixture", "expectedRevision": "0"})
                rpc("SaveTemplate", {"expectedRevision": "0", "template": {
                    "provider": provider, "templateId": "test", "providerTemplateId": template_id,
                    "text": "验证码 {{code}}", "variables": ["code"],
                }})
                request = {"provider": provider, "templateId": "test", "variables": {"code": "123456"}}
                blocked = rpc("SendTest", {**request, "target": "+8613700000000"}, 400)
                self.assertEqual(blocked["code"], 40001)
                body = {**request, "target": number, "idempotencyKey": secrets.token_hex(16)}
                def submit(server):
                    response, raw = http_request("POST", "/api/admin/v1/NotificationService/SendTest",
                                                 body, address=server)
                    self.assertEqual(response.status, 200)
                    return envelope(raw)["data"]
                with ThreadPoolExecutor(max_workers=2) as pool:
                    result, retry = pool.map(submit, [address, second_address])
                self.assertEqual(result["recordId"], retry["recordId"])
                self.assertEqual(fetch(self.database.dsn,
                    "SELECT count(*) FROM admin_integration_results WHERE operation='SEND' "
                    f"AND provider={5 if provider == 'ALIYUN_SMS' else 6}"), "1")
                self.assertEqual(result["status"], "PENDING")
                self.assertNotIn(number.removeprefix("+86"), json.dumps(result))
                record = sql_literal(result["recordId"])
                where = f" FROM admin_integration_results WHERE id = {record};"
                self.assertEqual(fetch(self.database.dsn, "SELECT (sms_target_ciphertext IS NOT NULL)" + where), "t")
                self.assertEqual(fetch(self.database.dsn, "SELECT (target LIKE '%" + number.removeprefix("+86") + "%')" + where), "f")
                wire = tag_bytes(1, result["recordId"].encode())
                self.assertEqual(pb_request("/pb/admin/v1/StorageService/GetResult", wire, address=address)[0].status, 404)
                # A temporary profile lookup failure must preserve the pending receipt for a later read.
                update = "UPDATE admin_integration_results SET credential_ref = {} WHERE id = " + record
                run_psql(self.database.dsn, update.format("'missing'"))
                try:
                    self.assertEqual(rpc("GetResult", {"recordId": result["recordId"]})["data"]["status"], "PENDING")
                finally:
                    run_psql(self.database.dsn, update.format("'fixture'"))
                if provider == "ALIYUN_SMS":
                    response, raw = pb_request("/pb/admin/v1/NotificationService/GetResult", wire, address=second_address)
                    self.assertEqual(response.status, 200)
                    self.assertEqual(first_str(parse(raw), 4), terminal)
                resolved = rpc("GetResult", {"recordId": result["recordId"]})["data"]
                self.assertEqual(resolved["status"], terminal)
                self.assertEqual(submit(second_address), resolved)
                changed = {**body, "variables": {"code": "000000"}}
                self.assertEqual(rpc("SendTest", changed, 400)["data"]["fields"],
                                 [{"field": "idempotencyKey", "reason": "reused"}])
                self.assertNotIn(number.removeprefix("+86"), json.dumps(resolved))
                self.assertEqual(fetch(self.database.dsn, "SELECT (sms_target_ciphertext IS NULL)" + where), "t")

    def test_should_persist_console_managed_storage_across_restart(self):
        run_psql(self.database.dsn, "UPDATE admin_step_up_policies SET required = true "
                 "WHERE operation IN ('SET_OSS_CONFIG', 'SET_COS_CONFIG');")
        overrides = {
            "APP_KEY": "base64:" + base64.b64encode(os.urandom(32)).decode("ascii"),
            "WEARBASE_INTEGRATION_FIXTURES": "true",
        }
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name, **overrides)
        self.addCleanup(self.stop_quota_process, process)
        headers, _, _ = self._bind_admin(address)
        json_base = "/api/admin/v1/"
        pb_base = "/pb/admin/v1/"
        set_config = "StorageService/SetProviderConfig"
        get_config = "StorageService/GetProviderConfig"
        providers = (
            ("OSS", 1, "cn-shenzhen", "console-oss-test"),
            ("COS", 2, "ap-beijing", "console-cos-test-1250000000"),
        )
        metadata = {}
        credential_values = {}

        def assert_hidden(raw):
            self.assertFalse(any(value in raw for values in credential_values.values() for value in values),
                             "response exposed credential material")

        def rpc(method, payload, *, auth=None, status=200):
            response, raw = http_request("POST", json_base + method, payload, auth, address=address)
            assert_hidden(raw)
            self.assertEqual(response.status, status, method)
            return envelope(raw)

        def pb_rpc(method, payload, *, auth=None):
            response, raw = pb_request(pb_base + method, payload, auth, address=address)
            assert_hidden(raw)
            self.assertEqual(response.status, 200, method)
            return parse(raw)

        def assert_json_config(config, provider):
            self.assertEqual(config["provider"], provider)
            self.assertEqual(config["credentialRef"], "console-managed")
            self.assertEqual(config["revision"], "1")
            self.assertTrue(config["managedStorageAllowed"])
            self.assertTrue(config["managedStorage"] == metadata[provider],
                            f"{provider} returned unexpected managed metadata")

        def assert_pb_config(fields, provider, wire_provider):
            self.assertEqual(first_varint(fields, 1), wire_provider)
            self.assertEqual(first_str(fields, 2), "console-managed")
            self.assertEqual(first_varint(fields, 3), 1)
            self.assertEqual(first_varint(fields, 6), 1)
            public = sorted(parse(first_bytes(fields, 5) or b""))
            self.assertTrue(public == [
                (field, 2, metadata[provider][name].encode())
                for field, name in ((1, "region"), (2, "bucket"), (3, "objectPrefix"))
            ], f"{provider} returned unexpected PB metadata")

        for provider, wire_provider, region, bucket in providers:
            metadata[provider] = {"region": region, "bucket": bucket, "objectPrefix": "console-test/"}
            credentials = {
                "accessKeyId": secrets.token_hex(16),
                "secretAccessKey": secrets.token_hex(24),
                "sessionToken": secrets.token_hex(24),
            }
            credential_values[provider] = [value.encode() for value in credentials.values()]
            draft = {"provider": provider, "credentialRef": "console-managed", "expectedRevision": "0",
                     "storageConnection": {**metadata[provider], "credentials": credentials}}

            if provider == "OSS":
                payload = pb_managed_storage_draft(draft, wire_provider, 5)
                assert_pb_config(pb_rpc(set_config, payload, auth=headers), provider, wire_provider)
            else:
                saved = rpc(set_config, draft, auth=headers)
                assert_json_config(saved["data"], provider)

            sealed = fetch(self.database.dsn, "SELECT managed_storage_ciphertext "
                           f"FROM admin_integration_configs WHERE provider = {wire_provider};").encode()
            self.assertTrue(sealed, f"{provider} is missing persisted ciphertext")
            public_and_private = credential_values[provider] + [value.encode() for value in metadata[provider].values()]
            self.assertFalse(any(value in sealed for value in public_and_private),
                             f"{provider} stored plaintext connection data")
            decoded = base64.b64decode(sealed, validate=True)
            payload = json.loads(decoded)
            self.assertTrue(payload.get("iv") and payload.get("value") and (payload.get("mac") or payload.get("tag")),
                            f"{provider} is missing the authenticated Laravel payload")
            ciphertext = base64.b64decode(payload["value"], validate=True)
            self.assertFalse(any(value in decoded or value in ciphertext for value in public_and_private),
                             f"{provider} stored connection data in base64 without encryption")

        self.stop_quota_process(process)
        process, address = start_server(self.database, directory.name, **overrides)
        self.addCleanup(self.stop_quota_process, process)

        object_contents = {provider: base64.b64encode(provider.encode()).decode() for provider, *_ in providers}
        for provider, wire_provider, _, _ in providers:
            config = rpc(get_config, {"provider": provider})
            assert_json_config(config["data"], provider)
            assert_pb_config(pb_rpc(get_config, tag_varint(1, wire_provider)), provider, wire_provider)

            written = rpc("StorageService/PutTestObject", {
                "provider": provider, "objectKey": "after-restart", "content": object_contents[provider],
            })
            self.assertEqual(written["data"]["result"]["status"], "SUCCEEDED")

        for provider, _, _, _ in providers:
            result = rpc("StorageService/GetTestObject", {"provider": provider, "objectKey": "after-restart"})["data"]
            self.assertEqual(result["result"]["status"], "SUCCEEDED")
            self.assertEqual(result["content"], object_contents[provider])

    def test_should_store_and_prune_integration_results_independently(self):
        overrides = {
            "WEARBASE_INTEGRATION_FIXTURES": "true",
            "STORAGE_RESULT_RETENTION_DAYS": "1",
        }
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name, **overrides)
        self.addCleanup(process.wait, 10)
        self.addCleanup(process.terminate)

        def rpc(method, payload, expected=200):
            response, raw = http_request("POST", f"/api/admin/v1/{method}", payload, address=address)
            self.assertEqual(response.status, expected, raw)
            return response, envelope(raw).get("data")

        run_psql(self.database.dsn, "UPDATE admin_step_up_policies SET required = true WHERE operation = 'SET_OSS_CONFIG';")
        oss = {"provider": "OSS", "credentialRef": "fixture", "expectedRevision": "0"}
        headers, _, _ = self._bind_admin(address)
        response, raw = pb_request("/pb/admin/v1/StorageService/SetProviderConfig", message([
            tag_varint(1, 1), tag_bytes(2, b"fixture"),
        ]), headers, address=address)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 3), 1)
        _, audited = rpc("AuditService/ListEvents", {"requestId": response.getheader("X-Request-Id")})
        self.assertEqual(audited["items"][0]["method"], "AUDIT_METHOD_SET_STORAGE_CONFIG")
        _, config = rpc("StorageService/SetProviderConfig", {
            "provider": "COS", "credentialRef": "fixture", "expectedRevision": "0",
        })
        self.assertEqual(config["revision"], "1")
        _, config = rpc("NotificationService/SetChannelConfig", {
            "provider": "AWS_SMS", "credentialRef": "fixture", "expectedRevision": "0",
        })
        self.assertEqual(config["revision"], "1")
        _, template = rpc("NotificationService/SaveTemplate", {
            "expectedRevision": "0", "template": {"provider": "AWS_SMS", "templateId": "expiry",
                "text": "Hello {{name}}", "variables": ["name"]},
        })
        self.assertEqual(template["revision"], "1")

        content = base64.b64encode(b"wearbase-integration-fixture").decode()
        storage_results = []
        for provider in ("OSS", "COS"):
            payload = {"provider": provider, "objectKey": "retention-item"}
            _, written = rpc("StorageService/PutTestObject", {**payload, "content": content})
            _, read = rpc("StorageService/GetTestObject", payload)
            self.assertEqual((written["result"]["status"], read["result"]["status"]), ("SUCCEEDED", "SUCCEEDED"))
            self.assertEqual(read["content"], content)
            storage_results.append(read["result"]["recordId"])

        _, rejection = rpc("StorageService/PutTestObject", {
            "provider": "OSS", "objectKey": "reject-write", "content": content,
        })
        self.assertEqual(rejection["result"]["status"], "FAILED")
        rpc("StorageService/GetTestObject", {"provider": "OSS", "objectKey": "../escape"}, 400)

        notification_results = []
        for target, final in (("+14254147755", "SUCCEEDED"), ("+14254147167", "FAILED")):
            _, submitted = rpc("NotificationService/SendTest", {
                "provider": "AWS_SMS", "templateId": "expiry", "target": target,
                "variables": {"name": "fixture"},
            })
            self.assertEqual(submitted["status"], "PENDING")
            _, resolved = rpc("NotificationService/GetResult", {"recordId": submitted["recordId"]})
            self.assertEqual(resolved["status"], final)
            self.assertNotIn(target, json.dumps(resolved))
            notification_results.append(resolved["recordId"])

        _, unavailable = rpc("NotificationService/SendTest", {
            "provider": "AWS_SMS", "templateId": "expiry", "target": "+14254147970",
            "variables": {"name": "fixture"},
        }, 503)
        recovery_id = unavailable["integrationRecordId"]
        self.assertEqual(fetch(self.database.dsn, "SELECT status || ':' || (message_id IS NULL) "
            f"FROM admin_integration_results WHERE id = {sql_literal(recovery_id)};"), "PENDING:true")
        _, recovered = rpc("NotificationService/GetResult", {"recordId": recovery_id})
        self.assertEqual(recovered["status"], "SUCCEEDED")
        self.assertEqual(fetch(self.database.dsn, "SELECT status || ':' || (message_id IS NOT NULL) "
            f"FROM admin_integration_results WHERE id = {sql_literal(recovery_id)};"), "SUCCEEDED:true")

        old_storage, fresh_storage = storage_results
        old_notification, fresh_notification = notification_results
        adjustments = ((old_storage, 2), (old_notification, 91), (fresh_notification, 2))
        for record, age_days in adjustments:
            run_psql(self.database.dsn, "UPDATE admin_integration_results SET occurred_at = "
                     f"EXTRACT(EPOCH FROM NOW())::bigint - {age_days} * 86400 WHERE id = {sql_literal(record)};")

        for _ in range(2):
            pruned = subprocess.run([str(BINARY), "integration-results:prune"],
                env={**server_environment(self.database.dsn), **overrides},
                capture_output=True, text=True, timeout=30)
            self.assertEqual(pruned.returncode, 0, _last_line(pruned.stderr))
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM admin_integration_results WHERE id IN "
            f"({sql_literal(old_storage)}, {sql_literal(old_notification)});"), "0")

        for service, old, fresh in (("StorageService", old_storage, fresh_storage),
                                    ("NotificationService", old_notification, fresh_notification)):
            rpc(f"{service}/GetResult", {"recordId": old}, 404)
            _, data = rpc(f"{service}/GetResult", {"recordId": fresh})
            self.assertEqual(data["recordId"], fresh)
            response, raw = pb_request(f"/pb/admin/v1/{service}/GetResult", tag_bytes(1, old.encode()), address=address)
            self.assertEqual(response.status, 404, raw)
            response, raw = pb_request(f"/pb/admin/v1/{service}/GetResult", tag_bytes(1, fresh.encode()), address=address)
            self.assertEqual(response.status, 200, raw)
            self.assertEqual(first_str(parse(raw), 1), fresh)

    def test_should_share_interface_quota_across_redis_instances_and_transports(self):
        redis_url = os.environ.get("REDIS_URL")
        if not redis_url:
            self.skipTest("set REDIS_URL to exercise two processes against local Redis")
        self.assertIn(urlsplit(redis_url).hostname, ("127.0.0.1", "localhost"))
        run_psql(self.database.dsn, """
            INSERT INTO admin_sessions
            (token, public_id, user_id, permissions, csrf_token, expires_at)
            VALUES ('sess-reader', 'pub-reader', 'uA', 'user:read', 'reader-csrf', 4102444800);
        """)
        viewer = {"Cookie": "wb_session=sess-reader", "X-CSRF-Token": "reader-csrf"}
        options = {"RATE_LIMIT_STORE": "redis", "RATE_LIMIT_NAMESPACE": self.database.run_id}
        addresses = []
        for _ in range(2):
            directory = tempfile.TemporaryDirectory()
            self.addCleanup(directory.cleanup)
            process, address = start_server(self.database, directory.name, **options)
            self.addCleanup(self.stop_quota_process, process)
            addresses.append(address)
        json_address, pb_address = addresses
        endpoint = "IamService/ListUsers"
        set_path = "/api/admin/v1/RateLimitService/SetRule"
        json_path = "/api/admin/v1/" + endpoint
        pb_path = "/pb/admin/v1/" + endpoint
        set_rule = {"endpoint": endpoint, "expectedRevision": "0", "maxRequests": 2, "windowSeconds": 60}
        response, raw = http_request("POST", set_path, set_rule, address=json_address)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(envelope(raw)["data"]["revision"], "1")
        response, raw = pb_request("/pb/admin/v1/RateLimitService/GetRule",
                                   tag_bytes(1, endpoint.encode()), address=pb_address)
        self.assertEqual(response.status, 200, raw)
        rule = parse(raw)
        self.assertEqual((first_varint(rule, 2), first_varint(rule, 3), first_varint(rule, 4)), (2, 60, 1))

        # Leave time for every worker to enter the same Redis-aligned window.
        remaining = 60 - time.time() % 60
        if remaining < 3:
            time.sleep(remaining + 0.1)

        def invoke(attempt):
            if attempt % 2 == 0:
                return ("json", *http_request("POST", json_path, address=json_address))
            return ("pb", *pb_request(pb_path, session_headers=viewer, address=pb_address))

        with ThreadPoolExecutor(max_workers=8) as workers:
            results = list(workers.map(invoke, range(8)))
        self.assertEqual(sorted(response.status for _, response, _ in results), [200, 200] + [429] * 6)
        waits = []
        for transport, response, raw in results:
            if response.status == 200:
                continue
            if transport == "json":
                error = envelope(raw)
                code, scope, wait = error["code"], error["data"]["scope"], error["data"]["retryAfterSeconds"]
            else:
                status = parse(raw)
                self.assertEqual(first_varint(status, 1), 8)
                business = parse(first_bytes(parse(first_bytes(status, 3)), 2))
                detail = parse(first_bytes(business, 5))
                code, scope, wait = first_varint(business, 1), first_str(detail, 2), first_varint(detail, 1)
            self.assertEqual((code, scope), (42901, "ENDPOINT"))
            self.assertEqual(response.getheader("Retry-After"), str(wait))
            waits.append(wait)
        self.assertLessEqual(max(waits) - min(waits), 1)
        response, raw = http_request("POST", "/api/admin/v1/IamService/ListRoles", address=pb_address)
        self.assertEqual(response.status, 200, raw)

        # Revisions are checked across processes. A short rule tests real expiry.
        response, raw = http_request("POST", set_path, set_rule, address=pb_address)
        self.assertEqual(response.status, 409, raw)
        response, raw = http_request("POST", set_path, {
            **set_rule, "expectedRevision": "1", "maxRequests": 1, "windowSeconds": 4,
        }, address=pb_address)
        self.assertEqual(response.status, 200, raw)
        remaining = 4 - time.time() % 4
        if remaining < 1:
            time.sleep(remaining + 0.1)
        self.assertEqual(invoke(0)[1].status, 200)
        _, denied, raw = invoke(1)
        self.assertEqual(denied.status, 429, raw)
        time.sleep(int(denied.getheader("Retry-After")))
        self.assertEqual(invoke(1)[1].status, 200)
        response, raw = http_request("POST", set_path, {
            "endpoint": endpoint, "expectedRevision": "2", "resetToDefault": True,
        }, address=json_address)
        self.assertEqual(response.status, 200, raw)
        restored = envelope(raw)["data"]
        self.assertEqual((restored["inherited"], restored["maxRequests"], restored["revision"]), (True, 1000, "3"))
        self.assertEqual(invoke(0)[1].status, 200)

    def _seed_incidents(self):
        incident_id = "a" * 32
        patch = "diff --git a/example.rs b/example.rs"
        digest = hashlib.sha256(patch.encode()).hexdigest()
        run_psql(self.database.dsn, f"""
            TRUNCATE wearbase_incident_notifications, wearbase_incidents;
            INSERT INTO wearbase_incidents (id, category, summary, version, created_at, updated_at,
                status, diagnosis, patch, base_commit, patch_sha256, revision, attempts, notify_pending)
            SELECT repeat(letter, 32), 'panic', 'worker', 'release', 1, 2, 'awaiting_review',
                   'example', {sql_literal(patch)}, repeat('c', 40), '{digest}', 3, 2, false
            FROM (VALUES ('a'), ('b')) AS inputs(letter);
            INSERT INTO wearbase_incidents (id, category, summary, version, created_at, updated_at, status)
            SELECT md5(n::text), 'http', 'route', 'release', 3, 3, 'diagnosed' FROM generate_series(1, 21) n;
        """)
        return incident_id, digest

    def test_should_roll_back_rotation_on_audit_failure_and_commit_only_once(self):
        dsn = self.database.dsn
        headers, _, _ = self._bind_admin()
        base = "/api/admin/v1/AuthService/"

        def call(method, body, session):
            response, raw = http_request("POST", base + method, body, session)
            self.assertEqual(response.status, 200, method)
            return response, envelope(raw)["data"]

        response, start = call("StartTotpReplacement", {}, headers)
        nonce = cookies_of(response)["wb_totp_replacement_nonce"]
        _, proof = call("VerifyTotpReplacementIdentity", {"state": start["state"], "code": "admin-code"},
                        {**headers, "Cookie": headers["Cookie"] + "; wb_totp_replacement_nonce=" + nonce})
        _, pending = call("BeginTotpReplacement", {"challenge": proof["challenge"]}, headers)
        device = {"ticket": pending["ticket"]}
        route = base + "ConfirmTotpReplacement"
        # The seeded session belongs to the same user, but did not reauthenticate.
        self.assertEqual(http_request("POST", route, device)[0].status, 401)
        successful = "method='AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT' AND business_code=200"
        run_psql(dsn, "ALTER TABLE admin_audit_events ADD CONSTRAINT fail_rotation_audit "
                      f"CHECK (NOT ({successful})) NOT VALID")
        try:
            self.assertEqual(http_request("POST", route, device, headers)[0].status, 503)
            self.assertEqual(fetch(dsn, "SELECT last_step IS NOT NULL FROM totp_bindings WHERE user_id='admin'"), "t")
        finally:
            run_psql(dsn, "ALTER TABLE admin_audit_events DROP CONSTRAINT fail_rotation_audit")

        # The original ticket still validates only if the previous binding rolled back.
        with ThreadPoolExecutor(max_workers=2) as workers:
            json_call = workers.submit(http_request, "POST", route, device, headers)
            pb_call = workers.submit(pb_request, "/pb/admin/v1/AuthService/ConfirmTotpReplacement",
                                     tag_bytes(1, device["ticket"].encode()), headers)
            self.assertCountEqual([job.result()[0].status for job in (json_call, pb_call)], [200, 401])
        self.assertEqual(fetch(dsn, "SELECT last_step IS NULL FROM totp_bindings WHERE user_id='admin'"), "t")
        self.assertEqual(fetch(dsn, "SELECT count(*) FROM admin_audit_events WHERE " + successful), "1")

    def test_should_diagnose_rejected_totp_without_disclosing_credentials(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, address = start_server(self.database, directory.name, LOG_FORMAT="json",
                                        LOG_CHANNEL="stderr", RUST_LOG="warn", APP_LOG_BOUNDED_FILE="true")
        self.addCleanup(self.stop_quota_process, process)
        headers, secret, current = self._bind_admin(address)
        expected = {}
        for code, reason in (("malformed-canary", "malformed"), (current, "already_used")):
            response, raw = http_request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "LOGIN"}, address=address)
            self.assertEqual(response.status, 200)
            nonce = cookies_of(response)["wb_login_nonce"]
            response, raw = http_request("POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
                                         {"code": "admin-code", "state": envelope(raw)["data"]["state"]},
                                         {"Cookie": f"wb_login_nonce={nonce}"}, address=address)
            self.assertEqual(response.status, 200)
            challenge = envelope(raw)["data"]["challenge"]
            response, raw = http_request("POST", "/api/admin/v1/AuthService/VerifyTotp",
                                         {"challenge": challenge, "code": code}, address=address)
            self.assertEqual(response.status, 401)
            self.assertEqual(envelope(raw), {"code": 40104, "msg": "invalid_totp_code"})
            request_id = response.getheader("X-Request-Id")
            self.assertRegex(request_id, "^[a-f0-9]{32}$")
            expected[request_id] = reason
        self.stop_quota_process(process)
        directory = Path(directory.name)
        console = [json.loads(line) for line in (directory / "stderr.log").read_text().splitlines()
                   if line.startswith("{")]
        bounded = [json.loads(line) for path in directory.rglob("events-*.jsonl")
                   for line in path.read_text().splitlines()]
        for sink in (console, bounded):
            rows = [row.get("fields", row) for row in sink if row.get("target") == "wearbase::totp"]
            self.assertEqual(len(rows), len(expected))
            for row in rows:
                self.assertEqual(row["operation"], "login")
                self.assertIn(row["remaining_seconds"], range(1, 31))
                self.assertEqual(row["reason"], expected[row["request_id"]])
                self.assertTrue(set(row).isdisjoint({"code", "secret", "user_id", "last_step"}))
                for private in (secret, "malformed-canary", headers["Cookie"]):
                    self.assertFalse(private in json.dumps(row))
                self.assertFalse(current in json.dumps({k: v for k, v in row.items()
                                                       if k not in ("timestamp", "request_id")}))
            self.assertEqual({row["request_id"] for row in rows}, set(expected))

    def test_should_review_only_the_inspected_incident_and_record_audit(self):
        incident_id, digest = self._seed_incidents()
        headers, _, _ = self._bind_admin()
        base = "/api/admin/v1/AuditService/"
        pb = "/pb/admin/v1/AuditService/"
        response, raw = http_request("POST", base + "ListIncidents", {"status": "diagnosed"}, headers)
        self.assertEqual(response.status, 200)
        page = envelope(raw)["data"]
        self.assertEqual(len(page["items"]), 20)
        self.assertNotIn("patch", page["items"][0])
        response, raw = pb_request(pb + "ListIncidents", tag_bytes(1, b"diagnosed")
                                   + tag_bytes(2, page["nextBeforeId"].encode()), headers)
        self.assertEqual(response.status, 200)
        last = parse(first_bytes(parse(raw), 1))
        self.assertNotIn(first_str(last, 1), {item["id"] for item in page["items"]})
        self.assertEqual(first_str(last, 9), "diagnosed")
        response, raw = pb_request(pb + "GetIncident", tag_bytes(1, incident_id.encode()), headers)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(first_str(parse(raw), 5), digest)
        self.assertEqual(first_varint(parse(first_bytes(parse(raw), 1)), 10), 3)
        request = {"id": incident_id, "expectedRevision": "3", "decision": "approve",
                   "patchSha256": digest, "reviewNote": "reviewed"}
        review = base + "ReviewIncident"
        self.assertEqual(http_request("POST", review, request, {**headers, "X-CSRF-Token": ""})[0].status, 401)
        self.assertEqual(http_request("POST", review, {**request, "expectedRevision": "2"}, headers)[0].status, 409)
        self.assertEqual(http_request("POST", review, {**request, "patchSha256": "0" * 64}, headers)[0].status, 409)
        self.assertEqual(http_request("POST", review, {**request, "decision": ""}, headers)[0].status, 400)
        # A legacy proposal without an exact deployment match cannot be approved.
        response, raw = http_request("POST", review, request, headers)
        self.assertEqual((response.status, envelope(raw)["code"]), (409, 40902))
        denied = [response.getheader("X-Request-Id")]
        run_psql(self.database.dsn, f"UPDATE wearbase_incidents SET version = repeat('d', 40) WHERE id = '{incident_id}'")
        payload = message([tag_bytes(1, incident_id.encode()), tag_varint(2, 3), tag_bytes(3, digest.encode()),
                           tag_bytes(4, b"approve")])
        response, raw = pb_request(pb + "ReviewIncident", payload, headers)
        self.assertEqual((response.status, pb_business(raw)["code"]), (409, 40902))
        denied.append(response.getheader("X-Request-Id"))
        self.assertNotEqual(*denied)
        for request_id in denied:
            self.assertTrue(request_id)
            _, raw = http_request("POST", base + "ListEvents", {"requestId": request_id}, headers)
            event = envelope(raw)["data"]["items"][0]
            self.assertEqual((event["method"], event["actorUserId"], event["businessCode"]),
                             ("AUDIT_METHOD_REVIEW_INCIDENT", "admin", 40902))
        run_psql(self.database.dsn, "UPDATE wearbase_incidents SET version = upper(base_commit) WHERE status = 'awaiting_review'")
        response, raw = http_request("POST", review, request, headers)
        self.assertEqual(response.status, 200)
        self.assertEqual(envelope(raw)["data"]["revision"], "4")
        request_id = response.getheader("X-Request-Id")
        _, raw = http_request("POST", base + "ListEvents", {"requestId": request_id}, headers)
        audited = envelope(raw)["data"]["items"][0]
        self.assertEqual((audited["method"], audited["actorUserId"], audited["businessCode"]),
                         ("AUDIT_METHOD_REVIEW_INCIDENT", "admin", 200))
        response, raw = http_request("POST", base + "GetIncident", {"id": incident_id}, headers)
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        detail = envelope(raw)["data"]
        self.assertEqual((detail["reviewerId"], detail["reviewNote"], detail["incident"]["status"]),
                         ("admin", "reviewed", "approved"))
        self.assertEqual(fetch(self.database.dsn, "SELECT attempts || ':' || notify_pending::text "
                               f"FROM wearbase_incidents WHERE id = '{incident_id}'"), "0:true")
        self.assertEqual(http_request("POST", review, request, headers)[0].status, 409)
        self.assertEqual(fetch(self.database.dsn, f"""
            SELECT revision, status FROM wearbase_incident_notifications WHERE id = '{incident_id}'
        """), "4|approved")
        # A stale browser may still include the retired field. It is ignored.
        _, raw = http_request("POST", review, {**request, "id": "b" * 32, "code": "unused"}, headers)
        self.assertEqual(envelope(raw)["code"], 200)

    def test_should_enforce_incident_rpc_scope_and_serialize_opposing_reviews(self):
        incident_id, digest = self._seed_incidents()
        run_psql(self.database.dsn, "UPDATE wearbase_incidents SET version = base_commit WHERE status = 'awaiting_review'")
        headers, _, _ = self._bind_admin()
        base = "/api/admin/v1/AuditService/"
        run_psql(self.database.dsn, """
            UPDATE user_roles SET role_id = 'viewer' WHERE user_id = 'admin';
            INSERT INTO role_permissions (role_id, permission_code) VALUES
                ('viewer', 'audit:read'), ('viewer', 'role:permission:write');
            UPDATE roles SET allowed_rpcs = '["AuditService/ListIncidents"]' WHERE id = 'viewer';
        """)
        self.assertEqual(http_request("POST", base + "ListIncidents", {}, headers)[0].status, 200)
        self.assertEqual(http_request("POST", base + "GetIncident", {"id": incident_id}, headers)[0].status, 403)
        self.assertEqual(pb_request("/pb/admin/v1/AuditService/ReviewIncident", b"", headers)[0].status, 403)
        run_psql(self.database.dsn, "UPDATE roles SET allowed_rpcs = NULL WHERE id = 'viewer'")
        request = {"id": incident_id, "expectedRevision": "3", "decision": "approve",
                   "patchSha256": digest}
        payload = message([tag_bytes(1, incident_id.encode()), tag_varint(2, 3), tag_bytes(3, digest.encode()),
                           tag_bytes(4, b"reject")])
        with ThreadPoolExecutor(max_workers=2) as pool:
            approval = pool.submit(http_request, "POST", base + "ReviewIncident", request, headers)
            rejection = pool.submit(pb_request, "/pb/admin/v1/AuditService/ReviewIncident", payload, headers)
        statuses = (approval.result()[0].status, rejection.result()[0].status)
        self.assertEqual(sorted(statuses), [200, 409])
        expected = "approved" if statuses[0] == 200 else "rejected"
        self.assertEqual(fetch(self.database.dsn,
            f"SELECT status || ':' || revision FROM wearbase_incidents WHERE id = '{incident_id}'"), expected + ":4")
        self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM admin_audit_events "
            "WHERE method = 'AUDIT_METHOD_REVIEW_INCIDENT' AND business_code = 200"), "1")

    def test_should_reject_incident_via_pb_only_after_authorization_and_atomic_audit(self):
        incident_id, digest = self._seed_incidents()
        notifications = f"SELECT revision, status FROM wearbase_incident_notifications WHERE id = '{incident_id}'"
        headers, _, _ = self._bind_admin()
        review = "/pb/admin/v1/AuditService/ReviewIncident"
        payload = message([tag_bytes(1, incident_id.encode()), tag_varint(2, 3), tag_bytes(3, digest.encode()),
                           tag_bytes(4, b"reject")])
        run_psql(self.database.dsn, "DELETE FROM role_permissions WHERE permission_code = 'role:permission:write'")
        self.assertEqual(pb_request(review, payload, headers)[0].status, 403)
        run_psql(self.database.dsn, """
            INSERT INTO role_permissions (role_id, permission_code) VALUES ('admin', 'role:permission:write');
            ALTER TABLE admin_audit_events ADD CONSTRAINT fail_incident_audit
                CHECK (method <> 'AUDIT_METHOD_REVIEW_INCIDENT' OR business_code <> 200);
        """)
        try:
            self.assertEqual(pb_request(review, payload, headers)[0].status, 503)
            self.assertEqual(fetch(self.database.dsn,
                f"SELECT status FROM wearbase_incidents WHERE id = '{incident_id}'"), "awaiting_review")
            self.assertEqual(fetch(self.database.dsn, notifications), "")
        finally:
            run_psql(self.database.dsn, "ALTER TABLE admin_audit_events DROP CONSTRAINT fail_incident_audit")
        response, raw = pb_request(review, payload, headers)
        self.assertEqual(response.status, 200)
        self.assertEqual(first_str(parse(raw), 9), "rejected")
        self.assertEqual(pb_request(review, payload, headers)[0].status, 409)
        self.assertEqual(fetch(self.database.dsn, notifications), "4|rejected")

    def test_should_share_menu_rule_updates_and_audit_across_transports(self):
        path = "/admin/users"
        json_rpc = "/api/admin/v1/IamService/SaveMenuRule"
        pb_rpc = "/pb/admin/v1/IamService/SaveMenuRule"
        edited = {"path": path, "title": "人员", "sortOrder": 70, "hidden": True, "expectedRevision": "0"}
        response, raw = http_request("POST", json_rpc, edited)
        self.assertEqual(response.status, 200, raw)
        request_id = response.getheader("X-Request-Id")
        self.assertIsNotNone(request_id)
        response, raw = pb_request("/pb/admin/v1/IamService/ListMenuRules")
        self.assertEqual(response.status, 200, raw)
        item = parse(first_bytes(parse(raw), 1))
        self.assertEqual((first_str(item, 1), first_str(item, 2), first_varint(item, 3),
                          first_varint(item, 4), first_varint(item, 5)), (path, "人员", 70, 1, 1))
        response, raw = http_request("POST", "/api/admin/v1/AuditService/ListEvents", {"requestId": request_id})
        audited = envelope(raw)["data"]["items"][0]
        self.assertEqual(audited["method"], "AUDIT_METHOD_SAVE_MENU_RULE")
        self.assertEqual(audited["requestId"], request_id)
        response, raw = pb_request(pb_rpc, tag_bytes(1, path.encode()) + tag_varint(5, 1))
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 5), 2)
        self.assertEqual(fetch(self.database.dsn,
            "SELECT revision || ':' || (title IS NULL AND sort_order IS NULL AND hidden IS NULL)::text "
            "FROM admin_menu_rules WHERE path = '/admin/users';"), "2:true")
        self.assertEqual(http_request("POST", json_rpc, edited)[0].status, 409)

    def test_should_advance_only_inherited_counter_generations_on_default_change(self):
        redis_url = os.environ.get("REDIS_URL")
        if not redis_url:
            self.skipTest("set REDIS_URL for this local two-process acceptance")
        self.assertIn(urlsplit(redis_url).hostname, ("127.0.0.1", "localhost"))
        run_psql(self.database.dsn, """
            INSERT INTO admin_sessions (token, public_id, user_id, permissions, csrf_token, expires_at)
            VALUES ('sess-default-viewer', 'pub-default-viewer', 'uA', 'user:read', 'viewer-csrf', 4102444800);
        """)
        viewer = {"Cookie": "wb_session=sess-default-viewer", "X-CSRF-Token": "viewer-csrf"}
        addresses = []
        for _ in range(2):
            directory = tempfile.TemporaryDirectory()
            self.addCleanup(directory.cleanup)
            process, address = start_server(self.database, directory.name, RATE_LIMIT_STORE="redis",
                RATE_LIMIT_NAMESPACE=self.database.run_id + "-default")
            self.addCleanup(self.stop_quota_process, process)
            addresses.append(address)
        first, second = addresses
        management = "/api/admin/v1/RateLimitService/"
        inherited = "IamService/ListUsers"
        custom = "AuditService/ListEvents"
        inherited_json = "/api/admin/v1/" + inherited
        inherited_pb = "/pb/admin/v1/" + inherited
        custom_json = "/api/admin/v1/" + custom
        for target in ({"endpoint": custom}, {"userId": "uA"}):
            response, raw = http_request("POST", management + "SetRule",
                {**target, "expectedRevision": "0", "maxRequests": 1, "windowSeconds": 3600}, address=first)
            self.assertEqual(response.status, 200, raw)

        old_default = {"expectedRevision": "0", "maxRequests": 2, "windowSeconds": 3600}
        def concurrent_save(address):
            return http_request("POST", management + "SetDefaultRule", old_default, address=address)[0].status
        with ThreadPoolExecutor(max_workers=2) as workers:
            self.assertEqual(sorted(workers.map(concurrent_save, addresses)), [200, 409])
        response, wire = pb_request("/pb/admin/v1/RateLimitService/ListRules", address=second)
        self.assertEqual(response.status, 200, wire)
        default = parse(first_bytes(parse(wire), 2))
        self.assertEqual((first_varint(default, 1), first_varint(default, 2), first_varint(default, 3)), (2, 3600, 1))

        if 3600 - time.time() % 3600 < 2:
            time.sleep(3600 - time.time() % 3600 + 0.1)
        self.assertEqual(pb_request(inherited_pb, session_headers=viewer, address=second)[0].status, 200)
        self.assertEqual(http_request("POST", inherited_json, address=first)[0].status, 200)
        self.assertEqual(pb_request(inherited_pb, address=second)[0].status, 429)
        self.assertEqual(http_request("POST", custom_json, address=first)[0].status, 200)

        # Saving the same values still starts a new inherited generation.
        body = tag_varint(1, 2) + tag_varint(2, 3600) + tag_varint(3, 1)
        response, wire = pb_request("/pb/admin/v1/RateLimitService/SetDefaultRule", body, address=second)
        self.assertEqual(response.status, 200, wire)
        self.assertEqual(first_varint(parse(wire), 3), 2)
        response, raw = http_request("POST", inherited_json, session_headers=viewer, address=first)
        self.assertEqual((response.status, envelope(raw)["data"]["scope"]), (429, "PERSONAL"))
        self.assertEqual(http_request("POST", inherited_json, address=first)[0].status, 200)
        self.assertEqual(pb_request(inherited_pb, address=second)[0].status, 200)
        self.assertEqual(pb_request(inherited_pb, address=second)[0].status, 429)
        self.assertEqual(http_request("POST", custom_json, address=first)[0].status, 429)
        self.assertEqual(fetch(self.database.dsn, "SELECT revision FROM admin_default_limit WHERE singleton;"), "2")

    def test_should_admit_both_quota_layers_atomically_across_processes(self):
        redis_url = os.environ.get("REDIS_URL")
        if not redis_url:
            self.skipTest("set REDIS_URL to exercise two processes against local Redis")
        self.assertIn(urlsplit(redis_url).hostname, ("127.0.0.1", "localhost"))
        run_psql(self.database.dsn, """
            INSERT INTO admin_sessions
            (token, public_id, user_id, permissions, csrf_token, expires_at)
            VALUES
                ('sess-quotas-a', 'pub-quotas-a', 'uA', 'user:read,role:read', 'a-csrf', 4102444800),
                ('sess-quotas-b', 'pub-quotas-b', 'uA', 'user:read,role:read', 'b-csrf', 4102444800),
                ('sess-quotas-expired', 'pub-quotas-expired', 'uA', 'user:read', 'old-csrf', 1);
            INSERT INTO role_permissions (role_id, permission_code) VALUES ('viewer', 'role:read');
        """)
        a_json = {"Cookie": "wb_session=sess-quotas-a", "X-CSRF-Token": "a-csrf", "X-User-Id": "admin"}
        a_pb = {"Cookie": "wb_session=sess-quotas-b", "X-CSRF-Token": "b-csrf"}
        instances = []
        for _ in range(2):
            directory = tempfile.TemporaryDirectory()
            self.addCleanup(directory.cleanup)
            process, address = start_server(
                self.database, directory.name, RATE_LIMIT_STORE="redis",
                RATE_LIMIT_NAMESPACE=f"{self.database.run_id}-personal",
            )
            self.addCleanup(self.stop_quota_process, process)
            instances.append(address)
        first, second = instances
        json_base = "/api/admin/v1/"
        pb_base = "/pb/admin/v1/"
        users = "IamService/ListUsers"
        roles = "IamService/ListRoles"
        set_path = json_base + "RateLimitService/SetRule"
        personal = {"userId": "uA", "expectedRevision": "0", "maxRequests": 2, "windowSeconds": 60}
        response, raw = http_request("POST", set_path, personal, address=first)
        self.assertEqual(response.status, 200, raw)
        response, raw = pb_request(pb_base + "RateLimitService/GetRule", tag_bytes(2, b"uA"), address=second)
        self.assertEqual(response.status, 200, raw)
        item = parse(raw)
        self.assertEqual((first_str(item, 6), first_varint(item, 2), first_varint(item, 3)), ("uA", 2, 60))

        cross_site = {**a_pb, "Sec-Fetch-Site": "same-site"}
        for _ in range(2):
            response, raw = pb_request(pb_base + roles, session_headers=cross_site, address=second)
            self.assertEqual(response.status, 403, raw)

        remaining = 60 - time.time() % 60
        if remaining < 3:
            time.sleep(remaining + 0.1)

        def invoke(number):
            if number % 2:
                return pb_request(pb_base + roles, session_headers=a_pb, address=second)[0].status
            return http_request("POST", json_base + users, {"userId": "admin"}, a_json, address=first)[0].status

        with ThreadPoolExecutor(max_workers=8) as workers:
            self.assertEqual(sorted(workers.map(invoke, range(8))), [200, 200] + [429] * 6)
        response, raw = http_request("POST", json_base + users, {"userId": "uA"}, address=first)
        self.assertEqual(response.status, 200, raw)
        response, raw = http_request("GET", json_base + "session", session_headers={
            "Cookie": "wb_session=sess-quotas-expired",
        }, address=first)
        self.assertEqual(response.status, 401, raw)
        self.assertEqual(envelope(raw)["code"], 40102)

        # A PB write and a JSON write are visible to both servers.
        update = message([tag_bytes(6, b"uA"), tag_varint(2, 1), tag_varint(3, 6), tag_varint(4, 1)])
        response, raw = pb_request(pb_base + "RateLimitService/SetRule", update, address=second)
        self.assertEqual(response.status, 200, raw)
        response, raw = http_request("POST", set_path, {
            "endpoint": users, "expectedRevision": "0", "maxRequests": 1, "windowSeconds": 2,
        }, address=first)
        self.assertEqual(response.status, 200, raw)

        # Start both aligned windows together so the personal wait is longer.
        elapsed = time.time() % 6
        if elapsed > 0.65:
            time.sleep(6 - elapsed + 0.1)

        def get_json(rpc, headers=None):
            return http_request("POST", json_base + rpc, session_headers=headers, address=first)

        def assert_wait(result, scope):
            response, raw = result
            self.assertEqual(response.status, 429, raw)
            error = envelope(raw)
            self.assertEqual(error["code"], 42901)
            self.assertEqual(error["data"]["scope"], scope)
            wait = error["data"]["retryAfterSeconds"]
            self.assertEqual(response.getheader("Retry-After"), str(wait))
            return wait

        self.assertEqual(get_json(users, a_json)[0].status, 200)
        personal_wait = assert_wait(get_json(roles, a_json), "PERSONAL")
        endpoint_wait = assert_wait(get_json(users), "ENDPOINT")
        self.assertGreater(personal_wait, endpoint_wait)
        response, raw = pb_request(pb_base + users, session_headers=a_pb, address=second)
        self.assertEqual(response.status, 429, raw)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 8)
        business = parse(first_bytes(parse(first_bytes(status, 3)), 2))
        detail = parse(first_bytes(business, 5))
        self.assertEqual((first_varint(business, 1), first_str(detail, 2)), (42901, "BOTH"))
        wait = first_varint(detail, 1)
        self.assertEqual(response.getheader("Retry-After"), str(wait))
        self.assertIn(wait, (personal_wait, personal_wait - 1))
        self.assertGreater(wait, endpoint_wait)

        time.sleep(endpoint_wait)
        remaining_personal = assert_wait(get_json(users, a_json), "PERSONAL")
        self.assertEqual(get_json(users)[0].status, 200, "a personal denial consumed a shared slot")
        time.sleep(remaining_personal)
        self.assertEqual(pb_request(pb_base + users, session_headers=a_pb, address=second)[0].status, 200)

    @staticmethod
    def stop_quota_process(process):
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    def _bind_admin(self, address=None):
        response, raw = http_request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "LOGIN"}, address=address)
        self.assertEqual(response.status, 200)
        nonce = cookies_of(response)["wb_login_nonce"]
        response, raw = http_request("POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
                                     {"code": "admin-code", "state": envelope(raw)["data"]["state"]},
                                     {"Cookie": f"wb_login_nonce={nonce}"}, address=address)
        self.assertEqual(response.status, 200)
        challenge = envelope(raw)["data"]["challenge"]
        response, raw = http_request("POST", "/api/admin/v1/AuthService/BeginTotpBinding", {"challenge": challenge}, address=address)
        self.assertEqual(response.status, 200)
        secret = envelope(raw)["data"]["secret"]
        remaining = 30 - time.time() % 30
        if remaining < 3:
            time.sleep(remaining + 0.1)
        current = totp_code(secret, time.time())
        response, _ = http_request("POST", "/api/admin/v1/AuthService/VerifyTotp",
                                   {"challenge": challenge, "code": current}, address=address)
        self.assertEqual(response.status, 200)
        cookies = cookies_of(response)
        return {"Cookie": f"wb_session={cookies['wb_session']}", "X-CSRF-Token": cookies["XSRF-TOKEN"]}, secret, current

    def _preview_assignment(self, assignment, headers=None):
        response, raw = assign_role_request(assignment, headers)
        self.assertEqual(response.status, 409)
        self.assertEqual(envelope(raw)["code"], 40901)
        return {**assignment, "confirmationToken": envelope(raw)["data"]["confirmationToken"]}

    def _assigned_roles(self, user_id="uA"):
        return fetch(self.database.dsn, "SELECT role_id FROM user_roles WHERE user_id = "
                     f"{sql_literal(user_id)} ORDER BY role_id;")

    def test_should_confirm_assignment_without_step_up_and_commit_only_once_across_transports(self):
        headers, _, _ = self._bind_admin()
        operation = {"userId": "uA", "roleId": "admin", "expectedRevision": "1"}
        preview = self._preview_assignment(operation, headers)
        self.assertEqual(self._confirmation_count(preview["confirmationToken"]), 1)
        self.assertEqual(self._assigned_roles(), "viewer")

        invalid_csrf = {**headers, "X-CSRF-Token": "different-holder"}
        for pb in (False, True):
            response, raw = verify_step_up_request(operation, "000000", invalid_csrf, pb=pb)
            self.assertEqual(response.status, 401)
            self.assertEqual((pb_business(raw) if pb else envelope(raw))["code"], 40101)
            response, raw = verify_step_up_request(operation, "unused", headers, pb=pb)
            self.assertEqual(response.status, 400)
            self.assertEqual((pb_business(raw) if pb else envelope(raw))["code"], 40001)
        stored_key = preview["confirmationToken"]
        mismatch = {**preview, "roleId": "viewer"}
        response, raw = assign_role_request(mismatch, headers)
        self.assertEqual(response.status, 409)
        self.assertEqual(envelope(raw)["code"], 40901)
        self.assertEqual(self._confirmation_count(stored_key), 1)
        valid = preview
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(lambda pb: assign_role_request(valid, headers, pb=pb), (False, True)))
        self.assertEqual(sorted(response.status for response, _ in results), [200, 409])
        self.assertEqual(self._confirmation_count(stored_key), 0)
        self.assertEqual(self._assigned_roles(), "admin\nviewer")

    def test_should_reject_a_confirmed_assignment_after_permission_revocation(self):
        headers, _, _ = self._bind_admin()
        operation = {"userId": "uA", "roleId": "admin", "expectedRevision": "1"}
        preview = self._preview_assignment(operation, headers)
        self.database.verify_target()
        run_psql(self.database.dsn, "DELETE FROM role_permissions WHERE role_id = 'admin' "
                 "AND permission_code = 'user:role:assign';")
        response, raw = assign_role_request(preview, headers, pb=True)
        self.assertEqual(response.status, 403)
        self.assertEqual(pb_business(raw)["code"], 40302)
        self.assertEqual(self._confirmation_count(preview["confirmationToken"]), 1)
        self.assertEqual(self._assigned_roles(), "viewer")

    def test_should_ignore_legacy_step_up_and_protect_the_exact_role_permission_change(self):
        seed(self.database, protect_role_permissions=True)
        headers, _, _ = self._bind_admin()
        route = "/api/admin/v1/SecurityService/"
        response, raw = http_request("POST", route + "ListStepUpPolicies", {}, headers)
        self.assertEqual(response.status, 200)
        self.assertFalse(any(policy["required"] for policy in envelope(raw)["data"]["items"]))

        policy_write = "/pb/admin/v1/SecurityService/SetStepUpPolicy"
        policy = message([tag_varint(1, 2), tag_varint(2, 1), tag_varint(3, 45), tag_varint(4, 1)])
        response, raw = pb_request(policy_write, policy, headers)
        self.assertEqual(response.status, 400)
        policy = message([tag_varint(1, 2), tag_varint(2, 0), tag_varint(3, 45), tag_varint(4, 1)])
        response, raw = pb_request(policy_write, policy, headers)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 4), 2)
        response, raw = pb_request(policy_write, policy, headers)
        self.assertEqual(response.status, 409)
        self.assertEqual(pb_business(raw)["code"], 40902)
        self.assertEqual(fetch(self.database.dsn,
            "SELECT required || ':' || ttl_seconds || ':' || revision "
            "FROM admin_step_up_policies WHERE operation = 'SET_ROLE_PERMISSIONS';"), "false:45:2")

        mutation = "/api/admin/v1/IamService/SetRolePermissions"
        change = {"roleId": "viewer", "permissions": ["role:read", "user:read"], "expectedRevision": "1"}
        response, raw = http_request("POST", mutation, change, headers)
        self.assertEqual(response.status, 409)
        preview = envelope(raw)["data"]["confirmationToken"]
        confirmed = {**change, "confirmationToken": preview}
        self.assertEqual(self._confirmation_count(preview), 1)

        self.assertEqual(self._role_state(), "1:user:read")
        fields = [tag_bytes(1, b"viewer"),
                  tag_bytes(2, b"user:read"), tag_bytes(2, b"role:read"), tag_varint(3, 1),
                  tag_bytes(4, preview.encode())]
        response, raw = pb_request("/pb/admin/v1/IamService/SetRolePermissions", message(fields), headers)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(self._role_state(), "2:role:read,user:read")
        self.assertEqual(self._confirmation_count(preview), 0)
        response, raw = http_request("POST", mutation, confirmed, headers)
        self.assertEqual(response.status, 409)
        self.assertEqual(envelope(raw)["code"], 40902)
        self.assertEqual(self._role_state(), "2:role:read,user:read")

        disabled = {"operation": "SET_ROLE_PERMISSIONS", "required": False,
                    "ttlSeconds": 45, "expectedRevision": "2"}
        response, raw = http_request("POST", route + "SetStepUpPolicy", disabled, headers)
        self.assertEqual(response.status, 200)
        self.assertFalse(envelope(raw)["data"]["required"])
        response, raw = pb_request("/pb/admin/v1/SecurityService/ListStepUpPolicies", b"", headers)
        self.assertEqual(response.status, 200)
        items = [parse(item) for item in str_fields(parse(raw), 1)]
        self.assertTrue(all(first_varint(item, 2, 0) == 0 for item in items))
        self.assertEqual(first_varint(items[1], 3), 45)
        self.assertEqual(first_varint(items[1], 4), 3)

    def test_should_correlate_audit_across_transports_and_prune_expired_rows(self):
        policy_path = "/api/admin/v1/SecurityService/SetStepUpPolicy"
        audit_path = "/api/admin/v1/AuditService/ListEvents"
        pb_audit_path = "/pb/admin/v1/AuditService/ListEvents"
        policy = {"operation": "ASSIGN_ROLE", "required": False,
                  "ttlSeconds": 45, "expectedRevision": "1"}
        response, raw = http_request("POST", policy_path, policy, {"X-Request-Id": "client-label"})
        self.assertEqual(response.status, 200, raw)
        successful_id = response.getheader("x-request-id")
        self.assertNotEqual(successful_id, "client-label")

        self.database.verify_target()
        run_psql(self.database.dsn,
            "INSERT INTO admin_sessions "
            "(token, public_id, user_id, permissions, csrf_token, expires_at) VALUES "
            "('sess-audit-viewer', 'public-audit-viewer', 'uA', 'user:read', 'csrf-audit-viewer', 4102444800);")
        viewer_headers = {"Cookie": "wb_session=sess-audit-viewer", "X-CSRF-Token": "csrf-audit-viewer"}
        submitted_id = "client-pb-label"
        response, raw = pb_request("/pb/admin/v1/SecurityService/SetStepUpPolicy",
            message([tag_varint(1, 1), tag_varint(2, 0), tag_varint(3, 45), tag_varint(4, 1)]),
            {**viewer_headers, "X-Request-Id": submitted_id})
        self.assertEqual(response.status, 403, raw)
        denied_id = response.getheader("x-request-id")
        self.assertTrue(denied_id)
        self.assertNotEqual(denied_id, submitted_id)
        self.assertEqual(pb_business(raw)["code"], 40302)

        response, raw = pb_request(pb_audit_path, tag_bytes(1, successful_id.encode()))
        self.assertEqual(response.status, 200, raw)
        item = parse(str_fields(parse(raw), 1)[0])
        self.assertEqual((first_str(item, 2), first_str(item, 3)), (successful_id, "admin"))
        self.assertEqual((first_varint(item, 4), first_varint(item, 6), first_varint(item, 7)), (3, 1, 200))
        response, raw = http_request("POST", audit_path, {
            "requestId": denied_id, "actorUserId": "uA", "method": "AUDIT_METHOD_SET_STEP_UP_POLICY",
            "outcome": "AUDIT_OUTCOME_REJECTED",
        })
        self.assertEqual(response.status, 200, raw)
        events = envelope(raw)["data"]["items"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["requestId"], denied_id)
        self.assertEqual(events[0]["businessCode"], 40302)
        self.assertEqual(events[0]["actorUserId"], "uA")
        self.assertEqual(set(events[0]), {
            "eventId", "requestId", "actorUserId", "method", "occurredAt", "outcome", "businessCode",
        })
        response, raw = pb_request(pb_audit_path, b"", viewer_headers)
        self.assertEqual(response.status, 403, raw)
        self.assertEqual(pb_business(raw)["code"], 40302)

        response, raw = http_request("POST", audit_path, {"pageSize": 1})
        first_page = envelope(raw)["data"]
        self.assertEqual(len(first_page["items"]), 1)
        response, raw = http_request("POST", audit_path, {
            "beforeEventId": first_page["nextBeforeEventId"], "pageSize": 1,
        })
        second_page = envelope(raw)["data"]
        self.assertEqual(second_page["items"][0]["requestId"], successful_id)
        self.assertNotIn("nextBeforeEventId", second_page)

        start = "2030-01-01T00:00:00.100Z"
        end = "2030-01-01T00:00:00.200Z"
        response, raw = http_request("POST", audit_path, {"fromTime": start, "toTime": end})
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(envelope(raw)["data"]["items"], [])
        response, raw = pb_request(pb_audit_path,
            message([tag_bytes(5, start.encode()), tag_bytes(6, end.encode())]))
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(str_fields(parse(raw), 1), [])

        mutations = [
            ("/api/admin/v1/IamService/AssignRole",
             {"userId": "admin", "roleId": "viewer", "expectedRevision": "1"},
             "AUDIT_METHOD_ASSIGN_ROLE"),
            ("/api/admin/v1/IamService/SetRolePermissions",
             {"roleId": "viewer", "permissions": ["user:read", "role:read"],
              "expectedRevision": "1"},
             "AUDIT_METHOD_SET_ROLE_PERMISSIONS"),
        ]
        for path, body, method in mutations:
            response, raw = http_request("POST", path, body)
            self.assertEqual(response.status, 409, raw)
            preview_request_id = response.getheader("x-request-id")
            preview = envelope(raw)["data"]["confirmationToken"]
            response, raw = http_request("POST", path,
                {**body, "confirmationToken": preview}, viewer_headers)
            self.assertEqual(response.status, 403, raw)
            unauthorized_id = response.getheader("x-request-id")
            response, raw = http_request("POST", audit_path, {"requestId": unauthorized_id})
            unauthorized = envelope(raw)["data"]["items"]
            self.assertEqual(len(unauthorized), 1)
            self.assertEqual((unauthorized[0]["method"], unauthorized[0]["businessCode"]), (method, 40302))

            response, raw = http_request("POST", path,
                {**body, "confirmationToken": "stale-confirmation"})
            self.assertEqual(response.status, 409, raw)
            rejected_id = response.getheader("x-request-id")
            response, raw = http_request("POST", audit_path, {"requestId": rejected_id})
            stale = envelope(raw)["data"]["items"]
            self.assertEqual(len(stale), 1)
            self.assertEqual((stale[0]["method"], stale[0]["businessCode"]), (method, 40901))
            response, raw = http_request("POST", path, {**body, "confirmationToken": preview})
            self.assertEqual(response.status, 200, raw)
            operation_request_id = response.getheader("x-request-id")
            response, raw = http_request("POST", audit_path, {"requestId": preview_request_id})
            self.assertEqual(envelope(raw)["data"]["items"], [])
            response, raw = http_request("POST", audit_path, {"requestId": operation_request_id})
            recorded = envelope(raw)["data"]["items"]
            self.assertEqual(len(recorded), 1)
            self.assertEqual((recorded[0]["method"], recorded[0]["outcome"]),
                             (method, "AUDIT_OUTCOME_SUCCEEDED"))

        self.database.verify_target()
        run_psql(self.database.dsn,
            "INSERT INTO admin_audit_events "
            "(request_id, actor_user_id, method, occurred_at, outcome, business_code) VALUES "
            "('older-audit', 'admin', 'AUDIT_METHOD_ASSIGN_ROLE', "
            "extract(epoch from now() - interval '120 days')::bigint, 'AUDIT_OUTCOME_SUCCEEDED', 200), "
            "('retained-audit', 'admin', 'AUDIT_METHOD_ASSIGN_ROLE', "
            "extract(epoch from now() - interval '30 days')::bigint, 'AUDIT_OUTCOME_SUCCEEDED', 200);")
        response, raw = http_request("POST", audit_path, {"requestId": "older-audit"})
        self.assertEqual(envelope(raw)["data"]["items"], [])
        schedule = subprocess.run([str(BINARY), "schedule:list"],
            env=server_environment(self.database.dsn),
            capture_output=True, text=True, timeout=30)
        self.assertEqual(schedule.returncode, 0, _last_line(schedule.stderr))
        self.assertIn("audit:prune", schedule.stdout)
        cutoff = subprocess.run([str(BINARY), "audit:prune"],
            env={**server_environment(self.database.dsn), "AUDIT_RETENTION_DAYS": "60"},
            capture_output=True, text=True, timeout=30)
        self.assertEqual(cutoff.returncode, 0, _last_line(cutoff.stderr))
        self.assertEqual(fetch(self.database.dsn,
            "SELECT request_id FROM admin_audit_events WHERE request_id IN ('older-audit','retained-audit');"),
            "retained-audit")

    def test_should_roll_back_policy_when_success_cannot_be_audited(self):
        self.database.verify_target()
        run_psql(self.database.dsn, """
            CREATE FUNCTION fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'audit fixture failure'; END;
            $$;
            CREATE TRIGGER fail_audit BEFORE INSERT ON admin_audit_events
            FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
        """)
        try:
            policy = {"operation": "ASSIGN_ROLE", "required": False,
                      "ttlSeconds": 45, "expectedRevision": "1"}
            response, raw = http_request("POST", "/api/admin/v1/SecurityService/SetStepUpPolicy", policy)
            self.assertEqual(response.status, 503, raw)
            self.assertEqual(envelope(raw)["code"], 50301)
            self.assertEqual(fetch(self.database.dsn,
                "SELECT required || ':' || ttl_seconds || ':' || revision "
                "FROM admin_step_up_policies WHERE operation = 'ASSIGN_ROLE';"), "true:120:1")
            self.assertEqual(fetch(self.database.dsn, "SELECT count(*) FROM admin_audit_events;"), "0")
        finally:
            self.database.verify_target()
            run_psql(self.database.dsn, "DROP TRIGGER fail_audit ON admin_audit_events; "
                     "DROP FUNCTION fail_audit_insert();")

    def _role_state(self):
        return fetch(self.database.dsn, ROLE_STATE_SQL)

    def _confirmation_count(self, token=None):
        where = "" if token is None else f" WHERE token = {sql_literal(token)}"
        return int(fetch(self.database.dsn, f"SELECT count(*) FROM admin_confirmations{where};"))

    def _create_failing_confirmation_trigger(self):
        self.database.verify_target()
        run_psql(
            self.database.dsn,
            """
            CREATE OR REPLACE FUNCTION fail_confirmation() RETURNS trigger AS $$
            BEGIN RAISE EXCEPTION 'confirmation store unavailable'; END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_confirmation BEFORE INSERT ON admin_confirmations
            FOR EACH ROW EXECUTE FUNCTION fail_confirmation();
            """,
        )
        self.addCleanup(
            run_psql,
            self.database.dsn,
            "DROP TRIGGER IF EXISTS fail_confirmation ON admin_confirmations; "
            "DROP FUNCTION IF EXISTS fail_confirmation();",
            False,
        )

    # ── HTTP/PB parity: 40901 ───────────────────────────────────────────────

    def test_should_return_full_40901_over_http_and_pb_without_business_change(self):
        self.assertEqual(self._role_state(), "1:user:read")
        self.assertEqual(self._confirmation_count(), 0)

        response, raw = set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 409, raw)
        self.assertIsNotNone(response.getheader("x-request-id"), "HTTP request id is required")
        body = envelope(raw)
        self.assertEqual(body["code"], 40901)
        self.assertEqual(body["msg"], "confirmation_required")
        http_data = body["data"]
        self.assertTrue(http_data["confirmationToken"])
        self.assertRegex(
            http_data["expiresAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$"
        )
        self.assertEqual(
            http_data["diff"],
            {
                "target": "viewer",
                "before": {"permissions": ["user:read"]},
                "after": {"permissions": ["user:read", "role:read"]},
            },
        )
        self.assertEqual(self._role_state(), "1:user:read", "40901 must not write")
        self.assertEqual(
            self._confirmation_count(http_data["confirmationToken"]),
            1,
            "40901 recovery must persist exactly its pending confirmation",
        )
        self.assertEqual(self._confirmation_count(), 1)

        response, raw = pb_set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 409, raw)
        self.assertIsNotNone(response.getheader("x-request-id"), "PB request id is required")
        business = pb_business(raw)
        self.assertEqual(business["rpc"], 9)  # FAILED_PRECONDITION
        self.assertEqual(business["code"], 40901)
        self.assertEqual(business["msg"], "confirmation_required")
        pb_confirmation = business["confirmation"]
        self.assertIsNotNone(pb_confirmation, "PB 40901 must carry the confirmation detail")
        self.assertTrue(pb_confirmation["confirmationToken"])
        self.assertRegex(
            pb_confirmation["expiresAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$"
        )
        self.assertEqual(
            {
                "target": pb_confirmation["diff"]["target"],
                "before": json.loads(pb_confirmation["diff"]["before"]),
                "after": json.loads(pb_confirmation["diff"]["after"]),
            },
            http_data["diff"],
            "HTTP and PB must expose the same complete diff",
        )
        self.assertEqual(self._role_state(), "1:user:read", "PB 40901 must not write")
        self.assertEqual(
            self._confirmation_count(pb_confirmation["confirmationToken"]),
            1,
            "PB 40901 recovery must persist exactly its pending confirmation",
        )
        self.assertEqual(self._confirmation_count(), 2)

    # ── HTTP/PB parity: 40902 ───────────────────────────────────────────────

    def test_should_return_40902_without_confirmation_detail_over_http_and_pb(self):
        # HTTP first.
        response, raw = set_role_permissions()
        self.assertEqual(response.status, 409, raw)
        token = envelope(raw)["data"]["confirmationToken"]
        run_psql(self.database.dsn, "UPDATE roles SET revision = 2 WHERE id = 'viewer';")
        response, raw = set_role_permissions(token=token)
        self.assertEqual(response.status, 409, raw)
        self.assertIsNotNone(response.getheader("x-request-id"))
        conflict = envelope(raw)
        self.assertEqual(conflict["code"], 40902)
        self.assertEqual(conflict["msg"], "revision_conflict")
        self.assertNotIn("data", conflict, "40902 must not expose confirmation details")
        self.assertEqual(self._role_state(), "2:user:read", "40902 must not write")
        self.assertEqual(self._confirmation_count(token), 1, "40902 must not consume the token")

        # PB on a fresh fixture.
        seed(self.database)
        response, raw = pb_set_role_permissions()
        self.assertEqual(response.status, 409, raw)
        token = pb_business(raw)["confirmation"]["confirmationToken"]
        run_psql(self.database.dsn, "UPDATE roles SET revision = 2 WHERE id = 'viewer';")
        response, raw = pb_set_role_permissions(token=token)
        self.assertEqual(response.status, 409, raw)
        self.assertIsNotNone(response.getheader("x-request-id"))
        business = pb_business(raw)
        self.assertEqual(business["rpc"], 10)  # ABORTED
        self.assertEqual(business["code"], 40902)
        self.assertEqual(business["msg"], "revision_conflict")
        self.assertIsNone(
            business["confirmation"], "PB 40902 must not expose confirmation details"
        )
        self.assertEqual(self._role_state(), "2:user:read", "PB 40902 must not write")
        self.assertEqual(self._confirmation_count(token), 1, "PB 40902 must not consume the token")

    # ── HTTP/PB parity: 50301 ───────────────────────────────────────────────

    def test_should_preserve_50301_over_http_and_pb_on_dependency_failure(self):
        self._create_failing_confirmation_trigger()

        response, raw = set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 503, raw)
        self.assertIsNotNone(response.getheader("x-request-id"))
        unavailable = envelope(raw)
        self.assertEqual(unavailable["code"], 50301)
        self.assertEqual(unavailable["msg"], "service_unavailable")
        self.assertNotIn("data", unavailable, "50301 must not expose a partial confirmation")
        self.assertEqual(self._role_state(), "1:user:read", "50301 must not write")
        self.assertEqual(self._confirmation_count(), 0, "50301 must not persist a token")

        response, raw = pb_set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 503, raw)
        self.assertIsNotNone(response.getheader("x-request-id"))
        business = pb_business(raw)
        self.assertEqual(business["rpc"], 14)  # UNAVAILABLE
        self.assertEqual(business["code"], 50301)
        self.assertEqual(business["msg"], "service_unavailable")
        self.assertIsNone(
            business["confirmation"], "PB 50301 must not expose a partial confirmation"
        )
        self.assertEqual(self._role_state(), "1:user:read", "PB 50301 must not write")
        self.assertEqual(self._confirmation_count(), 0, "PB 50301 must not persist a token")

    # ── Existing SQL concurrency scenarios ──────────────────────────────────

    def test_should_recover_full_40901_then_conflict_after_revision_change(self):
        response, raw = set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 409, raw)
        recovered = envelope(raw)
        self.assertEqual(recovered["code"], 40901)
        self.assertEqual(recovered["msg"], "confirmation_required")
        data = recovered["data"]
        self.assertTrue(data["confirmationToken"])
        self.assertTrue(data["expiresAt"])
        self.assertEqual(data["diff"]["target"], "viewer")
        self.assertEqual(data["diff"]["before"], {"permissions": ["user:read"]})
        self.assertEqual(
            data["diff"]["after"], {"permissions": ["user:read", "role:read"]}
        )

        # Another connection changes the target revision and commits.
        run_psql(self.database.dsn, "UPDATE roles SET revision = 2 WHERE id = 'viewer';")
        response, raw = set_role_permissions(token=data["confirmationToken"])
        self.assertEqual(response.status, 409, raw)
        conflict = envelope(raw)
        self.assertEqual(conflict["code"], 40902)
        self.assertEqual(conflict["msg"], "revision_conflict")
        self.assertNotIn("data", conflict)
        self.assertEqual(self._role_state(), "2:user:read")

    def test_should_reject_write_when_revocation_commits_while_blocked(self):
        # A first preview creates a live confirmation token.
        response, raw = set_role_permissions()
        self.assertEqual(response.status, 409, raw)
        token = envelope(raw)["data"]["confirmationToken"]

        # Connection 2 takes the shared advisory lock, revokes the operator's
        # write permission, holds the lock briefly, then commits. The HTTP write
        # resolves the stale principal but blocks in authorize() on this lock.
        revoke = psql_popen(
            self.database.dsn,
            f"BEGIN; SELECT pg_advisory_xact_lock({ADVISORY_KEY}); "
            "DELETE FROM role_permissions WHERE role_id = 'admin' AND "
            "permission_code = 'role:permission:write'; "
            "SELECT pg_sleep(2); COMMIT;",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(revoke.wait, 10)
        time.sleep(0.5)
        response, raw = set_role_permissions(token=token)
        revoke.communicate(timeout=10)
        self.assertEqual(response.status, 403, raw)
        denied = envelope(raw)
        self.assertEqual(denied["code"], 40302)
        self.assertEqual(denied["msg"], "permission_denied")
        # The target, its revision, and the unconsumed confirmation are intact.
        self.assertEqual(self._role_state(), "1:user:read")
        self.assertEqual(
            self._confirmation_count(token),
            1,
            "a denied write must not consume the confirmation token",
        )

    def test_should_hold_target_lock_until_confirmation_is_issued(self):
        # The preview must read the target and issue the token inside one
        # transaction. A slow token insert widens the old read-then-issue gap;
        # a concurrent target update must stay blocked until the preview
        # commits. If the update wins that race, the old implementation issued
        # a 40901 built from a revision that was already gone.
        self.database.verify_target()
        run_psql(
            self.database.dsn,
            """
            CREATE OR REPLACE FUNCTION slow_confirmation() RETURNS trigger AS $$
            BEGIN PERFORM pg_sleep(1.5); RETURN NEW; END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER slow_confirmation BEFORE INSERT ON admin_confirmations
            FOR EACH ROW EXECUTE FUNCTION slow_confirmation();
            """,
        )
        self.addCleanup(
            run_psql,
            self.database.dsn,
            "DROP TRIGGER IF EXISTS slow_confirmation ON admin_confirmations; "
            "DROP FUNCTION IF EXISTS slow_confirmation();",
            False,
        )

        result = {}

        def preview():
            result["response"], result["raw"] = set_role_permissions(token="expired-token")

        worker = threading.Thread(target=preview)
        worker.start()
        time.sleep(0.5)  # the preview is now inside the slow token insert

        update = psql_popen(
            self.database.dsn,
            "UPDATE roles SET revision = 2 WHERE id = 'viewer';",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(update.wait, 10)
        time.sleep(0.3)
        self.assertIsNone(
            update.poll(),
            "the target update must block while the confirmation transaction holds the row",
        )
        worker.join(timeout=10)
        self.assertFalse(worker.is_alive(), "preview must finish after the slow insert")
        update.communicate(timeout=10)
        self.assertEqual(result["response"].status, 409, result["raw"])
        self.assertEqual(envelope(result["raw"])["code"], 40901)
        self.assertEqual(fetch(self.database.dsn, "SELECT revision FROM roles WHERE id = 'viewer';"), "2")

    def test_should_keep_session_and_cookies_when_pb_logout_revocation_fails(self):
        # A server-side revocation failure must be an error with no Set-Cookie:
        # the client keeps the still-live credential for a retry, and the next
        # authenticated call succeeds once the dependency recovers.
        self.database.verify_target()
        run_psql(
            self.database.dsn,
            """
            CREATE OR REPLACE FUNCTION fail_session_delete() RETURNS trigger AS $$
            BEGIN RAISE EXCEPTION 'session store unavailable'; END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_session_delete BEFORE DELETE ON admin_sessions
            FOR EACH ROW EXECUTE FUNCTION fail_session_delete();
            """,
        )
        self.addCleanup(
            run_psql,
            self.database.dsn,
            "DROP TRIGGER IF EXISTS fail_session_delete ON admin_sessions; "
            "DROP FUNCTION IF EXISTS fail_session_delete();",
            False,
        )

        connection = http.client.HTTPConnection(*SERVER_ADDRESS, timeout=20)
        try:
            connection.request(
                "POST",
                "/pb/admin/v1/AuthService/Logout",
                body=b"",
                headers={
                    "Cookie": f"wb_session={ADMIN_TOKEN}",
                    "X-CSRF-Token": ADMIN_CSRF,
                    "Origin": ORIGIN,
                },
            )
            response = connection.getresponse()
            raw = response.read()
            set_cookies = [
                value for name, value in response.getheaders() if name.lower() == "set-cookie"
            ]
        finally:
            connection.close()
        self.assertEqual(response.status, 503, raw)
        self.assertEqual(set_cookies, [], "a failed revocation must keep the cookies")
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 14)  # UNAVAILABLE
        business = parse(first_bytes(parse(first_bytes(status, 3)), 2))
        self.assertEqual(first_varint(business, 1), 50301)
        self.assertEqual(first_bytes(business, 2), b"service_unavailable")

        # The session really survived the failed revocation.
        connection = http.client.HTTPConnection(*SERVER_ADDRESS, timeout=20)
        try:
            connection.request(
                "POST",
                "/pb/admin/v1/AuthService/GetSession",
                body=b"",
                headers={"Cookie": f"wb_session={ADMIN_TOKEN}"},
            )
            response = connection.getresponse()
            response.read()
        finally:
            connection.close()
        self.assertEqual(response.status, 200)

    def test_should_preserve_service_unavailable_when_issuing_the_token_fails(self):
        self._create_failing_confirmation_trigger()

        response, raw = set_role_permissions(token="expired-token")
        self.assertEqual(response.status, 503, raw)
        unavailable = envelope(raw)
        self.assertEqual(unavailable["code"], 50301)
        self.assertEqual(unavailable["msg"], "service_unavailable")
        self.assertNotIn("data", unavailable)
        self.assertEqual(
            fetch(self.database.dsn, "SELECT revision FROM roles WHERE id = 'viewer';"),
            "1",
            "a failed preview must not change the target",
        )

    def test_should_return_40902_when_revision_change_commits_while_blocked(self):
        response, raw = set_role_permissions()
        self.assertEqual(response.status, 409, raw)
        token = envelope(raw)["data"]["confirmationToken"]

        bump = psql_popen(
            self.database.dsn,
            f"BEGIN; SELECT pg_advisory_xact_lock({ADVISORY_KEY}); "
            "UPDATE roles SET revision = 2 WHERE id = 'viewer'; "
            "SELECT pg_sleep(2); COMMIT;",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(bump.wait, 10)
        time.sleep(0.5)
        response, raw = set_role_permissions(token=token)
        bump.communicate(timeout=10)
        self.assertEqual(response.status, 409, raw)
        conflict = envelope(raw)
        self.assertEqual(conflict["code"], 40902)
        self.assertEqual(
            fetch(self.database.dsn, "SELECT revision FROM roles WHERE id = 'viewer';"),
            "2",
        )
        self.assertEqual(
            self._confirmation_count(token),
            1,
            "a revision conflict must not consume the confirmation token",
        )


def _candidate_binary_problem():
    """Returns why the configured candidate binary cannot run, or ``None``."""
    if not BINARY_REQUESTED:
        return (
            "WEARBASE_BINARY (or the first argument) must name the candidate "
            "binary when WEARBASE_TEST_PG_ADMIN_URL is set"
        )
    try:
        mode = BINARY.stat().st_mode
    except FileNotFoundError:
        return f"candidate binary does not exist: {BINARY}"
    except OSError as error:
        return f"candidate binary cannot be inspected: {BINARY}: {_last_line(str(error))}"
    if not stat.S_ISREG(mode):
        return f"candidate binary is not a regular file: {BINARY}"
    if not mode & 0o111:
        return f"candidate binary is not executable: {BINARY}"
    return None


def _refuse_or_skip_missing_admin(force=False):
    if force or LEGACY_DATABASE_URL or BINARY_REQUESTED:
        print(
            "refusing: WEARBASE_TEST_PG_ADMIN_URL is required; DATABASE_URL is never "
            "used as a test target",
            file=sys.stderr,
        )
        return 2
    print(
        "skipped: set WEARBASE_TEST_PG_ADMIN_URL to an empty maintenance database",
        file=sys.stderr,
    )
    return 0


def binary_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def main():
    if ARG_BINARY and ENV_BINARY and BINARY != Path(ENV_BINARY).resolve():
        print("refusing: candidate argument conflicts with WEARBASE_BINARY", file=sys.stderr)
        return 2
    if PREVIOUS and BINARY_REQUESTED and Path(PREVIOUS).resolve() == BINARY:
        print("refusing: previous binary must differ from candidate", file=sys.stderr)
        return 2
    if "--preflight-only" in sys.argv:
        if not ADMIN_URL:
            return _refuse_or_skip_missing_admin(force=True)
        try:
            preflight(ADMIN_URL)
        except TargetRefused as error:
            print(f"refusing: {error}", file=sys.stderr)
            return 2
        except Exception as error:  # noqa: BLE001 - entry must fail closed
            print(f"refusing: cannot verify the admin target: {_last_line(str(error))}", file=sys.stderr)
            return 2
        print("preflight accepted")
        return 0
    if not ADMIN_URL:
        return _refuse_or_skip_missing_admin()
    candidate_problem = _candidate_binary_problem()
    if candidate_problem is not None:
        print(
            f"refusing: {candidate_problem}; PostgreSQL acceptance was not started",
            file=sys.stderr,
        )
        return 2
    try:
        local_redis()
        candidate_hash = binary_digest(BINARY)
        print(f"candidate {BINARY} sha256={candidate_hash}", flush=True)
        if PREVIOUS:
            previous = Path(PREVIOUS).resolve()
            if not previous.is_file() or not os.access(previous, os.X_OK):
                raise ValueError("previous binary is missing or not executable")
            previous_hash = binary_digest(previous)
            if previous_hash == candidate_hash:
                raise ValueError("previous binary has the same content as candidate")
            print(f"previous {previous} sha256={previous_hash}", flush=True)
    except (OSError, ValueError) as error:
        print(f"refusing: {error}", file=sys.stderr)
        return 2
    suite = unittest.TestSuite()
    loader = unittest.TestLoader()
    suite.addTests(loader.loadTestsFromTestCase(IsolationGuardTest))
    suite.addTests(loader.loadTestsFromTestCase(PgUpgradeTest))
    suite.addTests(loader.loadTestsFromTestCase(PgBootstrapTest))
    suite.addTests(loader.loadTestsFromTestCase(PgAcceptanceTest))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
