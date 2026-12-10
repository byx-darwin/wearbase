import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetRateLimitGate, recordRateLimited } from "../api/ratelimitGate";
import type { Page } from "../api/types";
import { useAllPages } from "./useAllPages";

type FetchPage = (token: string, size: number, manual: boolean) => Promise<Page<string>>;

function Harness({ fetchPage }: { fetchPage: FetchPage }) {
  const query = useAllPages<string>(["items"], fetchPage);
  return (
    <div>
      <div data-testid="items">
        {query.isLoading ? "loading" : (query.data ?? []).join(",")}
      </div>
      <button type="button" onClick={() => void query.refetchManual()}>
        手动重试
      </button>
    </div>
  );
}

function newQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnMount: false, refetchOnReconnect: false },
    },
  });
}

function renderHarness(fetchPage: FetchPage, queryClient = newQueryClient()) {
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <Harness fetchPage={fetchPage} />
      </QueryClientProvider>,
    ),
  };
}

describe("useAllPages", () => {
  afterEach(() => {
    resetRateLimitGate();
  });

  it("should fetch the first page and stop on a repeated cursor", async () => {
    const fetchPage = vi.fn(async (token: string) => {
      if (token === "") {
        return { items: ["a"], nextPageToken: "1" };
      }
      // 服务端异常返回相同游标：必须停止，避免无限循环。
      return { items: ["b"], nextPageToken: "1" };
    });

    renderHarness(fetchPage);
    await waitFor(() => expect(screen.getByTestId("items").textContent).toBe("a,b"));
    expect(fetchPage.mock.calls.map((call) => call[0])).toEqual(["", "1"]);
  });

  it("should not auto-refetch on remount after the first load", async () => {
    const fetchPage = vi.fn(async () => ({ items: ["a"], nextPageToken: "" }));
    const first = renderHarness(fetchPage);
    await waitFor(() => expect(screen.getByTestId("items").textContent).toBe("a"));
    expect(fetchPage).toHaveBeenCalledTimes(1);

    // 卸载后以同一 queryClient 重新挂载：refetchOnMount=false 不应再次自动发包。
    first.unmount();
    const second = renderHarness(fetchPage, first.queryClient);
    await waitFor(() => expect(screen.getByTestId("items").textContent).toBe("a"));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it("should not auto-refetch a failed query on remount (retryOnMount=false)", async () => {
    const fetchPage = vi.fn(async () => {
      throw new Error("boom");
    });
    const first = renderHarness(fetchPage);
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));

    first.unmount();
    const second = renderHarness(fetchPage, first.queryClient);
    // 失败查询重挂不自动补发（retryOnMount=false）。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it("should stop pagination when the shared rate-limit gate becomes active", async () => {
    const fetchPage = vi.fn(async (token: string) => {
      if (token === "") {
        // 首读返回后，并行接口触发共享 429。
        recordRateLimited(5);
        return { items: ["a"], nextPageToken: "1" };
      }
      return { items: ["b"], nextPageToken: "" };
    });

    renderHarness(fetchPage);
    // 分页续读被门控拦截：第二页不再发包。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("should mark only the manual retry as manual (no shared async scope)", async () => {
    recordRateLimited(5);
    const manualFlags: boolean[] = [];
    const fetchPage = vi.fn(async (_token: string, _size: number, manual: boolean) => {
      manualFlags.push(manual);
      return { items: ["a"], nextPageToken: "" };
    });

    renderHarness(fetchPage);
    // 首挂为自动：被门控拦截，不发包。
    await waitFor(() => expect(fetchPage).not.toHaveBeenCalled());

    screen.getByRole("button", { name: "手动重试" }).click();
    // 手动重试绕过门控，且仅本次标记 manual。
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    expect(manualFlags).toEqual([true]);
  });
});
