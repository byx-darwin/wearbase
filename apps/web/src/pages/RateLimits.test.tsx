import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { RateLimitRuleItem } from "../api/types";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { RateLimits } from "./RateLimits";

const inherited: RateLimitRuleItem = {
  endpoint: "IamService/ListUsers", maxRequests: 100, windowSeconds: 60, revision: "0", inherited: true,
};
const custom: RateLimitRuleItem = { ...inherited, maxRequests: 2, revision: "1", inherited: false };

function openRateLimits() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RateLimitProvider>
          <SessionProvider><RateLimits /></SessionProvider>
        </RateLimitProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("interface rate-limit configuration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("should save a scoped quota and restore the new revision to its default", async () => {
    vi.spyOn(api, "listRateLimitRules").mockResolvedValue({ items: [inherited] });
    const save = vi.spyOn(api, "setRateLimitRule")
      .mockResolvedValueOnce(custom)
      .mockResolvedValueOnce({ ...inherited, revision: "2" });
    openRateLimits();
    const limit = await screen.findByRole("spinbutton", { name: "窗口内最大请求数" });
    fireEvent.change(limit, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "保存额度" }));
    expect(save).toHaveBeenNthCalledWith(1, {
      endpoint: inherited.endpoint, expectedRevision: "0", maxRequests: 2, windowSeconds: 60, resetToDefault: false,
    });
    await screen.findByText("接口额度已保存。");
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await screen.findByText("已恢复部署默认额度。");
    expect(limit).toHaveValue(100);
    expect(save).toHaveBeenNthCalledWith(2, {
      endpoint: inherited.endpoint, expectedRevision: "1", maxRequests: 0, windowSeconds: 0, resetToDefault: true,
    });
  });

  it("should require a current read after a revision conflict", async () => {
    vi.spyOn(api, "listRateLimitRules").mockResolvedValueOnce({ items: [inherited] })
      .mockResolvedValueOnce({ items: [custom] });
    vi.spyOn(api, "setRateLimitRule").mockRejectedValue(new ApiError(409, 40902, "revision_conflict"));
    openRateLimits();
    const limit = await screen.findByRole("spinbutton", { name: "窗口内最大请求数" });
    fireEvent.change(limit, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "保存额度" }));
    fireEvent.click(await screen.findByRole("button", { name: "重新读取额度" }));
    await screen.findByText("已读取当前额度。");
    expect(limit).toHaveValue(2);
  });
});
