import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import {
  clearApplicationDraft,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import { clearApplicationProof, setApplicationProof } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { Apply } from "./Apply";

function renderFlow(initialEntries: string[] = ["/access/apply"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <RateLimitProvider>
        <Routes>
          <Route path="/access/apply" element={<Apply />} />
          <Route path="/access/status" element={<ApplicationStatus />} />
        </Routes>
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

async function submitUncertain() {
  fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "提交申请" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "查询申请进度" })).toBeInTheDocument(),
  );
}

describe("Apply uncertain submission across pages", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    vi.restoreAllMocks();
  });

  it("should self-check by proof on the status page and mark accepted (block resubmit)", async () => {
    setApplicationProof("fixture-code-new", "sub-new");
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );
    const getSpy = vi.spyOn(api, "getApplication").mockResolvedValue({
      applicationId: "a1",
      status: "PENDING",
      displayName: "新员工",
      roleId: undefined,
      departmentId: undefined,
      revision: "1",
    });

    renderFlow();
    await submitUncertain();
    expect(getApplicationDraft()).toMatchObject({ displayName: "新员工", status: "pending" });

    fireEvent.click(screen.getByRole("button", { name: "查询申请进度" }));
    // 按本人核对：仅凭 proof 查询，不依赖旧编号。
    await waitFor(() => expect(getSpy).toHaveBeenCalledWith({ applicationProof: "fixture-code-new" }, { manual: false }));
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());
    // 已受理：标记为 accepted（禁止重复提交），而非清空草稿。
    expect(getApplicationDraft()).toMatchObject({ displayName: "新员工", status: "accepted" });
  });

  it("should keep the pending state when the self-check read fails", async () => {
    setApplicationProof("fixture-code-new", "sub-new");
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );
    vi.spyOn(api, "getApplication").mockRejectedValue(
      new ApiError(500, 50001, "internal_error"),
    );

    renderFlow();
    await submitUncertain();
    fireEvent.click(screen.getByRole("button", { name: "查询申请进度" }));

    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    // 读失败不等于未受理：待核对标记保持。
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should treat a not-found result as not accepted and offer a return to apply", async () => {
    setApplicationProof("fixture-code-new", "sub-new");
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );
    vi.spyOn(api, "getApplication").mockRejectedValue(
      new ApiError(404, 40401, "not_found"),
    );

    renderFlow();
    await submitUncertain();
    fireEvent.click(screen.getByRole("button", { name: "查询申请进度" }));

    await waitFor(() => expect(screen.getByText(/未查到本次申请/)).toBeInTheDocument());
    expect(screen.getByRole("link", { name: "返回申请" })).toBeInTheDocument();
    // 查不到 = 未受理：状态解除，可返回重新提交。
    expect(getApplicationDraft()?.status).toBe("none");
  });

  it("should restore the draft and block resubmit when returning to the apply page", async () => {
    setApplicationProof("fixture-code-new", "sub-new");
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );

    const first = renderFlow();
    await submitUncertain();
    expect(getApplicationDraft()).toMatchObject({ displayName: "新员工", status: "pending" });
    first.unmount();

    // 重新进入申请页：草稿与待核对状态恢复，提交仍被阻止，须先核对。
    renderFlow();
    expect(screen.getByLabelText(/姓名/)).toHaveValue("新员工");
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "查询申请进度" })).toBeInTheDocument();
  });

  it("should block resubmit and show accepted when the draft was already accepted", async () => {
    setApplicationProof("fixture-code-new", "sub-new");
    // 预置已受理草稿（如核对成功后返回申请页）。
    setApplicationDraft({ displayName: "新员工", status: "accepted", ownerSubjectId: "sub-new" });
    renderFlow(["/access/apply"]);
    await waitFor(() => expect(screen.getByText(/已有受理记录/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "前往查询进度" })).toBeInTheDocument();
  });
});
