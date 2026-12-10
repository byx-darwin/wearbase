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

// 第 10 次复评 B1：进度页同样必须使用统一三元组分类。维护性 503 即使携带
// 40103/challenge_expired，也不得清除 proof 或跳过「待核对 + 请求 ID」；
// 只有已批准 401/40103/challenge_expired 才允许清 proof 并要求重新核验。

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

  it("should keep pending and request id when a pending self-check returns 503/40103", async () => {
    setApplicationProof("p1", "sub-a");
    setApplicationDraft({ displayName: "测试 A", status: "pending", ownerSubjectId: "sub-a" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(503, 40103, "challenge_expired"),
    );

    renderStatus();

    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByText(/req-status/)).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
    expect(getApplicationProof()).toBe("p1");
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
  });

  it("should still clear the proof on a canonical 401/40103/challenge_expired", async () => {
    setApplicationProof("p1", "sub-a");
    setLastApplicationId("a1", "sub-a");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      errorResponse(401, 40103, "challenge_expired"),
    );

    renderStatus();

    await waitFor(() =>
      expect(screen.getByText(/需重新核验企业身份/)).toBeInTheDocument(),
    );
    expect(getApplicationProof()).toBeNull();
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
