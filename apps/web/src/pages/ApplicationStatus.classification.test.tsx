import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearApplicationDraft,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import {
  clearApplicationProof,
  clearLastApplicationId,
  getApplicationProof,
  setApplicationProof,
  setLastApplicationId,
} from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";

function errorResponse(
  status: number,
  code: number,
  msg: string,
  requestId = "req-status",
) {
  return new Response(JSON.stringify({ code, msg }), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function okResponse(data: unknown) {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-ok" },
  });
}

function renderStatus() {
  return render(
    <MemoryRouter initialEntries={["/access/status"]}>
      <RateLimitProvider>
        <ApplicationStatus />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

describe("ApplicationStatus query error classification (B1)", () => {
  beforeEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearApplicationDraft();
    clearApplicationProof();
    clearLastApplicationId();
  });

  it("should keep the proof and show request id when 503 carries 40103/challenge_expired", async () => {
    setApplicationProof("p1", "sub-a");
    setLastApplicationId("a1", "sub-a");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(503, 40103, "challenge_expired"),
    );

    renderStatus();

    await waitFor(() => expect(screen.getByText(/req-status/)).toBeInTheDocument());
    expect(getApplicationProof()).toBe("p1");
    expect(screen.queryByText(/需重新核验企业身份/)).not.toBeInTheDocument();
  });

  it.each([
    [503, 40103, "challenge_expired"],
    [503, 40101, "unauthenticated"],
    [401, 40101, "session_expired"],
  ])("should keep pending, proof and request id on %i/%i/%s", async (status, code, msg) => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(status, code, msg),
    );

    renderStatus();

    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByText(/req-status/)).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
    expect(getApplicationProof()).toBe("p1");
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
  });

  it.each([
    [40101, "unauthenticated"],
    [40103, "challenge_expired"],
  ])("should clear the proof on a canonical 401/%i/%s", async (code, msg) => {
    setApplicationProof("p1", "sub-a");
    setLastApplicationId("a1", "sub-a");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(401, code, msg),
    );

    renderStatus();

    await waitFor(() =>
      expect(screen.getByText(/需重新核验企业身份/)).toBeInTheDocument(),
    );
    expect(getApplicationProof()).toBeNull();
    expect(screen.getByText(/req-status/)).toBeInTheDocument();
  });

  it("should require a new proof before reconciling a pending application", async () => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(401, 40101, "unauthenticated"),
    );

    renderStatus();

    expect(await screen.findByRole("button", { name: "重新核验企业身份" })).toBeInTheDocument();
    expect(screen.getByText(/重新核验后再核对本次申请/)).toBeInTheDocument();
    expect(screen.getByText(/req-status/)).toBeInTheDocument();
    expect(getApplicationProof()).toBeNull();
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should keep the authoritative 404 recovery path intact", async () => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(JSON.stringify({ code: 40401, msg: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json", "X-Request-ID": "req-404" },
      });
    });

    renderStatus();

    await waitFor(() => expect(screen.getByText(/查无结果/)).toBeInTheDocument());
    expect(getApplicationDraft()?.status).toBe("none");
  });

  it("should render a successful application", async () => {
    setApplicationProof("p1", "sub-a");
    setLastApplicationId("a1", "sub-a");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      okResponse({
        applicationId: "a1",
        status: "PENDING",
        displayName: "测试 A",
        revision: "1",
      }),
    );

    renderStatus();

    await waitFor(() => expect(screen.getByText("a1")).toBeInTheDocument());
    expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument();
  });
});
