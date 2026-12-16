import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { PermissionInfo, Role } from "../api/types";
import { clearAllPendingWrites } from "../lib/pendingWrites";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider, useSession } from "../auth/session";
import { Roles } from "./Roles";
import { server } from "../mocks/server";

const ADMIN_SESSION = {
  sessionId: "sid-admin",
  userId: "u-admin",
  permissions: ["role:read", "permission:read", "role:permission:write"],
  expiresAt: "2030-01-01T01:00:00Z",
};

const VIEWER_ROLE: Role = {
  roleId: "viewer",
  name: "Viewer",
  permissions: ["user:read"],
  revision: "1",
};

const PERMISSIONS: PermissionInfo[] = [
  { code: "user:read", name: "查看用户" },
  { code: "access:review", name: "审批申请" },
];

function AdminSignIn() {
  const { signIn } = useSession();
  useEffect(() => {
    signIn(ADMIN_SESSION);
  }, [signIn]);
  return null;
}

function renderRoles() {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <AdminSignIn />
          <MemoryRouter><Roles /></MemoryRouter>
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

describe("Roles sensitive write pending reconciliation", () => {
  beforeEach(() => {
    // AdminSignIn 只更新 React 会话。前台复核也应返回同一管理员，避免无 Cookie 的默认 401。
    server.use(http.get("/api/admin/v1/session", () => HttpResponse.json({
      code: 200, msg: "ok", data: ADMIN_SESSION,
    })));
  });

  afterEach(() => {
    clearAllPendingWrites();
    vi.restoreAllMocks();
  });

  it("should show the access-denied page when permission to save is withdrawn", async () => {
    vi.spyOn(api, "listPermissions").mockResolvedValue({ items: PERMISSIONS, nextPageToken: "" });
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: [VIEWER_ROLE], nextPageToken: "" });
    vi.spyOn(api, "setRolePermissions").mockRejectedValue(new ApiError(403, 40302, "permission_denied"));
    renderRoles();
    fireEvent.click((await screen.findAllByRole("button", { name: "编辑权限" }))[0]);
    // 进入编辑后再模拟写权限被撤销，保留原登录会话。
    server.use(http.get("/api/admin/v1/session", () => HttpResponse.json({
      code: 200, msg: "ok", data: { ...ADMIN_SESSION, permissions: ["role:read"] },
    })));
    const refresh = vi.spyOn(api, "getSession");
    fireEvent.click(await screen.findByRole("button", { name: "保存" }));
    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(refresh.mock.results[0].value).resolves.toMatchObject({
      sessionId: ADMIN_SESSION.sessionId, permissions: ["role:read"],
    });
  });

  it("should verify the confirmed permission set before writing it", async () => {
    vi.spyOn(api, "listPermissions").mockResolvedValue({ items: PERMISSIONS, nextPageToken: "" });
    vi.spyOn(api, "listRoles").mockResolvedValue({ items: [VIEWER_ROLE], nextPageToken: "" });
    const commit = vi.spyOn(api, "setRolePermissions")
      .mockRejectedValueOnce(new ApiError(409, 40901, "confirmation_required", {
        data: {
          confirmationToken: "initial-preview", expiresAt: "2030-01-01T00:02:00Z",
          diff: { target: "viewer", before: { permissions: ["user:read"] }, after: { permissions: ["user:read"] } },
        },
      }))
      .mockRejectedValueOnce(new ApiError(403, 40303, "step_up_required"))
      .mockResolvedValueOnce({ revision: "2", permissions: ["user:read"] });
    const stepUpToken = "a".repeat(32);
    const verify = vi.spyOn(api, "verifyStepUp").mockResolvedValue({
      stepUpToken, expiresAt: "2030-01-01T00:02:00Z",
    });
    const reverify = vi.spyOn(api, "getSession");
    renderRoles();
    fireEvent.focus(window);
    await waitFor(() => expect(reverify).toHaveBeenCalled());
    await expect(reverify.mock.results[0].value).resolves.toMatchObject(ADMIN_SESSION);
    const editors = await screen.findAllByRole("button", { name: "编辑权限" });
    fireEvent.click(editors[0]);
    fireEvent.click(await screen.findByRole("button", { name: "保存" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认修改" }));
    const code = await screen.findByRole("textbox", { name: "6 位验证码" });
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并保存" }));
    await screen.findByText("权限已更新");
    const change = { roleId: "viewer", permissions: ["user:read"], expectedRevision: "1" };
    expect(verify).toHaveBeenCalledWith({ code: "123456", setRolePermissions: change });
    expect(commit).toHaveBeenLastCalledWith({ ...change, confirmationToken: "initial-preview", stepUpToken });
  });

  it("should display the grant scope in the preview and keep it bound through TOTP and save", async () => {
    const role = { ...VIEWER_ROLE, canEditGrantScope: true };
    const scoped = { inherited: false, roleIds: ["viewer"] };
    const rpcScope = { inherited: false, rpcNames: ["IamService/ListUsers"] };
    let saved = false;
    server.use(http.post("/api/admin/v1/IamService/ListApiResources", () => HttpResponse.json({
      code: 200, msg: "ok", data: { items: [
        { rpc: "IamService/ListUsers", jsonMethod: "POST", jsonPath: "/api/admin/v1/IamService/ListUsers",
          protobufPath: "/pb/admin/v1/IamService/ListUsers", roleScoped: true },
        { rpc: "AuthService/GetSession", jsonMethod: "GET", jsonPath: "/api/admin/v1/session",
          protobufPath: "/pb/admin/v1/AuthService/GetSession", roleScoped: false },
      ] },
    })));
    vi.spyOn(api, "listPermissions").mockResolvedValue({ items: PERMISSIONS, nextPageToken: "" });
    vi.spyOn(api, "listRoles").mockImplementation(async () => ({
      items: [saved ? { ...role, revision: "2", grantScope: scoped, rpcScope } : role], nextPageToken: "",
    }));
    const commit = vi.spyOn(api, "setRolePermissions")
      .mockRejectedValueOnce(new ApiError(409, 40901, "confirmation_required", {
        data: {
          confirmationToken: "grant-scope-preview", expiresAt: "2030-01-01T00:02:00Z",
          diff: { target: "viewer",
            before: { grantScope: { inherited: true, roleIds: [] }, rpcScope: { inherited: true, rpcNames: [] } },
            after: { grantScope: { roleIds: ["viewer"] }, rpcScope: { rpcNames: ["IamService/ListUsers"] } },
          },
        },
      }))
      .mockRejectedValueOnce(new ApiError(403, 40303, "step_up_required"))
      .mockImplementationOnce(async () => {
        saved = true;
        return { revision: "2", permissions: ["user:read"], grantScope: scoped, rpcScope };
      });
    const ticket = "b".repeat(32);
    const verify = vi.spyOn(api, "verifyStepUp").mockResolvedValue({
      stepUpToken: ticket, expiresAt: "2030-01-01T00:02:00Z",
    });
    renderRoles();
    fireEvent.click((await screen.findAllByRole("button", { name: "编辑权限" }))[0]);
    fireEvent.change(screen.getByRole("combobox", { name: "角色授予范围" }), { target: { value: "limited" } });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Viewer" }));
    fireEvent.click(screen.getByRole("tab", { name: "接口授权" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "接口调用范围" }), { target: { value: "limited" } });
    fireEvent.click(await screen.findByRole("checkbox", { name: "IamService/ListUsers" }));
    expect(screen.queryByRole("checkbox", { name: "AuthService/GetSession" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "保存" }));
    expect(await screen.findByText("可授予角色", { selector: ".card-row__label" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认修改" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "6 位验证码" }), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并保存" }));
    await screen.findByText("权限已更新");
    expect(verify).toHaveBeenCalledWith({
      code: "123456",
      setRolePermissions: { roleId: "viewer", expectedRevision: "1", permissions: ["user:read"], grantScope: scoped, rpcScope },
    });
    expect(commit).toHaveBeenLastCalledWith({
      roleId: "viewer", expectedRevision: "1", permissions: ["user:read"], grantScope: scoped, rpcScope,
      confirmationToken: "grant-scope-preview", stepUpToken: ticket,
    });
  });

  it("should keep the pending state read-only after a lost response and a failed reconcile, across close/reopen", async () => {
    vi.spyOn(api, "listPermissions").mockResolvedValue({ items: PERMISSIONS, nextPageToken: "" });
    let rolesCalls = 0;
    vi.spyOn(api, "listRoles").mockImplementation(async () => {
      rolesCalls += 1;
      if (rolesCalls === 3) {
        throw new ApiError(500, 50001, "internal_error");
      }
      return { items: [VIEWER_ROLE], nextPageToken: "" };
    });
    vi.spyOn(api, "setRolePermissions").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    renderRoles();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "编辑权限" }).length).toBeGreaterThan(0),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "编辑权限" })[0]);
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    // 关闭再打开：待核对状态保留，仍只允许读取。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "编辑权限" }).length).toBeGreaterThan(0),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "编辑权限" })[0]);
    await waitFor(() => expect(screen.getByText(/操作结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });
});
