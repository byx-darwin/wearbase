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
import { RateLimitAlert, RateLimitNotice } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";

type ReadResult = true | false | ApiError;

interface Draft {
  max: string;
  seconds: string;
  revision: string;
}

function RateLimitForm({ rule, onSave, onRead, onForbidden }: {
  rule: RateLimitRuleItem;
  onSave: (updated: RateLimitRuleItem) => Promise<void>;
  onRead: () => Promise<ReadResult>;
  onForbidden: () => void;
}) {
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [throttled, setThrottled] = useState<{ error: ApiError; retry: "read" | "save" | "reset" } | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "warning"; text: string } | null>(null);
  const personal = rule.userId !== undefined;
  const scopeLabel = personal ? "个人额度" : "接口额度";
  const unlimited = personal && rule.inherited;
  const edit = draft ?? {
    max: unlimited ? "" : String(rule.maxRequests),
    seconds: unlimited ? "" : String(rule.windowSeconds),
    revision: rule.revision,
  };
  const stale = edit.revision !== rule.revision;
  const maxRequests = Number(edit.max);
  const windowSeconds = Number(edit.seconds);
  const valid = Number.isInteger(maxRequests) && maxRequests >= 1 && maxRequests <= 1_000_000 &&
    Number.isInteger(windowSeconds) && windowSeconds >= 1 && windowSeconds <= 3600;
  const changed = maxRequests !== rule.maxRequests || windowSeconds !== rule.windowSeconds;

  async function read() {
    setBusy(true);
    const result = await onRead();
    const ok = result === true;
    setNeedsRead(!ok);
    if (ok) setDraft(null);
    if (result instanceof ApiError && result.isRateLimited()) {
      setThrottled({ error: result, retry: "read" });
      setNotice(null);
    } else {
      setThrottled(null);
      setNotice(ok ? { kind: "success", text: "已读取当前额度。" } : { kind: "warning", text: "读取失败，请重试。" });
    }
    setBusy(false);
  }

  async function save(resetToDefault: boolean) {
    if (busy || blocked || needsRead || stale || (!resetToDefault && !valid)) return;
    setBusy(true);
    setNotice(null);
    setThrottled(null);
    try {
      const updated = await api.setRateLimitRule({
        endpoint: rule.endpoint,
        ...(rule.userId === undefined ? {} : { userId: rule.userId }),
        maxRequests: resetToDefault ? 0 : maxRequests,
        windowSeconds: resetToDefault ? 0 : windowSeconds,
        expectedRevision: edit.revision,
        resetToDefault,
      });
      setDraft(null);
      await onSave(updated);
      const saved = `${scopeLabel}已保存。`;
      const reset = personal ? "已移除个人额度。" : "已恢复部署默认额度。";
      setNotice({ kind: "success", text: resetToDefault ? reset : saved });
    } catch (error) {
      if (error instanceof ApiError && error.isRateLimited()) {
        setThrottled({ error, retry: resetToDefault ? "reset" : "save" });
      } else if (error instanceof ApiError && error.isPermissionDenied()) {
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
    <form onSubmit={submit} aria-label={personal ? "个人跨接口额度" : "接口共享额度"}>
      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}
      {stale ? <Alert kind="warning">{`${scopeLabel}已变更，请重新读取。`}</Alert> : null}
      {personal ? (
        <p>用户 {rule.userId}。{rule.inherited ? "尚未配置个人额度。" : "该用户跨接口共享此额度。"}</p>
      ) : (
        <p>当前额度来自{rule.inherited ? "部署默认值" : "此接口的自定义设置"}。所有调用者共享该额度。</p>
      )}
      <Field label="窗口内最大请求数" htmlFor="rate-limit-requests" required>
        <input id="rate-limit-requests" className="input" type="number" min={1} max={1000000} step={1}
          value={edit.max} disabled={busy || needsRead || stale || throttled !== null} required
          onChange={(event) => setDraft({ ...edit, max: event.target.value })} />
      </Field>
      <Field label="窗口长度（秒）" htmlFor="rate-limit-seconds" required>
        <input id="rate-limit-seconds" className="input" type="number" min={1} max={3600} step={1}
          value={edit.seconds} disabled={busy || needsRead || stale || throttled !== null} required
          onChange={(event) => setDraft({ ...edit, seconds: event.target.value })} />
      </Field>
      {throttled && (throttled.retry === "read" || (!needsRead && !stale)) ? (
        <RateLimitNotice error={throttled.error} onRetry={() => {
          if (busy) return;
          if (throttled.retry === "read") void read();
          else void save(throttled.retry === "reset");
        }} />
      ) : needsRead || stale ? (
        <Button variant="secondary" loading={busy} onClick={() => void read()}>重新读取额度</Button>
      ) : (
        <div className="page-actions">
          <Button type="submit" loading={busy} disabled={blocked || !valid || (!changed && !rule.inherited)}>保存额度</Button>
          {!rule.inherited ? (
            <Button variant="secondary" disabled={busy || blocked} onClick={() => void save(true)}>{personal ? "移除个人额度" : "恢复默认"}</Button>
          ) : null}
        </div>
      )}
    </form>
  );
}

function EndpointLimits({ onForbidden }: { onForbidden: () => void }) {
  const queryClient = useQueryClient();
  const key = useSessionQueryKey(["endpoint-rate-limits"]);
  const [selected, setSelected] = useState("");
  const query = useQuery({ queryKey: key, queryFn: () => api.listRateLimitRules(), retry: false });
  const items = query.data?.items ?? [];
  const rule = items.find((item) => item.endpoint === selected) ?? items[0];

  function handleForbidden() {
    queryClient.removeQueries({ queryKey: key });
    onForbidden();
  }

  async function read(): Promise<ReadResult> {
    try {
      await queryClient.fetchQuery({
        queryKey: key, queryFn: () => api.listRateLimitRules({ manual: true }), staleTime: 0,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) handleForbidden();
      return error instanceof ApiError ? error : false;
    }
  }

  async function save(updated: RateLimitRuleItem) {
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<ListRateLimitRulesResponse>(key, (current) => current && {
      items: current.items.map((item) => item.endpoint === updated.endpoint ? updated : item),
    });
  }

  if (query.error instanceof ApiError && query.error.isPermissionDenied()) return <ForbiddenPage />;

  return (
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
  );
}

function PersonalLimits({ onForbidden }: { onForbidden: () => void }) {
  const queryClient = useQueryClient();
  const [draftId, setDraftId] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [lookupError, setLookupError] = useState<ApiError | null>(null);
  const keyPrefix = useSessionQueryKey(["personal-rate-limit"]);
  const key = [...keyPrefix, selectedId];
  const query = useQuery({
    queryKey: key, enabled: false, retry: false,
    queryFn: () => api.getRateLimitRule({ endpoint: "", userId: selectedId }, { manual: true }),
  });

  const lookupLimited = draftId === selectedId ? lookupError : null;

  function handleForbidden() {
    queryClient.removeQueries({ queryKey: keyPrefix });
    onForbidden();
  }

  async function read(id = selectedId): Promise<ReadResult> {
    const targetKey = [...keyPrefix, id];
    try {
      await queryClient.fetchQuery({
        queryKey: targetKey,
        queryFn: () => api.getRateLimitRule({ endpoint: "", userId: id }, { manual: true }),
        staleTime: 0,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) handleForbidden();
      return error instanceof ApiError ? error : false;
    }
  }

  async function lookup(id: string) {
    const result = await read(id);
    setLookupError(result instanceof ApiError && result.isRateLimited() ? result : null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draftId || query.isFetching || lookupLimited) return;
    setSelectedId(draftId);
    setLookupError(null);
    void lookup(draftId);
  }

  async function save(updated: RateLimitRuleItem) {
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<RateLimitRuleItem>(key, updated);
  }

  return (
    <div className="card">
      <div className="card__body">
        <form onSubmit={submit} aria-label="查找个人额度">
          <Field label="用户 ID" htmlFor="rate-limit-user-id" required>
            <input id="rate-limit-user-id" className="input" value={draftId} maxLength={510} required
              onChange={(event) => setDraftId(event.target.value)} />
          </Field>
          {lookupLimited ? (
            <RateLimitNotice error={lookupLimited} onRetry={() => { if (!query.isFetching) void lookup(selectedId); }} />
          ) : (
            <Button type="submit" variant="secondary" loading={query.isFetching}>查询额度</Button>
          )}
        </form>
        {selectedId && draftId === selectedId ? (
          <ListState loading={query.isFetching && !query.data} error={query.data || lookupLimited ? null : query.error}
            onRetry={() => void read()}>
            {query.data ? (
              <RateLimitForm key={query.data.userId} rule={query.data}
                onSave={save}
                onRead={() => read()} onForbidden={handleForbidden} />
            ) : null}
          </ListState>
        ) : null}
      </div>
    </div>
  );
}

export function RateLimits() {
  const { refresh } = useSession();
  const [personal, setPersonal] = useState(false);
  const [forbidden, setForbidden] = useState(false);

  function handleForbidden() {
    setForbidden(true);
    void refresh();
  }

  if (forbidden) return <ForbiddenPage />;
  return (
    <>
      <PageHeader title="限流配置" />
      <RateLimitAlert />
      <div className="page-actions" role="group" aria-label="额度类型">
        <Button variant={personal ? "secondary" : "primary"} aria-pressed={!personal}
          onClick={() => setPersonal(false)}>接口额度</Button>
        <Button variant={personal ? "primary" : "secondary"} aria-pressed={personal}
          onClick={() => setPersonal(true)}>个人额度</Button>
      </div>
      {personal ? <PersonalLimits onForbidden={handleForbidden} /> : <EndpointLimits onForbidden={handleForbidden} />}
    </>
  );
}
