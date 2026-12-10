import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { ListRateLimitRulesResponse, RateLimitRuleItem } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";

interface Draft {
  max: string;
  seconds: string;
  revision: string;
}

function RateLimitForm({ rule, onSave, onRead, onForbidden }: {
  rule: RateLimitRuleItem;
  onSave: (updated: RateLimitRuleItem) => void;
  onRead: () => Promise<boolean>;
  onForbidden: () => void;
}) {
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "warning"; text: string } | null>(null);
  const edit = draft ?? { max: String(rule.maxRequests), seconds: String(rule.windowSeconds), revision: rule.revision };
  const stale = edit.revision !== rule.revision;
  const maxRequests = Number(edit.max);
  const windowSeconds = Number(edit.seconds);
  const valid = Number.isInteger(maxRequests) && maxRequests >= 1 && maxRequests <= 1_000_000 &&
    Number.isInteger(windowSeconds) && windowSeconds >= 1 && windowSeconds <= 3600;
  const changed = maxRequests !== rule.maxRequests || windowSeconds !== rule.windowSeconds;

  async function read() {
    setBusy(true);
    const ok = await onRead();
    if (ok) setDraft(null);
    setNeedsRead(!ok);
    setNotice(ok ? { kind: "success", text: "已读取当前额度。" } : { kind: "warning", text: "读取失败，请重试。" });
    setBusy(false);
  }

  async function save(resetToDefault: boolean) {
    if (busy || blocked || needsRead || stale || (!resetToDefault && !valid)) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.setRateLimitRule({
        endpoint: rule.endpoint,
        maxRequests: resetToDefault ? 0 : maxRequests,
        windowSeconds: resetToDefault ? 0 : windowSeconds,
        expectedRevision: edit.revision,
        resetToDefault,
      });
      setDraft(null);
      onSave(updated);
      setNotice({ kind: "success", text: resetToDefault ? "已恢复部署默认额度。" : "接口额度已保存。" });
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) {
        onForbidden();
      } else if (error instanceof ApiError && (error.isRevisionConflict() || error.isUncertainOutcome())) {
        setNeedsRead(true);
        setNotice({ kind: "warning", text: "请重新读取当前额度后再修改。" });
      } else {
        setNotice({ kind: "warning", text: error instanceof ApiError ? error.userMessage() : "保存失败，请重试。" });
      }
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(false);
  }

  return (
    <form onSubmit={submit} aria-label="接口共享额度">
      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}
      {stale ? <Alert kind="warning">接口额度已变更，请重新读取。</Alert> : null}
      <p>当前额度来自{rule.inherited ? "部署默认值" : "此接口的自定义设置"}。所有调用者共享该额度。</p>
      <Field label="窗口内最大请求数" htmlFor="rate-limit-requests" required>
        <input id="rate-limit-requests" className="input" type="number" min={1} max={1000000} step={1}
          value={edit.max} disabled={busy || needsRead || stale} required
          onChange={(event) => setDraft({ ...edit, max: event.target.value })} />
      </Field>
      <Field label="窗口长度（秒）" htmlFor="rate-limit-seconds" required>
        <input id="rate-limit-seconds" className="input" type="number" min={1} max={3600} step={1}
          value={edit.seconds} disabled={busy || needsRead || stale} required
          onChange={(event) => setDraft({ ...edit, seconds: event.target.value })} />
      </Field>
      {needsRead || stale ? (
        <Button variant="secondary" loading={busy} onClick={() => void read()}>重新读取额度</Button>
      ) : (
        <div className="page-actions">
          <Button type="submit" loading={busy} disabled={blocked || !valid || (!changed && !rule.inherited)}>保存额度</Button>
          {!rule.inherited ? (
            <Button variant="secondary" disabled={busy || blocked} onClick={() => void save(true)}>恢复默认</Button>
          ) : null}
        </div>
      )}
    </form>
  );
}

export function RateLimits() {
  const queryClient = useQueryClient();
  const { refresh } = useSession();
  const key = useSessionQueryKey(["endpoint-rate-limits"]);
  const [selected, setSelected] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const query = useQuery({ queryKey: key, queryFn: () => api.listRateLimitRules(), retry: false });
  const items = query.data?.items ?? [];
  const rule = items.find((item) => item.endpoint === selected) ?? items[0];

  function handleForbidden() {
    setForbidden(true);
    queryClient.removeQueries({ queryKey: key });
    void refresh();
  }

  async function read() {
    try {
      await queryClient.fetchQuery({
        queryKey: key, queryFn: () => api.listRateLimitRules({ manual: true }), staleTime: 0,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) handleForbidden();
      return false;
    }
  }

  function save(updated: RateLimitRuleItem) {
    queryClient.setQueryData<ListRateLimitRulesResponse>(key, (current) => current && {
      items: current.items.map((item) => item.endpoint === updated.endpoint ? updated : item),
    });
  }

  if (forbidden || (query.error instanceof ApiError && query.error.isPermissionDenied())) {
    return <ForbiddenPage />;
  }

  return (
    <>
      <PageHeader title="限流配置" />
      <RateLimitAlert />
      <ListState loading={query.isLoading} error={query.data ? null : query.error} onRetry={() => void read()}>
        {rule ? (
          <div className="card">
            <div className="card__body">
              <Field label="接口" htmlFor="rate-limit-endpoint">
                <select id="rate-limit-endpoint" className="input" value={rule.endpoint}
                  onChange={(event) => setSelected(event.target.value)}>
                  {items.map(({ endpoint }) => <option key={endpoint} value={endpoint}>{endpoint}</option>)}
                </select>
              </Field>
              <RateLimitForm key={rule.endpoint} rule={rule} onSave={save} onRead={read} onForbidden={handleForbidden} />
            </div>
          </div>
        ) : null}
      </ListState>
    </>
  );
}
