import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { AuditEventItem } from "../api/types";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { AuditEvents } from "./AuditEvents";

const recent: AuditEventItem = {
  eventId: "5",
  requestId: "req-success",
  actorUserId: "admin",
  method: "AUDIT_METHOD_ASSIGN_ROLE",
  occurredAt: "2030-01-02T00:00:00Z",
  outcome: "AUDIT_OUTCOME_SUCCEEDED",
  businessCode: 200,
};

const denied: AuditEventItem = {
  ...recent,
  eventId: "4",
  requestId: "req-denied",
  actorUserId: "u-reviewer",
  method: "AUDIT_METHOD_SET_STEP_UP_POLICY",
  outcome: "AUDIT_OUTCOME_REJECTED",
  businessCode: 40302,
};

function renderAudit() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RateLimitProvider>
          <SessionProvider>
            <AuditEvents />
          </SessionProvider>
        </RateLimitProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Audit events", () => {
  afterEach(() => vi.restoreAllMocks());

  it("should page by cursor and reset the cursor for an exact audit search", async () => {
    const list = vi.spyOn(api, "listAuditEvents")
      .mockResolvedValueOnce({ items: [recent], nextBeforeEventId: "5" })
      .mockResolvedValueOnce({ items: [denied], nextBeforeEventId: undefined })
      .mockResolvedValueOnce({ items: [recent], nextBeforeEventId: undefined });
    renderAudit();
    await screen.findByText("req-success");
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await screen.findByText("req-denied");
    expect(screen.getByRole("cell", { name: "保存二次验证策略（历史）" })).toBeVisible();
    expect(screen.getByText("40302")).toBeInTheDocument();
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ beforeEventId: "5" }));

    fireEvent.change(screen.getByLabelText("关联 ID"), { target: { value: "req-success" } });
    fireEvent.change(screen.getByLabelText("操作者 ID"), { target: { value: "admin " } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await screen.findByText("req-success");
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
      requestId: "req-success", actorUserId: "admin ", beforeEventId: undefined,
    }));
  });

  it("should open the selected event details from the audit table", async () => {
    vi.spyOn(api, "listAuditEvents").mockResolvedValue({ items: [recent, denied], nextBeforeEventId: undefined });
    renderAudit();
    expect(await screen.findByRole("table", { name: "审计结果" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看 req-denied" }));
    expect(screen.getByRole("dialog", { name: "审计详情" })).toHaveTextContent("req-denied");
  });

  it("should show the forbidden view if the server refuses audit reads", async () => {
    vi.spyOn(api, "listAuditEvents").mockRejectedValue(new ApiError(403, 40302, "permission_denied"));
    renderAudit();
    await screen.findByText("无权访问此页面");
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });
});
