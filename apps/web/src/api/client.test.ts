import { describe, expect, it } from "vitest";
import { setMockScenario } from "../mocks/handlers";
import { api } from "./index";

describe("api client against mock contract", () => {
  it("should complete approved login and verify TOTP once", async () => {
    const start = await api.startLogin("LOGIN");
    expect(start.provider).toBe("FEISHU");

    const login = await api.completeEnterpriseLogin(start.state, "fixture-code-a");
    expect(login.kind).toBe("login");
    if (login.kind !== "login") {
      throw new Error("expected login result");
    }
    expect(login.totpBindingRequired).toBe(true);

    const binding = await api.beginTotpBinding(login.challenge);
    expect(binding.secret).toBeTruthy();
    expect(binding.otpauthUri).toContain("otpauth://totp");

    await expect(api.verifyTotp(login.challenge, "000000")).rejects.toMatchObject({
      code: 40104,
    });
    const session = await api.verifyTotp(login.challenge, "012345");
    expect(session.permissions).toContain("user:read");
    expect(session.sessionId).toMatch(/^sid-/);
  });

  it("should reject pending application login with 40301", async () => {
    const start = await api.startLogin("LOGIN");
    await expect(
      api.completeEnterpriseLogin(start.state, "fixture-code-pending"),
    ).rejects.toMatchObject({ code: 40301 });
  });

  it("should apply and query status", async () => {
    const start = await api.startLogin("APPLY");
    const login = await api.completeEnterpriseLogin(start.state, "fixture-code-new");
    expect(login.kind).toBe("apply");
    if (login.kind !== "apply") {
      throw new Error("expected apply result");
    }
    const applied = await api.apply(login.applicationProof, "新员工");
    expect(applied.status).toBe("PENDING");

    // 本人查询必须携带 proof；仅凭编号不能授权。
    await expect(
      api.getApplication({ applicationId: applied.applicationId }),
    ).rejects.toMatchObject({ code: 40401 });
    const application = await api.getApplication({
      applicationId: applied.applicationId,
      applicationProof: login.applicationProof,
    });
    expect(application.status).toBe("PENDING");
  });

  it("should keep session across requests via the mock cookie store", async () => {
    const start = await api.startLogin("LOGIN");
    const login = await api.completeEnterpriseLogin(start.state, "fixture-code-a");
    if (login.kind !== "login") {
      throw new Error("expected login result");
    }
    const session = await api.verifyTotp(login.challenge, "012345");
    expect(session.permissions).toContain("user:read");

    // 会话 Cookie 由 Mock 内部 Cookie 存储维护，后续受保护请求应能读回会话。
    const users = await api.listUsers();
    expect(users.items.map((user) => user.userId)).toContain("uA");
  });

  it("should surface 429 rate limit with wait seconds", async () => {
    setMockScenario({ rateLimited: true, retryAfterSeconds: 5 });
    await expect(api.startLogin("LOGIN")).rejects.toMatchObject({
      code: 42901,
      httpStatus: 429,
    });
    try {
      await api.startLogin("LOGIN");
      throw new Error("expected rejection");
    } catch (error) {
      expect((error as { retryAfterSeconds?: () => number }).retryAfterSeconds?.()).toBe(5);
    }
  });

  it("should map network failures to a typed error", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
    try {
      await expect(api.startLogin("LOGIN")).rejects.toMatchObject({
        network: true,
        msg: "network_error",
      });
    } finally {
      globalThis.fetch = original;
    }
  });
});
