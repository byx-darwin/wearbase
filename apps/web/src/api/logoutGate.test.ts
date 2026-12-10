import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./index";
import {
  isRateLimitedNow,
  recordRateLimited,
  resetRateLimitGate,
} from "./ratelimitGate";

// 第 5 次复评第 1 项回归：无等待 429 后「手动重试退出」必须能实际发包（logout 标为手动），
// 且手动成功解除门控；用真实 fetch 次数验证，不只看抛错。
function okLogout() {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data: {} }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function okApply() {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data: { applicationId: "a1", status: "PENDING" } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function okReview() {
  return new Response(
    JSON.stringify({
      code: 200,
      msg: "ok",
      data: { status: "APPROVED", roleAssigned: true, revision: "2" },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function okSession() {
  return new Response(
    JSON.stringify({
      code: 200,
      msg: "ok",
      data: { sessionId: "sid-x", userId: "uA", permissions: ["user:read"], expiresAt: "2030-01-01T01:00:00Z" },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("logout manual retry across a no-wait 429", () => {
  afterEach(() => {
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should dispatch the logout retry after a no-wait 429", async () => {
    recordRateLimited(undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okLogout());

    await api.logout();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isRateLimitedNow()).toBe(false);
  });

  it("should mark verifyTotp, apply and review as manual user actions", async () => {
    recordRateLimited(undefined);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("VerifyTotp")) {
          return Promise.resolve(okSession());
        }
        if (url.includes("AccessService/Apply")) {
          return Promise.resolve(okApply());
        }
        if (url.includes("AccessService/Review")) {
          return Promise.resolve(okReview());
        }
        return Promise.resolve(okLogout());
      });

    await api.verifyTotp("c1", "012345");
    await api.apply("p1", "测试 A");
    await api.review({
      applicationId: "a1",
      decision: "APPROVE",
      roleId: undefined,
      note: undefined,
      expectedRevision: "1",
      confirmationToken: undefined,
    });

    // 三个手动动作均绕过无等待门控并实际发包。
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
