import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { isRateLimitedNow, recordRateLimited } from "../api/ratelimitGate";
import type { Session } from "../api/types";
import {
  clearAllPendingWrites,
  getPendingWrite,
  setPendingWrite,
} from "../lib/pendingWrites";
import { setMockScenario } from "../mocks/handlers";
import { RateLimitProvider } from "./ratelimit";
import { SessionProvider, useSession } from "./session";

function Probe() {
  const { session, bootError, reverifyError, signIn, retryReverify } = useSession();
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
      <button type="button" onClick={() => void retryReverify()}>
        复核重试
      </button>
      <span data-testid="session">{session ? session.userId : "none"}</span>
      <span data-testid="bootError">{bootError ? String(bootError.code) : "none"}</span>
      <span data-testid="reverifyError">{reverifyError ? String(reverifyError.code) : "none"}</span>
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

function emitLogout() {
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "wearbase:session-event",
        newValue: JSON.stringify({ type: "logout", nonce: "late" }),
      }),
    );
  });
}

describe("SessionProvider foreground reverify", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearAllPendingWrites();
  });

  it("should discard a late session response after the session is cleared", async () => {
    let resolveGet: (session: Session) => void = () => {};
    const spy = vi.spyOn(api, "getSession").mockImplementation(
      () => new Promise<Session>((resolve) => {
        resolveGet = resolve;
      }),
    );
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    // 触发前台复核，此时受控请求挂起。
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    // 复核挂起期间另一标签退出并广播清理。
    emitLogout();
    expect(screen.getByTestId("session").textContent).toBe("none");

    // 迟到响应最后抵达：代际已前进，必须丢弃，不得重新打开后台。
    await act(async () => {
      resolveGet({
        sessionId: "sid-late",
        userId: "uA",
        permissions: ["user:read"],
        expiresAt: "2030-01-01T01:00:00Z",
      });
    });
    expect(screen.getByTestId("session").textContent).toBe("none");
    spy.mockRestore();
  });

  it("should mask content when a foreground reverify fails with a non-401 error", async () => {
    setMockScenario({ serverError: true });
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    // 前台复核失败置 reverifyError（保留已挂载内容并遮蔽），而非当作匿名驱逐。
    await waitFor(() => expect(screen.getByTestId("reverifyError").textContent).toBe("50001"));
    expect(screen.getByTestId("session").textContent).toBe("uA");
  });

  it("should not auto-fire a reverify while the rate-limit window is active", async () => {
    const spy = vi.spyOn(api, "getSession");
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    const callsAfterSignIn = spy.mock.calls.length;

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
    // 限流窗口内不得自动复核（避免消耗单 App 配额）。
    expect(spy.mock.calls.length).toBe(callsAfterSignIn);
    spy.mockRestore();
  });

  it("should keep the session and pending approval state on a mismatched 503, then recover on the same session", async () => {
    setPendingWrite("sid-x", {
      kind: "assign",
      target: "uA",
      roleId: "viewer",
      phase: "unknown",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 40102, msg: "session_expired" }), {
          status: 503,
          headers: { "Content-Type": "application/json", "X-Request-ID": "req-mismatch" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 200,
            msg: "ok",
            data: {
              sessionId: "sid-x",
              userId: "uA",
              permissions: ["user:read"],
              expiresAt: "2030-01-01T01:00:00Z",
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "X-Request-ID": "req-ok" },
          },
        ),
      );

    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByTestId("session").textContent).toBe("uA");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    // 错配 503/40102 只能按可重试协议错误处理：不广播退出，保留会话与待核对状态。
    await waitFor(() => expect(screen.getByTestId("reverifyError").textContent).toBe("40102"));
    expect(screen.getByTestId("session").textContent).toBe("uA");
    expect(getPendingWrite("sid-x", "assign", "uA")).toBeDefined();
    expect(isRateLimitedNow()).toBe(false);

    // 同一会话手动重试成功：仍保持原 sessionId 与待核对状态。
    fireEvent.click(screen.getByRole("button", { name: "复核重试" }));
    await waitFor(() => expect(screen.getByTestId("reverifyError").textContent).toBe("none"));
    expect(screen.getByTestId("session").textContent).toBe("uA");
    expect(getPendingWrite("sid-x", "assign", "uA")).toBeDefined();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
