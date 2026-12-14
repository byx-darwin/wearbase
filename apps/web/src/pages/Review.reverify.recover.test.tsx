import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { Application, Session } from "../api/types";
import { RequireAuth, RequirePermission } from "../auth/guards";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider, useSession } from "../auth/session";
import { Review } from "./Review";

// 第 6 次复评第 2 项回归：同会话复核失败再恢复。
// 真实审批页先进入待核对，前台复核分别返回 503 和 429，手动重试成功取得相同 sessionId。
// 期间页面不可见且不可交互，无额外写请求；恢复后冻结目标、草稿和待核对状态仍在。

const REVIEWER_SESSION: Session = {
  sessionId: "sid-reviewer",
  userId: "u-reviewer",
  permissions: ["access:review"],
  expiresAt: "2030-01-01T01:00:00Z",
};

const PENDING: Application = {
  applicationId: "a-pending",
  status: "PENDING",
  displayName: "待审员工",
  roleId: undefined,
  departmentId: undefined,
  revision: "1",
};

function SignIn({ session }: { session: Session }) {
  const { signIn } = useSession();
  useEffect(() => {
    signIn(session);
  }, [signIn, session]);
  return null;
}

function ReviewRoute() {
  const { session } = useSession();
  return (
    <RequireAuth>
      <div key={session?.sessionId ?? "anonymous"}>
        <RequirePermission permission="access:review">
          <Review />
        </RequirePermission>
      </div>
    </RequireAuth>
  );
}

function renderReviewRoute(session: Session) {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/"]}>
        <RateLimitProvider>
          <SessionProvider>
            <SignIn session={session} />
            <ReviewRoute />
          </SessionProvider>
        </RateLimitProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function queryPendingApplication() {
  fireEvent.change(screen.getByLabelText(/申请编号/), { target: { value: "a-pending" } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "批准" })).toBeInTheDocument());
}

async function reachReconcileNeeded() {
  fireEvent.click(screen.getByRole("button", { name: "批准" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument());
}

describe("Review pending state survives a failed foreground reverify", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should mask and keep the pending state on a 503 reverify, then recover on manual retry", async () => {
    const getSpy = vi
      .spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(500, 50001, "internal_error"));
    const reviewSpy = vi
      .spyOn(api, "review")
      .mockRejectedValue(new ApiError(0, -1, "network_error", { network: true }));

    let resolveGet!: (session: Session) => void;
    vi.spyOn(api, "getSession")
      .mockRejectedValueOnce(new ApiError(503, 50301, "service_unavailable"))
      .mockImplementation(
        () =>
          new Promise<Session>((resolve) => {
            resolveGet = resolve;
          }),
      );

    renderReviewRoute(REVIEWER_SESSION);
    await queryPendingApplication();
    await reachReconcileNeeded();

    // 回到前台触发复核 → 503：旧页面被遮蔽、禁止交互，但不卸载子树。
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByText("登录状态校验失败")).toBeInTheDocument());
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    expect(document.querySelector(".guard-region__content")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    // 复核失败期间无额外读/写请求（仅初始查询 + 写入后核对）。
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(reviewSpy).toHaveBeenCalledTimes(1);

    // 手动重试成功取得相同 sessionId：目标、草稿与待核对状态保留。
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());
    await act(async () => {
      resolveGet(REVIEWER_SESSION);
    });
    await waitFor(() => expect(screen.queryByText("登录状态校验失败")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "批准" })).toBeDisabled();
  });

  it("should mask and keep the pending state on a 429 reverify, then recover on manual retry", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(500, 50001, "internal_error"));
    const reviewSpy = vi
      .spyOn(api, "review")
      .mockRejectedValue(new ApiError(0, -1, "network_error", { network: true }));

    let resolveGet!: (session: Session) => void;
    vi.spyOn(api, "getSession")
      .mockRejectedValueOnce(new ApiError(429, 42901, "rate_limited"))
      .mockImplementation(
        () =>
          new Promise<Session>((resolve) => {
            resolveGet = resolve;
          }),
      );

    renderReviewRoute(REVIEWER_SESSION);
    await queryPendingApplication();
    await reachReconcileNeeded();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    // 429 复核失败：遮蔽旧页面，展示限流重试（RateLimitNotice）。
    await waitFor(() => expect(screen.getByText("后台请求过多，请稍后重试")).toBeInTheDocument());
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    expect(document.querySelector(".guard-region__content")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(reviewSpy).toHaveBeenCalledTimes(1);

    // 手动重试成功取得相同 sessionId：目标与待核对状态保留。
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());
    await act(async () => {
      resolveGet(REVIEWER_SESSION);
    });
    await waitFor(() =>
      expect(screen.queryByText("后台请求过多，请稍后重试")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "批准" })).toBeDisabled();
  });
});
