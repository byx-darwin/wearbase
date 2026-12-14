import { useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, Pencil, RefreshCw } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { ListRateLimitRulesResponse, RateLimitDefaultItem, RateLimitRuleItem } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert, RateLimitNotice } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { OperationDrawer } from "./integrations/OperationDrawer";
import "./integrations/operations.css";

type ReadResult = true | false | ApiError;

interface Draft {
  max: string;
  seconds: string;
  revision: string;
}

type EditorProps = {
  onRead: () => Promise<ReadResult>;
  onForbidden: () => void;
} & (
  | { scope: "default"; rule: RateLimitDefaultItem; onSave: (updated: RateLimitDefaultItem) => Promise<void> }
  | { scope: "target"; rule: RateLimitRuleItem; onSave: (updated: RateLimitRuleItem) => Promise<void> }
);

function RateLimitForm(props: EditorProps) {
  const { rule, onRead, onForbidden } = props;
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [throttled, setThrottled] = useState<{ error: ApiError; retry: "read" | "save" | "reset" } | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "warning"; text: string } | null>(null);
  const target = props.scope === "target" ? props.rule : undefined;
  const personal = target?.userId !== undefined;
  const scopeLabel = props.scope === "default" ? "默认额度" : personal ? "个人额度" : "接口额度";
  const unlimited = personal && target?.inherited;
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
    setConfirmReset(false);
    setNotice(null);
    setThrottled(null);
    try {
      if (props.scope === "default") {
        await props.onSave(await api.setDefaultRateLimitRule({ maxRequests, windowSeconds, expectedRevision: edit.revision }));
      } else {
        const updated = await api.setRateLimitRule({
          endpoint: props.rule.endpoint,
          ...(props.rule.userId === undefined ? {} : { userId: props.rule.userId }),
          maxRequests: resetToDefault ? 0 : maxRequests,
          windowSeconds: resetToDefault ? 0 : windowSeconds,
          expectedRevision: edit.revision,
          resetToDefault,
        });
        await props.onSave(updated);
      }
      setDraft(null);
      const saved = `${scopeLabel}已保存。`;
      const reset = personal ? "已移除个人额度。" : "已恢复默认额度。";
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
    if (!confirmReset) void save(false);
  }

  return (
    <form onSubmit={submit} aria-label={props.scope === "default" ? scopeLabel : personal ? "个人跨接口额度" : "接口共享额度"}>
      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}
      {stale ? <Alert kind="warning">{`${scopeLabel}已变更，请重新读取。`}</Alert> : null}
      {!target ? (
        <p>保存后，继承默认额度的接口重新计数。单接口覆盖和个人额度仍按各自的窗口计数。</p>
      ) : personal ? (
        <p>用户 {target.userId}。{target.inherited ? "尚未配置个人额度。" : "该用户跨接口共享此额度。"}</p>
      ) : (
        <p>当前额度来自{target.inherited ? "默认额度" : "此接口的自定义设置"}。所有调用者共享该额度。</p>
      )}
      <Field label="窗口内最大请求数" htmlFor="rate-limit-requests" required>
        <input id="rate-limit-requests" className="input" type="number" min={1} max={1000000} step={1}
          value={edit.max} disabled={busy || needsRead || stale || confirmReset || throttled !== null} required
          onChange={(event) => setDraft({ ...edit, max: event.target.value })} />
      </Field>
      <Field label="窗口长度（秒）" htmlFor="rate-limit-seconds" required>
        <input id="rate-limit-seconds" className="input" type="number" min={1} max={3600} step={1}
          value={edit.seconds} disabled={busy || needsRead || stale || confirmReset || throttled !== null} required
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
      ) : confirmReset ? (
        <>
          <p>{personal ? "移除后，该用户继续使用各接口的共享额度。" : "恢复后，该接口使用当前默认额度。"}</p>
          <div className="page-actions">
            <Button variant="secondary" onClick={() => setConfirmReset(false)}>继续编辑</Button>
            <Button disabled={busy || blocked} onClick={() => void save(true)}>
              {personal ? "确认移除个人额度" : "确认恢复默认"}
            </Button>
          </div>
        </>
      ) : (
        <div className="page-actions">
          <Button type="submit" loading={busy} disabled={blocked || !valid || (!changed && !target?.inherited)}>保存额度</Button>
          {target && !target.inherited ? (
            <Button variant="secondary" disabled={busy || blocked}
              onClick={() => setConfirmReset(true)}>{personal ? "移除个人额度" : "恢复默认"}</Button>
          ) : null}
        </div>
      )}
    </form>
  );
}

function EndpointLimits({ onForbidden }: { onForbidden: () => void }) {
  const queryClient = useQueryClient();
  const key = useSessionQueryKey(["endpoint-rate-limits"]);
  const { blocked } = useRateLimit();
  const [selected, setSelected] = useState<string>();
  const [editingDefault, setEditingDefault] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const query = useQuery({ queryKey: key, queryFn: () => api.listRateLimitRules(), retry: false });
  const items = query.data?.items ?? [];
  const defaultRule = query.data?.defaultRule;
  const fallbackRule = defaultRule ?? items.find((item) => item.inherited);
  const rule = items.find((item) => item.endpoint === selected);
  const term = search.trim().toLowerCase();
  const filtered = items.filter(({ endpoint }) => endpoint.toLowerCase().includes(term));
  const lastPage = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, lastPage);
  const first = (currentPage - 1) * pageSize;
  const visible = filtered.slice(first, first + pageSize);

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
      ...current,
      items: current.items.map((item) => item.endpoint === updated.endpoint ? updated : item),
    });
  }

  async function saveDefault(updated: RateLimitDefaultItem) {
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<ListRateLimitRulesResponse>(key, (current) => current && {
      defaultRule: updated,
      items: current.items.map((item) => item.inherited ? {
        ...item, maxRequests: updated.maxRequests, windowSeconds: updated.windowSeconds,
      } : item),
    });
  }

  if (query.error instanceof ApiError && query.error.isPermissionDenied()) return <ForbiddenPage />;

  return (
    <ListState loading={query.isLoading} error={query.data ? null : query.error} onRetry={() => void read()}>
      <section className="card" aria-label="接口额度">
        <div className="wearbase-operations-toolbar" role="group" aria-label="限流配置工具栏">
          <input className="input" type="search" aria-label="搜索接口" placeholder="搜索接口标识" value={search}
            onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
          <Button variant="secondary" className="wearbase-operation-icon" aria-label="重新读取接口额度"
            title="重新读取接口额度" loading={query.isFetching} disabled={blocked} onClick={() => void read()}>
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
        </div>
        <div className="card__body">
          <div className="wearbase-default-quota">
            <p>{fallbackRule
              ? `默认额度为每 ${fallbackRule.windowSeconds} 秒 ${fallbackRule.maxRequests} 次。`
              : "继承的额度由部署配置提供。"}</p>
            {defaultRule ? <Button variant="secondary" className="wearbase-operation-icon" aria-label="设置默认额度"
              title="设置默认额度" disabled={blocked} onClick={() => setEditingDefault(true)}><Pencil size={16} aria-hidden="true" /></Button> : null}
          </div>
          <details>
            <summary>额度按什么范围计数</summary>
            <p>每个接口由所有调用者共享额度，JSON 与 Protobuf 共用同一计数。配置个人额度后，该用户的所有接口请求也共用个人计数。</p>
          </details>
        </div>
        {visible.length === 0 ? (
          <EmptyState title={items.length ? "没有匹配的接口" : "未返回接口额度"} />
        ) : (
          <table className="wearbase-operations-table" role="table" aria-label="接口额度">
            <thead><tr role="row">
              <th scope="col" role="columnheader">接口</th>
              <th scope="col" role="columnheader">窗口（秒）</th>
              <th scope="col" role="columnheader">最大请求数</th>
              <th scope="col" role="columnheader">额度来源</th>
              <th scope="col" role="columnheader">操作</th>
            </tr></thead>
            <tbody role="rowgroup">
              {visible.map((item) => (
                <tr key={item.endpoint} role="row">
                  <td role="cell"><code>{item.endpoint}</code></td>
                  <td role="cell" data-label="窗口（秒）">{item.windowSeconds}</td>
                  <td role="cell" data-label="最大请求数">{item.maxRequests}</td>
                  <td role="cell" data-label="额度来源">{item.inherited ? "继承默认" : "自定义"}</td>
                  <td role="cell">
                    <Button variant="ghost" className="wearbase-operation-icon" aria-label={`编辑 ${item.endpoint}`}
                      title="编辑接口额度" disabled={blocked} onClick={() => setSelected(item.endpoint)}>
                      <Pencil size={16} aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {filtered.length > 0 ? (
          <nav className="wearbase-operations-pager" aria-label="接口额度分页">
            <span aria-live="polite">第 {first + 1} 至 {Math.min(first + pageSize, filtered.length)} 条，共 {filtered.length} 条</span>
            <div>
              <select className="select" aria-label="每页条数" value={pageSize}
                onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}>
                {[10, 20, 50].map((size) => <option key={size} value={size}>每页 {size} 条</option>)}
              </select>
              <Button variant="ghost" className="wearbase-operation-icon" aria-label="上一页" title="上一页"
                disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={18} aria-hidden="true" /></Button>
              <Button variant="ghost" className="wearbase-operation-icon" aria-label="下一页" title="下一页"
                disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}><ChevronRight size={18} aria-hidden="true" /></Button>
            </div>
          </nav>
        ) : null}
      </section>
      {rule ? (
        <OperationDrawer title="编辑接口额度" onClose={() => setSelected(undefined)}>
          <p><code>{rule.endpoint}</code></p>
          <RateLimitForm key={rule.endpoint} scope="target" rule={rule} onSave={save} onRead={read} onForbidden={handleForbidden} />
        </OperationDrawer>
      ) : null}
      {editingDefault && defaultRule ? (
        <OperationDrawer title="设置默认额度" onClose={() => setEditingDefault(false)}>
          <RateLimitForm scope="default" rule={defaultRule} onSave={saveDefault} onRead={read} onForbidden={handleForbidden} />
        </OperationDrawer>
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
              <RateLimitForm key={query.data.userId} scope="target" rule={query.data}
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
