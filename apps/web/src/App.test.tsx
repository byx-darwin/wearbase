import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { adminNavigation } from "./adminNavigation";
import { AuthFlowProvider } from "./auth/flow";
import { RateLimitProvider } from "./auth/ratelimit";
import { SessionProvider } from "./auth/session";
import { server } from "./mocks/server";
import { ADMIN_MENU_PATHS } from "./generated";

function LocationProbe() {
  const { pathname, search, hash } = useLocation();
  return <output aria-label="当前位置">{pathname}{search}{hash}</output>;
}

function response<T>(data: T) {
  return HttpResponse.json({ code: 200, msg: "ok", data });
}

function renderAdmin(path: string, permissions?: string[]) {
  if (permissions) {
    server.use(http.get("/api/admin/v1/session", () => response({
      sessionId: "sid-workbench",
      userId: "uA",
      expiresAt: "2030-01-01T01:00:00Z",
      permissions,
    })));
  }
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RateLimitProvider>
        <SessionProvider>
          <MemoryRouter initialEntries={[path]}>
            <AuthFlowProvider>
              <App />
              <LocationProbe />
            </AuthFlowProvider>
          </MemoryRouter>
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

describe("受保护后台导航和工作台", () => {
  beforeEach(() => {
    server.use(http.post("/api/admin/v1/IamService/ListMenuRules", () => response({ items: [] })));
  });

  it("应让主导航与服务端允许编辑的菜单一致", () => {
    expect(adminNavigation.flatMap(({ items }) => items.map(({ to }) => to)).sort()).toEqual([...ADMIN_MENU_PATHS].sort());
  });

  it("应保存菜单展示规则并在当前控制台更新导航", async () => {
    server.use(
      http.post("/api/admin/v1/IamService/ListPermissions", () => response({
        items: [{ code: "user:read", name: "查看用户" }], nextPageToken: "",
      })),
      http.post("/api/admin/v1/IamService/SaveMenuRule", async ({ request }) => {
        expect(await request.json()).toMatchObject({
          path: "/admin/users", title: "成员账号", hidden: true, expectedRevision: "0",
        });
        return response({ path: "/admin/users", title: "成员账号", hidden: true, revision: "1" });
      }),
    );
    renderAdmin("/admin/rules", ["user:read", "permission:read", "role:permission:write"]);
    const table = await screen.findByRole("table", { name: "菜单规则树" });
    const navigation = screen.getByRole("navigation", { name: "主导航" });
    expect(within(navigation).getByRole("link", { name: "用户管理" })).toBeVisible();
    fireEvent.click(within(table).getByRole("button", { name: "查看用户管理规则" }));
    const drawer = screen.getByRole("dialog");
    fireEvent.change(within(drawer).getByLabelText("菜单名称"), { target: { value: "成员账号" } });
    fireEvent.click(within(drawer).getByLabelText("在主导航中隐藏"));
    fireEvent.click(within(drawer).getByRole("button", { name: "保存规则" }));
    expect(await within(table).findByText("成员账号")).toBeVisible();
    expect(within(navigation).queryByRole("link", { name: /用户管理|成员账号/ })).not.toBeInTheDocument();
    expect(within(navigation).getByRole("link", { name: "菜单规则" })).toBeVisible();
  });

  it("应按后台注册的菜单展示可展开的规则和服务端权限名称", async () => {
    server.use(http.post("/api/admin/v1/IamService/ListPermissions", () => response({
      items: [{ code: "user:read", name: "查看用户" }, { code: "permission:read", name: "查看权限" }], nextPageToken: "",
    })));
    renderAdmin("/admin/rules", ["permission:read"]);
    const table = await screen.findByRole("table", { name: "菜单规则树" });
    const group = within(table).getByRole("button", { name: "收起系统管理" });
    expect(within(table).getByText("/admin/users")).toBeVisible();
    fireEvent.click(group);
    expect(within(table).queryByText("/admin/users")).not.toBeInTheDocument();
    const search = screen.getByLabelText("搜索菜单规则");
    fireEvent.change(search, { target: { value: "用户管理" } });
    expect(within(table).getByText("/admin/users")).toBeVisible();
    fireEvent.change(search, { target: { value: "限流配置" } });
    fireEvent.change(search, { target: { value: "" } });
    expect(within(table).queryByText("/admin/users")).not.toBeInTheDocument();
    fireEvent.click(within(table).getByRole("button", { name: "展开系统管理" }));
    fireEvent.click(within(table).getByRole("button", { name: "查看用户管理规则" }));
    const detail = screen.getByRole("dialog", { name: "用户管理" });
    expect(within(detail).getByText("查看用户")).toBeVisible();
    expect(within(detail).getByText("user:read")).toBeVisible();
  });

  it("应按菜单类型和实际显示状态筛选，并更新规则清单条数", async () => {
    server.use(
      http.post("/api/admin/v1/IamService/ListPermissions", () => response({ items: [], nextPageToken: "" })),
      http.post("/api/admin/v1/IamService/ListMenuRules", () => response({
        items: [{ path: "/admin/users", title: "人员名册", hidden: true, revision: "1" }],
      })),
    );
    renderAdmin("/admin/rules", ["permission:read"]);
    const table = await screen.findByRole("table", { name: "菜单规则树" });
    fireEvent.change(screen.getByLabelText("筛选规则类型"), { target: { value: "menu" } });
    fireEvent.click(screen.getByText("高级筛选"));
    fireEvent.change(screen.getByLabelText("筛选显示状态"), { target: { value: "hidden" } });
    expect(within(table).getByText("人员名册")).toBeVisible();
    expect(within(table).queryByText("/admin/roles")).not.toBeInTheDocument();
    const pagination = screen.getByRole("navigation", { name: "规则清单分页" });
    expect(within(pagination).getByText("第 1–1 条，共 1 条")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    expect(within(table).getByText("/admin/roles")).toBeVisible();
  });

  it("应按服务端实际入口筛选 API 并在详情中展示两种传输", async () => {
    server.use(http.post("/api/admin/v1/IamService/ListApiResources", () => response({
      items: [
        { rpc: "AuthService/GetSession", jsonMethod: "GET", jsonPath: "/api/admin/v1/session", protobufPath: "/pb/admin/v1/AuthService/GetSession" },
        { rpc: "IamService/ListUsers", jsonMethod: "POST", jsonPath: "/api/admin/v1/IamService/ListUsers", protobufPath: "/pb/admin/v1/IamService/ListUsers" },
      ],
    })));
    renderAdmin("/admin/apis", ["permission:read"]);
    const table = await screen.findByRole("table", { name: "API 资源" });
    expect(within(table).getByText("/api/admin/v1/session")).toBeVisible();
    fireEvent.change(screen.getByLabelText("HTTP 方法"), { target: { value: "GET" } });
    expect(within(table).queryByText("IamService/ListUsers")).not.toBeInTheDocument();
    fireEvent.click(within(table).getByRole("button", { name: "查看 AuthService/GetSession" }));
    expect(within(screen.getByRole("dialog", { name: "AuthService/GetSession" }))
      .getByText("/pb/admin/v1/AuthService/GetSession")).toBeVisible();
  });

  it("应显示工作台，并且只请求会话有权读取的数据", async () => {
    const listUsers = vi.fn(() => response({
      items: [{ userId: "uA", displayName: "运营人员", status: "ACTIVE", roleIds: [], revision: "1" }],
      nextPageToken: "",
    }));
    const listRoles = vi.fn(() => response({ items: [], nextPageToken: "" }));
    const listAudit = vi.fn(() => response({ items: [] }));
    server.use(
      http.post("/api/admin/v1/IamService/ListUsers", listUsers),
      http.post("/api/admin/v1/IamService/ListRoles", listRoles),
      http.post("/api/admin/v1/AuditService/ListEvents", listAudit),
    );
    renderAdmin("/admin", ["user:read"]);

    expect(await screen.findByRole("heading", { name: "工作台" })).toBeInTheDocument();
    const metrics = await screen.findByLabelText("工作台指标");
    expect(within(metrics).getByText("用户总数")).toBeVisible();
    expect(await within(metrics).findAllByText("1")).toHaveLength(2);
    expect(listUsers).toHaveBeenCalledOnce();
    expect(listRoles).not.toHaveBeenCalled();
    expect(listAudit).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "角色权限" })).not.toBeInTheDocument();
  });

  it("应折叠分组、标记当前页并支持整栏收起", async () => {
    server.use(http.post("/api/admin/v1/IamService/ListUsers", () => response({ items: [], nextPageToken: "" })));
    renderAdmin("/admin/users", ["user:read"]);
    const nav = await screen.findByRole("navigation", { name: "主导航" });
    expect(within(nav).getByRole("link", { name: "用户管理" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(nav).getByRole("button", { name: "收起系统管理" }));
    const group = within(nav).getByRole("button", { name: "展开系统管理" });
    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(group).toHaveAccessibleDescription("包含当前页面");
    expect(within(nav).queryByRole("link", { name: "用户管理" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "收起主导航" }));
    expect(screen.queryByRole("navigation", { name: "主导航" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开主导航" }));
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeVisible();
    expect(screen.getByRole("button", { name: "展开系统管理" })).toHaveAttribute("aria-expanded", "false");
  });

  it("应保留深链接信息并执行原页面权限检查", async () => {
    renderAdmin("/admin/storage-config/locations?from=workbench#details", []);
    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/admin/storage?from=workbench&tab=locations#details");
  });

  it.each([false, true])("动态码被拒绝后应清空旧值，允许同一挑战重试（首次绑定 %s）", async (binding) => {
    const challenge = "retry-challenge";
    const first = "1".repeat(6);
    const next = "0" + "2".repeat(5);
    const submitted: boolean[] = [];
    server.use(
      http.get("/api/admin/v1/session", () => HttpResponse.json({ code: 40101, msg: "unauthenticated" }, { status: 401 })),
      http.post("/api/admin/v1/AuthService/StartLogin", () => response({
        authorizeUrl: "https://id.example.test/auth?state=retry", state: "retry", provider: "WECOM",
      })),
      http.post("/api/admin/v1/AuthService/CompleteEnterpriseLogin", () =>
        response({ challenge, totpBindingRequired: binding })),
      http.post("/api/admin/v1/AuthService/BeginTotpBinding", () =>
        response({ secret: "fixture", otpauthUri: "otpauth://totp/WearBase:fixture" })),
      http.post("/api/admin/v1/AuthService/VerifyTotp", async ({ request }) => {
        const body = await request.json() as { challenge: string; code: string };
        submitted.push(body.challenge === challenge && body.code === (submitted.length ? next : first));
        return HttpResponse.json({ code: 40104, msg: "invalid_totp_code" }, { status: 401 });
      }),
    );
    renderAdmin("/admin");
    fireEvent.click(await screen.findByRole("button", { name: "使用企业账号登录" }));
    const input = await screen.findByLabelText("6 位验证码");
    const submit = screen.getByRole("button", { name: binding ? "验证并绑定" : "验证并登录" });
    await vi.waitFor(() => expect(submit).toBeEnabled());
    fireEvent.change(input, { target: { value: first } });
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(submitted).toEqual([true]);
    fireEvent.click(submit);
    expect(submitted).toEqual([true]);
    fireEvent.paste(input, { clipboardData: { getData: () => next + "0" } });
    expect(input).toHaveValue("");
    expect(screen.getByRole("alert")).toHaveTextContent("完整");
    fireEvent.paste(input, { clipboardData: { getData: () => next.slice(0, 3) + " " + next.slice(3) } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(submitted).toEqual([true, true]);
  });

  it("应在企业核验与 TOTP 登录后恢复请求的后台深链接", async () => {
    const session = {
      sessionId: "sid-workbench",
      userId: "uA",
      expiresAt: "2030-01-01T01:00:00Z",
      permissions: ["user:read"],
    };
    let signedIn = false;
    const completeLogin = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toMatchObject({ code: "fixture-code" });
      return response({ challenge: "challenge", totpBindingRequired: false });
    });
    server.use(
      http.get("/api/admin/v1/session", () => signedIn ? response(session)
        : HttpResponse.json({ code: 40101, msg: "unauthenticated" }, { status: 401 })),
      http.post("/api/admin/v1/AuthService/StartLogin", () => response({
        authorizeUrl: "https://id.example.test/auth?state=state-back-to-storage", state: "state-back-to-storage", provider: "WECOM",
      })),
      http.post("/api/admin/v1/AuthService/CompleteEnterpriseLogin", completeLogin),
      http.post("/api/admin/v1/AuthService/VerifyTotp", () => {
        signedIn = true;
        return response(session);
      }),
      http.post("/api/admin/v1/IamService/ListUsers", () => response({ items: [], nextPageToken: "" })),
    );
    renderAdmin("/admin/storage-config/locations?from=bookmark#details");
    fireEvent.click(await screen.findByRole("button", { name: "使用企业账号登录" }));
    fireEvent.change(await screen.findByLabelText("6 位验证码"), { target: { value: "012345" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并登录" }));

    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/admin/storage?from=bookmark&tab=locations#details");
    expect(completeLogin).toHaveBeenCalledOnce();
  });
});
