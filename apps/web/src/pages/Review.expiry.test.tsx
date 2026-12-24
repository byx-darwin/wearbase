import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

const ROLE_ASSIGNER_SESSION = {
  ...REVIEWER_SESSION,
  permissions: ["access:review", "role:read", "user:role:assign"],
};

const PENDING: Application = {
  applicationId: "a-pending",
  status: "PENDING",
  displayName: "待审员工",
  roleId: undefined,
  departmentId: undefined,
  revision: "1",
};

const OTHER_PENDING: Application = {
  ...PENDING,
  applicationId: "a-other",
  displayName: "另一位待审员工",
  revision: "7",
};

function SignIn({ session }: { session: typeof REVIEWER_SESSION }) {
  const { signIn } = useSession();
  useEffect(() => {
    signIn(session);
  }, [signIn, session]);
  return null;
}

function renderReview(session = REVIEWER_SESSION, queryClient = new QueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <SignIn session={session} />
          <Review />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

async function queryPendingApplication(id = PENDING.applicationId) {
  fireEvent.change(screen.getByLabelText(/申请编号/), { target: { value: id } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await screen.findByText(id);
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Review confirmation expiry", () => {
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

describe("Review cache consistency", () => {
  it.each(["success", "lost-response"])("refreshes only the reviewing session after %s", async (result) => {
    const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false, retry: false } } });
    const directory = vi.spyOn(api, "listDepartments").mockResolvedValue({ items: [] });
    const list = vi.spyOn(api, "listAccessApplications").mockResolvedValue({ items: [], nextPageToken: "" });
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce({ ...PENDING, status: "APPROVED", revision: "2" });
    const review = vi.spyOn(api, "review");
    if (result === "success") review.mockResolvedValue({ status: "APPROVED", roleAssigned: false, revision: "2" });
    else review.mockRejectedValue(new ApiError(0, -1, "network_error", { network: true }));
    renderReview(REVIEWER_SESSION, client);
    await queryPendingApplication();
    const sid = REVIEWER_SESSION.sessionId;
    const inactive = [[sid, "users"], [sid, "access-applications", "APPROVED", "page2"],
      [sid, "audit-events", "filter"], [sid, "dashboard-recent-audit"]];
    for (const key of inactive) client.setQueryData(key, "old");
    client.setQueryData(["other-session", "users"], "untouched");
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(directory).toHaveBeenCalledTimes(2);
    for (const key of inactive) expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryData(["other-session", "users"])).toBe("untouched");
    expect(review).toHaveBeenCalledTimes(1);
  });
});

describe("Review application switching", () => {
  it("loads pending applications and expands the selected applicant for review", async () => {
    const list = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/ListApplications")) {
        const body = JSON.parse(String(init?.body));
        return Response.json({ code: 200, msg: "ok", data: { items: body.status === "APPROVED" ? [] : [PENDING], nextPageToken: "" } });
      }
      throw new Error("Unexpected network request");
    });
    const get = vi.spyOn(api, "getApplication").mockResolvedValue(PENDING);
    renderReview();

    fireEvent.click(await screen.findByRole("button", { name: "查看 待审员工 的申请" }));
    expect(await screen.findByRole("heading", { name: "申请详情" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "批准" })).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith({ applicationId: PENDING.applicationId }, { manual: true });

    fireEvent.click(screen.getByRole("button", { name: "已批准" }));
    expect(await screen.findByText("没有符合条件的申请")).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith(expect.stringMatching(/ListApplications$/), expect.objectContaining({
      body: JSON.stringify({ status: "APPROVED", pageSize: 10 }),
    }));
  });

  it("should submit a fresh draft for a different application", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(OTHER_PENDING);
    vi.spyOn(api, "listRoles").mockResolvedValue({
      items: [{ roleId: "viewer", name: "Viewer", permissions: [], revision: "1" }],
      nextPageToken: "",
    });
    const reviewSpy = vi
      .spyOn(api, "review")
      .mockRejectedValue(new ApiError(400, 40001, "invalid_field"));

    renderReview(ROLE_ASSIGNER_SESSION);
    await queryPendingApplication();
    await screen.findByRole("option", { name: "Viewer" });
    fireEvent.change(screen.getByLabelText(/初始角色/), { target: { value: "viewer" } });
    fireEvent.change(screen.getByLabelText("审批决定"), { target: { value: "REJECT" } });
    fireEvent.change(screen.getByLabelText("审批备注"), { target: { value: "第一位申请人的备注" } });

    await queryPendingApplication(OTHER_PENDING.applicationId);
    fireEvent.click(screen.getByRole("button", { name: /^(批准|拒绝)$/ }));
    await screen.findByText("提交内容有误，请检查后重试。");
    expect(reviewSpy).toHaveBeenCalledWith({
      applicationId: "a-other",
      decision: "APPROVE",
      roleId: undefined,
      note: undefined,
      expectedRevision: "7",
      confirmationToken: undefined,
    });
  });

  it("should discard an earlier application's confirmation when a different application is queried", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(OTHER_PENDING);
    const reviewSpy = vi
      .spyOn(api, "review")
      .mockRejectedValue(confirmationRequired("2030-01-01T00:02:00Z"));

    renderReview();
    await queryPendingApplication();
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await screen.findByRole("dialog");

    await queryPendingApplication(OTHER_PENDING.applicationId);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(reviewSpy).toHaveBeenCalledTimes(1);
  });

  it("should preserve the draft when reconciling the same pending application", async () => {
    vi.spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce({ ...PENDING, revision: "2" });
    const reviewSpy = vi.spyOn(api, "review")
      .mockRejectedValueOnce(new ApiError(409, 40902, "revision_conflict"))
      .mockRejectedValueOnce(new ApiError(400, 40001, "invalid_field"));

    renderReview();
    await queryPendingApplication();
    fireEvent.change(screen.getByLabelText("审批决定"), { target: { value: "REJECT" } });
    fireEvent.change(screen.getByLabelText("审批备注"), { target: { value: "需要补充资料" } });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await screen.findByText(/请重新预览后提交/);

    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await screen.findByText("提交内容有误，请检查后重试。");
    expect(reviewSpy).toHaveBeenLastCalledWith({
      applicationId: "a-pending",
      decision: "REJECT",
      roleId: undefined,
      note: "需要补充资料",
      expectedRevision: "2",
      confirmationToken: undefined,
    });
  });

  it("should defer a different application query while the current review is in flight", async () => {
    const getSpy = vi
      .spyOn(api, "getApplication")
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(OTHER_PENDING);
    let returnConfirmation!: (error: ApiError) => void;
    vi.spyOn(api, "review").mockImplementation(
      () =>
        new Promise((_, reject) => {
          returnConfirmation = reject;
        }),
    );

    renderReview();
    await queryPendingApplication();
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    fireEvent.change(screen.getByLabelText(/申请编号/), { target: { value: "a-other" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    expect(getSpy).toHaveBeenCalledTimes(1);

    await act(async () => returnConfirmation(confirmationRequired("2030-01-01T00:02:00Z")));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await screen.findByText("a-other");
  });
});
