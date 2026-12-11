import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { Permissions } from "./Permissions";

afterEach(() => vi.restoreAllMocks());

function renderDictionary() {
  return render(
    <Theme theme={neutralTheme} mode="light">
      <InternationalizationProvider locale="zh-CN">
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <RateLimitProvider>
              <SessionProvider>
                <Permissions />
              </SessionProvider>
            </RateLimitProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </InternationalizationProvider>
    </Theme>,
  );
}

it("test_should_search_permissions_from_every_server_page_and_show_read_only_details", async () => {
  const list = vi.spyOn(api, "listPermissions")
    .mockResolvedValueOnce({
      items: [{ code: "user:read", name: "查看用户" }],
      nextPageToken: "next",
    })
    .mockResolvedValueOnce({
      items: [{ code: "storage:configure", name: "配置测试对象存储" }],
      nextPageToken: "",
    });
  renderDictionary();

  const table = await screen.findByRole("table", { name: "权限清单" });
  expect(within(table).getByText("查看用户")).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索权限" }), { target: { value: "存储配置" } });
  expect(within(table).queryByText("查看用户")).not.toBeInTheDocument();
  expect(list).toHaveBeenLastCalledWith("next", 100, { manual: false });

  fireEvent.click(within(table).getByRole("button", { name: "查看 配置测试对象存储" }));
  const detail = screen.getByRole("dialog", { name: "权限详情" });
  expect(detail).toHaveTextContent("storage:configure");
  expect(detail).toHaveTextContent("存储配置");
  expect(within(detail).queryByRole("button", { name: /编辑|删除|保存/ })).not.toBeInTheDocument();
  fireEvent.click(within(detail).getByRole("button", { name: "关闭侧栏" }));
  expect(detail).not.toBeInTheDocument();
});

it("test_should_page_the_filtered_dictionary_and_reset_search", async () => {
  vi.spyOn(api, "listPermissions").mockResolvedValue({
    items: Array.from({ length: 12 }, (_, index) => ({
      code: `extension:${index}`,
      name: `自定义权限 ${index}`,
    })),
    nextPageToken: "",
  });
  renderDictionary();

  const pager = await screen.findByRole("navigation", { name: "权限清单分页" });
  expect(pager).toHaveTextContent("第 1–10 条，共 12 条");
  fireEvent.click(within(pager).getByRole("button", { name: "下一页" }));
  expect(pager).toHaveTextContent("第 11–12 条，共 12 条");
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索权限" }), { target: { value: "missing" } });
  expect(screen.getByText("没有匹配的权限")).toBeVisible();
  expect(pager).toHaveTextContent("共 0 条");
  fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
  expect(pager).toHaveTextContent("第 1–10 条，共 12 条");
});
