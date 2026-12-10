import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import {
  clearApplicationDraft,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import { AuthFlowProvider } from "../auth/flow";
import {
  clearApplicationProof,
  clearLastApplicationId,
  setApplicationProof,
} from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { EnterpriseCallback } from "./EnterpriseCallback";

// 第 8 次复评 B1.2 回归：只有 HTTP 404 + 业务码 40401 + msg=not_found 同时成立，
// 本人核对才允许解除待核对；HTTP 503 即使携带 40401，也必须保持只读待核对并保留请求 ID。

function okJson(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-ok" },
  });
}

function response(status: number, code: number, msg: string) {
  return new Response(JSON.stringify({ code, msg }), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-mismatch" },
  });
}

describe("self-check error classification (B1.2)", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
    vi.restoreAllMocks();
  });

  it("should keep read-only pending with request id when 503 carries 40401/not_found", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ applicationProof: "p1", displayName: "测试 A", subjectId: "sub-a" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        // 状态码与业务体不一致：维护性故障不得被当成「查无记录」。
        return response(503, 40401, "not_found");
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    render(
      <MemoryRouter initialEntries={["/login/callback?state=s1&code=c1"]}>
        <AuthFlowProvider>
          <RateLimitProvider>
            <Routes>
              <Route path="/login/callback" element={<EnterpriseCallback />} />
              <Route path="/access/apply" element={<div>apply-page</div>} />
              <Route path="/access/status" element={<ApplicationStatus />} />
            </Routes>
          </RateLimitProvider>
        </AuthFlowProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.queryByText("apply-page")).not.toBeInTheDocument();
    expect(screen.getByText(/req-mismatch/)).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should keep pending and request id when a manual recheck returns a mismatched 503", async () => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(api, "getApplication").mockRejectedValue(
      new ApiError(503, 40401, "not_found", { requestId: "req-manual-mismatch" }),
    );

    render(
      <MemoryRouter initialEntries={["/access/status"]}>
        <RateLimitProvider>
          <ApplicationStatus />
        </RateLimitProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    await waitFor(() => expect(screen.getByText(/req-manual-mismatch/)).toBeInTheDocument());
    expect(screen.queryByText(/未查到本次申请/)).not.toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should allow resubmit only for an authoritative 404/40401/not_found", async () => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(api, "getApplication").mockRejectedValue(
      new ApiError(404, 40401, "not_found", { requestId: "req-404" }),
    );

    render(
      <MemoryRouter initialEntries={["/access/status"]}>
        <RateLimitProvider>
          <ApplicationStatus />
        </RateLimitProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/查无结果/)).toBeInTheDocument());
    expect(getApplicationDraft()?.status).toBe("none");
  });
});
