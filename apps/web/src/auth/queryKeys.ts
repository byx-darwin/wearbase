import { useSession } from "./session";

// 受保护数据的 React Query 缓存键统一按会话划分，避免退出或撤权后
// 同一浏览器下另一身份复用旧会话缓存。退出/401 时还会整体清空缓存。
export function useSessionQueryKey(parts: Array<string | number>): Array<string | number> {
  const { session } = useSession();
  return [session?.sessionId ?? "anonymous", ...parts];
}
