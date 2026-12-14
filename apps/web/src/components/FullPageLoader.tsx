export function FullPageLoader({ label = "正在加载" }: { label?: string }) {
  return (
    <div className="fullpage-loader" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
