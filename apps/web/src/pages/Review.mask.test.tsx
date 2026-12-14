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

// 镜像 App.tsx：RequireAuth 遮罩 → 以 sessionId 为 key 重挂（换账号清理）→ 权限包装。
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

describe("Review pending state across foreground reverify", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should keep the approval target, draft and pending-check for the same session", async () => {
    // 查询成功 → 写入断线 → 权威核对失败 → 待核对（reconcileNeeded）。
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(500, 50001, "internal_error"));
    vi.spyOn(api, "review").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    let resolveGet!: (session: Session) => void;
    vi.spyOn(api, "getSession").mockImplementation(
      () =>
        new Promise<Session>((resolve) => {
          resolveGet = resolve;
        }),
    );

    renderReviewRoute(REVIEWER_SESSION);
    await queryPendingApplication();
    await reachReconcileNeeded();

    // 回到前台触发复核，复核挂起期间旧页面被遮罩遮蔽、禁止交互，但子树仍挂载。
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    expect(document.querySelector(".guard-region__content")?.getAttribute("aria-hidden")).toBe(
      "true",
    );

    // 同一会话复核成功：目标、草稿与待核对状态保留。
    await act(async () => {
      resolveGet(REVIEWER_SESSION);
    });
    await waitFor(() => expect(screen.queryByText("正在校验登录状态")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByText("a-pending")).toBeInTheDocument();
    // 提交按钮仍被待核对锁定，只读。
    expect(screen.getByRole("button", { name: "批准" })).toBeDisabled();
  });

  it("should clear the pending state when the account switches", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(500, 50001, "internal_error"));
    vi.spyOn(api, "review").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    let resolveGet!: (session: Session) => void;
    vi.spyOn(api, "getSession").mockImplementation(
      () =>
        new Promise<Session>((resolve) => {
          resolveGet = resolve;
        }),
    );

    renderReviewRoute(REVIEWER_SESSION);
    await queryPendingApplication();
    await reachReconcileNeeded();
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());

    // 复核返回另一账号：换会话重挂子树，旧审批待核对被清理。
    await act(async () => {
      resolveGet({ ...REVIEWER_SESSION, sessionId: "sid-other", userId: "u-other" });
    });
    await waitFor(() => expect(screen.queryByText("正在校验登录状态")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "重新核对" })).not.toBeInTheDocument();
    expect(screen.queryByText("a-pending")).not.toBeInTheDocument();
  });

  it("should clear the pending state when the permission is lost on the same session", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(500, 50001, "internal_error"));
    vi.spyOn(api, "review").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    let resolveGet!: (session: Session) => void;
    vi.spyOn(api, "getSession").mockImplementation(
      () =>
        new Promise<Session>((resolve) => {
          resolveGet = resolve;
        }),
    );

    renderReviewRoute(REVIEWER_SESSION);
    await queryPendingApplication();
    await reachReconcileNeeded();
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());

    // 同会话但撤掉 access:review：进入无权页，旧审批状态清理。
    await act(async () => {
      resolveGet({ ...REVIEWER_SESSION, permissions: ["user:read"] });
    });
    await waitFor(() =>
      expect(screen.queryByText("正在校验登录状态")).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/无权访问/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新核对" })).not.toBeInTheDocument();
  });
});
