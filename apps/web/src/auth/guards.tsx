import { useEffect, useRef, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ForbiddenPage } from "../pages/errors/ForbiddenPage";
import { ServerErrorPage } from "../pages/errors/ServerErrorPage";
import { FullPageLoader } from "../components/FullPageLoader";
import { LogoutMask } from "../components/LogoutMask";
import { RateLimitNotice } from "../components/RateLimitNotice";
import { Button } from "../components/Button";
import { hasPermission, useSession } from "./session";

// 复核遮罩内容区：保持子树挂载（保留页面局部状态），仅通过 inert/aria-hidden 禁止交互，
// 由 veil 覆盖视觉。React 18 不识别 inert 属性，经 effect 直接读写 DOM。
function MaskedContent({ masked, children }: { masked: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) {
      return;
    }
    if (masked) {
      node.setAttribute("inert", "");
    } else {
      node.removeAttribute("inert");
    }
  }, [masked]);

  return (
    <div
      ref={ref}
      className="guard-region__content"
      aria-hidden={masked ? "true" : undefined}
    >
      {children}
    </div>
  );
}

/** 需要正式会话的受保护区域；未登录跳转登录页并记录来源。 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const {
    session,
    status,
    reverifying,
    reverifyError,
    bootError,
    refresh,
    retryReverify,
    logoutPhase,
    logoutNotice,
  } = useSession();
  const location = useLocation();

  // 退出进行中/结果未知：跨路由保持遮蔽，只提供「重试退出」安全恢复。
  if (logoutPhase !== "idle") {
    return <LogoutMask />;
  }
  // 初次加载（尚无会话）：直接显示加载态，不挂载受保护子树。
  if (status === "loading") {
    return <FullPageLoader label="正在加载" />;
  }
  // 首屏会话恢复或前台复核遇 429：按共享截止时间倒计时并手动重试，不自动补发、不误送登录页。
  if (bootError?.isRateLimited()) {
    return (
      <main className="centered centered--narrow">
        <div className="card">
          <div className="card__body">
            <RateLimitNotice error={bootError} onRetry={() => void refresh({ manual: true })} />
          </div>
        </div>
      </main>
    );
  }
  // 首屏会话恢复遇 500/503/网络：展示可重试异常页，不得误送登录页。
  if (bootError) {
    return (
      <ServerErrorPage
        requestId={bootError.requestId}
        onRetry={() => void refresh({ manual: true })}
      />
    );
  }
  if (!session) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: location, message: logoutNotice ?? undefined }}
      />
    );
  }
  // 前台复核进行中或复核失败：用稳定的 wrapper 包裹子树并以遮罩保留页面局部状态（审批目标、
  // 草稿、待核对），复核完成前禁止交互，而不是卸载子树导致同会话状态丢失。换会话/失权/过期
  // 仍会经 applySession 或 RequirePermission 重挂子树、清理旧状态。
  const masked = reverifying || reverifyError !== null;
  return (
    <div className="guard-region">
      <MaskedContent masked={masked}>{children}</MaskedContent>
      {masked ? (
        <div className="guard-region__veil">
          {reverifyError ? (
            reverifyError.isRateLimited() ? (
              <RateLimitNotice error={reverifyError} onRetry={() => void retryReverify()} />
            ) : (
              <div className="state" role="alert">
                <p className="state__title">登录状态校验失败</p>
                <p>{reverifyError.userMessage()}</p>
                <Button variant="secondary" onClick={() => void retryReverify()}>
                  重试
                </Button>
              </div>
            )
          ) : (
            <FullPageLoader label="正在校验登录状态" />
          )}
        </div>
      ) : null}
    </div>
  );
}

/** 需要特定权限的视图；无权限直接呈现 403 无权访问页。 */
export function RequirePermission({
  permission,
  children,
}: {
  permission: string;
  children: ReactNode;
}) {
  const { session } = useSession();
  if (!hasPermission(session, permission)) {
    return <ForbiddenPage />;
  }
  return <>{children}</>;
}
