import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, afterEach } from "vitest";
import { setMockScenario } from "../mocks/handlers";
import { RateLimitProvider } from "./ratelimit";
import { SessionProvider, useSession } from "./session";

function Probe() {
  const { session, logoutPhase, logoutError, logoutNotice, signIn, signOut } = useSession();
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          signIn({
            sessionId: "sid-x",
            userId: "uA",
            permissions: ["user:read"],
            expiresAt: "2030-01-01T01:00:00Z",
          })
        }
      >
        登录
      </button>
      <button type="button" onClick={() => void signOut()}>
        退出
      </button>
      <span data-testid="session">{session ? session.userId : "none"}</span>
      <span data-testid="phase">{logoutPhase}</span>
      <span data-testid="error">{logoutError ? String(logoutError.code) : "none"}</span>
      <span data-testid="notice">{logoutNotice ?? "none"}</span>
    </div>
  );
}

function renderProvider() {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <Probe />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

function emitTabEvent(type: "logout" | "mask") {
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "wearbase:session-event",
        newValue: JSON.stringify({ type, nonce: "1" }),
      }),
    );
  });
}

describe("SessionProvider logout masking and cross-tab sync", () => {
  afterEach(() => {
    setMockScenario({ serverError: false, networkError: false, rateLimited: false });
  });

  it("should keep the session masked when logout outcome is unknown (5xx)", async () => {
    setMockScenario({ serverError: true });
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    fireEvent.click(screen.getByRole("button", { name: "退出" }));
    await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("failed"));
    // 结果未知时保留会话状态但由 LogoutMask 遮蔽，不宣称退出成功。
    expect(screen.getByTestId("session").textContent).toBe("uA");
    expect(screen.getByTestId("error").textContent).toBe("50001");
  });

  it("should clear the session and set the notice after a successful logout", async () => {
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    // Mock 无会话 Cookie 时 Logout 返回 401，按「会话已失效」视为退出成功。
    fireEvent.click(screen.getByRole("button", { name: "退出" }));
    await waitFor(() => expect(screen.getByTestId("session").textContent).toBe("none"));
    expect(screen.getByTestId("phase").textContent).toBe("idle");
    expect(screen.getByTestId("notice").textContent).toBe("已退出登录");
  });

  it("should clear the session when another tab broadcasts a logout", async () => {
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    emitTabEvent("logout");
    await waitFor(() => expect(screen.getByTestId("session").textContent).toBe("none"));
    expect(screen.getByTestId("phase").textContent).toBe("idle");
  });

  it("should mask this tab when another tab's logout outcome is unknown", async () => {
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    emitTabEvent("mask");
    await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("failed"));
  });
});
