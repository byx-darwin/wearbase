import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearApplicationDraft,
  getApplicationDraft,
} from "../auth/applicationDraft";
import {
  clearApplicationProof,
  getApplicationProof,
  setApplicationProof,
} from "../auth/proof";
import { api } from "../api";
import { RateLimitProvider } from "../auth/ratelimit";
import { Apply } from "./Apply";

function errorResponse(
  status: number,
  code: number,
  msg: string,
  data?: unknown,
  requestId = "req-write",
) {
  const body = data === undefined ? { code, msg } : { code, msg, data };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function renderApply() {
  return render(
    <MemoryRouter>
      <RateLimitProvider>
        <Apply />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

async function submitAs(name: string) {
  fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: name } });
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "提交申请" }));
}

describe("Apply write error classification (B1)", () => {
  beforeEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    setApplicationProof("fixture-code-new", "sub-new");
    vi.spyOn(api, "listDepartments").mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearApplicationDraft();
    clearApplicationProof();
  });

  it("should retire the spent proof and explain an existing account", async () => {
    const submit = vi.spyOn(globalThis, "fetch").mockResolvedValue(errorResponse(409, 40902, "revision_conflict"));
    renderApply();
    await submitAs("已开通员工");
    expect(await screen.findByText(/已有账号/)).toBeInTheDocument();
    expect(getApplicationProof()).toBeNull();
    expect(screen.queryByRole("button", { name: "提交申请" })).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("should keep the proof and enter read-only pending when 503 carries 40001/invalid_field", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(errorResponse(503, 40001, "invalid_field"));

    renderApply();
    await submitAs("新员工");

    await waitFor(() => expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument());
    // 写入只发一次，不得因错配字段错误而重新启用提交。
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/AccessService/Apply");
    // 请求 ID 必须保留，供按 ID 排查。
    expect(screen.getByText(/req-write/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "查询申请进度" })).toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
    expect(getApplicationProof()).toBe("fixture-code-new");
  });

  it.each([
    [503, 40103, "challenge_expired"],
    [503, 40101, "unauthenticated"],
    [401, 40101, "session_expired"],
  ])("should keep the proof and pending state on %i/%i/%s", async (status, code, msg) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(errorResponse(status, code, msg));

    renderApply();
    await submitAs("新员工");

    await waitFor(() => expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/req-write/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    expect(screen.queryByText(/核验已过期/)).not.toBeInTheDocument();
    expect(getApplicationDraft()?.status).toBe("pending");
    expect(getApplicationProof()).toBe("fixture-code-new");
  });

  it("should still surface a canonical 400/40001/invalid_field as a field error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse(400, 40001, "invalid_field", [
        { field: "displayName", reason: "姓名过长，请精简后重试。" },
      ]),
    );

    renderApply();
    await submitAs("新员工");

    await waitFor(() =>
      expect(screen.getByText("姓名过长，请精简后重试。")).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled();
    expect(getApplicationDraft()).toBeNull();
    expect(getApplicationProof()).toBe("fixture-code-new");
  });

  it.each([
    [40101, "unauthenticated"],
    [40103, "challenge_expired"],
  ])("should clear the proof on a canonical 401/%i/%s", async (code, msg) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse(401, code, msg),
    );

    renderApply();
    await submitAs("新员工");

    await waitFor(() => expect(screen.getByText(/核验已过期/)).toBeInTheDocument());
    expect(getApplicationProof()).toBeNull();
    expect(screen.getByRole("button", { name: "核验企业身份" })).toBeInTheDocument();
    expect(screen.getByText(/req-write/)).toBeInTheDocument();
    expect(getApplicationDraft()).toMatchObject({ status: "none", displayName: "新员工" });
  });
});
