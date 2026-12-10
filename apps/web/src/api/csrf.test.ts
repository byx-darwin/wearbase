import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_COOKIE } from "./client";
import { api } from "./index";
import { resetRateLimitGate } from "./ratelimitGate";
import { CSRF_COOKIE as MOCK_CSRF_COOKIE, CSRF_VALUE } from "../mocks/state";

// 第 10 次复评 B2：生产 Web 必须读取当前 HTTP 入口在 VerifyTotp 成功后签发的
// `XSRF-TOKEN` Cookie，并以 `X-CSRF-Token` 请求头发回；Mock 使用同一映射。
// 旧实现只读 `wb_csrf`，生产构建下会省略 CSRF 头，Logout / 敏感写入在服务端
// 撤销或确认前即被拒绝。

function clearCsrfCookies() {
  document.cookie = "XSRF-TOKEN=; Max-Age=0; Path=/";
  document.cookie = "wb_csrf=; Max-Age=0; Path=/";
}

function okResponse(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-csrf" },
  });
}

describe("CSRF cookie/header mapping (B2)", () => {
  afterEach(() => {
    clearCsrfCookies();
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should read the server-issued XSRF-TOKEN cookie and send X-CSRF-Token", async () => {
    clearCsrfCookies();
    document.cookie = "XSRF-TOKEN=review-fixture; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse({}));

    await api.logout();

    const [, init] = fetchSpy.mock.calls[0];
    expect((init?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("review-fixture");
  });

  it("should keep the production and mock cookie names identical", () => {
    expect(CSRF_COOKIE).toBe("XSRF-TOKEN");
    expect(MOCK_CSRF_COOKIE).toBe(CSRF_COOKIE);
  });

  it("should issue the same XSRF-TOKEN cookie name from the mock transport", async () => {
    const response = await fetch("/api/admin/v1/AuthService/StartLogin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ purpose: "LOGIN" }),
    });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${CSRF_COOKIE}=${CSRF_VALUE}`);
  });
});
