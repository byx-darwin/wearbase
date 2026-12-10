import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { Application } from "../api/types";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider, useSession } from "../auth/session";
import { Review } from "./Review";

const REVIEWER_SESSION = {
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
  revision: "1",
};

function SignIn() {
  const { signIn } = useSession();
  useEffect(() => {
    signIn(REVIEWER_SESSION);
  }, [signIn]);
  return null;
}

function renderReview() {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <SignIn />
          <Review />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

async function queryPendingApplication() {
  fireEvent.change(screen.getByLabelText(/申请编号/), { target: { value: "a-pending" } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "批准" })).toBeInTheDocument());
}

function confirmationRequired(expiresAt: string): ApiError {
  return new ApiError(409, 40901, "confirmation_required", {
    data: {
      confirmationToken: "confirm-1",
      expiresAt,
      diff: {
        target: "a-pending",
        before: { status: "PENDING" },
        after: { status: "APPROVED" },
      },
    },
  });
}

describe("Review confirmation expiry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should discard the expired token, close the old diff dialog and reconcile once", async () => {
    const getSpy = vi
      .spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(PENDING);
    vi.spyOn(api, "review").mockRejectedValue(confirmationRequired("2020-01-01T00:00:00Z"));

    renderReview();
    await queryPendingApplication();
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    // 确认窗显示旧差异。
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

    // 令牌已过期：点击确认应废弃并关闭旧差异，只读核对一次。
    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByText(/请重新预览后提交/)).toBeInTheDocument(),
    );
    // 核对只读一次（初始查询 + 一次核对）。
    expect(getSpy).toHaveBeenCalledTimes(2);
    // 旧差异已关闭，不再重复读取。
    expect(screen.queryByText(/变更对象/)).not.toBeInTheDocument();
  });

  it("should clear the stale detail when the reconcile read reports the target deleted", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockRejectedValueOnce(new ApiError(404, 40401, "not_found"));
    vi.spyOn(api, "review").mockRejectedValue(confirmationRequired("2020-01-01T00:00:00Z"));

    renderReview();
    await queryPendingApplication();
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    // 目标已删除：旧详情清除，展示查无结果，不保留过期详情。
    await waitFor(() => expect(screen.getByText("查无结果")).toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(/变更对象/)).not.toBeInTheDocument();
  });

  it("should submit only once on a double-click of the confirm button", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce({ ...PENDING, status: "APPROVED" });
    const reviewSpy = vi
      .spyOn(api, "review")
      .mockRejectedValueOnce(confirmationRequired("2030-01-01T00:02:00Z"))
      .mockResolvedValueOnce({ status: "APPROVED", roleAssigned: false, revision: "2" });

    renderReview();
    await queryPendingApplication();
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

    const confirm = screen.getByRole("button", { name: "确认批准" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    // 重复点击只提交一次（首次无令牌 + 一次带令牌确认）。
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
  });
});
