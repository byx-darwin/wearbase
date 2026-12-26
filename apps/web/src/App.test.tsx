import { transferableAbortController } from "node:util";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { adminNavigation, resolveAdminNavigation } from "./adminNavigation";
import { AuthFlowProvider } from "./auth/flow";
import { RateLimitProvider } from "./auth/ratelimit";
import { SessionProvider } from "./auth/session";
import { server } from "./mocks/server";
import { ADMIN_ENDPOINTS, ADMIN_MENU_PATHS } from "./generated";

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

describe("系统监控入口", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    // Vitest combines jsdom with Node fetch. Node 25 requires its own AbortSignal instance.
    vi.stubGlobal("AbortController", transferableAbortController().constructor);
    server.use(http.post("/api/admin/v1/IamService/ListMenuRules", () => response({ items: [] })));
  });
  it.each(["viewer","admin"])("%s 角色的监控授权受本人权限和管理员保护限制", async roleId => {
    const dashboard = "observability:dashboard:read", logs = "observability:logs:read";
    server.use(
      http.post("/api/admin/v1/IamService/ListRoles", () => response({items:[
        {roleId,name:roleId,permissions:roleId === "admin" ? [dashboard,logs] : [],revision:"1"},
      ],nextPageToken:""})),
      http.post("/api/admin/v1/IamService/ListPermissions", () => response({items:[
        {code:dashboard,name:"查看监控总览"},{code:logs,name:"检索结构化日志"},
      ],nextPageToken:""})),
    );
    renderAdmin("/admin/roles",["role:read","role:permission:write","permission:read",dashboard]);
    fireEvent.click(await screen.findByRole("button",{name:"编辑权限"}));
    const tab = within(screen.getByRole("tabpanel"));
    const allowed = await tab.findByRole("checkbox",{name:/查看监控总览/});
    const forbidden = tab.getByRole("checkbox",{name:/检索结构化日志/});
    expect(forbidden).toBeDisabled();
    expect(tab.getByText("系统监控")).toBeVisible();
    if (roleId === "admin") {
      expect(allowed).toBeDisabled();
      expect(allowed).toBeChecked();
    } else {
      expect(allowed).toBeEnabled();
      fireEvent.click(allowed);
      expect(allowed).toBeChecked();
    }
  });

  it("审计筛选保留全部操作默认值并列出六个监控方法", async () => {
    server.use(http.post("/api/admin/v1/AuditService/ListEvents", () => response({items:[]})));
    renderAdmin("/admin/audit",["audit:read"]);
    const select = await screen.findByLabelText("操作");
    expect(select).toHaveValue("AUDIT_METHOD_UNSPECIFIED");
    for (const suffix of ["LIST_TRACES","GET_TRACE","LIST_LOGS","LIST_SLOW_OPERATIONS","SAVE_ALERT_RULE","SET_ALERT_RULE_ENABLED"]) {
      expect(select.querySelector('option[value="AUDIT_METHOD_' + suffix + '"]')).toBeTruthy();
    }
  });

  it("拒绝无权限的深链接，不发出指标查询", async () => {
    const query = vi.fn(() => response({ state: "unavailable" }));
    server.use(http.post("/api/admin/v1/ObservabilityService/GetOverview", query));
    renderAdmin("/admin/monitor/overview", ["user:read"]);
    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(screen.queryByText("系统监控")).not.toBeInTheDocument();
    expect(query).not.toHaveBeenCalled();
  });

  it("从根入口进入第一个获授权的页面，未配置时不伪造健康状态", async () => {
    const read = vi.fn(() => response({ state: "not_configured" }));
    server.use(http.post("/api/admin/v1/ObservabilityService/GetDependency", read));
    renderAdmin("/admin/monitor", ["observability:redis:read"]);
    expect(await screen.findByRole("heading", { name: "Redis" })).toBeVisible();
    expect(await screen.findByText(/尚未配置 Traceway/)).toBeVisible();
    expect(read).toHaveBeenCalledOnce();
    expect(screen.queryByText("正常")).not.toBeInTheDocument();
    expect(screen.queryByText("慢操作样本")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "PostgreSQL" })).not.toBeInTheDocument();
  });

  it("旧审计菜单被隐藏时不自动公开故障菜单，可显式覆盖", () => {
    const incident = (overrides: Parameters<typeof resolveAdminNavigation>[0]) =>
      resolveAdminNavigation(overrides).flatMap(group => group.items).find(item => item.to === "/admin/monitor/incidents");
    const audit = { path: "/admin/audit", title: undefined, sortOrder: undefined, hidden: true, revision: "1" };
    expect(incident([audit])?.hidden).toBe(true);
    expect(incident([audit, { ...audit, path: "/admin/monitor/incidents", hidden: false, revision: "1" }])?.hidden).toBe(false);
  });
  const monitor = "/api/admin/v1/ObservabilityService/";
  const perms = (pages:string[]) => pages.map(page => "observability:" + page + ":read");
  const at = "2026-12-23T05:00:05Z";
  const traceId = "a".repeat(32), requestId = "b".repeat(32), spanId = "c".repeat(16);
  const root = { traceId, spanId, requestId, at, kind:"server", rpc:"Identity/Login", durationMs:29, httpStatus:200 };

  it("只读总览不越权读排行或依赖，保留零值与缺失的区别", async () => {
    const denied = vi.fn(() => response({state:"no_data"}));
    server.use(
      http.post(monitor + "GetOverview", () => response({state:"ok",summary:{count:0,qps:0}})),
      http.post(monitor + "ListEndpoints", denied), http.post(monitor + "GetDependency", denied),
    );
    renderAdmin("/admin/monitor/overview", perms(["dashboard"]));
    expect(await screen.findByText("请求量")).toBeVisible();
    expect(screen.getAllByText("0")).toHaveLength(2);
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("调用范围")).not.toBeInTheDocument();
    expect(denied).not.toHaveBeenCalled();
  });

  it("筛选接口、查看链路和关联日志时固定窗口与入口，不暴露无权数据库子节点或地址栏标识", async () => {
    const bodies: Record<string,unknown>[] = [];
    const step = (method:string, data:object) => http.post(monitor + method, async ({request}) => {
      bodies.push(await request.json() as Record<string,unknown>);
      return response({state:"ok", ...data});
    });
    server.use(
      step("ListEndpoints",{items:[{rpc:root.rpc,audience:"admin",count:14,p95Ms:29}]}),
      step("GetEndpoint",{summary:{count:14,p95Ms:29}}),
      step("ListTraces",{spans:[root]}),
      step("GetTrace",{spans:[root,{...root,kind:"postgres",operation:"SELECT",parentSpanId:spanId,spanId:"d".repeat(16)}]}),
      step("ListLogs",{logs:[{...root,event:"http.request.completed",module:"http",severity:"INFO"}]}),
    );
    renderAdmin("/admin/monitor/endpoints",perms(["metrics","traces","logs"]));
    fireEvent.click(await screen.findByRole("button",{name:root.rpc}));
    fireEvent.click(await screen.findByRole("button",{name:"查看调用链"}));
    fireEvent.click(await screen.findByRole("button",{name:"查看详情"}));
    const logs = await screen.findByRole("button",{name:"关联日志"});
    expect(screen.queryByText(/SELECT/)).not.toBeInTheDocument();
    fireEvent.click(logs);
    expect(await screen.findByText("http.request.completed")).toBeVisible();
    expect(new Set(bodies.map(r => r.from)).size).toBe(1);
    expect(bodies[2]).toMatchObject({rpc:root.rpc});
    expect(bodies[3]).toMatchObject({traceId,rootSpanId:spanId,at});
    expect(bodies[4]).toMatchObject({requestId,traceId});
    expect(screen.getByLabelText("当前位置").textContent).toBe("/admin/monitor/logs");
    fireEvent.click(screen.getByRole("button",{name:"返回调用链"}));
    expect(await screen.findByRole("heading",{name:"调用链详情"})).toBeVisible();
  });

  it("关联日志重置筛选后仍能返回原调用链，详情窗口与入口绑定", async () => {
    server.use(
      http.post(monitor + "ListTraces", () => response({state:"ok",spans:[root]})),
      http.post(monitor + "GetTrace", () => response({state:"ok",spans:[root]})),
      http.post(monitor + "ListLogs", () => response({state:"no_data"})),
    );
    renderAdmin("/admin/monitor/traces",perms(["traces","logs"]));
    fireEvent.click(await screen.findByRole("button",{name:"查看详情"}));
    fireEvent.click(await screen.findByRole("button",{name:"关联日志"}));
    fireEvent.change(screen.getByLabelText("日志级别"),{target:{value:"WARN"}});
    fireEvent.click(screen.getByRole("button",{name:"查询"}));
    fireEvent.click(screen.getByRole("button",{name:"重置"}));
    expect(screen.getByLabelText("日志级别")).toHaveValue("");
    expect(screen.getByLabelText("请求 ID")).toHaveValue(requestId);
    fireEvent.click(screen.getByRole("button",{name:"返回调用链"}));
    expect(await screen.findByRole("heading",{name:"调用链详情"})).toBeVisible();
    expect(screen.getByLabelText("时间范围")).toBeDisabled();
    expect(await screen.findByText(requestId)).toBeVisible();
  });

  it("翻页冻结窗口，刷新回到最新第一页，空页保留返回入口", async () => {
    const bodies: {offset:number;from:string}[] = [];
    server.use(http.post(monitor + "ListLogs", async ({request}) => {
      const body = await request.json() as typeof bodies[number];
      bodies.push(body);
      return response(body.offset ? {state:"no_data"} : {state:"ok",nextOffset:10,logs:[{at,event:"http.request.completed"}]});
    }));
    renderAdmin("/admin/monitor/logs",perms(["logs"]));
    fireEvent.change(await screen.findByLabelText("自动刷新"),{target:{value:"15"}});
    fireEvent.click(await screen.findByRole("button",{name:"下一页"}));
    expect(await screen.findByText(/当前窗口未找到/)).toBeVisible();
    expect(screen.getByRole("button",{name:"上一页"})).toBeEnabled();
    expect(screen.getByLabelText("自动刷新")).toHaveValue("0");
    expect(bodies[1].from).toBe(bodies[0].from);
    fireEvent.click(screen.getByRole("button",{name:"刷新"}));
    expect(await screen.findByText("http.request.completed")).toBeVisible();
    expect(bodies[2].offset).toBe(0);
  });

  it("分钟趋势缺桶时断开折线并提供键盘可读的数值表", async () => {
    const now = Date.now();
    const series = [4,2].map(i => ({at:new Date(now - i * 60000).toISOString(),qps:i}));
    server.use(http.post(monitor + "GetOverview", () => response({state:"partial",summary:{count:2},series})));
    renderAdmin("/admin/monitor/overview",perms(["dashboard"]));
    const chart = await screen.findByRole("button",{name:/请求速率/});
    expect(chart.querySelector('path[fill="none"]')?.getAttribute("d")?.match(/M/g)).toHaveLength(2);
    fireEvent.click(screen.getByText("查看请求速率 · 次/秒数据"));
    const table = screen.getByRole("table",{name:"请求速率 · 次/秒"});
    expect(within(table).getByText("4")).toBeVisible();
  });

  it("依赖卡片使用整窗探测结果，首段缺耗时不补零，真实缺口仍提示", async () => {
    const start = Date.now() - 900000;
    let missing = false;
    server.use(
      http.post(monitor + "GetOverview", () => response({state:"ok",summary:{count:1}})),
      http.post(monitor + "GetDependency", async ({request}) => {
        const {kind} = await request.json() as {kind:string};
        return response({
          state:missing ? "partial" : "ok",
          summary:{count:90,avgMs:kind === "postgres" ? 2.86 : 4.41,failureRatePct:0},
          series:[{at:new Date(start).toISOString(),count:2},
            {at:new Date(start+60000).toISOString(),count:6,avgMs:3}],
        });
      }),
    );
    renderAdmin("/admin/monitor/overview",perms(["dashboard","postgres","redis"]));
    expect(await screen.findByRole("button",{name:/PostgreSQL 平均探测 2.86 ms · 失败率 0%/})).toBeVisible();
    expect(await screen.findByRole("button",{name:/Redis 平均探测 4.41 ms · 失败率 0%/})).toBeVisible();
    fireEvent.click(screen.getByText("查看依赖探测 · ms数据"));
    const table = screen.getByRole("table",{name:"依赖探测 · ms"});
    expect(within(table).getAllByText("—")).toHaveLength(2);
    expect(within(table).queryByText("0 ms")).not.toBeInTheDocument();
    missing = true;
    fireEvent.click(screen.getByRole("button",{name:"刷新"}));
    expect(await screen.findByRole("button",{name:/PostgreSQL 数据不完整/})).toBeVisible();
    expect(await screen.findByRole("button",{name:/Redis 数据不完整/})).toBeVisible();
  });

  it("计数和耗时跨分钟时保留全窗分位数，缺失的趋势值不补零", async () => {
    const now = Date.now();
    const series = [
      { at: new Date(now - 120000).toISOString(), count: 6, qps: 0.1 },
      { at: new Date(now - 60000).toISOString(), p95Ms: 7 },
    ];
    server.use(http.post(monitor + "GetOverview", () => response({
      state:"partial", summary:{count:6,p95Ms:11}, series,
    })));
    renderAdmin("/admin/monitor/overview",perms(["dashboard"]));
    expect(await screen.findByText("11 ms")).toBeVisible();
    expect(screen.getByText(/仅返回部分数据/)).toBeVisible();
    fireEvent.click(screen.getByText("查看请求速率 · 次/秒数据"));
    const rates = screen.getByRole("table",{name:"请求速率 · 次/秒"});
    expect(within(rates).getByText("0.1")).toBeVisible();
    expect(within(rates).getByText("—")).toBeVisible();
    fireEvent.click(screen.getByText("查看接口耗时 · ms数据"));
    const times = screen.getByRole("table",{name:"接口耗时 · ms"});
    expect(within(times).getByText("7 ms")).toBeVisible();
    expect(within(times).queryByText("0 ms")).not.toBeInTheDocument();
  });

  it("总览最近故障遇到无等待时间的端点限流后可单次手动重试", async () => {
    const list = vi.fn().mockImplementationOnce(() =>
      HttpResponse.json({code:42901,msg:"rate_limited",data:{scope:"ENDPOINT"}},{status:429}))
      .mockImplementation(() => response({items:[]}));
    server.use(http.post(monitor + "GetOverview", () => response({state:"no_data"})),
      http.post("/api/admin/v1/AuditService/ListIncidents", list));
    renderAdmin("/admin/monitor/overview",["audit:read",...perms(["dashboard"])]);
    fireEvent.click(await screen.findByRole("button",{name:"重试"}));
    expect(await screen.findByText(/未找到匹配记录/)).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("故障详情读取被拒绝后不再展示先前的列表与抽屉", async () => {
    const item = {id:requestId,occurrences:"1",revision:"1",category:"http",summary:"旧故障",version:"v1",
      requestId,status:"diagnosed",createdAt:at,updatedAt:at};
    server.use(
      http.post("/api/admin/v1/AuditService/ListIncidents", () => response({items:[item]})),
      http.post("/api/admin/v1/AuditService/GetIncident", () =>
        HttpResponse.json({code:40302,msg:"permission_denied"},{status:403})),
    );
    renderAdmin("/admin/monitor/incidents",["audit:read"]);
    fireEvent.click(await screen.findByRole("button",{name:"查看 旧故障"}));
    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(screen.queryByText("旧故障")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("仅展示选中入口的直接子节点，保留偏移并支持折叠", async () => {
    const child = {...root,kind:"postgres",operation:"BEGIN",spanId:"d".repeat(16),parentSpanId:spanId,
      durationMs:2.3,offsetMs:1.1};
    server.use(
      http.post(monitor + "ListTraces", () => response({state:"ok",spans:[root]})),
      http.post(monitor + "GetTrace", () => response({state:"ok",spans:[root,child,
        {...child,operation:"DELETE",spanId:"e".repeat(16),parentSpanId:"f".repeat(16)}]})),
    );
    renderAdmin("/admin/monitor/traces",perms(["traces","postgres"]));
    fireEvent.click(await screen.findByRole("button",{name:"查看详情"}));
    fireEvent.click(await screen.findByRole("button",{name:/BEGIN/}));
    expect(screen.queryByText(/DELETE/)).not.toBeInTheDocument();
    expect(screen.getByText("1.1 ms")).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"收起子节点"}));
    expect(screen.queryByText(/BEGIN/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"展开子节点"}));
    expect(screen.getByRole("button",{name:/BEGIN/})).toBeVisible();
  });

  it("Redis INFO 缺失时只显示已知探测指标，操作样本按父节点进入链路", async () => {
    const detail = vi.fn(() => response({state:"no_data"}));
    server.use(
      http.post(monitor + "GetDependency", () => response({state:"partial",summary:{count:3,avgMs:1.33}})),
      http.post(monitor + "ListSlowOperations", () => response({state:"ok",spans:[
        {...root,kind:"redis",operation:"GET",parentSpanId:spanId,spanId:"d".repeat(16)},
      ]})),
      http.post(monitor + "GetTrace", detail),
    );
    renderAdmin("/admin/monitor/redis",perms(["redis","traces"]));
    expect(await screen.findByText(/未取得 Redis INFO/)).toBeVisible();
    expect(screen.getByText("1.33 ms")).toBeVisible();
    expect(screen.queryByText("内存使用 · MiB")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button",{name:"查看调用链"}));
    expect(await screen.findByText(/当前窗口内未找到调用链/)).toBeVisible();
    expect(detail).toHaveBeenCalledOnce();
  });

  it("旧故障书签跳转后复用真实详情与审批权限", async () => {
    const item = {id:requestId,occurrences:"1",revision:"1",category:"http",summary:"示例事件",version:"v1",
      requestId,status:"awaiting_review",createdAt:at,updatedAt:at};
    server.use(
      http.post("/api/admin/v1/AuditService/ListIncidents", () => response({items:[item]})),
      http.post("/api/admin/v1/AuditService/GetIncident", () => response({incident:item,diagnosis:"诊断完成",patch:"+foo",patchSha256:"c".repeat(64),baseCommit:"d".repeat(40)})),
    );
    renderAdmin("/admin/audit?tab=incidents&id="+requestId, ["audit:read"]);
    expect(await screen.findByText("诊断完成")).toBeVisible();
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/admin/monitor/incidents?id="+requestId);
    expect(screen.queryByText("批准验证")).not.toBeInTheDocument();
    expect(screen.queryByText("关联日志")).not.toBeInTheDocument();
  });

  it("故障筛选接受 UUID，请求保留在 POST，打开或关闭详情仅同步事件 ID", async () => {
    const uuid = "cbb7beb6-a1b0-45b4-94fa-9bf0523277f7";
    const item = {id:requestId,occurrences:"1",revision:"1",category:"http",summary:"测试故障",version:"v1",
      requestId:uuid,status:"diagnosed",createdAt:at,updatedAt:at};
    server.use(
      http.post("/api/admin/v1/AuditService/ListIncidents", async ({request}) => {
        const body = await request.json() as {requestId?:string};
        return response({items:body.requestId === uuid ? [item] : []});
      }),
      http.post("/api/admin/v1/AuditService/GetIncident", () => response({incident:item})),
    );
    renderAdmin("/admin/monitor/incidents", ["audit:read",...perms(["logs"])]);
    fireEvent.change(await screen.findByLabelText("请求 ID"),{target:{value:uuid}});
    fireEvent.click(screen.getByRole("button",{name:"查询"}));
    fireEvent.click(await screen.findByRole("button",{name:"查看 测试故障"}));
    expect(await screen.findByRole("button",{name:"关联日志"})).toBeVisible();
    expect(screen.getByLabelText("当前位置").textContent).toBe("/admin/monitor/incidents?id="+requestId);
    fireEvent.click(screen.getByRole("button",{name:"关闭侧栏"}));
    expect(screen.getByLabelText("当前位置").textContent).toBe("/admin/monitor/incidents");
    expect(screen.getByLabelText("请求 ID")).toHaveValue(uuid);
  });

  it("只读角色无新增与启停，规则评估与投递状态独立", async () => {
    server.use(http.post(monitor + "ListAlertRules", () => response({})));
    renderAdmin("/admin/monitor/alerts", perms(["dashboard","alerts"]));
    expect(await screen.findByText(/服务端规则评估未开启/)).toBeVisible();
    expect(screen.queryByText("新建规则")).not.toBeInTheDocument();
    expect(screen.queryByText("启用")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("通知渠道"));
    expect(await screen.findByText("未开启投递")).toBeVisible();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("允许排队时不宣称 DSH 在线，按服务端回执逐条展示相同规则的投递状态", async () => {
    const events = ["disabled","pending","retrying","delivered"].map((delivery,i) =>
      ({id:String(i),name:"阈值告警",at,state:"triggered",delivery}));
    server.use(
      http.post(monitor + "ListAlertRules", () => response({deliveryEnabled:true})),
      http.post(monitor + "ListAlertEvents", () => response({events,deliveryEnabled:true})),
    );
    renderAdmin("/admin/monitor/alerts", perms(["alerts","redis"]));
    fireEvent.click(await screen.findByText("通知渠道"));
    expect(await screen.findByText("已允许排队")).toBeVisible();
    expect(screen.queryByText("在线")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("投递记录"));
    const table = await screen.findByRole("table",{name:"投递记录"});
    expect(within(table).getAllByText("阈值告警")).toHaveLength(4);
    for (const text of ["未开启投递","等待投递","重试中","已确认投递"]) {
      expect(within(table).getByText(text)).toBeVisible();
    }
  });

  it("告警写入权限被撤销时关闭复核并清空旧结果，不提交任何规则", async () => {
    const save = vi.fn(() => response({}));
    server.use(
      http.post(monitor + "ListAlertRules",() => response({rules:[{
        id:requestId,name:"旧规则",kind:"redis",metric:"p95_ms",comparator:"gt",threshold:10,windowMinutes:5,
        minSamples:1,triggerWindows:2,recoveryWindows:1,revision:1,
      }]})),
      http.post(monitor + "PreviewAlertRule", () =>
        HttpResponse.json({code:40302,msg:"permission_denied"},{status:403})),
      http.post(monitor + "SetAlertRuleEnabled",save),
    );
    renderAdmin("/admin/monitor/alerts", [...perms(["alerts","redis"]), "observability:alerts:manage"]);
    fireEvent.click(await screen.findByRole("button",{name:"启用"}));
    fireEvent.click(screen.getByText("试算并复核"));
    expect(await screen.findByText("无权访问此页面")).toBeVisible();
    expect(screen.queryByText("旧规则")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it("启停预览替换原规则阈值时拒绝确认", async () => {
    const rule = {id:requestId,name:"原规则",kind:"redis",metric:"p95_ms",comparator:"gt",threshold:10,
      windowMinutes:5,minSamples:1,triggerWindows:2,recoveryWindows:1,revision:1};
    server.use(
      http.post(monitor + "ListAlertRules", () => response({rules:[rule]})),
      http.post(monitor + "PreviewAlertRule", () =>
        response({rule:{...rule,threshold:999,enabled:true},state:"normal",confirmationId:"mismatched"})),
    );
    renderAdmin("/admin/monitor/alerts", [...perms(["alerts","redis"]), "observability:alerts:manage"]);
    fireEvent.click(await screen.findByRole("button",{name:"启用"}));
    fireEvent.click(screen.getByText("试算并复核"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText("确认启用规则")).not.toBeInTheDocument();
  });

  it("预览内容与待提交草案不一致时拒绝确认，不能替换阈值", async () => {
    server.use(
      http.post(monitor + "ListAlertRules", () => response({evaluationEnabled:true})),
      http.post(monitor + "PreviewAlertRule", async ({request}) => {
        const {rule} = await request.json() as {rule:object};
        return response({rule:{...rule,threshold:52},confirmationId:"mismatch",state:"normal"});
      }),
    );
    renderAdmin("/admin/monitor/alerts", [...perms(["alerts","dashboard"]), "observability:alerts:manage"]);
    fireEvent.click(await screen.findByText("新建规则"));
    fireEvent.change(screen.getByLabelText("规则名称"),{target:{value:"测试预览"}});
    fireEvent.change(screen.getByLabelText(/阈值/),{target:{value:"25"}});
    fireEvent.click(screen.getByText("试算并复核"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText("确认保存")).not.toBeInTheDocument();
  });

  it("先试算再确认，保存绑定原草案、当前修订和服务端确认票据", async () => {
    const preview = vi.fn(async ({request}: {request:Request}) => {
      const { rule } = await request.json() as {rule:object};
      return response({rule,confirmationId:"preview-handle",state:"normal",value:12});
    });
    const saves:Record<string,unknown>[] = [];
    server.use(
      http.post(monitor + "ListAlertRules", () => response({evaluationEnabled:true})),
      http.post(monitor + "PreviewAlertRule", preview),
      http.post(monitor + "SaveAlertRule", async ({request}) => {
        const body = await request.json() as {rule:object};
        saves.push(body);
        return response({rule:{...body.rule,id:"saved",revision:1}});
      }),
    );
    renderAdmin("/admin/monitor/alerts", [...perms(["alerts","dashboard"]), "observability:alerts:manage"]);
    fireEvent.click(await screen.findByText("新建规则"));
    fireEvent.change(screen.getByLabelText("规则名称"),{target:{value:"延迟告警"}});
    fireEvent.change(screen.getByLabelText(/阈值/),{target:{value:"25"}});
    fireEvent.click(screen.getByText("试算并复核"));
    const confirm = await screen.findByRole("button",{name:"确认保存"});
    expect(preview).toHaveBeenCalledOnce();
    expect(saves).toHaveLength(0);
    fireEvent.click(confirm);
    expect(await screen.findByRole("button",{name:"新建规则"})).toBeVisible();
    expect(saves).toEqual([expect.objectContaining({expectedRevision:0,confirmationId:"preview-handle",
      rule:expect.objectContaining({name:"延迟告警",kind:"http",audience:"all",threshold:25,enabled:false})})]);
  });
});

it("removes the old verification page even for a session carrying retired permissions", async () => {
  renderAdmin("/admin/security/step-up", ["security:policy:manage"]);
  expect(await screen.findByRole("heading", { name: "找不到此页面" })).toBeVisible();
  expect(ADMIN_ENDPOINTS.some(rpc => rpc.startsWith("SecurityService/"))).toBe(false);
});
