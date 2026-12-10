import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi, afterEach } from "vitest";
import { recordRateLimited } from "../api/ratelimitGate";
import { RateLimitProvider, useRateLimit } from "./ratelimit";
import { RateLimitNotice } from "../components/RateLimitNotice";

function Probe() {
  const { blocked, remaining } = useRateLimit();
  return (
    <div>
      <span data-testid="blocked">{String(blocked)}</span>
      <span data-testid="remaining">{remaining}</span>
    </div>
  );
}

function emit(retryAfterSeconds?: number) {
  act(() => {
    // 生产路径先记录请求门控（截止时间唯一来源），再广播事件；Provider 从门控读取同一截止时间。
    recordRateLimited(retryAfterSeconds);
    window.dispatchEvent(
      new CustomEvent("wearbase:ratelimited", { detail: { retryAfterSeconds } }),
    );
  });
}

describe("RateLimitProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should read the gate's deadline on mount (remount within window stays blocked)", () => {
    vi.useFakeTimers();
    recordRateLimited(60);
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );
    // Provider 重挂时从请求门控读取同一截止时间，而不是从空状态开始。
    expect(screen.getByTestId("blocked").textContent).toBe("true");
    expect(screen.getByTestId("remaining").textContent).toBe("60");
  });

  it("should block during a known wait window, then release for manual retry", () => {
    vi.useFakeTimers();
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );
    expect(screen.getByTestId("blocked").textContent).toBe("false");

    emit(2);
    expect(screen.getByTestId("blocked").textContent).toBe("true");
    expect(screen.getByTestId("remaining").textContent).toBe("2");

    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTestId("remaining").textContent).toBe("1");

    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTestId("blocked").textContent).toBe("false");
  });

  it("should not freeze entry points when no wait value is provided", () => {
    vi.useFakeTimers();
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );

    emit(undefined);
    expect(screen.getByTestId("blocked").textContent).toBe("false");

    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTestId("blocked").textContent).toBe("false");
  });

  it("should reset the deadline when the same wait value arrives again", () => {
    vi.useFakeTimers();
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );

    emit(5);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByTestId("remaining").textContent).toBe("2");

    // 连续收到相同等待值：截止时间重置回 5 秒。
    emit(5);
    expect(screen.getByTestId("remaining").textContent).toBe("5");
    expect(screen.getByTestId("blocked").textContent).toBe("true");
  });

  it("should not shorten an active window when a no-wait 429 arrives later", () => {
    vi.useFakeTimers();
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );

    emit(5);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByTestId("remaining").textContent).toBe("2");

    // 无等待值的并发 429：不得覆盖已生效的明确截止时间。
    emit(undefined);
    expect(screen.getByTestId("remaining").textContent).toBe("2");
    expect(screen.getByTestId("blocked").textContent).toBe("true");
  });

  it("should not shorten an active window when a smaller wait arrives later", () => {
    vi.useFakeTimers();
    render(
      <RateLimitProvider>
        <Probe />
      </RateLimitProvider>,
    );

    emit(10);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByTestId("remaining").textContent).toBe("7");

    // 更短的等待值：同一窗口内不得缩短截止时间。
    emit(2);
    expect(screen.getByTestId("remaining").textContent).toBe("7");
    expect(screen.getByTestId("blocked").textContent).toBe("true");
  });
});

describe("RateLimitNotice manual retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should not auto-resend during the window and only send on manual click", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    render(
      <RateLimitProvider>
        <RateLimitNotice onRetry={onRetry} />
      </RateLimitProvider>,
    );

    emit(2);
    const button = screen.getByRole("button", { name: "重试" });
    expect(button).toBeDisabled();
    expect(onRetry).not.toHaveBeenCalled();

    // 窗口结束前不自动发包。
    act(() => vi.advanceTimersByTime(2000));
    expect(button).not.toBeDisabled();
    expect(onRetry).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
