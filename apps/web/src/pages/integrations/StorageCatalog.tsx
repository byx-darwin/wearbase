import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ApiError } from "../../api/errors";
import { integrationApi, type StorageProvider } from "../../api/integrations";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { ConfigurationList } from "./ConfigurationList";
import type { SaveStorageTopologyRequest, StorageBucket, StorageLocation, StorageTopology } from "../../generated";
import { OperationDrawer } from "./OperationDrawer";
import { providerNames } from "./ResultLookup";

type Editor =
  | { kind: "bucket"; record?: StorageBucket }
  | { kind: "location"; record?: StorageLocation }
  | { kind: "delete"; name: string; change: Partial<SaveStorageTopologyRequest> };

const fieldErrors: Record<string, string> = {
  "bucket.name": "请输入有效且未重复的存储桶名称。腾讯云 COS 名称须包含 APPID。",
  "bucket.region": "请输入有效的存储桶地域标识。",
  "location.name": "请输入有效且未重复的位置名称。",
  "location.prefix": "请输入相对对象前缀，例如 devices/logs。",
  "location.bucketId": "请选择已配置的存储桶。",
  deleteBucketId: "该存储桶仍被位置引用，请先调整对应位置。",
};

function StorageEditor({ editor: initial, view, providers, save, refresh, close }: {
  editor: Editor; view: StorageTopology; providers: StorageProvider[];
  save: (change: Partial<SaveStorageTopologyRequest>) => Promise<void>;
  refresh: () => Promise<StorageTopology>;
  close: () => void;
}) {
  const { blocked } = useRateLimit();
  const formId = useId();
  const [current, setCurrent] = useState(view);
  const [name, setName] = useState(initial.kind === "delete" ? initial.name : initial.record?.name ?? "");
  const [provider, setProvider] = useState<StorageBucket["provider"] | "">(initial.kind === "bucket" ? initial.record?.provider ?? "" : "");
  const [region, setRegion] = useState(initial.kind === "bucket" ? initial.record?.region ?? "" : "");
  const [bucketId, setBucketId] = useState(initial.kind === "location" ? initial.record?.bucketId ?? "" : "");
  const [prefix, setPrefix] = useState(initial.kind === "location" ? initial.record?.prefix ?? "" : "");
  const [error, setError] = useState<unknown>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = initial.kind === "delete" ? undefined : initial.record?.id;
  const title = initial.kind === "delete" ? "删除存储配置" : initial.kind === "bucket"
    ? id ? "编辑存储桶" : "新增存储桶" : id ? "编辑存储位置" : "新增存储位置";
  const ready = initial.kind === "delete" || (name.trim() && (initial.kind === "bucket" ? provider && region.trim() : bucketId));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || busy || needsRefresh || !ready) return;
    const change: Partial<SaveStorageTopologyRequest> = initial.kind === "delete" ? initial.change
      : initial.kind === "bucket" && provider ? { bucket: { id, provider, name: name.trim(), region: region.trim() } }
      : { location: { id, name: name.trim(), bucketId, prefix: prefix.trim() || undefined } };
    setBusy(true);
    setError(null);
    try {
      await save({ expectedRevision: current.revision, ...change });
    } catch (failure) {
      setError(failure);
      if (failure instanceof ApiError && (failure.isUncertainOutcome() || failure.isRevisionConflict())) setNeedsRefresh(true);
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    setError(null);
    try {
      const latest = await refresh();
      if (initial.kind === "bucket" && id) {
        const record = latest.buckets.find((entry) => entry.id === id);
        if (!record) { close(); return; }
        setName(record.name);
        setProvider(record.provider);
        setRegion(record.region);
      }
      if (initial.kind === "location" && id) {
        const record = latest.locations.find((entry) => entry.id === id);
        if (!record) { close(); return; }
        setName(record.name);
        setBucketId(record.bucketId);
        setPrefix(record.prefix ?? "");
      }
      if (initial.kind === "delete") { close(); return; }
      setCurrent(latest);
      setNeedsRefresh(false);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  const message = error instanceof ApiError
    ? fieldErrors[error.fieldErrors()[0]?.field ?? ""] ?? error.userMessage()
    : error ? "保存失败，请重试。" : null;

  return (
    <OperationDrawer className="wearbase-config-drawer" title={title} subtitle={initial.kind === "delete" ? name : initial.record?.name}
      onClose={close} busy={busy} footer={<>
        <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
        {needsRefresh ? (
          <Button loading={busy} disabled={blocked} onClick={() => void reload()}>重新读取配置</Button>
        ) : (
          <Button type="submit" form={formId} variant={initial.kind === "delete" ? "danger" : "primary"} loading={busy}
            disabled={blocked || !ready}>
            {initial.kind === "delete" ? "确认删除" : initial.kind === "bucket" ? "保存存储桶" : "保存位置"}
          </Button>
        )}
      </>}>
      {message ? <Alert kind="error">{message}</Alert> : null}
      <form id={formId} aria-label={title} onSubmit={(event) => void submit(event)}>
        <fieldset disabled={busy || needsRefresh} className="wearbase-operation-fields">
          {initial.kind === "delete" ? <p>删除「{name}」的登记记录。</p> : (
            <Field label={initial.kind === "bucket" ? "存储桶名称" : "位置名称"} htmlFor="storage-catalog-name" required>
              <input id="storage-catalog-name" className="input" required maxLength={initial.kind === "bucket" ? 63 : 100}
                value={name} onChange={(event) => setName(event.target.value)} />
            </Field>
          )}
          {initial.kind === "bucket" ? (
            <>
              <Field label="供应商" htmlFor="storage-catalog-provider" required>
                <select id="storage-catalog-provider" className="select" required value={provider}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === "OSS" || value === "COS" || value === "") setProvider(value);
                  }}>
                  <option value="">选择供应商</option>
                  {providers.map((entry) => <option key={entry} value={entry}>{providerNames[entry]}</option>)}
                </select>
              </Field>
              <Field label="地域" htmlFor="storage-catalog-region" required>
                <input id="storage-catalog-region" className="input" autoCapitalize="none" required maxLength={32} value={region}
                  onChange={(event) => setRegion(event.target.value)} />
              </Field>
            </>
          ) : null}
          {initial.kind === "location" ? (
            <>
              <Field label="存储桶" htmlFor="storage-catalog-bucket" required>
                <select id="storage-catalog-bucket" className="select" required value={bucketId} onChange={(event) => setBucketId(event.target.value)}>
                  <option value="">选择存储桶</option>
                  {current.buckets.map((bucket) => <option key={bucket.id} value={bucket.id}>{bucket.name} · {providerNames[bucket.provider]}</option>)}
                </select>
              </Field>
              <Field label="对象前缀" htmlFor="storage-catalog-prefix" hint="相对路径。留空使用桶根目录。">
                <input id="storage-catalog-prefix" className="input" maxLength={512} value={prefix}
                  onChange={(event) => setPrefix(event.target.value)} />
              </Field>
            </>
          ) : null}
        </fieldset>
      </form>
    </OperationDrawer>
  );
}

export function StorageCatalog({ kind, canWrite, tabs }: {
  kind: "buckets" | "locations"; canWrite: boolean; tabs: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const key = useSessionQueryKey(["storage-topology"]);
  const providerKey = useSessionQueryKey(["integration-providers", "storage"]);
  const query = useQuery({ queryKey: key, queryFn: () => integrationApi.getStorageTopology(), retry: false });
  const providerQuery = useQuery({
    queryKey: providerKey, queryFn: () => integrationApi.listProviders("storage"), enabled: canWrite && kind === "buckets", retry: false,
  });
  const [editor, setEditor] = useState<Editor>();
  const [feedback, setFeedback] = useState("");
  const view = query.data;
  const providers = providerQuery.data?.providers.filter((entry): entry is StorageProvider => entry === "OSS" || entry === "COS") ?? [];
  const buckets = kind === "buckets";
  const label = buckets ? "存储桶" : "存储位置";
  const rows = (buckets ? view?.buckets : view?.locations) ?? [];
  const columns = buckets ? ["实际桶名", "桶所属供应商", "桶地域"] : ["位置名称", "目标存储桶", "对象前缀"];
  const ready = buckets ? providers.length > 0 : Boolean(view?.buckets.length);

  function refresh() {
    return queryClient.fetchQuery({ queryKey: key, queryFn: () => integrationApi.getStorageTopology(true), staleTime: 0 });
  }

  async function save(change: Partial<SaveStorageTopologyRequest>) {
    const next = await integrationApi.saveStorageTopology(change);
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData(key, next);
    setEditor(undefined);
    setFeedback("存储配置已保存。");
  }

  function open(next: Editor) {
    setFeedback("");
    setEditor(next);
  }

  const onRetry = () => { void refresh().catch(() => {}); };
  return (
    <>
      <ConfigurationList<StorageBucket | StorageLocation> label={label} tabs={tabs} items={rows} columns={canWrite ? [...columns, "操作"] : columns}
        loading={query.isLoading} pending={query.isFetching} error={query.error} onRetry={onRetry}
        actions={<>
          <Button variant="secondary" className="wearbase-config-icon" aria-label="刷新存储配置" title="重新读取"
            disabled={blocked} loading={query.isFetching} onClick={onRetry}><RefreshCw size={16} aria-hidden="true" /></Button>
          {canWrite && ready ? <Button className="wearbase-config-icon" aria-label={`新增${label}`} title={`新增${label}`}
            disabled={blocked} onClick={() => open({ kind: buckets ? "bucket" : "location" })}>
            <Plus size={16} aria-hidden="true" />
          </Button> : null}
        </>}
        feedback={feedback || (canWrite && buckets && providerQuery.error) ? <>
          {feedback ? <p role="status">{feedback}</p> : null}
          {canWrite && buckets && providerQuery.error ? <Alert kind="warning">无法读取供应商。
            <Button variant="secondary" disabled={blocked} onClick={() => { void providerQuery.refetch(); }}>重试</Button>
          </Alert> : null}
        </> : undefined}
        empty={<>
          <h2>{buckets ? "暂无存储桶" : "暂无命名存储位置"}</h2>
          {!buckets && canWrite && !view?.buckets.length ? <>
            <p>先新增存储桶，再添加存储位置。</p>
            <Link to={{ search: "?tab=buckets" }}>前往存储桶</Link>
          </> : null}
        </>}
        renderRow={(row) => {
          const bucket = "provider" in row;
          const referenced = bucket ? undefined : view?.buckets.find((entry) => entry.id === row.bucketId);
          const inUse = bucket && view?.locations.some((item) => item.bucketId === row.id);
          return (
            <tr key={row.id} role="row">
              <td role="cell"><strong>{row.name}</strong>{!bucket ? <small><code>{row.id}</code></small> : null}</td>
              <td role="cell" data-label={bucket ? "桶所属供应商" : "目标存储桶"}>
                {bucket ? providerNames[row.provider] : referenced ? `${referenced.name} · ${referenced.provider}` : "存储桶不可用"}
              </td>
              <td role="cell" data-label={bucket ? "桶地域" : "对象前缀"}>{bucket ? row.region : row.prefix ?? "桶根路径"}</td>
              {canWrite ? <td role="cell" className="wearbase-config-row-actions">
                <Button variant="ghost" className="wearbase-config-icon" aria-label={`编辑 ${row.name}`}
                  title="编辑" disabled={blocked || (bucket && !ready)}
                  onClick={() => open(bucket ? { kind: "bucket", record: row } : { kind: "location", record: row })}>
                  <Pencil size={16} aria-hidden="true" />
                </Button>
                <Button variant="ghost" className="wearbase-config-icon" aria-label={`删除 ${row.name}`}
                  title={inUse ? "存储桶仍被位置引用" : "删除"} disabled={blocked || inUse}
                  onClick={() => open({ kind: "delete", name: row.name, change: bucket ? { deleteBucketId: row.id } : { deleteLocationId: row.id } })}>
                  <Trash2 size={16} aria-hidden="true" />
                </Button>
              </td> : null}
            </tr>
          );
        }} />
      {editor && view && canWrite ? <StorageEditor editor={editor} view={view} providers={providers}
        save={save} refresh={refresh} close={() => setEditor(undefined)} /> : null}
    </>
  );
}
