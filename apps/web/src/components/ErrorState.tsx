import type { ReactNode } from "react";

interface ErrorStateProps {
  message: string;
  requestId?: string;
  children?: ReactNode;
}

export function ErrorState({ message, requestId, children }: ErrorStateProps) {
  return (
    <div className="state" role="alert">
      <p className="state__title">{message}</p>
      {requestId ? (
        <p className="mono" style={{ fontSize: 12 }}>
          请求 ID：{requestId}
        </p>
      ) : null}
      {children}
    </div>
  );
}
