import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearAllPendingWrites,
  getPendingWrite,
  setPendingWrite,
} from "../lib/pendingWrites";
import { api } from "./index";
import { currentRetryAfterSeconds, isRateLimitedNow, resetRateLimitGate } from "./ratelimitGate";

// 第 9 次复评 B1.2-followup 回归：错误封套必须先核对 HTTP 状态、数字业务码与稳定 msg
// 三者一致，再触发退出、限流或确认等全局副作用。503 携带 40102/session_expired 或
// 42901/rate_limited 属于错配协议错误：保留请求 ID，不广播全局事件、不建立限流，也不得
// 清掉同会话的审批待核对状态。

function jsonResponse(status: number, code: number, msg: string, requestId: string, data?: unknown) {
  return new Response(JSON.stringify(data === undefined ? { code, msg } : { code, msg, data }), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function watch(eventName: string) {
  const events: Event[] = [];
  const listener = (event: Event) => {
    events.push(event);
  };
  window.addEventListener(eventName, listener);
  return {
    events,
    stop: () => window.removeEventListener(eventName, listener),
  };
}

describe("error envelope validation before global side effects (B1.2-followup)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRateLimitGate();
    clearAllPendingWrites();
  });

  it("should not broadcast unauthorized or clear the pending write when 503 carries 40102/session_expired", async () => {
    setPendingWrite("sid-A", {
      kind: "assign",
      target: "uA",
      roleId: "viewer",
      phase: "unknown",
    });
    const unauthorized = watch("wearbase:unauthorized");
    const rateLimited = watch("wearbase:ratelimited");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(503, 40102, "session_expired", "independent"),
    );

    await expect(api.getSession()).rejects.toMatchObject({
      httpStatus: 503,
      code: 40102,
      msg: "session_expired",
      requestId: "independent",
    });
    expect(unauthorized.events).toHaveLength(0);
    expect(rateLimited.events).toHaveLength(0);
    expect(isRateLimitedNow()).toBe(false);
    expect(getPendingWrite("sid-A", "assign", "uA")).toBeDefined();
    unauthorized.stop();
    rateLimited.stop();
  });

  it("should not establish the rate-limit gate when 503 carries 42901/rate_limited", async () => {
    const unauthorized = watch("wearbase:unauthorized");
    const rateLimited = watch("wearbase:ratelimited");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(503, 42901, "rate_limited", "independent"),
    );

    await expect(api.getSession()).rejects.toMatchObject({
      httpStatus: 503,
      code: 42901,
      msg: "rate_limited",
      requestId: "independent",
    });
    expect(rateLimited.events).toHaveLength(0);
    expect(unauthorized.events).toHaveLength(0);
    expect(isRateLimitedNow()).toBe(false);
    expect(currentRetryAfterSeconds()).toBeUndefined();
    unauthorized.stop();
    rateLimited.stop();
  });

  it("should still broadcast unauthorized for a canonical 401/40101/unauthenticated", async () => {
    const unauthorized = watch("wearbase:unauthorized");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(401, 40101, "unauthenticated", "req-401"),
    );

    await expect(api.getSession()).rejects.toMatchObject({
      httpStatus: 401,
      code: 40101,
      requestId: "req-401",
    });
    expect(unauthorized.events).toHaveLength(1);
    unauthorized.stop();
  });

  it("should preserve the admin session when an application proof is rejected", async () => {
    const unauthorized = watch("wearbase:unauthorized");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse(401, 40101, "unauthenticated", "req-proof"),
    );

    try {
      await expect(api.apply("expired-proof", "测试 A")).rejects.toMatchObject({
        code: 40101,
        requestId: "req-proof",
      });
      await expect(api.getApplication({ applicationProof: "expired-proof" })).rejects.toMatchObject({
        code: 40101,
        requestId: "req-proof",
      });
      expect(unauthorized.events).toHaveLength(0);

      await expect(api.getApplication({ applicationId: "a1" })).rejects.toMatchObject({ code: 40101 });
      expect(unauthorized.events).toHaveLength(1);
    } finally {
      unauthorized.stop();
    }
  });

  it("should still establish the gate for a canonical 429/42901/rate_limited", async () => {
    const rateLimited = watch("wearbase:ratelimited");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(429, 42901, "rate_limited", "req-429", { retryAfterSeconds: 5 }),
    );

    await expect(api.getSession()).rejects.toMatchObject({
      httpStatus: 429,
      code: 42901,
      requestId: "req-429",
    });
    expect(rateLimited.events).toHaveLength(1);
    expect(isRateLimitedNow()).toBe(true);
    const seconds = currentRetryAfterSeconds();
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(5);
    rateLimited.stop();
  });
});
