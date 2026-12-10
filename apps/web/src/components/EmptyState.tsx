import type { ReactNode } from "react";

interface EmptyStateProps {
  title: string;
  description?: string;
  children?: ReactNode;
}

export function EmptyState({ title, description, children }: EmptyStateProps) {
  return (
    <div className="state">
      <p className="state__title">{title}</p>
      {description ? <p>{description}</p> : null}
      {children}
    </div>
  );
}
