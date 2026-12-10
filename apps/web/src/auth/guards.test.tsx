import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import type { Session } from "../api/types";
import { recordRateLimited, resetRateLimitGate } from "../api/ratelimitGate";
import { RequireAuth } from "./guards";
import { RateLimitProvider } from "./ratelimit";
import { SessionProvider, useSession } from "./session";

function sessionOf(sessionId: string): Session {
  return {
    sessionId,
    userId: "uA",
    permissions: ["user:read"],
    expiresAt: "2030-01-01T01:00:00Z",
  };
}

function Harness() {
  const { signIn } = useSession();
  return (
    <div>
      <button type="button" onClick={() => signIn(sessionOf("sid-a"))}>
        登录A
      </button>
      <RequireAuth>
        <div>受保护内容</div>
      </RequireAuth>
    </div>
  );
}

function renderGuard() {
  const queryClient = new QueryClient();
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/"]}>
          <RateLimitProvider>
            <SessionProvider>
              <Harness />
            </SessionProvider>
          </RateLimitProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("RequireAuth foreground reverify masking", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRateLimitGate();
  });

  it("should mask (keep mounted, block interaction) while a foreground reverify is in-flight", async () => {
    let resolveGet: (session: Session) => void = () => {};
    const spy = vi.spyOn(api, "getSession").mockImplementation(
      () =>
        new Promise<Session>((resolve) => {
          resolveGet = resolve;
        }),
    );
    renderGuard();
    fireEvent.click(screen.getByRole("button", { name: "登录A" }));
    expect(screen.getByText("受保护内容")).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    // 复核挂起期间旧内容仍挂载（保留页面局部状态），但被遮罩遮蔽并禁止交互。
    await waitFor(() => expect(screen.getByText("正在校验登录状态")).toBeInTheDocument());
    expect(screen.getByText("受保护内容")).toBeInTheDocument();
    expect(document.querySelector(".guard-region__content")?.getAttribute("aria-hidden")).toBe(
      "true",
    );

    await act(async () => {
      resolveGet(sessionOf("sid-a"));
    });
    await waitFor(() => expect(screen.getByText("受保护内容")).toBeInTheDocument());
    expect(screen.queryByText("正在校验登录状态")).not.toBeInTheDocument();
    spy.mockRestore();
  });

  it("should mask and not dispatch when returning to foreground during a rate-limit window", async () => {
    const spy = vi.spyOn(api, "getSession");
    renderGuard();
    fireEvent.click(screen.getByRole("button", { name: "登录A" }));
    expect(screen.getByText("受保护内容")).toBeInTheDocument();
    const callsBefore = spy.mock.calls.length;

    act(() => {
      // 生产路径先记录请求门控再广播事件；Provider/门控读取同一截止时间。
      recordRateLimited(5);
      window.dispatchEvent(
        new CustomEvent("wearbase:ratelimited", { detail: { retryAfterSeconds: 5 } }),
      );
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    // 限流窗口内不自动复核，且旧内容被遮蔽（保持挂载、禁止交互）。
    expect(spy.mock.calls.length).toBe(callsBefore);
    await waitFor(() => expect(screen.getByText(/后台请求过多/)).toBeInTheDocument());
    expect(screen.getByText("受保护内容")).toBeInTheDocument();
    expect(document.querySelector(".guard-region__content")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });
});

describe("RequireAuth account switch cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRateLimitGate();
  });

  it("should clear stale queries when a reverify switches the session id", async () => {
    let resolveGet: (session: Session) => void = () => {};
    const spy = vi.spyOn(api, "getSession").mockImplementation(
      () =>
        new Promise<Session>((resolve) => {
          resolveGet = resolve;
        }),
    );
    const { queryClient } = renderGuard();
    fireEvent.click(screen.getByRole("button", { name: "登录A" }));
    queryClient.setQueryData(["sid-a", "users"], [{ userId: "uA" }]);
    expect(queryClient.getQueryCache().getAll().length).toBeGreaterThan(0);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      resolveGet(sessionOf("sid-b"));
    });
    await waitFor(() => expect(screen.getByText("受保护内容")).toBeInTheDocument());
    // 换账号后旧会话缓存被清空。
    expect(queryClient.getQueryCache().getAll().length).toBe(0);
    spy.mockRestore();
  });
});
