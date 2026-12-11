import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { ResolvedAdminNavItem } from "../adminNavigation";
import { ApiError } from "../api/errors";
import { saveMenuRule } from "../api/menuRules";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { RateLimitNotice } from "../components/RateLimitNotice";
import type { MenuRuleItem } from "../generated";
import { OperationDrawer } from "./integrations/OperationDrawer";

export function MenuRuleEditor({ item, refresh, saved, close, details }: {
  item: ResolvedAdminNavItem;
  refresh: () => Promise<void>;
  saved: (item: MenuRuleItem) => Promise<void>;
  close: () => void;
  details: ReactNode;
}) {
  const { blocked } = useRateLimit();
  const formId = useId();
  const [base, setBase] = useState(item.override?.revision ?? "0");
  const [title, setTitle] = useState(item.override?.title ?? "");
  const [sortOrder, setSortOrder] = useState(item.override?.sortOrder?.toString() ?? "");
  const [hidden, setHidden] = useState(item.override?.hidden ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [needsRead, setNeedsRead] = useState(false);
  const [retryReset, setRetryReset] = useState(false);
  const currentRevision = item.override?.revision ?? "0";
  const stale = base !== currentRevision;
  const protectedMenu = item.to === "/admin/rules";
  const customized = item.override?.title !== undefined || item.override?.sortOrder !== undefined || item.override?.hidden === true;
  const inputTitle = title.trim() || undefined;
  const inputOrder = sortOrder === "" ? undefined : Number(sortOrder);
  const valid = (inputTitle === undefined || (new TextEncoder().encode(inputTitle).length <= 120 && !/\p{Cc}/u.test(inputTitle)))
    && (inputOrder === undefined || (Number.isInteger(inputOrder) && inputOrder >= 0 && inputOrder <= 10000));
  const changed = inputTitle !== item.override?.title || inputOrder !== item.override?.sortOrder
    || hidden !== (item.override?.hidden ?? false);

  function resetDraft() {
    setBase(currentRevision);
    setTitle(item.override?.title ?? "");
    setSortOrder(item.override?.sortOrder?.toString() ?? "");
    setHidden(item.override?.hidden ?? false);
    setNeedsRead(false);
    setError(null);
  }

  async function read() {
    setBusy(true);
    setError(null);
    try {
      await refresh();
      setNeedsRead(false);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause : new ApiError(0, -1, "network_error"));
    } finally {
      setBusy(false);
    }
  }

  async function save(reset: boolean) {
    if (busy || blocked || needsRead || stale || (!reset && (!valid || !changed))) return;
    setBusy(true);
    setRetryReset(reset);
    setError(null);
    try {
      const itemView = await saveMenuRule({
        path: item.to,
        title: reset ? undefined : inputTitle,
        sortOrder: reset ? undefined : inputOrder,
        hidden: !reset && hidden ? true : undefined,
        expectedRevision: base,
      });
      await saved(itemView);
    } catch (cause) {
      const failure = cause instanceof ApiError ? cause : new ApiError(0, -1, "network_error");
      setError(failure);
      setNeedsRead(failure.isRevisionConflict() || failure.isUncertainOutcome());
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(false);
  }

  const disabled = busy || needsRead || stale;
  return (
    <OperationDrawer className="wb-menu-drawer" title="编辑规则" subtitle={item.to} onClose={close} busy={busy} footer={(
      <>
        {customized && !needsRead && !stale ? <Button variant="ghost" className="wb-menu-drawer__restore"
          disabled={busy || blocked} onClick={() => void save(true)}>恢复内置规则</Button> : null}
        <Button variant="secondary" onClick={close} disabled={busy}>取消</Button>
        <Button type="submit" form={formId} loading={busy} disabled={blocked || !valid || !changed || needsRead || stale}>保存规则</Button>
      </>
    )}>
      <form className="wb-menu-editor" id={formId} onSubmit={submit}>
        <Field label="菜单名称" htmlFor="menu-rule-title">
          <input className="input" id="menu-rule-title" value={title} maxLength={120} placeholder={item.defaultTitle}
            disabled={disabled} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        <Field label="排序权重" htmlFor="menu-rule-order" hint="同一分组内，数值较小的菜单排在前面。">
          <input className="input" id="menu-rule-order" type="number" min={0} max={10000} step={1} value={sortOrder}
            placeholder={String(item.builtinOrder)} disabled={disabled} onChange={(event) => setSortOrder(event.target.value)} />
        </Field>
        {protectedMenu ? <p>菜单规则入口始终显示在主导航中。</p> : (
          <label className="wb-menu-editor__choice">
            <input type="checkbox" checked={hidden} disabled={disabled} onChange={(event) => setHidden(event.target.checked)} />
            在主导航中隐藏
          </label>
        )}
        {error?.isRateLimited() ? (
          <RateLimitNotice error={error} onRetry={() => needsRead ? void read() : void save(retryReset)} />
        ) : error ? <Alert kind="error">{error.userMessage()}</Alert> : null}
        {needsRead ? <Button variant="secondary" loading={busy} onClick={() => void read()}>重新读取规则</Button> : null}
        {!needsRead && stale ? (
          <>
            <Alert kind="warning">规则已更新，请读取最新版本后再编辑。</Alert>
            <Button variant="secondary" onClick={resetDraft}>使用最新版本</Button>
          </>
        ) : null}
      </form>
      {details}
    </OperationDrawer>
  );
}
