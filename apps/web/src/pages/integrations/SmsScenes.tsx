import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Pencil, Plus, RefreshCw } from "lucide-react";
import { ApiError } from "../../api/errors";
import { integrationApi } from "../../api/integrations";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { ConfigurationList } from "./ConfigurationList";
import type { IntegrationTemplate, ListSmsScenesResponse, SaveSmsSceneRequest, SmsScene } from "../../generated";
import { OperationDrawer } from "./OperationDrawer";
import { SmsSceneTest } from "./SmsSceneTest";
import { providerNames } from "./ResultLookup";

const labels: Record<string, string> = {
  "scene.name": "请输入有效且未重复的场景名称。",
  "scene.templateId": "请选择正文中仅使用 {{code}} 变量的已登记模板。",
  "scene.ttlSeconds": "有效期须为 30 至 1800 秒。",
  "scene.resendSeconds": "重发间隔须为 1 秒至有效期。",
  "scene.maxAttempts": "最多错误次数须为 1 至 10 次。",
};

function templateKey(template: Pick<IntegrationTemplate, "provider" | "templateId">) {
  return `${template.provider}:${template.templateId}`;
}

function SceneEditor({ item, templates, close, save, refresh }: {
  item?: SmsScene;
  templates: IntegrationTemplate[];
  close: () => void;
  save: (body: SaveSmsSceneRequest) => Promise<void>;
  refresh: () => Promise<void>;
}) {
  const { blocked } = useRateLimit();
  const formId = useId();
  const [name, setName] = useState(item?.name ?? "");
  const [templateId, setTemplateId] = useState(item ? templateKey(item) : "");
  const [ttl, setTtl] = useState(item?.ttlSeconds ?? 300);
  const [resend, setResend] = useState(item?.resendSeconds ?? 60);
  const [maxAttempts, setMaxAttempts] = useState(item?.maxAttempts ?? 5);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const selected = templates.find((template) => templateKey(template) === templateId);
  const ready = Boolean(name.trim() && selected && ttl >= 30 && ttl <= 1800 && resend >= 1 &&
    resend <= ttl && maxAttempts >= 1 && maxAttempts <= 10);
  const needsRefresh = error instanceof ApiError && (error.isRevisionConflict() || error.isUncertainOutcome());
  const message = error instanceof ApiError ? labels[error.fieldErrors()[0]?.field ?? ""] ?? error.userMessage()
    : error ? "保存失败，请重试。" : null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !ready || busy || blocked || needsRefresh) return;
    setBusy(true);
    setError(null);
    try {
      await save({ expectedRevision: item?.revision ?? "0", scene: {
        id: item?.id, name: name.trim(), provider: selected.provider, templateId: selected.templateId,
        ttlSeconds: ttl, resendSeconds: resend, maxAttempts, revision: undefined,
      } });
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    try {
      await refresh();
      close();
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  return (
    <OperationDrawer className="wearbase-config-drawer" title={item ? "编辑验证码场景" : "新增验证码场景"}
      subtitle={item?.name} onClose={close} busy={busy} footer={<>
        <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
        {needsRefresh ? (
          <Button loading={busy} disabled={blocked} onClick={() => void reload()}>重新读取场景</Button>
        ) : <Button type="submit" form={formId} loading={busy} disabled={blocked || !ready}>保存场景</Button>}
      </>}>
      {message ? <Alert kind="error">{message}</Alert> : null}
      <form id={formId} aria-label="验证码场景配置" onSubmit={(event) => void submit(event)}>
        <fieldset className="wearbase-operation-fields" disabled={busy || needsRefresh}>
          <Field label="场景名称" htmlFor="sms-scene-name" required>
            <input id="sms-scene-name" className="input" required maxLength={128} value={name}
              onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="验证码模板" htmlFor="sms-scene-template" required>
            <select id="sms-scene-template" className="select" required value={templateId}
              onChange={(event) => setTemplateId(event.target.value)}>
              <option value="">选择验证码模板</option>
              {templates.map((template) => (
                <option key={templateKey(template)} value={templateKey(template)}>
                  {template.templateId} · {providerNames[template.provider]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="有效期（秒）" htmlFor="sms-scene-ttl" required>
            <input id="sms-scene-ttl" className="input" required type="number" min={30} max={1800} value={ttl || ""}
              onChange={(event) => setTtl(event.target.valueAsNumber)} />
          </Field>
          <Field label="重发间隔（秒）" htmlFor="sms-scene-resend" required>
            <input id="sms-scene-resend" className="input" required type="number" min={1} max={ttl || undefined} value={resend || ""}
              onChange={(event) => setResend(event.target.valueAsNumber)} />
          </Field>
          <Field label="最多错误次数" htmlFor="sms-scene-attempts" required>
            <input id="sms-scene-attempts" className="input" required type="number" min={1} max={10} value={maxAttempts || ""}
              onChange={(event) => setMaxAttempts(event.target.valueAsNumber)} />
          </Field>
        </fieldset>
      </form>
    </OperationDrawer>
  );
}

export function SmsScenes({ canWrite, tabs }: { canWrite: boolean; tabs: ReactNode }) {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const key = useSessionQueryKey(["sms-scenes"]);
  const query = useQuery({ queryKey: key, queryFn: () => integrationApi.listSmsScenes(), retry: false });
  const [editor, setEditor] = useState<{ item?: SmsScene }>();
  const [testing, setTesting] = useState<SmsScene>();
  const [notice, setNotice] = useState("");
  const templates = query.data?.templates ?? [];
  const items = query.data?.items ?? [];
  const canTest = query.data?.fixtureTestsAvailable === true;
  const columns = ["场景名称", "验证码模板", "有效期", "重发间隔", "最多错误次数"];

  async function refresh() {
    await queryClient.fetchQuery({ queryKey: key, queryFn: () => integrationApi.listSmsScenes(true), staleTime: 0 });
  }

  async function save(body: SaveSmsSceneRequest) {
    const scene = await integrationApi.saveSmsScene(body);
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<ListSmsScenesResponse>(key, (current) => current && ({
      ...current, items: [...current.items.filter((item) => item.id !== scene.id), scene],
    }));
    setEditor(undefined);
    setNotice("验证码场景已保存。");
  }

  function open(item?: SmsScene) {
    setNotice("");
    setEditor({ item });
  }

  const onRetry = () => { void refresh().catch(() => {}); };
  return <>
    <ConfigurationList label="验证码场景" tabs={tabs} items={items}
      columns={canWrite || canTest ? [...columns, "操作"] : columns}
      loading={query.isLoading} pending={query.isFetching} error={query.error} onRetry={onRetry}
      actions={<>
        <Button variant="secondary" className="wearbase-config-icon" aria-label="刷新验证码场景" title="重新读取"
          disabled={blocked} loading={query.isFetching} onClick={onRetry}><RefreshCw size={16} aria-hidden="true" /></Button>
        {canWrite && templates.length > 0 ? <Button className="wearbase-config-icon" aria-label="新增验证码场景"
          title="新增验证码场景" disabled={blocked} onClick={() => open()}><Plus size={16} aria-hidden="true" /></Button> : null}
      </>}
      feedback={notice ? <p role="status">{notice}</p> : undefined}
      empty={<>
        <h2>暂无验证码场景</h2>
        {!templates.length && canWrite ? <>
          <p>先保存一个仅使用 <code>{"{{code}}"}</code> 变量的短信模板。</p>
          <Link to={{ search: "?tab=templates" }}>前往短信模板</Link>
        </> : null}
      </>}
      renderRow={(scene) => (
        <tr key={scene.id} role="row">
          <td role="cell"><strong>{scene.name}</strong><small><code>{scene.id}</code></small></td>
          <td role="cell" data-label="验证码模板"><span>{scene.templateId} · {providerNames[scene.provider]}</span></td>
          <td role="cell" data-label="有效期">{scene.ttlSeconds} 秒</td>
          <td role="cell" data-label="重发间隔">{scene.resendSeconds} 秒</td>
          <td role="cell" data-label="最多错误次数">{scene.maxAttempts} 次</td>
          {canWrite || canTest ? <td role="cell" className="wearbase-config-row-actions">
            {canWrite ? <Button variant="ghost" className="wearbase-config-icon" aria-label={`编辑 ${scene.name}`}
              title="编辑" disabled={blocked} onClick={() => open(scene)}><Pencil size={16} aria-hidden="true" /></Button> : null}
            {canTest ? <Button variant="ghost" className="wearbase-config-icon" aria-label={`测试 ${scene.name}`}
              title="验证码测试" disabled={blocked} onClick={() => setTesting(scene)}><FlaskConical size={16} aria-hidden="true" /></Button> : null}
          </td> : null}
        </tr>
      )} />
    {editor && canWrite ? <SceneEditor item={editor.item} templates={templates} save={save}
      refresh={refresh} close={() => setEditor(undefined)} /> : null}
    {canTest && testing?.id ? <SmsSceneTest id={testing.id} name={testing.name} close={() => setTesting(undefined)} /> : null}
  </>;
}
