import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../api";
import {
  clearApplicationDraft,
  getApplicationDraft,
  setApplicationDraft,
} from "../auth/applicationDraft";
import { AuthFlowProvider } from "../auth/flow";
import { clearApplicationProof, getApplicationProofSubject } from "../auth/proof";
import { EnterpriseCallback } from "./EnterpriseCallback";

// 第 6 次复评第 1 项「生产组件 + 真实请求客户端」回归：企业回跳用稳定的非凭据主体标识
// （subjectId）隔离草稿，姓名只用于展示。走真实 MSW 后端，覆盖同名不同主体、同主体改名
// （subjectId 一致）、无归属旧草稿；已受理不可重提由 Apply.crosspage 组件回归覆盖。

async function renderCallback(code: string) {
  const start = await api.startLogin("APPLY");
  return render(
    <MemoryRouter
      initialEntries={[
        `/login/callback?state=${encodeURIComponent(start.state)}&code=${encodeURIComponent(code)}`,
      ]}
    >
      <AuthFlowProvider>
        <Routes>
          <Route path="/login/callback" element={<EnterpriseCallback />} />
          <Route path="/access/apply" element={<div>apply-page</div>} />
          <Route path="/access/status" element={<div>status-page</div>} />
        </Routes>
      </AuthFlowProvider>
    </MemoryRouter>,
  );
}

describe("enterprise callback cross-subject draft isolation (real client)", () => {
  afterEach(() => {
    clearApplicationDraft();
    clearApplicationProof();
  });

  it("should clear the draft when completing as a different subject with the same name", async () => {
    // 同名不同主体：displayName 相同但 subjectId 不同，旧草稿必须清空。
    setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
    await renderCallback("fixture-code-new-b");

    await waitFor(() => expect(screen.getByText("apply-page")).toBeInTheDocument());
    expect(getApplicationProofSubject()).toBe("sub-new-b");
    expect(getApplicationDraft()).toBeNull();
  });

  it("should keep the draft when completing as the same subject (even after a rename)", async () => {
    // 同主体：subjectId 一致，displayName 仅用于展示，草稿不被当作他人草稿清空；
    // 回跳安全核对在 Mock 无记录（权威 404）时确认可重新提交（pending → none）。
    setApplicationDraft({ displayName: "旧名", status: "pending", ownerSubjectId: "sub-new" });
    await renderCallback("fixture-code-new");

    await waitFor(() => expect(screen.getByText("apply-page")).toBeInTheDocument());
    expect(getApplicationProofSubject()).toBe("sub-new");
    expect(getApplicationDraft()).toMatchObject({
      displayName: "旧名",
      status: "none",
      ownerSubjectId: "sub-new",
    });
  });

  it("should clear an orphaned draft that has no subject binding", async () => {
    // 无归属旧草稿：旧草稿没有主体绑定，无法确认归属，必须清空。
    setApplicationDraft({ displayName: "新员工", status: "pending" });
    await renderCallback("fixture-code-new");

    await waitFor(() => expect(screen.getByText("apply-page")).toBeInTheDocument());
    expect(getApplicationDraft()).toBeNull();
  });
});
