import { useCallback, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "../api/errors";
import { isRateLimitedNow } from "../api/ratelimitGate";
import type { Page } from "../api/types";

// 顺次消费游标分页，把 data.items 累积为完整列表，直到 nextPageToken 为空。
// 用于 v0.1 的小规模列表与下拉选项，保证跨页记录完整可达，不把首页误作全集。
//
// `fetchPage` 的第三参 `manual` 由本钩子按「当前这次运行是否为手动重试」逐次传入，
// 使限流门控只拦截自动请求（首挂、模块切换、分页续读），手动重试仍可绕过。
export function useAllPages<T>(
  queryKey: unknown[],
  fetchPage: (pageToken: string, pageSize: number, manual: boolean) => Promise<Page<T>>,
  options: { enabled?: boolean; pageSize?: number } = {},
) {
  const { enabled = true, pageSize = 100 } = options;
  // 仅在本次 refetch 运行期间为 true，且 refetchManual 在 await 后即复位，
  // 不会像全局异步作用域那样泄漏到并行的自动请求。
  const manualRef = useRef(false);

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<T[]> => {
      const items: T[] = [];
      const seen = new Set<string>();
      let token = "";
      while (true) {
        if (signal.aborted) {
          throw new DOMException("已取消分页读取", "AbortError");
        }
        // 自动分页在共享限流窗口内不再续发下一页；手动重试可绕过。
        if (!manualRef.current && isRateLimitedNow()) {
          throw new ApiError(429, 42901, "rate_limited");
        }
        // 重复游标防护：服务端异常返回相同游标时立即停止，避免无限循环与配额消耗。
        if (seen.has(token)) {
          break;
        }
        seen.add(token);
        const page = await fetchPage(token, pageSize, manualRef.current);
        items.push(...page.items);
        token = page.nextPageToken;
        if (!token) {
          break;
        }
      }
      return items;
    },
    enabled,
    retry: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    // 失败（如 429）查询重挂时不按默认 retryOnMount 自动补发，避免限流窗口内继续发包。
    retryOnMount: false,
  });

  // 手动重试：仅本次 refetch 标记为 manual，await 后立即复位。
  const refetchManual = useCallback(async () => {
    manualRef.current = true;
    try {
      return await query.refetch();
    } finally {
      manualRef.current = false;
    }
  }, [query]);

  return { ...query, refetchManual };
}
