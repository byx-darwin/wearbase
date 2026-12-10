import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { RateLimitProvider } from "../auth/ratelimit";
import { TotpSetup } from "./TotpSetup";

const authFlow = vi.hoisted(() => ({
  challenge: "c1",
  setChallenge: vi.fn(),
  clearChallenge: vi.fn(),
}));

vi.mock("../auth/flow", () => ({ useAuthFlow: () => authFlow }));

vi.mock("../auth/session", () => ({
  useSession: () => ({
    session: null,
    status: "ready",
    bootError: null,
    logoutPhase: "idle",
    logoutError: null,
    logoutNotice: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
    refresh: vi.fn(),
    clear: vi.fn(),
  }),
}));

function renderSetup() {
  return render(
    <MemoryRouter initialEntries={["/security/totp/setup"]}>
      <RateLimitProvider>
        <TotpSetup />
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

describe("TotpSetup binding recovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    authFlow.clearChallenge.mockClear();
  });

  it("should offer a manual retry when binding fetch fails with 503", async () => {
    vi.spyOn(api, "beginTotpBinding").mockRejectedValue(
      new ApiError(503, 50301, "service_unavailable"),
    );
    renderSetup();

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "重试获取绑定信息" })).toBeInTheDocument(),
    );
    // 未取得绑定信息时不得提交验证码。
    expect(screen.getByRole("button", { name: "验证并绑定" })).toBeDisabled();
  });

  it("should clear the challenge and restart login when the challenge expires (40103)", async () => {
    vi.spyOn(api, "beginTotpBinding").mockRejectedValue(
      new ApiError(401, 40103, "challenge_expired"),
    );
    renderSetup();

    await waitFor(() => expect(authFlow.clearChallenge).toHaveBeenCalled());
  });
});
