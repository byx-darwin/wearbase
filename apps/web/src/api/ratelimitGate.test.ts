import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "./client";
import {
  currentRetryAfterSeconds,
  isRateLimitedNow,
  recordRateLimited,
  resetRateLimitGate,
} from "./ratelimitGate";

function okFetch(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("rate-limit gate (request boundary)", () => {
  afterEach(() => {
    resetRateLimitGate();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("should block an automatic request during a wait window without dispatching fetch", async () => {
    vi.useFakeTimers();
    recordRateLimited(5);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(request("/IamService/ListUsers", { body: {} })).rejects.toMatchObject({
      code: 42901,
      httpStatus: 429,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should block automatic requests indefinitely after a no-wait 429 until a manual success", async () => {
    recordRateLimited(undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(request("/IamService/ListUsers", { body: {} })).rejects.toMatchObject({
      code: 42901,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValue(okFetch({ ok: true }));
    await request("/IamService/ListUsers", { body: {}, manual: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isRateLimitedNow()).toBe(false);
  });

  it("should let a manual request bypass a no-wait gate and clear it on success", async () => {
    recordRateLimited(undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okFetch({ ok: true }));

    const result = await request<{ ok: boolean }>("/IamService/ListUsers", {
      body: {},
      manual: true,
    });
    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isRateLimitedNow()).toBe(false);
  });

  it("should block a manual request inside an explicit wait window until expiry", async () => {
    vi.useFakeTimers();
    recordRateLimited(60);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okFetch({ ok: true }));

    // 明确等待窗口内：手动请求同样被发包层拦截。
    await expect(request("/AuthService/Logout", { body: {}, manual: true })).rejects.toMatchObject({
      code: 42901,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 届满后首次手动重试恰发一次，并解除门控。
    vi.advanceTimersByTime(60_000);
    await request("/AuthService/Logout", { body: {}, manual: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isRateLimitedNow()).toBe(false);
  });

  it("should keep blocking automatic requests while a manual request is in-flight", async () => {
    recordRateLimited(undefined);
    let resolveManual!: (response: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveManual = resolve;
        }),
    );

    const manualPromise = request("/AuthService/Logout", { body: {}, manual: true });
    // 手动请求挂起期间，自动请求（切模块/分页）仍被拦截，不发包。
    await expect(request("/IamService/ListUsers", { body: {} })).rejects.toMatchObject({
      code: 42901,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveManual(okFetch({ ok: true }));
    await manualPromise;
  });

  it("should not clear a newer rate-limit state when an older manual request succeeds", async () => {
    recordRateLimited(undefined);
    let resolveManual!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveManual = resolve;
        }),
    );

    const manualPromise = request("/AuthService/Logout", { body: {}, manual: true });
    // 挂起期间，另一并行请求建立了新的限流窗口。
    recordRateLimited(60);
    resolveManual(okFetch({ ok: true }));
    await manualPromise;

    // 旧的手动成功不得清除较新的限制。
    expect(isRateLimitedNow()).toBe(true);
    expect(currentRetryAfterSeconds()).toBe(60);
  });

  it("should record a no-wait 429 after a timed window has expired", () => {
    vi.useFakeTimers();
    recordRateLimited(5);
    vi.advanceTimersByTime(5000);
    expect(isRateLimitedNow()).toBe(false);

    // 窗口到期后再收到无等待 429：不得被已过期的旧记录吞掉。
    recordRateLimited(undefined);
    expect(isRateLimitedNow()).toBe(true);
  });

  it("should not shorten an active window on a smaller or no-wait 429", () => {
    vi.useFakeTimers();
    recordRateLimited(10);
    vi.advanceTimersByTime(3000);

    recordRateLimited(2);
    expect(currentRetryAfterSeconds()).toBe(7);

    recordRateLimited(undefined);
    expect(currentRetryAfterSeconds()).toBe(7);
  });
});
