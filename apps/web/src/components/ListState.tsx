import type { ReactNode } from "react";
import { ApiError } from "../api/errors";
import { ForbiddenPage } from "../pages/errors/ForbiddenPage";
import { Button } from "./Button";
import { ErrorState } from "./ErrorState";
import { RateLimitNotice } from "./RateLimitNotice";

interface ListStateProps {
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  children: ReactNode;
}

/** 列表页统一的加载 / 403 / 429 / 500 状态渲染；空态与数据由页面自身处理。 */
export function ListState({ loading, error, onRetry, children }: ListStateProps) {
  if (loading) {
    return (
      <div className="card">
        <div className="card__body" aria-busy="true">
          <div className="skeleton skeleton-row" aria-hidden="true" />
          <div className="skeleton skeleton-row" aria-hidden="true" />
          <div className="skeleton skeleton-row" aria-hidden="true" />
        </div>
      </div>
    );
  }

  if (error) {
    const apiError = error instanceof ApiError ? error : null;
    if (apiError?.isPermissionDenied()) {
      return <ForbiddenPage />;
    }
    if (apiError?.isRateLimited()) {
      return (
        <div className="card">
          <div className="card__body">
            <RateLimitNotice error={apiError} onRetry={onRetry} />
          </div>
        </div>
      );
    }
    return (
      <div className="card">
        <div className="card__body">
          <ErrorState
            message={apiError?.userMessage() ?? "加载失败，请稍后重试。"}
            requestId={apiError?.requestId}
          >
            <Button variant="secondary" onClick={onRetry}>
              重试
            </Button>
          </ErrorState>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
