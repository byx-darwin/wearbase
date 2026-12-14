import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./index";

// 逐 RPC 校验实际 HTTP 方法、路径与序列化字段（对应 contract.md 服务与传输表）。
// 用 401 短路断言「实际调用点」与「IDL 请求消息」相连，而不是只核对消息名；JSON.stringify
// 会丢弃 undefined 的可省略字段，本组用例同时断言这些字段确实被省略/保留。
function mockUnauthorizedFetch() {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ code: 40101, msg: "unauthenticated" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function bodyOf(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
}

describe("RPC HTTP method / path / request fields (all 14 interfaces)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should dispatch StartLogin to POST /AuthService/StartLogin with { purpose }", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.startLogin("LOGIN").catch(() => {});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AuthService/StartLogin");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ purpose: "LOGIN" });
  });

  it("should dispatch CompleteEnterpriseLogin to POST /AuthService/CompleteEnterpriseLogin with { state, code }", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.completeEnterpriseLogin("s1", "c1").catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AuthService/CompleteEnterpriseLogin");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ state: "s1", code: "c1" });
  });

  it("should dispatch Apply to POST /AccessService/Apply with { applicationProof, displayName }", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.apply("p1", "测试 A").catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AccessService/Apply");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ applicationProof: "p1", displayName: "测试 A" });
  });

  it("should dispatch GetApplication to POST /AccessService/GetApplication and omit absent optional fields", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.getApplication({ applicationProof: "p1" }).catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AccessService/GetApplication");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ applicationProof: "p1" });
  });

  it("should dispatch Review to POST /AccessService/Review with IDL request fields", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api
      .review({
        applicationId: "a1",
        decision: "APPROVE",
        roleId: undefined,
        note: undefined,
        expectedRevision: "1",
        confirmationToken: undefined,
      })
      .catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AccessService/Review");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ applicationId: "a1", decision: "APPROVE", expectedRevision: "1" });
  });

  it("should include the confirmation token when Review is confirmed", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api
      .review({
        applicationId: "a1",
        decision: "APPROVE",
        roleId: "viewer",
        note: "已核对",
        expectedRevision: "1",
        confirmationToken: "confirm-1",
      })
      .catch(() => {});

    expect(bodyOf(fetchSpy.mock.calls[0][1])).toEqual({
      applicationId: "a1",
      decision: "APPROVE",
      roleId: "viewer",
      note: "已核对",
      expectedRevision: "1",
      confirmationToken: "confirm-1",
    });
  });

  it("should dispatch BeginTotpBinding to POST /AuthService/BeginTotpBinding with { challenge }", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.beginTotpBinding("c1").catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AuthService/BeginTotpBinding");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ challenge: "c1" });
  });

  it("should dispatch VerifyTotp to POST /AuthService/VerifyTotp with { challenge, code }", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.verifyTotp("c1", "012345").catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AuthService/VerifyTotp");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ challenge: "c1", code: "012345" });
  });

  it("uses the dedicated replacement RPCs without changing the current session", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    document.cookie = "XSRF-TOKEN=replacement-test-csrf";
    try {
      await api.startTotpReplacement().catch(() => {});
      await api.verifyTotpReplacementIdentity("state", "enterprise-proof").catch(() => {});
      await api.beginTotpReplacement("challenge", "012345").catch(() => {});
      await api.confirmTotpReplacement("ticket", "678901").catch(() => {});

      expect(fetchSpy.mock.calls.map(([url, init]) => [
        url, init?.method, init?.credentials, bodyOf(init),
        new Headers(init?.headers).get("X-CSRF-TOKEN"),
      ])).toEqual([
        ["/api/admin/v1/AuthService/StartTotpReplacement", "POST", "same-origin", {}, "replacement-test-csrf"],
        ["/api/admin/v1/AuthService/VerifyTotpReplacementIdentity", "POST", "same-origin", { state: "state", code: "enterprise-proof" }, "replacement-test-csrf"],
        ["/api/admin/v1/AuthService/BeginTotpReplacement", "POST", "same-origin", { challenge: "challenge", code: "012345" }, "replacement-test-csrf"],
        ["/api/admin/v1/AuthService/ConfirmTotpReplacement", "POST", "same-origin", { ticket: "ticket", code: "678901" }, "replacement-test-csrf"],
      ]);
    } finally {
      document.cookie = "XSRF-TOKEN=; Max-Age=0";
    }
  });

  it("should dispatch Logout to POST /AuthService/Logout with an empty object", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.logout().catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/AuthService/Logout");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({});
  });

  it("should dispatch GetSession to GET /session without a request body", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.getSession().catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/session");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
  });

  it("should dispatch ListUsers to POST /IamService/ListUsers with pageSize and pageToken", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.listUsers("", 20).catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/IamService/ListUsers");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ pageSize: 20, pageToken: "" });
  });

  it("should dispatch ListRoles to POST /IamService/ListRoles with pageSize and pageToken", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.listRoles("1", 20).catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/IamService/ListRoles");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ pageSize: 20, pageToken: "1" });
  });

  it("should dispatch ListPermissions to POST /IamService/ListPermissions with pageSize and pageToken", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api.listPermissions("", 100).catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/IamService/ListPermissions");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ pageSize: 100, pageToken: "" });
  });

  it("should dispatch SetRolePermissions to POST /IamService/SetRolePermissions with IDL request fields", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api
      .setRolePermissions({
        roleId: "viewer",
        permissions: ["user:read"],
        expectedRevision: "1",
        confirmationToken: undefined,
      })
      .catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/IamService/SetRolePermissions");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({
      roleId: "viewer",
      permissions: ["user:read"],
      expectedRevision: "1",
    });
  });

  it("should include the confirmation token when SetRolePermissions is confirmed", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api
      .setRolePermissions({
        roleId: "viewer",
        permissions: [],
        expectedRevision: "1",
        confirmationToken: "confirm-2",
      })
      .catch(() => {});

    expect(bodyOf(fetchSpy.mock.calls[0][1])).toEqual({
      roleId: "viewer",
      permissions: [],
      expectedRevision: "1",
      confirmationToken: "confirm-2",
    });
  });

  it("should dispatch AssignRole to POST /IamService/AssignRole with IDL request fields", async () => {
    const fetchSpy = mockUnauthorizedFetch();
    await api
      .assignRole({
        userId: "uA",
        roleId: "viewer",
        expectedRevision: "1",
        confirmationToken: undefined,
          stepUpToken: undefined,
      })
      .catch(() => {});

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/admin/v1/IamService/AssignRole");
    expect(init?.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ userId: "uA", roleId: "viewer", expectedRevision: "1" });
  });
});
