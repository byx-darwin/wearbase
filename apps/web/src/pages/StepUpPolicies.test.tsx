import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { StepUpPolicyItem } from "../api/types";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { StepUpPolicies } from "./StepUpPolicies";

const assign: StepUpPolicyItem = { operation: "ASSIGN_ROLE", required: true, ttlSeconds: 120, revision: "1" };
const permissions: StepUpPolicyItem = { ...assign, operation: "SET_ROLE_PERMISSIONS" };

function openPolicies() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RateLimitProvider>
          <SessionProvider>
            <StepUpPolicies />
          </SessionProvider>
        </RateLimitProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Step-up policies", () => {
  afterEach(() => vi.restoreAllMocks());

  it("should preserve another operation's draft during conflict recovery", async () => {
    vi.spyOn(api, "listStepUpPolicies")
      .mockResolvedValueOnce({ items: [assign, permissions] })
      .mockResolvedValueOnce({ items: [{ ...assign, revision: "2", ttlSeconds: 90 }, permissions] });
    const save = vi.spyOn(api, "setStepUpPolicy").mockRejectedValue(new ApiError(409, 40902, "revision_conflict"));
    openPolicies();
    const assignment = within(await screen.findByRole("form", { name: "分配用户角色" }));
    const edit = within(screen.getByRole("form", { name: "修改角色权限" }));
    fireEvent.change(edit.getByRole("spinbutton"), { target: { value: "60" } });
    fireEvent.click(assignment.getByRole("checkbox"));
    fireEvent.click(assignment.getByRole("button", { name: "保存策略" }));
    fireEvent.click(await assignment.findByRole("button", { name: "重新读取策略" }));
    await assignment.findByText("已重新读取策略，请核对当前设置。");
    expect(assignment.getByRole("spinbutton")).toHaveValue(90);
    expect(edit.getByRole("spinbutton")).toHaveValue(60);
    expect(save).toHaveBeenCalledWith({ operation: "ASSIGN_ROLE", expectedRevision: "1", required: false, ttlSeconds: 120 });
  });

  it("should show active domestic SMS and SMTP operations while accepting legacy policies", async () => {
    const operations = ["SET_OSS_CONFIG", "SET_COS_CONFIG", "SET_AWS_SMS_CONFIG", "SET_AMAZON_SES_CONFIG",
      "SET_ALIYUN_SMS_CONFIG", "SET_TENCENT_SMS_CONFIG", "SET_SMTP_CONFIG"];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (!String(url).endsWith("/ListStepUpPolicies")) return new Response(null, { status: 401 });
      return Response.json({ code: 200, msg: "ok", data: {
        items: [assign, permissions, ...operations.map((operation) => ({ ...assign, operation }))],
      } });
    });
    openPolicies();
    expect(await screen.findByRole("form", { name: "保存阿里云短信配置" })).toBeInTheDocument();
    expect(screen.getByRole("form", { name: "保存腾讯云短信配置" })).toBeInTheDocument();
    expect(screen.getByRole("form", { name: "保存 SMTP 邮件配置" })).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "保存 AWS 短信配置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "保存 Amazon SES 邮件配置" })).not.toBeInTheDocument();
  });

  it("should clear the restricted policy screen after save is refused", async () => {
    vi.spyOn(api, "listStepUpPolicies").mockResolvedValue({ items: [assign, permissions] });
    vi.spyOn(api, "setStepUpPolicy").mockRejectedValue(new ApiError(403, 40302, "permission_denied"));
    openPolicies();
    const assignment = within(await screen.findByRole("form", { name: "分配用户角色" }));
    fireEvent.click(assignment.getByRole("checkbox"));
    fireEvent.click(assignment.getByRole("button", { name: "保存策略" }));
    await screen.findByText("无权访问此页面");
    expect(screen.queryByRole("form", { name: "修改角色权限" })).not.toBeInTheDocument();
  });
});
