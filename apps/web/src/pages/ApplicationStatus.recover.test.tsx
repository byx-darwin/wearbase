import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import {
  clearApplicationDraft,
  clearApplicationDraftIfDifferentSubject,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import { clearApplicationProof, setApplicationProof } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";

const DRAFT_KEY = "wearbase.applicationDraft";

function renderStatus() {
  return render(
    <MemoryRouter initialEntries={["/access/status"]}>
      <RateLimitProvider>
        <ApplicationStatus />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

describe("application status recovery after a full-page enterprise redirect", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
    vi.restoreAllMocks();
  });

  it("should self-check by the new proof after a full-page rebuild, not the old id", async () => {
    // 模拟整页跳转后：sessionStorage 仅保留非凭据待核对上下文，模块内存（proof/草稿）已重建。
    sessionStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" }),
    );
    setApplicationProof("proof-after-redirect", "sub-new");
    const getSpy = vi.spyOn(api, "getApplication").mockResolvedValue({
      applicationId: "a1",
      status: "PENDING",
      displayName: "新员工",
      roleId: undefined,
      departmentId: undefined,
      revision: "1",
    });

    renderStatus();
    await waitFor(() =>
      expect(getSpy).toHaveBeenCalledWith(
        { applicationProof: "proof-after-redirect" },
        { manual: false },
      ),
    );
    await waitFor(() => expect(screen.getByText(/申请正在审批中/)).toBeInTheDocument());
    // 查到已受理：草稿转为 accepted，返回申请页仍禁止重复提交。
    expect(getApplicationDraft()?.status).toBe("accepted");
  });

  it("should keep the pending state when the recovered self-check read fails", async () => {
    sessionStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" }),
    );
    setApplicationProof("proof-after-redirect", "sub-new");
    vi.spyOn(api, "getApplication").mockRejectedValue(
      new ApiError(500, 50001, "internal_error"),
    );

    renderStatus();
    await waitFor(() => expect(screen.getByText(/提交结果待核对/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重新核对" })).toBeInTheDocument();
    // 读失败不等于未受理：待核对标记保持。
    expect(getApplicationDraft()?.status).toBe("pending");
  });
});

describe("application draft isolation across verification subjects", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
  });

  it("should clear the draft when re-verifying as a different subject", () => {
    setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
    clearApplicationDraftIfDifferentSubject("sub-admin");
    expect(getApplicationDraft()).toBeNull();
  });

  it("should keep the draft when re-verifying as the same subject", () => {
    setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
    clearApplicationDraftIfDifferentSubject("sub-new");
    expect(getApplicationDraft()?.status).toBe("pending");
  });
});
