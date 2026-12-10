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

  it("should guide to status query and block resubmit when the outcome is unknown", async () => {
    vi.spyOn(api, "apply").mockRejectedValue(
      new ApiError(0, -1, "network_error", { network: true }),
    );
    renderApply();

    fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() =>
      expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "查询申请进度" })).toBeInTheDocument();
    // 结果未明时不得静默重提。
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
  });
});
