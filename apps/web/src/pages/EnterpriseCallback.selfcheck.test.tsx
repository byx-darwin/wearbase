import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearApplicationDraft,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import { AuthFlowProvider } from "../auth/flow";
import { clearApplicationProof, clearLastApplicationId } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { Apply } from "./Apply";
import { EnterpriseCallback } from "./EnterpriseCallback";

// 第 7 次复评 B1 回归：企业回跳后用新 proof 按本人自动查询（不带旧编号）。
// 清除无法确认归属的旧草稿/编号后，回跳安全核对作为独立流程：查到已受理只读，
// 读取失败保持待核对（仅允许手动重读），权威 404 才允许提交。使用生产组件 + 真实
// 请求客户端（只替换 fetch），断言请求次数、只用新 proof、请求无旧编号。

function okJson(data: unknown, status = 200) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-1" },
  });
}

function errJson(status: number, code: number, msg: string, data?: unknown, headers: Record<string, string> = {}) {
  const body = data === undefined ? { code, msg } : { code, msg, data };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-1", ...headers },
  });
}

function renderCallback() {
  return render(
    <MemoryRouter initialEntries={["/login/callback?state=s1&code=c1"]}>
      <AuthFlowProvider>
        <RateLimitProvider>
          <Routes>
            <Route path="/login/callback" element={<EnterpriseCallback />} />
            <Route path="/access/apply" element={<Apply />} />
            <Route path="/access/status" element={<ApplicationStatus />} />
          </Routes>
        </RateLimitProvider>
      </AuthFlowProvider>
    </MemoryRouter>,
  );
}

describe("enterprise callback self-check (B1 full chain)", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
    vi.restoreAllMocks();
  });

  it("should self-check by the new proof after clearing an orphaned draft, without the old id", async () => {
    // 无归属待核对草稿 + 无归属旧编号（跨回跳恢复数据，无法确认归属）。
    setApplicationDraft({ displayName: "旧名", status: "pending" });
    sessionStorage.setItem("wearbase.lastApplicationId", "a-old");

    const requests: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        // 契约允许的不带 subjectId 的 APPLY 成功响应。
        return okJson({ applicationProof: "p1", displayName: "测试 A" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        // 权威 404：确认无记录 → 允许提交。
        return errJson(404, 40401, "not_found");
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    await waitFor(() => expect(screen.getByLabelText(/姓名/)).toBeInTheDocument());

    // 1 次 CompleteEnterpriseLogin + 1 次 GetApplication（回跳安全核对）。
    const loginCalls = requests.filter((r) => r.url.endsWith("/AuthService/CompleteEnterpriseLogin"));
    const getCalls = requests.filter((r) => r.url.endsWith("/AccessService/GetApplication"));
    expect(loginCalls).toHaveLength(1);
    expect(getCalls).toHaveLength(1);
    // 只用新 proof 查询本人，不带旧编号。
    expect(getCalls[0].body).toEqual({ applicationProof: "p1" });
    // 无归属旧草稿与旧编号已清除。
    expect(getApplicationDraft()).toBeNull();
    expect(sessionStorage.getItem("wearbase.lastApplicationId")).toBeNull();
  });

  it("should keep read-only and block resubmit when the self-check finds an accepted record", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ applicationProof: "p1", displayName: "测试 A", subjectId: "sub-a" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        return okJson({
          applicationId: "a1",
          status: "PENDING",
          displayName: "测试 A",
          revision: "1",
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    // 查到已受理 → 落到进度页只读展示，草稿转为 accepted 禁止重复提交。
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());
    expect(getApplicationDraft()?.status).toBe("accepted");
  });

  it("should stay read-only pending when the self-check read fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ applicationProof: "p1", displayName: "测试 A" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        return errJson(503, 50301, "service_unavailable");
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    // 读取失败 → 保持待核对，仅允许手动重读，而不是落到可填写申请表。
    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should keep read-only pending when the self-check is rate limited", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ applicationProof: "p1", displayName: "测试 A" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        return errJson(429, 42901, "rate_limited", { retryAfterSeconds: 5 }, { "Retry-After": "5" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
  });
});
