import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitProvider } from "../auth/ratelimit";
import { Integrations } from "./Integrations";

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("../auth/session", () => ({
  useSession: () => ({ session: { sessionId: "session-1", permissions: session.permissions } }),
}));

function open(section: "storage" | "notification", permissions: string[]) {
  session.permissions = permissions;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={query}><RateLimitProvider><Integrations section={section} /></RateLimitProvider></QueryClientProvider>);
}

function json(data: object): Response {
  return Response.json({ code: 200, msg: "ok", data });
}

describe("Integration operations", () => {
  afterEach(() => vi.restoreAllMocks());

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

  it("replaces the provider's forms when switching channels", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      return String(url).endsWith("/ListTemplates")
        ? json({ items: [] })
        : json({ provider: body.provider, credentialRefs: ["sandbox-profile"] });
    });
    open("notification", ["notification:configure", "notification:template"]);
    await screen.findByRole("heading", { name: "AWS 短信配置" });
    fireEvent.change(screen.getByLabelText("通知渠道"), { target: { value: "AMAZON_SES" } });
    await screen.findByRole("heading", { name: "Amazon SES 邮件配置" });
    expect(screen.queryByRole("heading", { name: "AWS 短信配置" })).not.toBeInTheDocument();
    expect(screen.getAllByLabelText("凭据引用")).toHaveLength(1);
  });

  it("previews server-rendered mail HTML in a sandbox with network loads disabled", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init?.body as string);
      if (String(url).endsWith("/ListTemplates")) {
        return json({ items: body.provider === "AMAZON_SES" ? [{
          provider: "AMAZON_SES", templateId: "welcoming", subject: "欢迎", html: "<p>你好</p>", variables: [], revision: "1",
        }] : [] });
      }
      return json({ subject: "欢迎", html: '<img src="https://example.invalid/pixel"><meta http-equiv="refresh" content="0;url=https://example.invalid"><p>你好</p><a href="https://example.invalid">详情</a>' });
    });
    open("notification", ["notification:test"]);
    fireEvent.change(screen.getByLabelText("通知渠道"), { target: { value: "AMAZON_SES" } });
    fireEvent.click(await screen.findByRole("button", { name: "预览模板" }));
    const frame = await screen.findByTitle("邮件 HTML 预览");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
    expect(frame.getAttribute("srcdoc")).toContain("<p>你好</p><a>详情</a>");
    expect(frame.getAttribute("srcdoc")).not.toContain("example.invalid");
  });
});
