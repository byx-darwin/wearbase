import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
  clearApplicationDraft,
  getApplicationDraft,
} from "../auth/applicationDraft";
import { AuthFlowProvider } from "../auth/flow";
import { clearApplicationProof, clearLastApplicationId } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { EnterpriseCallback } from "./EnterpriseCallback";

// 第 8 次复评 B3.2 生产组件回归：空 challenge 加有效 proof 不得跳到 TOTP 绑定/验码，
// 必须按 APPLY 走本人查询。校验与分流共用同一解析结果。

function okJson(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function renderCallback(callback = "/login/callback?state=s1&code=c1") {
  return render(
    <MemoryRouter initialEntries={[callback]}>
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
    </MemoryRouter>,
  );
}

describe("enterprise callback empty challenge dispatch (B3.2)", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
    vi.restoreAllMocks();
  });

  it("should treat empty challenge plus valid proof as APPLY and query the applicant once", async () => {
    const getCalls: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ challenge: "", applicationProof: "p1", displayName: "测试 A", subjectId: "sub-a" });
      }
      if (url.endsWith("/AccessService/GetApplication")) {
        getCalls.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return okJson({ applicationId: "a1", status: "PENDING", displayName: "测试 A", revision: "1" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());
    expect(screen.queryByText("totp-setup")).not.toBeInTheDocument();
    expect(screen.queryByText("totp-verify")).not.toBeInTheDocument();
    expect(getCalls).toEqual([{ applicationProof: "p1" }]);
    expect(getApplicationDraft()?.status).toBe("accepted");
  });

  it("should reject dual credentials without entering LOGIN or APPLY", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/AuthService/CompleteEnterpriseLogin")) {
        return okJson({ challenge: "c1", applicationProof: "p1", displayName: "测试 A" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    renderCallback();
    await waitFor(() => expect(screen.getByText(/无法完成登录/)).toBeInTheDocument());
    expect(screen.queryByText("totp-setup")).not.toBeInTheDocument();
    expect(screen.queryByText("totp-verify")).not.toBeInTheDocument();
    // 只有 CompleteEnterpriseLogin 一次请求，没有进入任何后续流程。
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(api.completeEnterpriseLogin).toBeTypeOf("function");
  });

  it("should not enter TOTP when the LOGIN flag is missing", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(okJson({ challenge: "c1" }));

    renderCallback();
    await waitFor(() => expect(screen.getByText(/无法完成登录/)).toBeInTheDocument());
    expect(screen.queryByText("totp-setup")).not.toBeInTheDocument();
    expect(screen.queryByText("totp-verify")).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("should not enter TOTP when the LOGIN flag is a string", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(okJson({ challenge: "c1", totpBindingRequired: "true" }));

    renderCallback();
    await waitFor(() => expect(screen.getByText(/无法完成登录/)).toBeInTheDocument());
    expect(screen.queryByText("totp-setup")).not.toBeInTheDocument();
    expect(screen.queryByText("totp-verify")).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("should send the DingTalk callback authCode to the shared login endpoint", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toMatch(/\/AuthService\/CompleteEnterpriseLogin$/);
      expect(JSON.parse(String(init?.body))).toEqual({ state: "ding-state", code: "ding+code" });
      return okJson({ challenge: "c1", totpBindingRequired: true });
    });

    renderCallback("/login/callback?state=ding-state&authCode=ding%2Bcode");
    expect(await screen.findByText("totp-setup")).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    "state=s1&code=wecom&authCode=ding",
    "state=s1&state=s2&authCode=ding",
    "state=s1&authCode=ding&authCode=other",
    "state=s1&authCode=ding&error=access_denied",
  ])("should reject ambiguous or denied callbacks without sending credentials (%s)", async (query) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderCallback(`/login/callback?${query}`);
    expect(await screen.findByText("无法完成登录")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should route an explicit true flag to first-time TOTP binding", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      okJson({ challenge: "c1", totpBindingRequired: true }),
    );

    renderCallback();
    await waitFor(() => expect(screen.getByText("totp-setup")).toBeInTheDocument());
  });

  it("should route an explicit false flag to daily TOTP verification", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      okJson({ challenge: "c1", totpBindingRequired: false }),
    );

    renderCallback();
    await waitFor(() => expect(screen.getByText("totp-verify")).toBeInTheDocument());
  });
});
