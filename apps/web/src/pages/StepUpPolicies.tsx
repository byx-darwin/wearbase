/** Keep old bookmarks usable without offering a switch that the server rejects. */
export function StepUpPolicies() {
  return (
    <section className="card">
      <div className="card__body">
        <h2>登录验证</h2>
        <p>仅在登录时输入动态验证码。审批、权限变更和配置保存无需再次输入。</p>
      </div>
    </section>
  );
}
