import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { RateLimitProvider } from "../auth/ratelimit";
import { Login } from "./Login";

describe("Login page", () => {
  it("should render the enterprise login entry and access links", () => {
    render(
      <MemoryRouter>
        <RateLimitProvider>
          <Login />
        </RateLimitProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: /WearBase 运营后台/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "使用企业账号登录" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "申请开通" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查询申请" })).toBeInTheDocument();
  });
});
