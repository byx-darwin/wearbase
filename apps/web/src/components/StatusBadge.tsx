const STATUS_MAP: Record<string, { label: string; variant: string }> = {
  PENDING: { label: "待审批", variant: "warning" },
  APPROVED: { label: "已批准", variant: "success" },
  REJECTED: { label: "已拒绝", variant: "danger" },
  ACTIVE: { label: "正常", variant: "success" },
  DISABLED: { label: "停用", variant: "muted" },
};

export function StatusBadge({ status }: { status: string }) {
  const entry = STATUS_MAP[status] ?? { label: status, variant: "muted" };
  return <span className={`badge badge--${entry.variant}`}>{entry.label}</span>;
}
