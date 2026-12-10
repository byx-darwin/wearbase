import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { PermissionInfo, Role } from "../api/types";
import { clearAllPendingWrites } from "../lib/pendingWrites";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider, useSession } from "../auth/session";
import { Roles } from "./Roles";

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
          <Roles />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

describe("Roles sensitive write pending reconciliation", () => {
  afterEach(() => {
    clearAllPendingWrites();
    vi.restoreAllMocks();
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
