import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { isRateLimitedNow, recordRateLimited, resetRateLimitGate } from "../api/ratelimitGate";
import type { Role, User } from "../api/types";
import { clearAllPendingWrites } from "../lib/pendingWrites";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider, useSession } from "../auth/session";
import { Users } from "./Users";

const ADMIN_SESSION = {
  sessionId: "sid-admin",
  userId: "u-admin",
  permissions: ["user:read", "role:read", "user:role:assign"],
  expiresAt: "2030-01-01T01:00:00Z",
};

const USER_A: User = {
  userId: "uA",
  displayName: "测试 A",
  status: "ACTIVE",
  roleIds: [],
  departmentId: undefined,
  lastLoginAt: undefined,
  revision: "1",
};

const ROLES: Role[] = [
  { roleId: "viewer", name: "Viewer", permissions: ["user:read"], revision: "1" },
  { roleId: "admin", name: "Admin", permissions: [], revision: "1" },
];

function AdminSignIn() {
  const { signIn } = useSession();
  useEffect(() => {
    signIn(ADMIN_SESSION);
  }, [signIn]);
  return null;
}

function renderUsers() {
  vi.spyOn(api, "listDepartments").mockResolvedValue({ items: [] });
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <AdminSignIn />
          <Users />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

// listUsers 前两次调用分别是匿名首挂与登录后首挂（测试夹具无 RequireAuth 所致），
// 第三次是写入后的只读核对。这里显式控制每次调用的结果。
function mockListUsers(
  third: () => Promise<{ items: User[]; nextPageToken: string }>,
  rest: () => Promise<{ items: User[]; nextPageToken: string }> = async () => ({
    items: [USER_A],
    nextPageToken: "",
  }),
) {
  let calls = 0;
  return vi.spyOn(api, "listUsers").mockImplementation(async () => {
    calls += 1;
    if (calls === 3) {
      return third();
    }
    if (calls > 3) {
      return rest();
    }
    return { items: [USER_A], nextPageToken: "" };
  });
}

function preview(token: string) {
  return new ApiError(409, 40901, "confirmation_required", {
    data: {
      confirmationToken: token, expiresAt: "2030-01-01T00:02:00Z",
      diff: { target: "uA", before: { roleIds: [] }, after: { roleIds: ["viewer"] } },
    },
  });
}

async function openAssignDialog() {
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "分配角色" }).length).toBeGreaterThan(0),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "分配角色" })[0]);
  await waitFor(() => expect(screen.getByText(/目标角色/)).toBeInTheDocument());
}

async function selectRoleAndSubmit() {
  fireEvent.change(screen.getByLabelText(/目标角色/), { target: { value: "viewer" } });
  fireEvent.click(screen.getByRole("button", { name: "分配" }));
}

describe("Users sensitive write pending reconciliation", () => {
  afterEach(() => {
    clearAllPendingWrites();
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should carry the confirmed assignment through TOTP before writing it", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [{ ...USER_A, roleIds: ["viewer"], revision: "2" }], nextPageToken: "" }));
    const assign = vi.spyOn(api, "assignRole")
      .mockRejectedValueOnce(preview("preview-token"))
      .mockRejectedValueOnce(new ApiError(403, 40303, "step_up_required"))
      .mockResolvedValueOnce({ revision: "2", roleIds: ["viewer"] });
    const stepUpToken = "a".repeat(32);
    const verify = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      code: 200, msg: "ok", data: { stepUpToken, expiresAt: "2030-01-01T00:02:00Z" },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();
    fireEvent.click(await screen.findByRole("button", { name: "确认分配" }));
    await screen.findByRole("dialog", { name: "验证角色分配" });
    expect(assign).toHaveBeenCalledTimes(2);
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(screen.getByRole("textbox", { name: "6 位验证码" })).toHaveFocus();
    fireEvent.change(screen.getByRole("textbox", { name: "6 位验证码" }), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并分配" }));

    await screen.findByText("角色已分配");
    expect(verify).toHaveBeenCalledWith("/api/admin/v1/SecurityService/VerifyStepUp", expect.objectContaining({
      body: JSON.stringify({ code: "123456", assignRole: { userId: "uA", roleId: "viewer", expectedRevision: "1" } }),
    }));
    expect(assign).toHaveBeenLastCalledWith({
      userId: "uA", roleId: "viewer", expectedRevision: "1", confirmationToken: "preview-token", stepUpToken,
    });
  });

  it("should keep the unused verification grant while the operator confirms a refreshed preview", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [{ ...USER_A, roleIds: ["viewer"], revision: "2" }], nextPageToken: "" }));
    const assign = vi.spyOn(api, "assignRole")
      .mockRejectedValueOnce(preview("expired-preview"))
      .mockRejectedValueOnce(new ApiError(403, 40303, "step_up_required"))
      .mockRejectedValueOnce(preview("fresh-preview"))
      .mockResolvedValueOnce({ revision: "2", roleIds: ["viewer"] });
    const stepUpToken = "a".repeat(32);
    const verify = vi.spyOn(api, "verifyStepUp")
      .mockResolvedValue({ stepUpToken, expiresAt: "2030-01-01T00:02:00Z" });

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();
    fireEvent.click(await screen.findByRole("button", { name: "确认分配" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "6 位验证码" }), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并分配" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认分配" }));

    await screen.findByText("角色已分配");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenLastCalledWith({
      userId: "uA", roleId: "viewer", expectedRevision: "1", confirmationToken: "fresh-preview", stepUpToken,
    });
  });

  it("should refresh the target revision when verification detects a concurrent change", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [{ ...USER_A, revision: "2" }], nextPageToken: "" }));
    const assign = vi.spyOn(api, "assignRole").mockRejectedValue(new ApiError(403, 40303, "step_up_required"));
    vi.spyOn(api, "verifyStepUp").mockRejectedValue(new ApiError(409, 40902, "revision_conflict"));

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();
    fireEvent.change(await screen.findByRole("textbox", { name: "6 位验证码" }), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并分配" }));

    expect(await screen.findByText(/已按最新信息刷新/)).toBeInTheDocument();
    expect(assign).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "分配" }));
    await screen.findByRole("dialog", { name: "验证角色分配" });
    expect(assign).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: "2" }));
  });

  it("should let the operator cancel after an invalid OTP without assigning the role", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [USER_A], nextPageToken: "" }));
    const assign = vi.spyOn(api, "assignRole")
      .mockRejectedValue(new ApiError(403, 40303, "step_up_required"));
    const verify = vi.spyOn(api, "verifyStepUp")
      .mockRejectedValue(new ApiError(401, 40104, "invalid_totp_code"));

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();
    await screen.findByRole("dialog", { name: "验证角色分配" });
    fireEvent.change(screen.getByRole("textbox", { name: "6 位验证码" }), { target: { value: "777777" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并分配" }));
    expect(await screen.findByText(/验证码不正确/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "6 位验证码" })).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("dialog", { name: "分配角色" })).toBeInTheDocument();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("角色已分配")).not.toBeInTheDocument();
  });

  it("should keep the pending state read-only after a lost response and a failed reconcile, across close/reopen", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => {
      throw new ApiError(500, 50001, "internal_error");
    });
    vi.spyOn(api, "assignRole").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();

    // 响应丢失 + 核对失败：保持「待核对」，只允许重新核对。
    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分配" })).toBeDisabled();

    // 关闭再打开：先重试列表恢复入口，再重开弹窗，待核对状态仍保留且只读。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // 核对失败令列表进入错误态；手动重试恢复列表入口。
    await waitFor(() => expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "分配角色" }).length).toBeGreaterThan(0),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "分配角色" })[0]);
    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "分配" })).toBeDisabled();
  });

  it("should enter read-only unknown state when AssignRole returns data:{} without releasing the gate", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [USER_A], nextPageToken: "" }));
    // 真实请求客户端：写入返回 200/ok 但 data 缺少 revision/roleIds。
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ code: 200, msg: "ok", data: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Request-ID": "req-empty" },
      }),
    );

    renderUsers();
    await openAssignDialog();
    // 建立无等待 429 门控：手动写入本身允许发包，但校验失败后不得解除门控。
    recordRateLimited(undefined);
    await selectRoleAndSubmit();

    // 畸形 2xx 按结果未明处理：不得显示「角色已分配」，进入只读核对。
    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.queryByText("角色已分配")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分配" })).toBeDisabled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // 字段校验失败不得解除限流门控。
    expect(isRateLimitedNow()).toBe(true);
  });

  it("should treat a 503 carrying 40901 as an uncertain outcome instead of opening confirmation", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => {
      throw new ApiError(500, 50001, "internal_error");
    });
    vi.spyOn(api, "assignRole").mockRejectedValue(
      new ApiError(503, 40901, "confirmation_required", {
        data: {
          confirmationToken: "confirm-mismatch",
          expiresAt: "2030-01-01T00:02:00Z",
          diff: { target: "uA", before: { roleIds: [] }, after: { roleIds: ["viewer"] } },
        },
      }),
    );

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();

    // 503/40901 是错配协议错误，不得打开二次确认弹窗；核对读取失败时保持只读待核对。
    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.queryByRole("dialog", { name: "确认分配角色" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分配" })).toBeDisabled();
  });

  it("should show a distinct saved-but-unrefreshed state when the write succeeded but the list read failed", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => {
      throw new ApiError(500, 50001, "internal_error");
    });
    vi.spyOn(api, "assignRole").mockResolvedValue({ revision: "2", roleIds: ["viewer"] });

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();

    // 已保存但列表刷新失败：单独显示该状态，只允许重新核对。
    await waitFor(() => expect(screen.getByText(/已保存，列表未刷新/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分配" })).toBeDisabled();
  });

  it("should clear the pending state and close when the target user no longer exists", async () => {
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: ROLES, nextPageToken: "" });
    mockListUsers(async () => ({ items: [], nextPageToken: "" }));
    vi.spyOn(api, "assignRole").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    renderUsers();
    await openAssignDialog();
    await selectRoleAndSubmit();

    // 目标已删除：关闭弹窗并清除待核对状态。
    await waitFor(() => expect(screen.getByText(/目标用户已不存在/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "重新核对" })).not.toBeInTheDocument();
  });
});
