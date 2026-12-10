import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { recordRateLimited, resetRateLimitGate } from "../api/ratelimitGate";
import {
  clearApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import {
  clearApplicationProof,
  clearLastApplicationId,
  setApplicationProof,
  setLastApplicationId,
} from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";

// 第 6 次复评第 3 项回归：申请进度页限流。
// 挂载、重挂和回跳触发的查询显式使用自动来源（不发包，被共享限流门控拦截），
// 只有用户点击查询/重新核对才标手动（绕过门控、实际发包）。对有等待/无等待 429
// 分别断言实际 fetch 次数。

function okApplicationResponse() {
  return new Response(
    JSON.stringify({
      code: 200,
      msg: "ok",
      data: { applicationId: "a1", status: "PENDING", displayName: "新员工", revision: "1" },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function seedPendingProof() {
  setApplicationProof("proof-x", "sub-new");
  setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
}

function renderStatus() {
  return render(
    <MemoryRouter initialEntries={["/access/status"]}>
      <RateLimitProvider>
        <ApplicationStatus />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

describe("application status page rate limiting", () => {
  afterEach(() => {
    resetRateLimitGate();
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("should not dispatch an auto query on mount under a no-wait 429", async () => {
    recordRateLimited(undefined);
    seedPendingProof();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    // 自动挂载/回跳查询被限流门控拦截，实际 fetch 为 0。
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should not dispatch an auto query on mount under a with-wait 429", async () => {
    recordRateLimited(5);
    seedPendingProof();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should dispatch exactly one manual re-check after a no-wait 429", async () => {
    recordRateLimited(undefined);
    seedPendingProof();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  });

  it("should not dispatch a manual re-check within a with-wait window, then dispatch once after expiry", async () => {
    vi.useFakeTimers();
    recordRateLimited(60);
    seedPendingProof();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    // 挂载自动查询被限流门控拦截（异步副作用在 act 内 flush）。
    await act(async () => {});
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 窗口内点击「重新核对」：界面按钮禁用 + 发包层拦截，均不新增 fetch。
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    await act(async () => {});
    expect(fetchSpy).not.toHaveBeenCalled();

    // 届满不自动发包；首次手动重试恰发一次。
    act(() => vi.advanceTimersByTime(60_000));
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    await act(async () => {});
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("should not dispatch a manual re-check after remount inside a real Retry-After window", async () => {
    seedPendingProof();
    let call = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        // 真实 429 响应：Retry-After: 60 与 data.retryAfterSeconds:60 一致。
        return new Response(
          JSON.stringify({ code: 42901, msg: "rate_limited", data: { retryAfterSeconds: 60 } }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
        );
      }
      return okApplicationResponse();
    });

    // 真实客户端先收到 429（第 1 次 fetch），建立 60s 窗口。
    await expect(
      api.getApplication({ applicationProof: "proof-x" }, { manual: true }),
    ).rejects.toMatchObject({ code: 42901 });

    // 重挂进度页 + Provider：自动查询被拦截，窗口内手动「重新核对」也不发包。
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("should not dispatch on remount while the gate is active", async () => {
    recordRateLimited(undefined);
    seedPendingProof();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    const first = renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    expect(fetchSpy).not.toHaveBeenCalled();
    first.unmount();

    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
    // 重挂同样不发包。
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should not dispatch the auto query by application id on mount under a no-wait 429", async () => {
    recordRateLimited(undefined);
    setApplicationProof("proof-x", "sub-new");
    setLastApplicationId("a1", "sub-new");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    await waitFor(() => expect(screen.getByText(/后台请求过多/)).toBeInTheDocument());
    // 按编号的自动查询（挂载/重挂/回跳）同样被限流门控拦截，不发包。
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("should dispatch exactly one manual query from the form under a no-wait 429", async () => {
    recordRateLimited(undefined);
    // 有 proof 与编号但无待核对草稿：挂载自动查询被拦截，用户点「查询」手动发包一次。
    setApplicationProof("proof-x", "sub-new");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okApplicationResponse());

    renderStatus();
    // 无编号时挂载不自动查询（idle），直接点「查询」走手动来源。
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  });
});
