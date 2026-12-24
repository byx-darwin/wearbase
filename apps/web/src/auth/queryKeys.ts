import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "./session";

// 受保护数据的 React Query 缓存键统一按会话划分，避免退出或撤权后
// 同一浏览器下另一身份复用旧会话缓存。退出/401 时还会整体清空缓存。
export function useSessionQueryKey(parts: Array<string | number>): Array<string | number> {
  const { session } = useSession();
  return [session?.sessionId ?? "anonymous", ...parts];
}

// 管理平台关闭了 refetchOnMount。未显示的列表移除旧快照，当前页面立即重读。
// 使用发起写操作时的会话，避免迟到的响应刷新另一账号的缓存。
export function useRefreshAfterWrite() {
  const client = useQueryClient();
  const sessionKey = useSessionQueryKey([]);
  return (...resources: string[]) => {
    for (const resource of resources) {
      const queryKey = [...sessionKey, resource];
      client.removeQueries({ queryKey, type: "inactive" });
      void client.invalidateQueries({ queryKey });
    }
  };
}
