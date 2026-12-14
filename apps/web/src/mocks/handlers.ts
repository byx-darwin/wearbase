import { http, HttpResponse } from "msw";
import type { AuditMethod, GetRateLimitRuleRequest, ListEventsRequest, RateLimitRuleItem, SetRateLimitRuleRequest } from "../api/types";
import { ApiError } from "../api/errors";
import { ADMIN_ENDPOINTS } from "../generated";
import {
  CSRF_COOKIE,
  CSRF_VALUE,
  DEFAULT_EXPIRES_AT,
  DEFAULT_SCENARIO,
  PROVIDER,
  VALID_TOTP_CODE,
  permissionsForUser,
  resolveApprovedUser,
  seedState,
  sessionCookieHeader,
  sessionFromCookies,
  type MockApplication,
  type MockState,
  type MockStepUpOperation,
  type PendingConfirmation,
  type Scenario,
} from "./state";

let state: MockState = seedState();
let scenario: Scenario = { ...DEFAULT_SCENARIO };

export const PERMISSION_DICTIONARY = [
  { code: "user:read", name: "查看用户" },
  { code: "access:review", name: "审批申请" },
  { code: "role:read", name: "查看角色" },
  { code: "permission:read", name: "查看权限" },
  { code: "role:permission:write", name: "修改角色权限" },
  { code: "user:role:assign", name: "分配角色" },
  { code: "security:policy:manage", name: "管理二次验证策略" },
  { code: "audit:read", name: "读取审计记录" },
  { code: "rate-limit:manage", name: "管理限流配置" },
];

export function resetMock(): void {
  state = seedState();
  scenario = { ...DEFAULT_SCENARIO };
}

export function setMockScenario(patch: Partial<Scenario>): void {
  scenario = { ...scenario, ...patch };
}

export function mockStateSnapshot(): unknown {
  return {
    applications: state.applications,
    users: state.users,
    roles: state.roles,
    sessions: state.sessions,
    challenges: state.challenges,
    scenario,
  };
}

function normalizedPermissions(roleId: string, permissions: string[]): string[] {
  const values = new Set(permissions);
  if (roleId === "admin") values.add("rate-limit:manage");
  return [...values].sort();
}

function canChangeRestrictedPermissions(roleId: string, operator: string[], before: string[], after: string[]): boolean {
  return ["security:policy:manage", "audit:read", "rate-limit:manage"].every((permission) => {
    const requested = after.includes(permission);
    return (roleId !== "admin" || requested) &&
      (operator.includes(permission) || before.includes(permission) === requested);
  });
}

async function auditMutation(method: AuditMethod, request: Request, cookies: Record<string, string>, run: () => Promise<Response>) {
  const actorUserId = sessionFromCookies(state, cookies)?.userId;
  const { confirmationToken } = await readBody<{ confirmationToken?: string }>(request.clone());
  const response = await run();
  const requestId = response.headers.get("X-Request-Id");
  if (!requestId || response.status >= 500 || response.status === 429) return response;
  const { code } = await response.clone().json() as { code: number };
  if (code !== 40901 || confirmationToken) {
    state.auditEvents.push({
      eventId: String(state.auditEvents.length + 1),
      requestId, actorUserId, method, occurredAt: new Date().toISOString(),
      outcome: response.ok ? "AUDIT_OUTCOME_SUCCEEDED" : "AUDIT_OUTCOME_REJECTED",
      businessCode: code,
    });
  }
  return response;
}

function consumeStepUp(operation: MockStepUpOperation, sessionId: string, change: string, token?: string): boolean {
  const policy = state.stepUpPolicies[operation];
  if (!policy.required) return true;
  const grant = token ? state.stepUps[token] : undefined;
  if (!token || !grant || grant.sessionId !== sessionId || grant.operation !== operation ||
      grant.change !== change || grant.policyRevision !== policy.revision || grant.expiresAt <= Date.now()) {
    return false;
  }
  delete state.stepUps[token];
  return true;
}

function nextRequestId(): string {
  const id = `req-${state.nextRequestSeq}`;
  state.nextRequestSeq += 1;
  return id;
}

function errorJson(
  httpStatus: number,
  code: number,
  msg: string,
  data?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const body = data === undefined ? { code, msg } : { code, msg, data };
  return HttpResponse.json(body, {
    status: httpStatus,
    headers: {
      "X-Request-ID": nextRequestId(),
      "Set-Cookie": `${CSRF_COOKIE}=${CSRF_VALUE}; Path=/; SameSite=Lax`,
      ...extraHeaders,
    },
  });
}

function okJson<T>(data: T, extraHeaders: Record<string, string> = {}) {
  return HttpResponse.json(
    { code: 200, msg: "ok", data },
    {
      status: 200,
      headers: {
        "X-Request-ID": nextRequestId(),
        "Set-Cookie": `${CSRF_COOKIE}=${CSRF_VALUE}; Path=/; SameSite=Lax`,
        ...extraHeaders,
      },
    },
  );
}

// 场景模拟（429 / 500 / 网络中断）在所有管理接口前统一短路。
function scenarioGuard(): Response | null {
  if (scenario.networkError) {
    return HttpResponse.error();
  }
  if (scenario.serverError) {
    return errorJson(500, 50001, "internal_error");
  }
  if (scenario.rateLimited) {
    return errorJson(429, 42901, "rate_limited", { retryAfterSeconds: scenario.retryAfterSeconds }, {
      "Retry-After": String(scenario.retryAfterSeconds),
    });
  }
  return null;
}

interface AuthedContext {
  sessionId: string;
  userId: string;
  permissions: string[];
}

function requireSession(
  cookies: Record<string, string>,
  permission?: string,
): AuthedContext | Response {
  const session = sessionFromCookies(state, cookies);
  if (!session) {
    return errorJson(401, 40101, "unauthenticated");
  }
  const permissions = permissionsForUser(state, session.userId);
  if (permission && !permissions.includes(permission)) {
    return errorJson(403, 40302, "permission_denied");
  }
  return { sessionId: session.sessionId, userId: session.userId, permissions };
}

function sessionData(userId: string): {
  sessionId: string;
  userId: string;
  permissions: string[];
  expiresAt: string;
} {
  const sessionId = `sid-${state.nextSessionSeq}`;
  state.nextSessionSeq += 1;
  state.sessions[sessionId] = { sessionId, userId, expiresAt: DEFAULT_EXPIRES_AT };
  return {
    sessionId,
    userId,
    permissions: permissionsForUser(state, userId),
    expiresAt: DEFAULT_EXPIRES_AT,
  };
}

function confirmation(
  method: PendingConfirmation["method"],
  target: string,
  revision: number,
  payload: Record<string, unknown>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  const token = `confirm-${state.nextRequestSeq}`;
  state.pendingConfirmations[token] = {
    token,
    method,
    target,
    revision,
    payload,
    expiresAt: "2030-01-01T00:02:00Z",
  };
  return errorJson(409, 40901, "confirmation_required", {
    confirmationToken: token,
    expiresAt: "2030-01-01T00:02:00Z",
    diff: { target, before, after },
  });
}

async function readBody<T>(request: Request): Promise<T> {
  return (await request.json()) as T;
}

// 游标分页：pageToken 为模拟的偏移量（真实服务为不透明游标），
// nextPageToken 为空字符串表示末页，空页 items 为空数组。
function paginate<T>(
  items: T[],
  pageSize: number | undefined,
  pageToken: string | undefined,
): { items: T[]; nextPageToken: string } {
  const size = Math.max(1, Math.min(pageSize && pageSize > 0 ? pageSize : 20, 100));
  const start = pageToken ? Number.parseInt(pageToken, 10) || 0 : 0;
  const page = items.slice(start, start + size);
  const next = start + size < items.length ? String(start + size) : "";
  return { items: page, nextPageToken: next };
}

function quotaKey(endpoint: string, userId?: string): string {
  return userId === undefined ? `endpoint:${endpoint}` : `user:${userId}`;
}

function readQuota(endpoint: string, userId?: string): RateLimitRuleItem {
  return state.rateLimitRules.get(quotaKey(endpoint, userId)) ?? {
    endpoint, userId, maxRequests: userId === undefined ? 100 : 0,
    windowSeconds: userId === undefined ? 60 : 0, revision: "0", inherited: true,
  };
}

function checkQuota(bucketKey: string, now: number) {
  const rule = state.rateLimitRules.get(bucketKey);
  if (!rule || rule.inherited) return null;
  const elapsed = now % rule.windowSeconds;
  const window = now - elapsed;
  const previous = state.rateLimitCounts.get(bucketKey);
  const count = previous?.window === window ? previous.count : 0;
  const wait = count >= rule.maxRequests ? rule.windowSeconds - elapsed : 0;
  return { bucketKey, window, count, wait };
}

function validateQuotaTarget(endpoint: string, userId?: string): Response | null {
  const valid = userId === undefined
    ? ADMIN_ENDPOINTS.some((name) => name === endpoint)
    : !endpoint && typeof userId === "string" && userId.length > 0 && userId.length <= 510;
  if (!valid) return errorJson(400, 40001, "invalid_field");
  return userId === undefined || Object.prototype.hasOwnProperty.call(state.users, userId) ? null : errorJson(404, 40401, "not_found");
}

export const handlers = [
  http.all("/api/admin/v1/*", ({ request, cookies }) => {
    const path = new URL(request.url).pathname.slice("/api/admin/v1/".length);
    const endpoint = path === "session" ? "AuthService/GetSession" : path;
    const session = sessionFromCookies(state, cookies);
    const now = Math.floor(Date.now() / 1000);
    const shared = checkQuota(quotaKey(endpoint), now);
    const personal = session ? checkQuota(quotaKey("", session.userId), now) : null;
    const retryAfterSeconds = Math.max(shared?.wait ?? 0, personal?.wait ?? 0);
    if (retryAfterSeconds > 0) {
      const scope = shared?.wait ? (personal?.wait ? "BOTH" : "ENDPOINT") : "PERSONAL";
      return errorJson(429, 42901, "rate_limited", { retryAfterSeconds, scope }, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
    for (const bucket of [shared, personal]) {
      if (bucket) state.rateLimitCounts.set(bucket.bucketKey, { window: bucket.window, count: bucket.count + 1 });
    }
  }),

  http.post("/api/admin/v1/RateLimitService/ListRules", ({ cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const auth = requireSession(cookies, "rate-limit:manage");
    return auth instanceof HttpResponse ? auth : okJson({ items: ADMIN_ENDPOINTS.map((endpoint) => readQuota(endpoint)) });
  }),

  http.post("/api/admin/v1/RateLimitService/GetRule", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const auth = requireSession(cookies, "rate-limit:manage");
    if (!("sessionId" in auth)) return auth;
    const { endpoint = "", userId } = await readBody<GetRateLimitRuleRequest>(request);
    return validateQuotaTarget(endpoint, userId) ?? okJson(readQuota(endpoint, userId));
  }),

  http.post("/api/admin/v1/RateLimitService/SetRule", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const auth = requireSession(cookies, "rate-limit:manage");
    if (!("sessionId" in auth)) return auth;
    const { endpoint = "", userId, maxRequests = 0, windowSeconds = 0, expectedRevision, resetToDefault } =
      await readBody<SetRateLimitRuleRequest>(request);
    const invalid = validateQuotaTarget(endpoint, userId);
    if (invalid) return invalid;
    const customValid = Number.isInteger(maxRequests) && maxRequests >= 1 && maxRequests <= 1_000_000 &&
      Number.isInteger(windowSeconds) && windowSeconds >= 1 && windowSeconds <= 3600;
    if (resetToDefault ? maxRequests !== 0 || windowSeconds !== 0 : !customValid) {
      return errorJson(400, 40001, "invalid_field");
    }
    const current = readQuota(endpoint, userId);
    if (expectedRevision !== current.revision) return errorJson(409, 40902, "revision_conflict");
    const updated: RateLimitRuleItem = {
      endpoint, userId, maxRequests: resetToDefault ? (userId === undefined ? 100 : 0) : maxRequests,
      windowSeconds: resetToDefault ? (userId === undefined ? 60 : 0) : windowSeconds,
      inherited: resetToDefault === true, revision: String(Number(current.revision) + 1),
    };
    const key = quotaKey(endpoint, userId);
    state.rateLimitRules.set(key, updated);
    state.rateLimitCounts.delete(key);
    return okJson(updated);
  }),

  http.post("/api/admin/v1/AuthService/StartLogin", async ({ request }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ purpose?: string }>(request);
    if (body.purpose !== "APPLY" && body.purpose !== "LOGIN") {
      return errorJson(400, 40001, "invalid_field", [
        { field: "purpose", reason: "must be APPLY or LOGIN" },
      ]);
    }
    const stateId = `s${state.nextStateSeq}`;
    state.nextStateSeq += 1;
    state.states[stateId] = { purpose: body.purpose, code: "" };
    return okJson({
      authorizeUrl: `https://id.example.test/auth?state=${stateId}`,
      state: stateId,
      provider: PROVIDER,
    });
  }),

  http.post("/api/admin/v1/AuthService/CompleteEnterpriseLogin", async ({ request }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ state?: string; code?: string }>(request);
    if (!body.state || !state.states[body.state]) {
      return errorJson(401, 40103, "challenge_expired");
    }
    const binding = state.states[body.state];
    const aliases = new Map([
      ["fixture-code", "fixture-code-a"],
      ["admin-code", "fixture-code-admin"],
      ["reviewer-code", "fixture-code-reviewer"],
    ]);
    const code = body.code ?? "";
    const identity = state.identities[aliases.get(code) ?? code];
    if (!identity) {
      return errorJson(401, 40101, "unauthenticated");
    }
    binding.code = body.code ?? "";
    if (binding.purpose === "APPLY") {
      // 稳定的非凭据主体标识（subjectId）与 proof 一并返回；姓名（displayName）只用于展示。
      return okJson({
        applicationProof: identity.code,
        displayName: identity.displayName,
        subjectId: identity.subjectId,
      });
    }
    const user = resolveApprovedUser(state, identity.code);
    if (!user) {
      return errorJson(403, 40301, "application_not_approved");
    }
    const challenge = `c${state.nextChallengeSeq}`;
    state.nextChallengeSeq += 1;
    state.challenges[challenge] = {
      userId: user.userId,
      totpBindingRequired: !user.totpBound,
    };
    return okJson({ challenge, totpBindingRequired: !user.totpBound });
  }),

  http.post("/api/admin/v1/AccessService/ListDepartments", () =>
    HttpResponse.json({ code: 200, msg: "ok", data: { items: [] } })),
  http.post("/api/admin/v1/AccessService/Apply", async ({ request }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ applicationProof?: string; displayName?: string }>(request);
    const identity = state.identities[body.applicationProof ?? ""];
    if (!identity) {
      return errorJson(400, 40001, "invalid_field", [
        { field: "applicationProof", reason: "unknown proof" },
      ]);
    }
    if (!body.displayName || body.displayName.trim().length === 0) {
      return errorJson(400, 40001, "invalid_field", [
        { field: "displayName", reason: "required" },
      ]);
    }
    if (identity.applicationId) {
      const existing = state.applications[identity.applicationId];
      return okJson({ applicationId: existing.applicationId, status: existing.status });
    }
    const applicationId = `a-${state.nextApplicationSeq}`;
    state.nextApplicationSeq += 1;
    state.applications[applicationId] = {
      applicationId,
      displayName: body.displayName.trim(),
      status: "PENDING",
      revision: 1,
    };
    identity.applicationId = applicationId;
    return okJson({ applicationId, status: "PENDING" });
  }),

  http.post("/api/admin/v1/AccessService/GetApplication", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ applicationId?: string; applicationProof?: string }>(request);
    const session = sessionFromCookies(state, cookies);
    const reviewer = session
      ? permissionsForUser(state, session.userId).includes("access:review")
      : false;

    // 本人查询必须携带 proof；编号本身不能授权。审批人用正式会话按编号查询。
    let application: MockApplication | undefined;
    if (reviewer) {
      application = body.applicationId ? state.applications[body.applicationId] : undefined;
    } else {
      const identity = body.applicationProof ? state.identities[body.applicationProof] : undefined;
      if (!identity) {
        return errorJson(404, 40401, "not_found");
      }
      if (body.applicationId && identity.applicationId !== body.applicationId) {
        return errorJson(404, 40401, "not_found");
      }
      application = identity.applicationId
        ? state.applications[identity.applicationId]
        : undefined;
    }
    if (!application) {
      return errorJson(404, 40401, "not_found");
    }
    const result = {
      applicationId: application.applicationId,
      status: application.status,
      displayName: application.displayName,
      revision: String(application.revision),
      ...(application.roleId !== undefined ? { roleId: application.roleId } : {}),
      ...(reviewer && application.note !== undefined ? { note: application.note } : {}),
    };
    return okJson(result);
  }),

  http.post("/api/admin/v1/AccessService/Review", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{
      applicationId?: string;
      decision?: string;
      roleId?: string;
      note?: string;
      expectedRevision?: string;
      confirmationToken?: string;
    }>(request);
    const auth = requireSession(cookies, "access:review");
    if (auth instanceof HttpResponse) {
      return auth;
    }
    if (body.decision !== "APPROVE" && body.decision !== "REJECT") {
      return errorJson(400, 40001, "invalid_field", [
        { field: "decision", reason: "must be APPROVE or REJECT" },
      ]);
    }
    if (body.decision === "REJECT" && body.roleId) {
      return errorJson(400, 40001, "invalid_field", [
        { field: "roleId", reason: "not allowed with REJECT" },
      ]);
    }
    const application = state.applications[body.applicationId ?? ""];
    if (!application) {
      return errorJson(404, 40401, "not_found");
    }
    if (
      body.expectedRevision &&
      body.expectedRevision !== String(application.revision)
    ) {
      return errorJson(409, 40902, "revision_conflict");
    }

    const targetRevision = application.revision;
    if (body.confirmationToken) {
      const pending = state.pendingConfirmations[body.confirmationToken];
      if (!pending || pending.method !== "Review" || pending.target !== application.applicationId) {
        return errorJson(409, 40901, "confirmation_required", {
          confirmationToken: body.confirmationToken,
          expiresAt: "2030-01-01T00:02:00Z",
          diff: { target: application.applicationId, before: {}, after: {} },
        });
      }
      delete state.pendingConfirmations[body.confirmationToken];
    }

    const nextRevision = targetRevision + 1;
    application.revision = nextRevision;
    let roleAssigned = false;
    if (body.decision === "APPROVE") {
      application.status = "APPROVED";
      if (body.roleId) {
        const userId = application.userId ?? `u-${application.applicationId}`;
        application.userId = userId;
        application.roleId = body.roleId;
        const role = state.roles[body.roleId];
        if (role) {
          state.users[userId] = {
            userId,
            displayName: application.displayName,
            status: "ACTIVE",
            roleIds: [body.roleId],
            revision: 1,
            totpBound: false,
          };
          roleAssigned = true;
        }
      }
    } else {
      application.status = "REJECTED";
      if (body.note) {
        application.note = body.note;
      }
    }
    return okJson({
      status: application.status,
      roleAssigned,
      revision: String(nextRevision),
    });
  }),

  http.post("/api/admin/v1/AuthService/BeginTotpBinding", async ({ request }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ challenge?: string }>(request);
    const challenge = state.challenges[body.challenge ?? ""];
    if (!challenge) {
      return errorJson(401, 40103, "challenge_expired");
    }
    if (!challenge.totpBindingRequired) {
      return errorJson(401, 40103, "challenge_expired");
    }
    const user = state.users[challenge.userId];
    const secret = "JBSWY3DPEHPK3PXP";
    const otpauthUri = `otpauth://totp/WearBase:${user.userId}?secret=${secret}&issuer=WearBase&algorithm=SHA1&digits=6&period=30`;
    state.bindings[body.challenge ?? ""] = { secret, otpauthUri };
    return okJson({ secret, otpauthUri });
  }),

  http.post("/api/admin/v1/AuthService/VerifyTotp", async ({ request }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const body = await readBody<{ challenge?: string; code?: string }>(request);
    const challenge = state.challenges[body.challenge ?? ""];
    if (!challenge) {
      return errorJson(401, 40103, "challenge_expired");
    }
    if (body.code !== VALID_TOTP_CODE) {
      return errorJson(401, 40104, "invalid_totp_code");
    }
    const user = state.users[challenge.userId];
    if (challenge.totpBindingRequired) {
      user.totpBound = true;
    }
    delete state.challenges[body.challenge ?? ""];
    delete state.bindings[body.challenge ?? ""];
    const data = sessionData(user.userId);
    return okJson(data, { "Set-Cookie": sessionCookieHeader(data.sessionId, 3600) });
  }),

  http.post("/api/admin/v1/AuthService/Logout", async ({ cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const session = sessionFromCookies(state, cookies);
    if (!session) {
      return errorJson(401, 40101, "unauthenticated");
    }
    delete state.sessions[session.sessionId];
    return okJson({}, { "Set-Cookie": sessionCookieHeader("", 0) });
  }),

  http.get("/api/admin/v1/session", async ({ cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const session = sessionFromCookies(state, cookies);
    if (!session) {
      return errorJson(401, 40101, "unauthenticated");
    }
    return okJson({
      sessionId: session.sessionId,
      userId: session.userId,
      permissions: permissionsForUser(state, session.userId),
      expiresAt: session.expiresAt,
    });
  }),

  http.post("/api/admin/v1/IamService/ListUsers", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const auth = requireSession(cookies, "user:read");
    if (auth instanceof HttpResponse) {
      return auth;
    }
    const body = await readBody<{ pageSize?: number; pageToken?: string }>(request);
    const all = Object.values(state.users)
      .map((user) => ({
        userId: user.userId,
        displayName: user.displayName,
        status: user.status,
        roleIds: [...user.roleIds],
        revision: String(user.revision),
      }))
      .sort((a, b) => a.userId.localeCompare(b.userId));
    return okJson(paginate(all, body.pageSize, body.pageToken));
  }),

  http.post("/api/admin/v1/IamService/ListRoles", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const auth = requireSession(cookies, "role:read");
    if (auth instanceof HttpResponse) {
      return auth;
    }
    const body = await readBody<{ pageSize?: number; pageToken?: string }>(request);
    const all = Object.values(state.roles)
      .map((role) => ({
        roleId: role.roleId,
        name: role.name,
        permissions: [...role.permissions],
        revision: String(role.revision),
      }))
      .sort((a, b) => a.roleId.localeCompare(b.roleId));
    return okJson(paginate(all, body.pageSize, body.pageToken));
  }),

  http.post("/api/admin/v1/IamService/ListPermissions", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) {
      return guard;
    }
    const auth = requireSession(cookies, "permission:read");
    if (auth instanceof HttpResponse) {
      return auth;
    }
    const body = await readBody<{ pageSize?: number; pageToken?: string }>(request);
    return okJson(paginate(PERMISSION_DICTIONARY, body.pageSize, body.pageToken));
  }),

  http.post("/api/admin/v1/IamService/SetRolePermissions", ({ request, cookies }) =>
    auditMutation("AUDIT_METHOD_SET_ROLE_PERMISSIONS", request, cookies, async () => {
      const guard = scenarioGuard();
      if (guard) return guard;
      const body = await readBody<{
        roleId?: string; permissions?: string[]; expectedRevision?: string;
        confirmationToken?: string; stepUpToken?: string;
      }>(request);
      const auth = requireSession(cookies, "role:permission:write");
      if (!("sessionId" in auth)) return auth;
      const role = state.roles[body.roleId ?? ""];
      if (!role) return errorJson(404, 40401, "not_found");
      if (body.expectedRevision !== String(role.revision)) return errorJson(409, 40902, "revision_conflict");
      const nextPermissions = normalizedPermissions(role.roleId, body.permissions ?? []);
      if (!canChangeRestrictedPermissions(role.roleId, auth.permissions, role.permissions, nextPermissions)) {
        return errorJson(403, 40302, "permission_denied");
      }
      const pending = state.pendingConfirmations[body.confirmationToken ?? ""];
      if (!pending || pending.method !== "SetRolePermissions" || pending.target !== role.roleId ||
          pending.revision !== role.revision || Date.parse(pending.expiresAt) <= Date.now() ||
          JSON.stringify(pending.payload.permissions) !== JSON.stringify(nextPermissions)) {
        return confirmation(
          "SetRolePermissions", role.roleId, role.revision, { permissions: nextPermissions },
          { permissions: [...role.permissions] }, { permissions: nextPermissions },
        );
      }
      const change = JSON.stringify([role.roleId, role.revision, nextPermissions]);
      if (!consumeStepUp("SET_ROLE_PERMISSIONS", auth.sessionId, change, body.stepUpToken)) {
        return errorJson(403, 40303, "step_up_required");
      }
      delete state.pendingConfirmations[pending.token];
      role.permissions = nextPermissions;
      role.revision += 1;
      return okJson({ revision: String(role.revision), permissions: [...role.permissions] });
    })),

  http.post("/api/admin/v1/AuditService/ListEvents", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const auth = requireSession(cookies, "audit:read");
    if (!("sessionId" in auth)) return auth;
    const filters = await readBody<Partial<ListEventsRequest>>(request);
    const limit = filters.pageSize || 30;
    const events = state.auditEvents.filter((event) =>
      (!filters.requestId || filters.requestId === event.requestId) &&
      (filters.actorUserId === undefined || filters.actorUserId === (event.actorUserId ?? "")) &&
      (!filters.method || filters.method === "AUDIT_METHOD_UNSPECIFIED" || filters.method === event.method) &&
      (!filters.outcome || filters.outcome === "AUDIT_OUTCOME_UNSPECIFIED" || filters.outcome === event.outcome) &&
      (!filters.fromTime || Date.parse(event.occurredAt) >= Date.parse(filters.fromTime)) &&
      (!filters.toTime || Date.parse(event.occurredAt) < Date.parse(filters.toTime)) &&
      (!filters.beforeEventId || Number(event.eventId) < Number(filters.beforeEventId))
    ).reverse();
    const items = events.slice(0, limit);
    return okJson({ items, nextBeforeEventId: events.length > limit ? items.at(-1)?.eventId : undefined });
  }),

  http.post("/api/admin/v1/SecurityService/ListStepUpPolicies", ({ cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const auth = requireSession(cookies, "security:policy:manage");
    return auth instanceof HttpResponse ? auth : okJson({ items: Object.values(state.stepUpPolicies) });
  }),

  http.post("/api/admin/v1/SecurityService/SetStepUpPolicy", ({ request, cookies }) =>
    auditMutation("AUDIT_METHOD_SET_STEP_UP_POLICY", request, cookies, async () => {
      const guard = scenarioGuard();
      if (guard) return guard;
      const auth = requireSession(cookies, "security:policy:manage");
      if (!("sessionId" in auth)) return auth;
      const body = await readBody<{
        operation?: string; required?: boolean; ttlSeconds?: number; expectedRevision?: string;
      }>(request);
      const { operation, required, ttlSeconds, expectedRevision } = body;
      if ((operation !== "ASSIGN_ROLE" && operation !== "SET_ROLE_PERMISSIONS") ||
          typeof required !== "boolean" || typeof ttlSeconds !== "number" ||
          !Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
        return errorJson(400, 40001, "invalid_field");
      }
      const current = state.stepUpPolicies[operation];
      if (expectedRevision !== current.revision) return errorJson(409, 40902, "revision_conflict");
      const updated: MockState["stepUpPolicies"][MockStepUpOperation] = { operation, required, ttlSeconds, revision: String(Number(current.revision) + 1) };
      state.stepUpPolicies[operation] = updated;
      return okJson(updated);
    })),

  http.post("/api/admin/v1/SecurityService/VerifyStepUp", async ({ request, cookies }) => {
    const guard = scenarioGuard();
    if (guard) return guard;
    const body = await readBody<{
      code?: string;
      assignRole?: { userId: string; roleId: string; expectedRevision: string };
      setRolePermissions?: { roleId: string; permissions: string[]; expectedRevision: string };
    }>(request);
    const { assignRole, setRolePermissions } = body;
    if (!!assignRole === !!setRolePermissions) return errorJson(400, 40001, "invalid_field");
    const operation = assignRole ? "ASSIGN_ROLE" : "SET_ROLE_PERMISSIONS";
    const auth = requireSession(cookies, assignRole ? "user:role:assign" : "role:permission:write");
    if (!("sessionId" in auth)) return auth;
    const role = state.roles[assignRole?.roleId ?? setRolePermissions?.roleId ?? ""];
    if (!role) return errorJson(404, 40401, "not_found");
    let change: string;
    if (assignRole) {
      const user = state.users[assignRole.userId];
      if (!user) return errorJson(404, 40401, "not_found");
      if (assignRole.expectedRevision !== String(user.revision)) return errorJson(409, 40902, "revision_conflict");
      if (!role.permissions.every((permission) => auth.permissions.includes(permission))) {
        return errorJson(403, 40302, "permission_denied");
      }
      change = JSON.stringify([user.userId, role.roleId, user.revision]);
    } else if (setRolePermissions) {
      if (setRolePermissions.expectedRevision !== String(role.revision)) return errorJson(409, 40902, "revision_conflict");
      const permissions = normalizedPermissions(role.roleId, setRolePermissions.permissions);
      if (!canChangeRestrictedPermissions(role.roleId, auth.permissions, role.permissions, permissions)) {
        return errorJson(403, 40302, "permission_denied");
      }
      change = JSON.stringify([role.roleId, role.revision, permissions]);
    } else {
      return errorJson(400, 40001, "invalid_field");
    }
    const policy = state.stepUpPolicies[operation];
    if (!policy.required) return errorJson(400, 40001, "invalid_field", {
      fields: [{ field: "operation", reason: "step_up_disabled" }],
    });
    if (body.code !== VALID_TOTP_CODE || !state.users[auth.userId]?.totpBound) {
      return errorJson(401, 40104, "invalid_totp_code");
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const expiresAt = Date.now() + policy.ttlSeconds * 1000;
    state.stepUps[token] = {
      sessionId: auth.sessionId, operation, change, expiresAt, policyRevision: policy.revision,
    };
    return okJson({ stepUpToken: token, expiresAt: new Date(expiresAt).toISOString() });
  }),

  http.post("/api/admin/v1/IamService/AssignRole", ({ request, cookies }) =>
    auditMutation("AUDIT_METHOD_ASSIGN_ROLE", request, cookies, async () => {
      const guard = scenarioGuard();
      if (guard) {
        return guard;
      }
      const body = await readBody<{
        userId?: string;
        roleId?: string;
        expectedRevision?: string;
        confirmationToken?: string;
        stepUpToken?: string;
      }>(request);
      const auth = requireSession(cookies, "user:role:assign");
      if (!("sessionId" in auth)) {
        return auth;
      }
      const user = state.users[body.userId ?? ""];
      const role = state.roles[body.roleId ?? ""];
      if (!user || !role) {
        return errorJson(404, 40401, "not_found");
      }
      if (body.expectedRevision && body.expectedRevision !== String(user.revision)) {
        return errorJson(409, 40902, "revision_conflict");
      }
      if (!role.permissions.every((permission) => auth.permissions.includes(permission))) {
        return errorJson(403, 40302, "permission_denied");
      }
      const before = [...user.roleIds];
      const after = before.includes(role.roleId) ? before : [...before, role.roleId];
      if (!body.confirmationToken) {
        return confirmation(
          "AssignRole",
          user.userId,
          user.revision,
          { roleId: role.roleId },
          { roleIds: before },
          { roleIds: after },
        );
      }
      const pending = state.pendingConfirmations[body.confirmationToken];
      if (!pending || pending.method !== "AssignRole" || pending.target !== user.userId ||
          pending.revision !== user.revision || pending.payload.roleId !== role.roleId) {
        return confirmation(
          "AssignRole",
          user.userId,
          user.revision,
          { roleId: role.roleId },
          { roleIds: before },
          { roleIds: after },
        );
      }
      const change = JSON.stringify([user.userId, role.roleId, user.revision]);
      if (!consumeStepUp("ASSIGN_ROLE", auth.sessionId, change, body.stepUpToken)) {
        return errorJson(403, 40303, "step_up_required");
      }
      delete state.pendingConfirmations[body.confirmationToken];
      user.roleIds = after;
      user.revision += 1;
      return okJson({ revision: String(user.revision), roleIds: [...user.roleIds] });
    })),
];

// 便于浏览器（dev）通过 console 或 evaluate 脚本切换场景。
export interface BrowserMockApi {
  reset: () => void;
  setScenario: (patch: Partial<Scenario>) => void;
  snapshot: () => unknown;
  ApiError: typeof ApiError;
  validTotpCode: string;
}

export const browserMockApi: BrowserMockApi = {
  reset: resetMock,
  setScenario: setMockScenario,
  snapshot: mockStateSnapshot,
  ApiError,
  validTotpCode: VALID_TOTP_CODE,
};
