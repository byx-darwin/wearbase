import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiError } from "../api/errors";
import { recordRateLimited } from "../api/ratelimitGate";
import { RateLimitProvider } from "../auth/ratelimit";
import { RateLimitNotice } from "./RateLimitNotice";

it("should enable retry when the affected interface window ends", () => {
  vi.useFakeTimers();
  try {
    const rateLimitPath = "/IamService/ListUsers";
    recordRateLimited(2, rateLimitPath);
    const error = new ApiError(429, 42901, "rate_limited", {
      data: { scope: "ENDPOINT", retryAfterSeconds: 2 }, rateLimitPath,
    });
    const { unmount } = render(
      <RateLimitProvider><RateLimitNotice error={error} onRetry={() => {}} /></RateLimitProvider>,
    );
    const retry = screen.getByRole("button", { name: "重试" });
    expect(retry).toBeDisabled();
    expect(screen.getByText("2 秒后可重试")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("1 秒后可重试")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("可以重试了")).toBeInTheDocument();
    expect(retry).toBeEnabled();
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("should show the combined wait on the affected request", () => {
  vi.useFakeTimers();
  try {
    const error = new ApiError(429, 42901, "rate_limited", {
      data: { scope: "BOTH", retryAfterSeconds: 3 },
    });
    const { unmount } = render(
      <RateLimitProvider><RateLimitNotice error={error} onRetry={() => {}} /></RateLimitProvider>,
    );
    expect(screen.getByText("个人与接口请求额度均已用完，请稍后重试。")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "重试" });
    expect(retry).toBeDisabled();
    expect(screen.getByText("3 秒后可重试")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("2 秒后可重试")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("1 秒后可重试")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(retry).toBeEnabled();
    unmount();
  } finally {
    vi.useRealTimers();
  }
});
