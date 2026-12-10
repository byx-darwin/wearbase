import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./index";
import { isRateLimitedNow, recordRateLimited, resetRateLimitGate } from "./ratelimitGate";

// 第 6 次复评第 4 项回归：成功封套。
// 状态变更前必须同时满足 HTTP 200、业务码 200、msg=ok 与必需 data；Logout 只接受空对象 data。
// 缺 data 或非 ok 响应按可恢复错误处理，不得确认退出、广播退出或解除 429。用生成类型的成功
// 夹具逐接口验证解包、企业回调两个分支与 AssignRole 确认令牌；继续执行 genDrift 只读漂移检查。

function okResponse(body: unknown, status = 200) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "X-Request-ID": "req-x" },
    }),
  );
}

function mockOk<T>(data: T) {
  return okResponse({ code: 200, msg: "ok", data });
}

describe("success envelope unwrap (real request client)", () => {
  afterEach(() => {
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should unwrap the data envelope for every interface using generated-type fixtures", async () => {
    const cases: Array<[string, () => Promise<unknown>, unknown]> = [
      [
        "StartLogin",
        () => api.startLogin("LOGIN"),
        { authorizeUrl: "https://id.example.test/auth?state=s1", state: "s1", provider: "FEISHU" },
      ],
      ["Apply", () => api.apply("p1", "测试 A"), { applicationId: "a1", status: "PENDING" }],
      [
        "GetApplication",
        () => api.getApplication({ applicationId: "a1", applicationProof: "p1" }),
        { applicationId: "a1", status: "APPROVED", displayName: "测试 A", revision: "2" },
      ],
      [
        "Review",
        () =>
          api.review({
            applicationId: "a1",
            decision: "APPROVE",
            roleId: undefined,
            note: undefined,
            expectedRevision: "1",
            confirmationToken: undefined,
          }),
        { status: "APPROVED", roleAssigned: true, revision: "2" },
      ],
      [
        "BeginTotpBinding",
        () => api.beginTotpBinding("c1"),
        { secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/WearBase:uA?secret=JBSWY3DPEHPK3PXP" },
      ],
      [
        "VerifyTotp",
        () => api.verifyTotp("c1", "012345"),
        { sessionId: "sid-A", userId: "uA", permissions: ["user:read"], expiresAt: "2030-01-01T01:00:00Z" },
      ],
      ["Logout", () => api.logout(), {}],
      [
        "GetSession",
        () => api.getSession(),
        { sessionId: "sid-A", userId: "uA", permissions: ["user:read"], expiresAt: "2030-01-01T01:00:00Z" },
      ],
      ["ListUsers", () => api.listUsers(), { items: [], nextPageToken: "" }],
      ["ListRoles", () => api.listRoles(), { items: [], nextPageToken: "" }],
      ["ListPermissions", () => api.listPermissions(), { items: [], nextPageToken: "" }],
      [
        "SetRolePermissions",
        () =>
          api.setRolePermissions({
            roleId: "viewer",
            permissions: ["user:read"],
            expectedRevision: "1",
            confirmationToken: undefined,
          }),
        { revision: "2", permissions: ["user:read"] },
      ],
      [
        "AssignRole",
        () =>
          api.assignRole({
            userId: "uA",
            roleId: "viewer",
            expectedRevision: "1",
            confirmationToken: undefined,
            stepUpToken: undefined,
          }),
        { revision: "2", roleIds: ["viewer"] },
      ],
    ];

    for (const [name, invoke, data] of cases) {
      mockOk(data);
      await expect(invoke(), name).resolves.toEqual(data);
      vi.restoreAllMocks();
    }
  });

  it("should unwrap the APPLY branch of CompleteEnterpriseLogin", async () => {
    mockOk({ applicationProof: "p1", displayName: "测试 A" });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toMatchObject({
      kind: "apply",
      applicationProof: "p1",
      displayName: "测试 A",
    });
  });

  it("should unwrap the LOGIN branch of CompleteEnterpriseLogin", async () => {
    mockOk({ challenge: "c1", totpBindingRequired: true });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toEqual({
      kind: "login",
      challenge: "c1",
      totpBindingRequired: true,
    });
  });

  it("should echo the AssignRole confirmation token and unwrap the confirmed result", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ code: 200, msg: "ok", data: { revision: "2", roleIds: ["viewer"] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      api.assignRole({ userId: "uA", roleId: "viewer", expectedRevision: "1", confirmationToken: "confirm-1", stepUpToken: undefined }),
    ).resolves.toEqual({ revision: "2", roleIds: ["viewer"] });

    const [, init] = fetchSpy.mock.calls[0];
    expect(JSON.parse((init?.body as string) ?? "{}")).toEqual({
      userId: "uA",
      roleId: "viewer",
      expectedRevision: "1",
      confirmationToken: "confirm-1",
    });
  });
});

describe("malformed success envelope must be a recoverable error", () => {
  afterEach(() => {
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should reject a 200 envelope with missing data", async () => {
    okResponse({ code: 200, msg: "ok" });
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject a 200 envelope with a non-ok msg", async () => {
    okResponse({ code: 200, msg: "not_ok", data: {} });
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject a 200 envelope with a non-200 business code", async () => {
    okResponse({ code: 50001, msg: "internal_error" });
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject a Logout whose data is not an empty object", async () => {
    mockOk({ extra: "unexpected" });
    await expect(api.logout()).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should not clear the rate-limit gate when a manual request hits a malformed success envelope", async () => {
    recordRateLimited(undefined);
    okResponse({ code: 200, msg: "ok" }); // 缺 data
    await expect(api.logout()).rejects.toMatchObject({ msg: "invalid_response" });
    // 不得解除 429 门控：恢复失败仍保持限流状态。
    expect(isRateLimitedNow()).toBe(true);
  });

  it("should reject a 201 response even with a valid-looking success body", async () => {
    // 契约要求成功统一为 HTTP 200；201 不得当作成功确认退出。
    okResponse({ code: 200, msg: "ok", data: {} }, 201);
    await expect(api.logout()).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should not clear the gate when Logout returns a non-empty object", async () => {
    recordRateLimited(undefined);
    okResponse({ code: 200, msg: "ok", data: { extra: "unexpected" } });
    await expect(api.logout()).rejects.toMatchObject({ msg: "invalid_response" });
    // Logout 校验失败：不得解除 429 门控。
    expect(isRateLimitedNow()).toBe(true);
  });

  it("should reject a session with data:null as a recoverable error", async () => {
    okResponse({ code: 200, msg: "ok", data: null });
    await expect(api.getSession()).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject an array data envelope", async () => {
    okResponse({ code: 200, msg: "ok", data: [] });
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject a top-level null body", async () => {
    okResponse(null);
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject an enterprise login response with neither proof nor challenge", async () => {
    okResponse({ code: 200, msg: "ok", data: { totpBindingRequired: false } });
    await expect(api.completeEnterpriseLogin("s1", "c1")).rejects.toMatchObject({
      msg: "invalid_response",
    });
  });

  it("should keep blocking automatic requests after a malformed success envelope", async () => {
    recordRateLimited(undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ code: 200, msg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(api.logout()).rejects.toMatchObject({ msg: "invalid_response" });
    const before = fetchSpy.mock.calls.length;
    // 畸形封套不得解除门控：后续自动请求仍被拦截，不新增 fetch。
    await expect(api.getApplication({ applicationProof: "p1" })).rejects.toMatchObject({
      code: 42901,
    });
    expect(fetchSpy.mock.calls.length).toBe(before);
  });
});
