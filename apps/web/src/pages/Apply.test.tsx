import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { clearApplicationProof, setApplicationProof } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { Apply } from "./Apply";

function renderApply() {
  return render(
    <MemoryRouter>
      <RateLimitProvider>
        <Apply />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

describe("Apply page uncertain submit", () => {
  beforeEach(() => {
    clearApplicationProof();
    setApplicationProof("fixture-code-new");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearApplicationProof();
  });

  it("should submit the verified applicant's selected department", async () => {
    const departmentId = "ab".repeat(16);
    vi.spyOn(api, "listDepartments").mockResolvedValue({
      items: [{ id: departmentId, name: "研发部", revision: "1", parentId: undefined, memberCount: undefined }],
    });
    const apply = vi.spyOn(api, "apply").mockResolvedValue({ applicationId: "assigned", status: "PENDING" });
    renderApply();

    fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
    const department = await screen.findByLabelText("部门", { exact: false });
    fireEvent.change(department, { target: { value: departmentId } });
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() => expect(apply).toHaveBeenCalledWith("fixture-code-new", "新员工", departmentId));
  });

  it("blocks submission until the department directory can be read", async () => {
    vi.spyOn(api, "listDepartments")
      .mockRejectedValueOnce(new ApiError(503, 50301, "service_unavailable"))
      .mockResolvedValueOnce({ items: [] });
    const apply = vi.spyOn(api, "apply").mockResolvedValue({ applicationId: "assigned", status: "PENDING" });
    renderApply();
    const submit = screen.getByRole("button", { name: "提交申请" });
    fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  });

  it("should guide to status query and block resubmit when the outcome is unknown", async () => {
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );
    renderApply();

    fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() =>
      expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "查询申请进度" })).toBeInTheDocument();
    // 结果未明时不得静默重提。
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
  });
});
