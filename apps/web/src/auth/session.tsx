import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { Session } from "../api/types";
import { clearAllPendingWrites } from "../lib/pendingWrites";
import { useRateLimit } from "./ratelimit";
import { broadcastTabEvent, subscribeTabEvents } from "./tabs";

type Status = "loading" | "ready";
type LogoutPhase = "idle" | "pending" | "failed";

interface SessionContextValue {
  session: Session | null;
  status: Status;
  // 前台复核进行中（回到前台/bfcache 恢复时的会话复核）：复核完成前由守卫遮蔽旧页面。
  reverifying: boolean;
  // 首次会话恢复时的非认证失败（429/500/503/网络），与「未登录」区分：
  // 此时不得把用户误送登录页，而是展示可重试/安全返回的异常页。
  bootError: ApiError | null;
  // 前台复核失败（非 401，如 429/503/500/网络）：复核前已挂载的旧内容必须保持遮蔽、
  // 禁止交互并保留局部状态，只提供手动重试，而不是卸载内容或误送登录页。
  reverifyError: ApiError | null;
  logoutPhase: LogoutPhase;
  logoutError: ApiError | null;
  logoutNotice: string | null;
  signIn: (session: Session) => void;
  signOut: () => Promise<void>;
  refresh: (options?: { manual?: boolean }) => Promise<Session | null>;
  /** 前台复核失败后的手动重试（绕过限流门控，逐请求标记手动）。 */
  retryReverify: () => Promise<void>;
  clear: () => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function toApiError(error: unknown): ApiError {
  return error instanceof ApiError
    ? error
    : new ApiError(0, -1, "network_error", { network: true });
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [reverifying, setReverifying] = useState(false);
  const [bootError, setBootError] = useState<ApiError | null>(null);
  const [reverifyError, setReverifyError] = useState<ApiError | null>(null);
  const [logoutPhase, setLogoutPhase] = useState<LogoutPhase>("idle");
  const [logoutError, setLogoutError] = useState<ApiError | null>(null);
  const [logoutNotice, setLogoutNotice] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const sessionRef = useRef<Session | null>(null);
  // 会话代际：每次清空、登录、换会话或收到跨标签事件时自增，使清空前发出的
  // 迟到响应失效，避免退出/清理后被旧响应重新打开后台守卫。
  const generationRef = useRef(0);
  // 前台复核进行中标记：合并触发器并去重，避免 focus/visibility/pageshow 连发。
  const reverifyInFlightRef = useRef(false);
  const { blocked } = useRateLimit();
  const blockedRef = useRef(blocked);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    blockedRef.current = blocked;
  }, [blocked]);

  const bumpGeneration = useCallback(() => {
    generationRef.current += 1;
  }, []);

  // 应用一个已验证/已登录的会话。切换账号（sessionId 变化）时清理旧会话缓存，
  // 避免旧查询结果残留；受保护子树由 App 以 sessionId 为 key 重挂，重置页面局部状态。
  const applySession = useCallback(
    (next: Session) => {
      const prev = sessionRef.current;
      if (prev && prev.sessionId !== next.sessionId) {
        queryClient.clear();
        clearAllPendingWrites();
      }
      setSession(next);
      setBootError(null);
      setReverifying(false);
      setReverifyError(null);
      setStatus("ready");
    },
    [queryClient],
  );

  const signIn = useCallback(
    (next: Session) => {
      generationRef.current += 1;
      applySession(next);
      setLogoutPhase("idle");
      setLogoutError(null);
      setLogoutNotice(null);
    },
    [applySession],
  );

  // 仅清理当前文档状态，不广播（会话过期/匿名 401 不应强制其他标签退出）。
  const clearLocal = useCallback(() => {
    generationRef.current += 1;
    setSession(null);
    setBootError(null);
    setReverifying(false);
    setReverifyError(null);
    setStatus("ready");
    queryClient.clear();
    clearAllPendingWrites();
  }, [queryClient]);

  // 显式退出成功后清理并广播，令其他标签同步退出。
  const clear = useCallback(() => {
    clearLocal();
    broadcastTabEvent("logout");
  }, [clearLocal]);

  // 业务请求返回 401（未登录 / 会话过期）时清会话与受保护缓存，触发跳转登录。
  useEffect(() => {
    function handleUnauthorized() {
      clearLocal();
      setStatus("ready");
    }
    window.addEventListener("wearbase:unauthorized", handleUnauthorized);
    return () => window.removeEventListener("wearbase:unauthorized", handleUnauthorized);
  }, [clearLocal]);

  // 跨标签退出同步：另一标签撤销会话或遮蔽时，本标签同步清理/遮蔽，并使
  // 清空前发出的迟到复核响应失效（代际自增）。收到广播不等于完成复核。
  useEffect(() => {
    return subscribeTabEvents((type) => {
      bumpGeneration();
      if (type === "logout") {
        clearLocal();
        setLogoutPhase("idle");
        setLogoutError(null);
        setStatus("ready");
      } else {
        setLogoutPhase("failed");
        setLogoutError(null);
      }
    });
  }, [clearLocal, bumpGeneration]);

  const refresh = useCallback(
    async (options: { manual?: boolean } = {}): Promise<Session | null> => {
      const generation = generationRef.current;
      try {
        const next = await api.getSession({ manual: options.manual === true });
        if (generation === generationRef.current) {
          applySession(next);
          return next;
        }
        return null; // 期间发生退出/换会话/清理，丢弃迟到响应。
      } catch (error) {
        if (generation !== generationRef.current) {
          return null;
        }
        if (error instanceof ApiError && error.isUnauthenticated()) {
          clearLocal();
          return null;
        }
        // 429 / 500 / 503 / 网络中断：会话状态未知，保留并展示恢复错误，而非当作匿名。
        setBootError(toApiError(error));
        return null;
      } finally {
        setStatus("ready");
      }
    },
    [applySession, clearLocal],
  );

  // 标签重新可见/回前台/从 bfcache 恢复时复核会话：跨标签退出或会话失效后不再展示旧数据。
  // - 合并 visibilitychange/focus/pageshow 为同一触发，单飞去重，避免连发消耗单 App 配额；
  // - 复核开始前立即置 reverifying 遮蔽旧页面，复核完成/失败前旧内容不可见；
  // - 限流窗口内不自动复核（等待期满仅手动重试），但立即以 429 遮蔽并保留手动恢复；
  // - 复核失败（429/500/503/网络）置 reverifyError 遮蔽已挂载内容（保留局部状态），
  //   不把未知状态当匿名；bootError 仅用于「尚无会话的首次恢复」；
  // - 复核 401 由全局 unauthorized 事件清会话；清空/换会话后迟到的响应按代际失效。
  const reverify = useCallback(
    async (manual = false): Promise<void> => {
      if (!sessionRef.current || reverifyInFlightRef.current) {
        return;
      }
      if (!manual && blockedRef.current) {
        // 共享限流窗口内：不自动发包，但立即遮蔽旧内容，仅允许窗口届满后手动重试。
        setReverifying(false);
        setReverifyError(new ApiError(429, 42901, "rate_limited"));
        return;
      }
      const generation = generationRef.current;
      reverifyInFlightRef.current = true;
      setReverifying(true); // 发请求前遮蔽旧页面。
      setReverifyError(null);
      try {
        const next = await api.getSession({ manual });
        if (generation === generationRef.current) {
          applySession(next);
        }
      } catch (error) {
        if (generation !== generationRef.current) {
          return;
        }
        if (error instanceof ApiError && error.isUnauthenticated()) {
          setReverifying(false);
          return; // 由 wearbase:unauthorized 事件清会话。
        }
        // 前台复核失败：保留已挂载内容但持续遮蔽，只提供手动重试，不卸载、不误送登录。
        setReverifyError(toApiError(error));
        setReverifying(false);
      } finally {
        reverifyInFlightRef.current = false;
      }
    },
    [applySession],
  );

  const retryReverify = useCallback(async () => {
    await reverify(true);
  }, [reverify]);

  useEffect(() => {
    function onReturnToForeground() {
      if (document.visibilityState === "visible") {
        void reverify();
      }
    }
    document.addEventListener("visibilitychange", onReturnToForeground);
    window.addEventListener("focus", onReturnToForeground);
    window.addEventListener("pageshow", onReturnToForeground);
    return () => {
      document.removeEventListener("visibilitychange", onReturnToForeground);
      window.removeEventListener("focus", onReturnToForeground);
      window.removeEventListener("pageshow", onReturnToForeground);
    };
  }, [reverify]);

  const signOut = useCallback(async () => {
    setLogoutPhase("pending");
    setLogoutError(null);
    try {
      await api.logout();
      clear();
      setLogoutNotice("已退出登录");
      setLogoutPhase("idle");
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthenticated()) {
        // 会话已失效，视为已退出。
        clear();
        setLogoutNotice("已退出登录");
        setLogoutPhase("idle");
        return;
      }
      // 退出结果未知（503/429/网络）：遮蔽后台并跨标签同步，只提供安全恢复（重试退出）。
      setLogoutError(toApiError(error));
      setLogoutPhase("failed");
      broadcastTabEvent("mask");
    }
  }, [clear]);

  const value = useMemo(
    () => ({
      session,
      status,
      reverifying,
      bootError,
      reverifyError,
      logoutPhase,
      logoutError,
      logoutNotice,
      signIn,
      signOut,
      refresh,
      retryReverify,
      clear,
    }),
    [
      session,
      status,
      reverifying,
      bootError,
      reverifyError,
      logoutPhase,
      logoutError,
      logoutNotice,
      signIn,
      signOut,
      refresh,
      retryReverify,
      clear,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error("useSession must be used within SessionProvider");
  }
  return context;
}

export function hasPermission(session: Session | null, permission: string): boolean {
  return session?.permissions.includes(permission) ?? false;
}
