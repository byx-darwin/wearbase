import { act, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearApplicationDraft,
  getApplicationDraft,
} from "../auth/applicationDraft";
import { AuthFlowProvider } from "../auth/flow";
import {
  clearApplicationProof,
  clearLastApplicationId,
} from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { EnterpriseCallback } from "./EnterpriseCallback";

// 第 8 次复评 B1.1 回归：受理记录只在内存中一次性交接，绝不写入浏览器历史。
// 使用真实 BrowserRouter / jsdom history，断言 history.state 不含申请数据或凭据，
// 且切换主体后退到旧进度页时不会显示上一主体的结果；正常回跳仍只发一次本人查询。

function okJson(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-history" },
  });
}

function errJson(status: number, code: number, msg: string) {
  return new Response(JSON.stringify({ code, msg }), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-history" },
  });
}

function renderApp(path: string) {
  window.history.replaceState(null, "", path);
  return render(
    <BrowserRouter>
      <AuthFlowProvider>
        <RateLimitProvider>
          <Routes>
            <Route path="/login/callback" element={<EnterpriseCallback />} />
            <Route path="/access/apply" element={<div>apply-page</div>} />
            <Route path="/access/status" element={<ApplicationStatus />} />
            <Route path="/security/totp/setup" element={<div>totp-setup</div>} />
            <Route path="/security/totp/verify" element={<div>totp-verify</div>} />
          </Routes>
        </RateLimitProvider>
      </AuthFlowProvider>
    </BrowserRouter>,
  );
}

describe("enterprise callback browser history isolation (B1.1)", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  it("should not put application data or credentials into history.state", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ applicationProof: "proof-secret-1", displayName: "测试 A", subjectId: "sub-a" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        return okJson({ applicationId: "a1", status: "PENDING", displayName: "测试 A", revision: "1" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderApp("/login/callback?state=s1&code=c1");
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());

    // 正常回跳只发一次本人查询（CompleteEnterpriseLogin + 1 次 GetApplication）。
    const getCalls = requests.filter((r) => r.url.endsWith("/AccessService/GetApplication"));
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0].body).toEqual({ applicationProof: "proof-secret-1" });

    // 浏览器历史里没有申请编号、姓名、proof 或任何受理记录。
    const serialized = JSON.stringify(window.history.state ?? {});
    expect(serialized).not.toContain("a1");
    expect(serialized).not.toContain("测试 A");
    expect(serialized).not.toContain("proof-secret-1");
    expect((window.history.state as { usr?: Record<string, unknown> } | null)?.usr ?? {}).not.toHaveProperty(
      "verifiedApplication",
    );
  });

  it("should not show the previous subject result after switching subject and going back", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return body?.code === "c1"
          ? okJson({ applicationProof: "proof-a", displayName: "主体 A", subjectId: "sub-a" })
          : okJson({ applicationProof: "proof-b", displayName: "主体 B", subjectId: "sub-b" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        if (body?.applicationProof === "proof-a") {
          return okJson({ applicationId: "a1", status: "PENDING", displayName: "主体 A", revision: "1" });
        }
        return errJson(404, 40401, "not_found");
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderApp("/login/callback?state=s1&code=c1");
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());
    expect(screen.getByText("a1")).toBeInTheDocument();

    // 同一标签切换核验主体：新回调以新 proof 进入本人核对（404 → 可重新提交）。
    act(() => {
      window.history.pushState({}, "", "/login/callback?state=s2&code=c2");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(screen.getByText("apply-page")).toBeInTheDocument());

    // 后退到上一主体的进度页：不得恢复旧受理记录。
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(window.location.pathname).toBe("/access/status"));
    await waitFor(() => expect(screen.queryByText("a1")).not.toBeInTheDocument());
    expect(screen.queryByText(/申请正在审批中/)).not.toBeInTheDocument();
    expect(getApplicationDraft()).not.toMatchObject({ status: "accepted" });
  });
});
