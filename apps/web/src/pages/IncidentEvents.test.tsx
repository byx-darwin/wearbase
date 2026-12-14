import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitProvider } from "../auth/ratelimit";
import { AuditEvents } from "./AuditEvents";

const viewer = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("../auth/session", async (original) => ({
  ...await original<typeof import("../auth/session")>(),
  useSession: () => ({ session: { sessionId: "qa", permissions: viewer.permissions } }),
}));

const incident = {
  id: "a".repeat(32), category: "panic", summary: "worker", version: "v1", occurrences: "3",
  createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:30:00Z", status: "awaiting_review", revision: "5",
};
const detail = {
  incident, diagnosis: "示例诊断", patch: "+<img src=x>", patchSha256: "c".repeat(64), baseCommit: "b".repeat(40),
};

function ok(data: object) {
  return Response.json({ code: 200, msg: "ok", data });
}

async function open(canReview = true, item = detail) {
  viewer.permissions = canReview ? ["audit:read", "role:permission:write"] : ["audit:read"];
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(ok({ items: [item.incident] }))
    .mockResolvedValueOnce(ok(item));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false } } });
  client.setQueryData(["qa", "audit-events", JSON.stringify({
    method: "AUDIT_METHOD_UNSPECIFIED", outcome: "AUDIT_OUTCOME_UNSPECIFIED", pageSize: 30,
  }), ""], { items: [] });
  render(<QueryClientProvider client={client}><RateLimitProvider>
    <MemoryRouter initialEntries={["/admin/audit?tab=incidents"]}><AuditEvents /></MemoryRouter>
  </RateLimitProvider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "查看 worker" }));
  await screen.findByText(detail.diagnosis);
  return fetch;
}

describe("Incident review", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([["批准验证", "approve", "approved"], ["拒绝补丁", "reject", "rejected"]])(
    "binds %s to the inspected patch and requires a fresh code", async (button, decision, status) => {
      const fetch = await open();
      expect(screen.getByText(detail.patch).querySelector("img")).toBeNull();
      const submit = screen.getByRole("button", { name: button });
      expect(submit).toBeDisabled();
      fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
      fireEvent.change(screen.getByLabelText("审批意见"), { target: { value: "同意复核" } });
      const updated = { ...incident, status, revision: "6" };
      fetch.mockResolvedValueOnce(ok(updated)).mockResolvedValueOnce(ok({ items: [updated] }));
      fireEvent.click(submit);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const [path, options] = fetch.mock.calls[2];
      expect(path).toBe("/api/admin/v1/AuditService/ReviewIncident");
      expect(JSON.parse(String(options?.body))).toEqual({
        id: incident.id, expectedRevision: incident.revision, patchSha256: detail.patchSha256,
        decision, reviewNote: "同意复核", code: "123456",
      });
      fetch.mockResolvedValueOnce(ok({ items: [{
        eventId: "3", requestId: "review", actorUserId: "admin", method: "AUDIT_METHOD_REVIEW_INCIDENT",
        occurredAt: "2030-01-01T00:00:00Z", outcome: "AUDIT_OUTCOME_SUCCEEDED", businessCode: 200,
      }] }));
      fireEvent.click(screen.getByRole("link", { name: "操作记录" }));
      expect(await screen.findByRole("cell", { name: "审批事件补丁" })).toBeVisible();
    },
  );

  it("does not expose approval to a read-only auditor", async () => {
    await open(false);
    expect(screen.queryByRole("button", { name: "批准验证" })).toBeNull();
    expect(screen.queryByLabelText("验证码")).toBeNull();
  });

  it("renders verification and MR material without offering another review", async () => {
    const prepared = { ...detail, incident: { ...incident, status: "prepared" },
      report: "tests passed", mrTitle: "Fix worker", mrBody: "MR notes" };
    await open(true, prepared);
    for (const text of [prepared.report, prepared.mrTitle, prepared.mrBody]) expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole("button", { name: "批准验证" })).toBeNull();
  });

  it("explains controlled verification failures without treating them as successful reports", async () => {
    const failed = { ...detail, incident: { ...incident, status: "failed" }, report: "base_changed" };
    await open(true, failed);
    expect(screen.getByText("提交基线已变更，请重新诊断。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "批准验证" })).toBeNull();
  });

  it("discards the reviewed snapshot on conflict and never resubmits automatically", async () => {
    const fetch = await open();
    fetch.mockResolvedValueOnce(Response.json({ code: 40902, msg: "revision_conflict" }, { status: 409 }))
      .mockResolvedValueOnce(ok({ items: [] }));
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "批准验证" }));
    await screen.findByText(/事件已变更/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetch.mock.calls.filter(([path]) => String(path).endsWith("ReviewIncident"))).toHaveLength(1);
  });
});
