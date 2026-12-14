import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { integrationApi } from "../api/integrations";
import { RateLimitProvider } from "../auth/ratelimit";
import { Integrations } from "./Integrations";

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("../auth/session", () => ({
  useSession: () => ({ session: { sessionId: "session-1", permissions: session.permissions } }),
}));

function open(section: "storage" | "notification", permissions: string[],
  route = section === "storage" && permissions.includes("storage:configure") ? "/storage?tab=provider" : "/",
  mockProviders = true) {
  session.permissions = permissions;
  if (mockProviders) vi.spyOn(integrationApi, "listProviders").mockImplementation(async (current) => ({
    providers: current === "storage" ? ["OSS", "COS"] : ["ALIYUN_SMS", "TENCENT_SMS", "SMTP"],
  }));
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={query}><RateLimitProvider><MemoryRouter initialEntries={[route]}><Integrations section={section} /></MemoryRouter></RateLimitProvider></QueryClientProvider>);
}

function json(data: object): Response {
  return Response.json({ code: 200, msg: "ok", data });
}

describe("Integration operations", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens the SMS template list by default and places tabs and icon actions in the same panel", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ items: [] }));
    open("notification", ["notification:configure", "notification:template", "notification:test"]);
    const panel = await screen.findByRole("region", { name: "通知模板" });
    expect(within(panel).getByRole("link", { name: "短信模板" })).toHaveAttribute("aria-current", "page");
    expect(await within(panel).findByRole("button", { name: "新增模板" })).toBeInTheDocument();
    expect(await within(panel).findByRole("table", { name: "通知模板" })).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("GetChannelConfig"), expect.anything());
  });

  it("paginates the configured bucket table without adding new requests", async () => {
    const buckets = Array.from({ length: 11 }, (_, index) => ({
      id: index.toString(16).padStart(32, "0"), name: `fixture-${index.toString().padStart(2, "0")}`,
      provider: "OSS", region: "cn-shenzhen",
    }));
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ revision: "1", buckets }));
    open("storage", ["storage:configure"], "/storage");
    expect(await screen.findByText("fixture-00")).toBeInTheDocument();
    expect(screen.queryByText("fixture-10")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByText("fixture-10")).toBeInTheDocument();
    expect(screen.queryByText("fixture-00")).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses only the server-advertised storage providers", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).endsWith("/ListProviders")
        ? json({ providers: ["COS"] })
        : json({ provider: "COS", credentialRefs: [] }));
    open("storage", ["storage:configure"], "/storage?tab=provider", false);

    const selector = await screen.findByRole("combobox", { name: "存储提供方" });
    expect(within(selector).getAllByRole("option").map((entry) => entry.getAttribute("value"))).toEqual(["COS"]);
    expect(fetch).toHaveBeenCalledWith("/api/admin/v1/StorageService/ListProviders", expect.objectContaining({ body: "{}" }));
  });

  it("lists named storage locations and saves a location using its configured bucket ID", async () => {
    const bucketId = "b".repeat(32);
    const locationId = "c".repeat(32);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).endsWith("/GetTopology")
        ? json({ revision: "5", buckets: [{ id: bucketId, provider: "OSS", name: "archive-bucket", region: "cn-shenzhen" }] })
        : json({ revision: "6", buckets: [{ id: bucketId, provider: "OSS", name: "archive-bucket", region: "cn-shenzhen" }],
          locations: [{ id: locationId, name: "设备日志", bucketId, prefix: "devices/" }] }));
    open("storage", ["storage:configure", "storage:test", "storage:read"], "/storage?tab=locations");

    expect(await screen.findByText("暂无命名存储位置")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /写入|读取对象/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新增存储位置" }));
    fireEvent.change(screen.getByRole("textbox", { name: "位置名称" }), { target: { value: "设备日志" } });
    fireEvent.change(screen.getByRole("combobox", { name: "存储桶" }), { target: { value: bucketId } });
    fireEvent.change(screen.getByRole("textbox", { name: "对象前缀" }), { target: { value: "devices" } });
    fireEvent.click(screen.getByRole("button", { name: "保存位置" }));
    expect(await screen.findByText(locationId)).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/StorageService/SaveTopology", expect.objectContaining({
      body: JSON.stringify({ expectedRevision: "5", location: { name: "设备日志", bucketId, prefix: "devices" } }),
    }));
  });

  it("does not route an unauthorized storage reader into diagnostics", async () => {
    open("storage", ["storage:read"], "/storage?tab=test");

    expect(screen.getByRole("textbox", { name: "记录 ID" })).toBeInTheDocument();
    expect(screen.queryByLabelText("存储提供方")).not.toBeInTheDocument();
  });

  it("lets a read-only operator query a stored result", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({
      recordId: "test-record", provider: "OSS", operation: "GET", status: "SUCCEEDED",
      occurredAt: "2026-12-11T09:00:00Z",
    }));
    open("storage", ["storage:read"]);
    fireEvent.change(screen.getByRole("textbox", { name: "记录 ID" }), { target: { value: "test-record" } });
    fireEvent.click(screen.getByRole("button", { name: "查询结果" }));
    expect(await screen.findByText("成功")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/admin/v1/StorageService/GetResult", expect.objectContaining({ body: '{"recordId":"test-record"}' }));
    expect(screen.queryByText("保存配置")).not.toBeInTheDocument();
  });

  it("submits the exact provider config shown for verification", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ provider: "OSS", credentialRefs: ["test-oss"] }))
      .mockResolvedValueOnce(Response.json({ code: 40303, msg: "step_up_required" }, { status: 403 }))
      .mockResolvedValueOnce(json({ stepUpToken: "a".repeat(32), expiresAt: "2030-01-01T00:00:00Z" }))
      .mockResolvedValueOnce(json({ provider: "OSS", credentialRefs: ["test-oss"], credentialRef: "test-oss", revision: "1" }));
    open("storage", ["storage:configure"]);
    fireEvent.change(await screen.findByLabelText("凭据引用"), { target: { value: "test-oss" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("test-oss")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "6 位验证码" }), { target: { value: "012345" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "验证并保存" }));
    await screen.findByText("配置已保存。");
    const change = { provider: "OSS", credentialRef: "test-oss", expectedRevision: "0" };
    expect(fetch).toHaveBeenNthCalledWith(3, "/api/admin/v1/SecurityService/VerifyStepUp", expect.objectContaining({
      body: JSON.stringify({ code: "012345", integrationConfig: change }),
    }));
    expect(fetch).toHaveBeenNthCalledWith(4, "/api/admin/v1/StorageService/SetProviderConfig", expect.objectContaining({
      body: JSON.stringify({ ...change, stepUpToken: "a".repeat(32) }),
    }));
  });

  it.each([
    ["OSS", "cn-shenzhen"],
    ["COS", "ap-guangzhou"],
  ])("saves console-managed %s and binds the same draft to verification", async (provider, region) => {
    const target = {
      region, bucket: provider === "COS" ? "fixture-bucket-1250000000" : "fixture-bucket", objectPrefix: "health/",
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/GetProviderConfig")) {
        return json({ provider: body.provider, managedStorageAllowed: true });
      }
      if (String(url).endsWith("/VerifyStepUp")) {
        return body.code === "123456"
          ? json({ stepUpToken: "b".repeat(32), expiresAt: "2030-01-01T00:00:00Z" })
          : Response.json({ code: 40104, msg: "invalid_totp_code" }, { status: 401 });
      }
      return body.stepUpToken
        ? json({ provider, credentialRef: "console-managed", revision: "1", managedStorageAllowed: true, managedStorage: target })
        : Response.json({ code: 40303, msg: "step_up_required" }, { status: 403 });
    });
    open("storage", ["storage:configure"]);
    fireEvent.change(await screen.findByLabelText("存储提供方"), { target: { value: provider } });
    expect(await screen.findByLabelText("配置方式")).toHaveValue("managed");
    fireEvent.change(screen.getByRole("textbox", { name: "地域" }), { target: { value: target.region } });
    fireEvent.change(screen.getByRole("textbox", { name: "存储桶" }), { target: { value: target.bucket } });
    const prefix = screen.getByRole("textbox", { name: "对象前缀" });
    expect(prefix).toHaveAttribute("maxLength", "512");
    const accessKey = screen.getByLabelText(/^Access Key ID/);
    const secretKey = screen.getByLabelText(/^Secret Access Key/);
    const token = screen.getByLabelText("会话令牌");
    expect(accessKey).toHaveAttribute("type", "password");
    expect(secretKey).toHaveAttribute("type", "password");
    expect(token).toHaveAttribute("type", "password");
    const saveButton = screen.getByRole("button", { name: "保存配置" });
    expect(saveButton).toBeDisabled();
    fireEvent.change(accessKey, { target: { value: "fixture-key-id" } });
    expect(saveButton).toBeDisabled();
    fireEvent.change(secretKey, { target: { value: "fixture-secret" } });
    fireEvent.change(token, { target: { value: "fixture-token" } });
    expect(saveButton).toBeDisabled();
    fireEvent.change(prefix, { target: { value: target.objectPrefix } });
    fireEvent.click(saveButton);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(target.region);
    expect(dialog).toHaveTextContent(target.bucket);
    expect(dialog).toHaveTextContent(target.objectPrefix);
    expect(dialog).not.toHaveTextContent(/fixture-key-id|fixture-secret|fixture-token/);
    expect(accessKey).toHaveValue("");
    expect(secretKey).toHaveValue("");
    expect(token).toHaveValue("");
    const code = within(dialog).getByRole("textbox", { name: "6 位验证码" });
    const verify = within(dialog).getByRole("button", { name: "验证并保存" });
    fireEvent.change(code, { target: { value: "012345" } });
    fireEvent.click(verify);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("验证码不正确或已过期");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(verify);

    await screen.findByText("配置已保存。");
    expect(screen.getByLabelText(/^Access Key ID/)).toHaveValue("");
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveValue("");
    expect(screen.getByLabelText("会话令牌")).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "存储桶" })).toHaveValue(target.bucket);
    const writes = fetch.mock.calls.filter(([url]) => String(url).endsWith("/SetProviderConfig") || String(url).endsWith("/VerifyStepUp"));
    const change = {
      provider, credentialRef: "console-managed", expectedRevision: "0",
      storageConnection: { ...target, credentials: { accessKeyId: "fixture-key-id", secretAccessKey: "fixture-secret", sessionToken: "fixture-token" } },
    };
    expect(writes.map(([, init]) => JSON.parse(init?.body as string))).toEqual([
      change,
      { code: "012345", integrationConfig: change },
      { code: "123456", integrationConfig: change },
      { ...change, stepUpToken: "b".repeat(32) },
    ]);
  });

  it("keeps existing credentials when changing only the storage target and discards keys on cancel or provider switch", async () => {
    const current = {
      provider: "OSS", credentialRef: "console-managed", revision: "1", managedStorageAllowed: true,
      managedStorage: { region: "cn-shenzhen", bucket: "original", objectPrefix: "tests/" },
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/GetProviderConfig")) {
        return json(body.provider === "OSS" ? current : { provider: "COS", managedStorageAllowed: true });
      }
      return Response.json({ code: 40303, msg: "step_up_required" }, { status: 403 });
    });
    open("storage", ["storage:configure"]);

    fireEvent.change(await screen.findByRole("textbox", { name: "存储桶" }), { target: { value: "new-bucket" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    let dialog = await screen.findByRole("dialog");
    const [, init] = fetch.mock.calls[1]!;
    expect(JSON.parse(init?.body as string)).toEqual({
      provider: "OSS", credentialRef: "console-managed", expectedRevision: "1",
      storageConnection: { region: "cn-shenzhen", bucket: "new-bucket", objectPrefix: "tests/" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    fireEvent.change(screen.getByLabelText(/^Access Key ID/), { target: { value: "replacement-id" } });
    fireEvent.change(screen.getByLabelText(/^Secret Access Key/), { target: { value: "replacement-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    dialog = await screen.findByRole("dialog");
    const [, rotation] = fetch.mock.calls[2]!;
    expect(JSON.parse(rotation?.body as string).storageConnection.credentials).toEqual({
      accessKeyId: "replacement-id", secretAccessKey: "replacement-secret",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByLabelText(/^Access Key ID/)).toHaveValue("");
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveValue("");

    fireEvent.change(screen.getByLabelText(/^Access Key ID/), { target: { value: "different-id" } });
    fireEvent.change(await screen.findByLabelText("存储提供方"), { target: { value: "COS" } });
    fireEvent.change(await screen.findByLabelText("配置方式"), { target: { value: "managed" } });
    expect(screen.getByLabelText(/^Access Key ID/)).toHaveValue("");
  });

  it.each([
    ["storageConnection", "请检查存储连接配置。"],
    ["storageConnection.bucket", "请检查存储桶。"],
  ])("labels the %s validation error with a safe field name", async (field, message) => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({
        provider: "OSS", credentialRef: "console-managed", revision: "1", managedStorageAllowed: true,
        managedStorage: { region: "cn-shenzhen", bucket: "original", objectPrefix: "tests/" },
      }))
      .mockResolvedValueOnce(Response.json({
        code: 40001, msg: "invalid_field", data: { fields: [{ field, reason: "invalid" }] },
      }, { status: 400 }));
    open("storage", ["storage:configure"]);
    fireEvent.change(await screen.findByRole("textbox", { name: "存储桶" }), { target: { value: "invalid-bucket" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });

  it("replaces the provider's forms when switching channels", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      return String(url).endsWith("/ListTemplates")
        ? json({ items: [] })
        : json({ provider: body.provider, credentialRefs: ["sandbox-profile"] });
    });
    open("notification", ["notification:configure", "notification:template"]);
    const channels = await screen.findByLabelText("通知渠道");
    expect(within(channels).getAllByRole("option").map((option) => option.getAttribute("value")))
      .toEqual(["ALIYUN_SMS", "TENCENT_SMS", "SMTP"]);
    expect(screen.getByRole("link", { name: "短信模板" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(await screen.findByRole("button", { name: "新增模板" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "云端模板 ID" }), { target: { value: "SMS_123456" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭侧栏" }));
    fireEvent.change(channels, { target: { value: "TENCENT_SMS" } });
    fireEvent.click(await screen.findByRole("button", { name: "新增模板" }));
    expect(await screen.findByRole("textbox", { name: "云端模板 ID" })).toHaveValue("");
    expect(screen.getByLabelText("变量名称")).toHaveAccessibleDescription(/按腾讯云模板的占位顺序/);
    fireEvent.click(screen.getByRole("button", { name: "关闭侧栏" }));
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    fireEvent.click(await screen.findByRole("button", { name: "新增模板" }));
    expect(await screen.findByRole("textbox", { name: "邮件主题" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭侧栏" }));
    fireEvent.click(screen.getByRole("link", { name: "通道配置" }));
    await screen.findByRole("heading", { name: "SMTP 邮件配置" });
    expect(screen.queryByRole("textbox", { name: "云端模板 ID" })).not.toBeInTheDocument();
    expect(screen.getAllByLabelText("凭据引用")).toHaveLength(1);
  });

  it("sends and checks a code through session-bound fixture operations", async () => {
    const id = "e".repeat(32);
    const challengeId = "f".repeat(32);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/ListSmsScenes")) return json({ fixtureTestsAvailable: true, items: [{
        id, name: "登录验证", provider: "ALIYUN_SMS", templateId: "account-otp",
        ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5, revision: "1",
      }] });
      if (String(url).endsWith("/StartSmsSceneTest")) return json({
        challengeId, expiresAt: "2030-01-01T00:05:00Z", resendAt: "2030-01-01T00:01:00Z",
      });
      return json({ verified: true });
    });
    open("notification", ["notification:test"], "/notifications?tab=scenarios");

    fireEvent.click(await screen.findByRole("button", { name: "测试 登录验证" }));
    fireEvent.change(screen.getByRole("textbox", { name: "测试手机号" }), { target: { value: "13800000000" } });
    fireEvent.click(screen.getByRole("button", { name: "发送测试验证码" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "验证码" }), { target: { value: "012345" } });
    fireEvent.click(screen.getByRole("button", { name: "校验验证码" }));
    expect(await screen.findByText("验证码校验通过。")).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/NotificationService/VerifySmsSceneTest", expect.objectContaining({
      body: JSON.stringify({ sceneId: id, challengeId, code: "012345" }),
    }));
  });

  it("creates an SMS verification scene from an eligible cloud template", async () => {
    const id = "e".repeat(32);
    const template = { provider: "ALIYUN_SMS", templateId: "account-otp", text: "验证码 {{code}}",
      variables: ["code"], providerTemplateId: "SMS_123456", revision: "1" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/ListSmsScenes")) return json({ templates: [template] });
      const body = JSON.parse(String(init?.body));
      return json({ ...body.scene, id, revision: "1" });
    });
    open("notification", ["notification:template"], "/notifications?tab=scenarios");

    fireEvent.click(await screen.findByRole("button", { name: "新增验证码场景" }));
    fireEvent.change(screen.getByRole("textbox", { name: "场景名称" }), { target: { value: "登录验证" } });
    fireEvent.change(screen.getByRole("combobox", { name: "验证码模板" }), { target: { value: "ALIYUN_SMS:account-otp" } });
    fireEvent.click(screen.getByRole("button", { name: "保存场景" }));
    expect(await screen.findByText(id)).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/NotificationService/SaveSmsScene", expect.objectContaining({
      body: JSON.stringify({ expectedRevision: "0", scene: { name: "登录验证", provider: "ALIYUN_SMS",
        templateId: "account-otp", ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5 } }),
    }));
  });

  it("lists real template identifiers and opens editing from the selected row", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ items: [{
      provider: "ALIYUN_SMS", templateId: "account-alert", providerTemplateId: "SMS_123456",
      text: "账户提醒", variables: [], revision: "1",
    }] }));
    open("notification", ["notification:template"]);

    const table = await screen.findByRole("table", { name: "通知模板" });
    expect(within(table).getByText("SMS_123456")).toBeInTheDocument();
    fireEvent.click(within(table).getByRole("button", { name: "编辑 account-alert" }));
    expect(await screen.findByRole("dialog", { name: "编辑模板" })).toHaveTextContent("短信预览正文");
  });

  it.each([
    ["ALIYUN_SMS", "SMS_123456", "123456"],
    ["TENCENT_SMS", "123456", "SMS_123456"],
  ])("validates and saves the approved template identifier for %s", async (provider, providerTemplateId, invalidId) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/ListTemplates")) return json({ items: [] });
      const { template } = JSON.parse(init?.body as string);
      return json({ ...template, revision: "1" });
    });
    open("notification", ["notification:template"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: provider } });
    fireEvent.click(await screen.findByRole("button", { name: "新增模板" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "模板 ID" }), { target: { value: "demo" } });
    fireEvent.change(screen.getByRole("textbox", { name: "短信预览正文" }), { target: { value: "你好 {{name}}，订单 {{orderId}}。" } });
    fireEvent.change(screen.getByLabelText("变量名称"), { target: { value: "orderId, name" } });
    const id = screen.getByRole("textbox", { name: "云端模板 ID" });
    const save = screen.getByRole("button", { name: "保存模板" });
    expect(save).toBeDisabled();
    fireEvent.change(id, { target: { value: invalidId } });
    expect(save).toBeDisabled();
    fireEvent.change(id, { target: { value: providerTemplateId } });
    fireEvent.click(save);
    await screen.findByText("模板已保存。");
    expect(fetch).toHaveBeenCalledWith("/api/admin/v1/NotificationService/SaveTemplate", expect.objectContaining({
      body: JSON.stringify({ expectedRevision: "0", template: {
        provider, templateId: "demo", text: "你好 {{name}}，订单 {{orderId}}。", html: undefined,
        variables: ["orderId", "name"], revision: undefined, providerTemplateId,
      } }),
    }));
  });

  it("sends a mainland test recipient through the server whitelist and looks up the carrier result", async () => {
    const recordId = "a".repeat(32);
    const result = { recordId, provider: "ALIYUN_SMS", operation: "SEND", target: "中国大陆测试号码 ***",
      occurredAt: "2026-12-11T09:00:00Z" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/ListTemplates")) return json({ items: [{
        provider: "ALIYUN_SMS", templateId: "demo", providerTemplateId: "SMS_123456", text: "短信预览", variables: [], revision: "1",
      }] });
      if (String(url).endsWith("/GetResult")) {
        return json({ ...result, status: "FAILED", failureReason: "delivery_failed" });
      }
      if (body.target === "+8613800000000") return Response.json({
        code: 40001, msg: "invalid_field", data: { fields: [{ field: "target", reason: "not_in_sms_test_allowlist" }] },
      }, { status: 400 });
      return json({ ...result, status: "PENDING" });
    });
    open("notification", ["notification:test", "notification:read"]);
    fireEvent.click(await screen.findByRole("button", { name: "预览 demo" }));
    const target = await screen.findByRole("textbox", { name: "测试手机号" });
    expect(target).toHaveAccessibleDescription(/部署白名单/);
    const send = screen.getByRole("button", { name: "发送测试短信" });
    fireEvent.change(target, { target: { value: "+441234567890" } });
    expect(send).toBeDisabled();
    fireEvent.change(target, { target: { value: "13800000000" } });
    fireEvent.click(send);
    expect(await screen.findByRole("alert")).toHaveTextContent("该手机号未加入部署白名单");
    const first = JSON.parse(fetch.mock.lastCall![1]!.body as string);
    expect(first).toEqual({ provider: "ALIYUN_SMS", templateId: "demo", variables: {}, target: "+8613800000000",
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/) });
    fireEvent.change(target, { target: { value: "+8613900000000" } });
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(send);
    expect(await screen.findByRole("status")).toHaveTextContent("短信发送结果待确认");
    const lost = JSON.parse(fetch.mock.lastCall![1]!.body as string);
    expect(lost.idempotencyKey).not.toBe(first.idempotencyKey);
    fireEvent.click(send);
    expect(await screen.findByText("待确认")).toBeInTheDocument();
    expect(JSON.parse(fetch.mock.lastCall![1]!.body as string)).toEqual(lost);
    fireEvent.click(send);
    expect(await screen.findByText("待确认")).toBeInTheDocument();
    expect(JSON.parse(fetch.mock.lastCall![1]!.body as string)).toEqual(lost);
    expect(screen.getByText("中国大陆测试号码 ***")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "记录 ID" })).toHaveValue(recordId);
    fireEvent.click(screen.getByRole("button", { name: "查询结果" }));
    expect(await screen.findByText("短信投递失败")).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/NotificationService/GetResult", expect.objectContaining({
      body: JSON.stringify({ recordId }),
    }));
  });

  it.each([
    ["AWS_SMS", "AWS 短信"],
    ["AMAZON_SES", "Amazon SES 邮件"],
  ])("looks up historical %s results after the notification channel is retired", async (provider, label) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({
      recordId: "historical-record", provider, operation: "SEND", status: "SUCCEEDED",
      occurredAt: "2026-12-11T09:00:00Z",
    }));
    open("notification", ["notification:read"]);
    fireEvent.change(screen.getByRole("textbox", { name: "记录 ID" }), { target: { value: "historical-record" } });
    fireEvent.click(screen.getByRole("button", { name: "查询结果" }));
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("binds the deployment SMTP credential reference to TOTP verification", async () => {
    const change = { provider: "SMTP", credentialRef: "test-smtp", expectedRevision: "0" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/GetChannelConfig")) {
        return json({ provider: body.provider, credentialRefs: ["test-smtp"] });
      }
      if (String(url).endsWith("/VerifyStepUp")) {
        return json({ stepUpToken: "a".repeat(32), expiresAt: "2030-01-01T00:00:00Z" });
      }
      return body.stepUpToken ? json({ provider: "SMTP", credentialRef: "test-smtp", revision: "1" })
        : Response.json({ code: 40303, msg: "step_up_required" }, { status: 403 });
    });
    open("notification", ["notification:configure"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    const config = within(await screen.findByRole("form", { name: "提供方配置" }));
    const ref = config.getByLabelText("凭据引用");
    expect(config.queryByRole("textbox")).not.toBeInTheDocument();
    expect(config.queryByLabelText("配置方式")).not.toBeInTheDocument();
    fireEvent.change(ref, { target: { value: "test-smtp" } });
    fireEvent.click(config.getByRole("button", { name: "保存配置" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("test-smtp")).toBeInTheDocument();
    fireEvent.change(dialog.getByRole("textbox", { name: "6 位验证码" }), { target: { value: "012345" } });
    fireEvent.click(dialog.getByRole("button", { name: "验证并保存" }));
    await screen.findByText("配置已保存。");
    expect(fetch).toHaveBeenCalledWith("/api/admin/v1/SecurityService/VerifyStepUp", expect.objectContaining({
      body: JSON.stringify({ code: "012345", integrationConfig: change }),
    }));
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/NotificationService/SetChannelConfig", expect.objectContaining({
      body: JSON.stringify({ ...change, stepUpToken: "a".repeat(32) }),
    }));
  });

  it("saves console SMTP with TOTP and clears the write-only credential fields", async () => {
    const settings = { host: "smtp.example.test", port: 465, sender: "mail@example.test",
      allowedTestEmails: ["success@smtp.example.test"] };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/GetChannelConfig")) return json({ provider: body.provider, managedSmtpAllowed: true });
      if (String(url).endsWith("/VerifyStepUp")) return json({ stepUpToken: "a".repeat(32), expiresAt: "2030-01-01T00:00:00Z" });
      return body.stepUpToken
        ? json({ provider: "SMTP", credentialRef: "console-managed", revision: "1", managedSmtpAllowed: true, managedSmtp: settings })
        : Response.json({ code: 40303, msg: "step_up_required" }, { status: 403 });
    });
    open("notification", ["notification:configure"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    const form = within(await screen.findByRole("form", { name: "提供方配置" }));
    expect(form.getByLabelText("配置方式")).toHaveValue("managed");
    expect(form.getByLabelText(/^SMTP 端口/)).toHaveValue(465);
    fireEvent.change(form.getByLabelText(/^SMTP 主机/), { target: { value: settings.host } });
    fireEvent.change(form.getByLabelText(/^发件邮箱/), { target: { value: settings.sender } });
    fireEvent.change(form.getByLabelText(/^测试收件白名单/), { target: { value: settings.allowedTestEmails[0] } });
    fireEvent.change(form.getByLabelText(/^SMTP 账号/), { target: { value: "mail-fixture" } });
    fireEvent.change(form.getByLabelText(/^SMTP 密码/), { target: { value: "fixture-password" } });
    fireEvent.click(form.getByRole("button", { name: "保存配置" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(settings.host)).toBeInTheDocument();
    expect(dialog.queryByText("fixture-password")).not.toBeInTheDocument();
    fireEvent.change(dialog.getByRole("textbox", { name: "6 位验证码" }), { target: { value: "012345" } });
    fireEvent.click(dialog.getByRole("button", { name: "验证并保存" }));
    await form.findByText("配置已保存。");
    expect(form.getByLabelText("SMTP 账号")).toHaveValue("");
    expect(form.getByLabelText("SMTP 密码")).toHaveValue("");
    expect(fetch).toHaveBeenCalledWith("/api/admin/v1/SecurityService/VerifyStepUp", expect.objectContaining({
      body: JSON.stringify({ code: "012345", integrationConfig: {
        provider: "SMTP", credentialRef: "console-managed", expectedRevision: "0",
        smtpConnection: { settings, credentials: { username: "mail-fixture", password: "fixture-password" } },
      } }),
    }));
  });

  it("saves SMTP subject, plain text and HTML without a cloud template ID", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/ListTemplates")) return json({ items: [] });
      const { template } = JSON.parse(init?.body as string);
      return json({ ...template, revision: "1" });
    });
    open("notification", ["notification:template"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    fireEvent.click(await screen.findByRole("button", { name: "新增模板" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "邮件主题" }), { target: { value: "欢迎 {{name}}" } });
    fireEvent.change(screen.getByRole("textbox", { name: "模板 ID" }), { target: { value: "welcome" } });
    fireEvent.change(screen.getByLabelText("纯文本正文"), { target: { value: "你好 {{name}}" } });
    fireEvent.change(screen.getByLabelText("HTML 正文"), { target: { value: "<p>你好 {{name}}</p>" } });
    fireEvent.change(screen.getByLabelText("变量名称"), { target: { value: "name" } });
    fireEvent.click(screen.getByRole("button", { name: "保存模板" }));
    await screen.findByText("模板已保存。");
    expect(fetch).toHaveBeenLastCalledWith("/api/admin/v1/NotificationService/SaveTemplate", expect.objectContaining({
      body: JSON.stringify({ expectedRevision: "0", template: {
        provider: "SMTP", templateId: "welcome", subject: "欢迎 {{name}}", text: "你好 {{name}}", html: "<p>你好 {{name}}</p>",
        variables: ["name"],
      } }),
    }));
  });

  it("explains the SMTP whitelist, acceptance, rejection, and uncertain outcome", async () => {
    const acceptedRecordId = "a".repeat(32);
    const pendingRecordId = "b".repeat(32);
    const result = { provider: "SMTP", operation: "SEND", target: "测试邮箱 ***", occurredAt: "2026-12-11T09:00:00Z" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/ListTemplates")) return json({ items: body.provider === "SMTP" ? [{
        provider: "SMTP", templateId: "welcome", subject: "欢迎", text: "你好", variables: [], revision: "1",
      }] : [] });
      if (String(url).endsWith("/GetResult")) {
        return body.recordId === pendingRecordId
          ? json({ ...result, recordId: pendingRecordId, status: "PENDING", failureReason: "provider_unavailable" })
          : json({ ...result, recordId: acceptedRecordId, status: "ACCEPTED" });
      }
      if (body.target === "success@SMTP.example.test") return json({ ...result, recordId: acceptedRecordId, status: "ACCEPTED" });
      if (body.target === "reject@smtp.example.test") return json({
        ...result, recordId: "c".repeat(32), status: "FAILED", failureReason: "provider_rejected",
      });
      if (body.target === "ambiguous@smtp.example.test") return Response.json({
        code: 50301, msg: "service_unavailable", data: { integrationRecordId: pendingRecordId },
      }, { status: 503 });
      return Response.json({
        code: 40001, msg: "invalid_field", data: { fields: [{ field: "target", reason: "not_in_smtp_test_allowlist" }] },
      }, { status: 400 });
    });
    open("notification", ["notification:test", "notification:read"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    fireEvent.click(await screen.findByRole("button", { name: "预览 welcome" }));
    const form = within(await screen.findByRole("form", { name: "邮件测试" }));
    const target = form.getByRole("textbox", { name: "测试邮箱" });
    expect(target).toHaveAttribute("type", "email");
    expect(target).toHaveAccessibleDescription(/预发布部署白名单/);
    const send = form.getByRole("button", { name: "发送测试邮件" });
    expect(send).toBeDisabled();
    function sendTo(address: string) {
      fireEvent.change(target, { target: { value: address } });
      fireEvent.click(send);
    }
    sendTo("other@example.test");
    expect(await form.findByRole("alert")).toHaveTextContent("该邮箱未加入部署白名单");

    sendTo("success@SMTP.example.test");
    expect(await form.findByText("SMTP 已受理")).toBeInTheDocument();
    expect(form.getByText("收件箱投递状态未知")).toBeInTheDocument();
    expect(form.queryByText("失败原因")).not.toBeInTheDocument();
    expect(JSON.parse(fetch.mock.lastCall![1]!.body as string)).toEqual({
      provider: "SMTP", templateId: "welcome", variables: {}, target: "success@SMTP.example.test",
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect(screen.getByRole("textbox", { name: "记录 ID" })).toHaveValue(acceptedRecordId);
    const lookup = within(screen.getByRole("form", { name: "按记录 ID 查询" }));
    fireEvent.click(lookup.getByRole("button", { name: "查询结果" }));
    expect(await lookup.findByText("SMTP 已受理")).toBeInTheDocument();

    sendTo("reject@smtp.example.test");
    expect(await form.findByText("提供方拒绝请求")).toBeInTheDocument();
    sendTo("ambiguous@smtp.example.test");
    expect(await form.findByRole("status")).toHaveTextContent("邮件发送结果待确认");
    const uncertain = JSON.parse(fetch.mock.lastCall![1]!.body as string);
    expect(uncertain.idempotencyKey).toMatch(/^[a-f0-9]{32}$/);
    fireEvent.click(send);
    expect(await form.findByRole("status")).toHaveTextContent("邮件发送结果待确认");
    expect(JSON.parse(fetch.mock.lastCall![1]!.body as string)).toEqual(uncertain);
    fireEvent.click(form.getByRole("button", { name: "填入记录 ID" }));
    expect(screen.getByRole("textbox", { name: "记录 ID" })).toHaveValue(pendingRecordId);
    fireEvent.click(lookup.getByRole("button", { name: "查询结果" }));
    expect(await lookup.findByText("待确认")).toBeInTheDocument();
    expect(lookup.queryByText("失败原因")).not.toBeInTheDocument();
  });

  it.each([
    ["SMTP", "SUCCEEDED"],
    ["ALIYUN_SMS", "ACCEPTED"],
  ])("rejects a result with an invalid provider/status pair %s/%s", async (provider, status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({
      recordId: "invalid-record", provider, operation: "SEND", status,
      occurredAt: "2026-12-11T09:00:00Z",
    }));
    open("notification", ["notification:read"]);
    fireEvent.change(screen.getByRole("textbox", { name: "记录 ID" }), { target: { value: "invalid-record" } });
    fireEvent.click(screen.getByRole("button", { name: "查询结果" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请求失败");
  });

  it("previews server-rendered mail HTML in a sandbox with network loads disabled", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/ListTemplates")) {
        return json({ items: body.provider === "SMTP" ? [{
          provider: "SMTP", templateId: "welcoming", subject: "欢迎", html: "<p>你好</p>", variables: [], revision: "1",
        }] : [] });
      }
      return json({ subject: "欢迎", text: "纯文本你好", html: '<img src="https://example.invalid/pixel"><meta http-equiv="refresh" content="0;url=https://example.invalid"><p>你好</p><a href="https://example.invalid">详情</a>' });
    });
    open("notification", ["notification:test"]);
    fireEvent.change(await screen.findByLabelText("通知渠道"), { target: { value: "SMTP" } });
    fireEvent.click(await screen.findByRole("button", { name: "预览 welcoming" }));
    fireEvent.click(await screen.findByRole("button", { name: "预览模板" }));
    const frame = await screen.findByTitle("邮件 HTML 预览");
    expect(within(screen.getByRole("form", { name: "邮件测试" })).getByText("欢迎")).toBeInTheDocument();
    expect(screen.getByLabelText("纯文本预览")).toHaveTextContent("纯文本你好");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
    expect(frame.getAttribute("srcdoc")).toContain("<p>你好</p><a>详情</a>");
    expect(frame.getAttribute("srcdoc")).not.toContain("example.invalid");
  });
});
