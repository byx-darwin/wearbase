import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { StepUpPolicies } from "./StepUpPolicies";

it("keeps the legacy policy page read-only", () => {
  render(<StepUpPolicies />);
  expect(screen.getByText(/仅在登录时输入/)).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});
