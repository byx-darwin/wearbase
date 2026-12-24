import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Eye, Pencil, Plus, RefreshCw } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../../api/errors";
import { integrationApi, validProviderTemplateId, type NotificationProvider } from "../../api/integrations";
import { useRefreshAfterWrite, useSessionQueryKey } from "../../auth/queryKeys";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { Field } from "../../components/Field";
import { ConfigurationList } from "./ConfigurationList";
import type { IntegrationResult, IntegrationTemplate, NotificationPreview } from "../../generated";
import { OperationDrawer } from "./OperationDrawer";
import { IntegrationError, providerNames, ResultSummary } from "./ResultLookup";

const previewElements = new Set([
  "a", "b", "blockquote", "br", "caption", "code", "dd", "div", "dl", "dt", "em", "h1", "h2",
  "h3", "h4", "h5", "h6", "hr", "i", "li", "ol", "p", "pre", "small", "span", "strong",
  "table", "tbody", "td", "th", "thead", "tr", "u", "ul",
]);

function previewDocument(html: string): string {
  // The template is inert while parsing. Removing navigation and active HTML before insertion
  // prevents a link or a meta refresh from navigating the isolated frame.
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll("*")) {
    if (element.namespaceURI !== "http://www.w3.org/1999/xhtml" || !previewElements.has(element.localName)) {
      element.remove();
    } else {
      for (const attribute of [...element.attributes]) {
        if (!["style", "colspan", "rowspan", "dir", "lang"].includes(attribute.name)) {
          element.removeAttributeNode(attribute);
        }
      }
    }
  }
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">${template.innerHTML}`;
}

function TemplateEditor({ provider, template, onSaved, onClose, onRefresh }: {
  provider: NotificationProvider;
  template?: IntegrationTemplate;
  onSaved: (template: IntegrationTemplate) => Promise<void>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  const { blocked } = useRateLimit();
  const formId = useId();
  const [templateId, setTemplateId] = useState(template?.templateId ?? "");
  const [providerTemplateId, setProviderTemplateId] = useState(template?.providerTemplateId ?? "");
  const [subject, setSubject] = useState(template?.subject ?? "");
  const [text, setText] = useState(template?.text ?? "");
  const [html, setHtml] = useState(template?.html ?? "");
  const [declarations, setDeclarations] = useState((template?.variables ?? []).join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const email = provider === "SMTP";
  const cloudTemplate = email ? undefined : providerTemplateId.trim();
  const ready = templateId.trim() && validProviderTemplateId(provider, cloudTemplate) &&
    (email ? subject.trim() && (text.trim() || html.trim()) : text.trim());

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready || blocked || busy || needsRefresh) return;
    setBusy(true);
    setError(null);
    try {
      const value = await integrationApi.saveTemplate(provider, {
        expectedRevision: template?.revision ?? "0",
        template: {
          provider,
          templateId: templateId.trim(),
          subject: email ? subject : undefined,
          text: text || undefined,
          html: email && html ? html : undefined,
          variables: declarations.split(",").map((name) => name.trim()).filter(Boolean),
          revision: undefined,
          providerTemplateId: cloudTemplate,
        },
      });
      await onSaved(value);
    } catch (failure) {
      setError(failure);
      if (failure instanceof ApiError && (failure.isUncertainOutcome() || failure.isRevisionConflict())) setNeedsRefresh(true);
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    setBusy(true);
    try {
      await onRefresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <OperationDrawer className="wearbase-config-drawer" title={template ? "编辑模板" : "新增模板"}
      subtitle={template?.templateId ?? providerNames[provider]} onClose={onClose} busy={busy} footer={<>
        <Button variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
        <Button type="submit" form={formId} loading={busy} disabled={blocked || !ready || needsRefresh}>保存模板</Button>
      </>}>
      <form id={formId} aria-label="编辑通知模板" onSubmit={(event) => void save(event)}>
        <IntegrationError error={error} />
        {needsRefresh ? (
          <Alert kind="warning">
            请重新读取模板并核对当前内容后再保存。
            <div><Button variant="secondary" loading={busy} disabled={blocked} onClick={() => void refresh()}>重新读取模板</Button></div>
          </Alert>
        ) : null}
        <Field label="模板 ID" htmlFor="notification-template-id" required>
          <input id="notification-template-id" className="input" disabled={busy || Boolean(template)}
            required maxLength={64} value={templateId} onChange={(event) => setTemplateId(event.target.value)} />
        </Field>
        {!email ? (
          <Field label="云端模板 ID" htmlFor="notification-cloud-template-id" required
            hint={provider === "ALIYUN_SMS" ? "填写审核通过的阿里云模板 ID，例如 SMS_123456。" : "填写审核通过的腾讯云纯数字模板 ID。"}>
            <input id="notification-cloud-template-id" className="input" disabled={busy} required
              aria-describedby="notification-cloud-template-id-hint" autoCapitalize="none"
              maxLength={provider === "ALIYUN_SMS" ? 28 : 24} inputMode={provider === "TENCENT_SMS" ? "numeric" : undefined}
              value={providerTemplateId} onChange={(event) => setProviderTemplateId(event.target.value)} />
          </Field>
        ) : null}
        {email ? (
          <Field label="邮件主题" htmlFor="notification-template-subject" required>
            <input id="notification-template-subject" className="input" disabled={busy}
              required maxLength={255} value={subject} onChange={(event) => setSubject(event.target.value)} />
          </Field>
        ) : null}
        <Field label={email ? "纯文本正文" : "短信预览正文"} htmlFor="notification-template-text" required={!email}
          hint={email ? undefined : "填写云端审核模板的正文供预览，变量写成 {{name}}。发送时由云端模板生成实际短信。"}>
          <textarea id="notification-template-text" className="textarea" disabled={busy}
            aria-describedby={email ? undefined : "notification-template-text-hint"}
            required={!email} rows={4} maxLength={16384} value={text} onChange={(event) => setText(event.target.value)} />
        </Field>
        {email ? (
          <Field label="HTML 正文" htmlFor="notification-template-html">
            <textarea id="notification-template-html" className="textarea" disabled={busy}
              rows={5} maxLength={32768} value={html} onChange={(event) => setHtml(event.target.value)} />
          </Field>
        ) : null}
        <Field label="变量名称" htmlFor="notification-template-variables"
          hint={provider === "TENCENT_SMS" ? "按腾讯云模板的占位顺序填写，用逗号分隔。" : "用逗号分隔，例如 name, orderId。"}>
          <input id="notification-template-variables" className="input" disabled={busy}
            aria-describedby="notification-template-variables-hint"
            maxLength={1024} value={declarations} onChange={(event) => setDeclarations(event.target.value)} />
        </Field>
      </form>
    </OperationDrawer>
  );
}

function TemplateTest({ template, canSend, onRecord }: {
  template: IntegrationTemplate;
  canSend: boolean;
  onRecord?: (id: string) => void;
}) {
  const { blocked } = useRateLimit();
  const [values, setValues] = useState<Record<string, string>>({});
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<NotificationPreview | null>(null);
  const [result, setResult] = useState<IntegrationResult | null>(null);
  // Keep the operation identity only in this form. Never persist recipients or template values.
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const [sendError, setSendError] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const names = template.variables ?? [];
  const valuesReady = names.every((name) => Object.prototype.hasOwnProperty.call(values, name));
  const email = template.provider === "SMTP";
  const destination = target.trim();
  const mobile = /^(?:\+86)?(1[0-9]{10})$/.exec(destination)?.[1];
  const recipient = email ? destination : mobile && `+86${mobile}`;
  const request = { provider: template.provider, templateId: template.templateId, variables: values };

  async function previewTemplate() {
    if (!valuesReady || blocked || busy) return;
    setBusy(true);
    setSendError(false);
    setError(null);
    setPreview(null);
    try {
      setPreview(await integrationApi.preview(request));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function sendTest(event: FormEvent) {
    event.preventDefault();
    if (!canSend || !valuesReady || !recipient || blocked || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const input = { ...request, target: recipient };
      const body = JSON.stringify(input);
      if (attempt.current?.body !== body) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        attempt.current = { body, key: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") };
      }
      const reply = await integrationApi.send({ ...input, idempotencyKey: attempt.current.key });
      if (reply.status !== "PENDING") attempt.current = null;
      setResult(reply);
      onRecord?.(reply.recordId);
    } catch (failure) {
      setSendError(true);
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={email ? "邮件测试" : "短信测试"} onSubmit={(event) => void sendTest(event)}>
      <h3>{email ? "模板预览与邮件测试" : "模板预览与短信测试"}</h3>
      {names.map((name, index) => (
        <Field key={name} label={name} htmlFor={`notification-variable-${index}`}>
          <input id={`notification-variable-${index}`} className="input" disabled={busy} maxLength={1024}
            value={Object.prototype.hasOwnProperty.call(values, name) ? values[name] : ""}
            onChange={(event) => { setValues({ ...values, [name]: event.target.value }); setPreview(null); }} />
        </Field>
      ))}
      <Button variant="secondary" disabled={!valuesReady || blocked || busy} onClick={() => void previewTemplate()}>预览模板</Button>
      {preview ? (
        <div className="integration-preview">
          {preview.subject ? <p><strong>主题</strong> {preview.subject}</p> : null}
          {preview.text ? <pre className="integration-payload" aria-label="纯文本预览">{preview.text}</pre> : null}
          {preview.html ? <iframe className="integration-preview__frame" title="邮件 HTML 预览" sandbox=""
            referrerPolicy="no-referrer" srcDoc={previewDocument(preview.html)} /> : null}
        </div>
      ) : null}
      {canSend ? (
        <>
          <Field label={email ? "测试邮箱" : "测试手机号"} htmlFor="notification-test-target"
            hint={email ? "仅支持预发布部署白名单中的测试邮箱。试发会提交真实邮件。" : "仅支持预发布部署白名单中的中国大陆测试号码（11 位，可加 +86）。试发会到达真实手机。"} required>
            <input id="notification-test-target" className="input" type={email ? "email" : "tel"} required
              aria-describedby="notification-test-target-hint" disabled={busy} maxLength={email ? 254 : 16}
              value={target} onChange={(event) => setTarget(event.target.value)} />
          </Field>
          <Button type="submit" loading={busy} disabled={!valuesReady || !recipient || blocked}>
            {email ? "发送测试邮件" : "发送测试短信"}
          </Button>
        </>
      ) : null}
      <IntegrationError error={error} onRecord={onRecord} sendChannel={sendError ? (email ? "邮件" : "短信") : undefined} />
      {result ? <ResultSummary result={result} /> : null}
    </form>
  );
}

export function NotificationTest({ provider, canManage, canSend, tabs, providerControl, resultLookup, onRecord }: {
  provider: NotificationProvider;
  canManage: boolean;
  canSend: boolean;
  tabs: ReactNode;
  providerControl: ReactNode;
  resultLookup: ReactNode;
  onRecord?: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const refreshAfterWrite = useRefreshAfterWrite();
  const queryKey = useSessionQueryKey(["notification-templates", provider]);
  const query = useQuery({ queryKey, queryFn: () => integrationApi.listTemplates(provider), retry: false });
  const [selected, setSelected] = useState<string>();
  const [editor, setEditor] = useState<{ id?: string }>();
  const [notice, setNotice] = useState("");
  const [readError, setReadError] = useState<unknown>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const templates = query.data?.items ?? [];
  const current = templates.find((template) => template.templateId === selected);
  const editingTemplate = templates.find((template) => template.templateId === editor?.id);
  const isSms = provider !== "SMTP";

  async function refresh() {
    setReadError(null);
    await queryClient.fetchQuery({
      queryKey, queryFn: () => integrationApi.listTemplates(provider, true), staleTime: 0,
    });
    setEditorVersion((version) => version + 1);
  }

  async function saved(value: IntegrationTemplate) {
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, {
      items: [...templates.filter((template) => template.templateId !== value.templateId), value],
    });
    setEditor(undefined);
    setNotice("模板已保存。");
    if (isSms) refreshAfterWrite("sms-scenes");
  }

  const onRetry = () => { void refresh().catch(setReadError); };
  return (
    <>
      <ConfigurationList label="通知模板" tabs={tabs} items={templates}
        columns={["模板名称", "所属通知渠道", isSms ? "云端模板 ID" : "邮件主题", "操作"]}
        loading={query.isLoading} pending={query.isFetching} error={query.error} onRetry={onRetry}
        feedback={notice || readError ? <>
          {notice ? <p role="status">{notice}</p> : null}
          <IntegrationError error={readError} />
        </> : undefined}
        actions={<>
          {providerControl}
          <Button variant="secondary" className="wearbase-config-icon" aria-label="重新读取模板"
            title="重新读取" disabled={blocked} loading={query.isFetching} onClick={onRetry}>
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
          {canManage && query.data ? (
            <Button className="wearbase-config-icon" aria-label="新增模板" title={isSms ? "新增短信模板" : "新增邮件模板"}
              onClick={() => { setNotice(""); setEditor({}); }} disabled={blocked}>
              <Plus size={16} aria-hidden="true" />
            </Button>
          ) : null}
        </>}
        empty={<h2>{isSms ? "暂无短信模板" : "暂无邮件模板"}</h2>}
        renderRow={(entry) => (
          <tr key={entry.templateId} role="row">
            <td role="cell"><strong>{entry.templateId}</strong></td>
            <td role="cell" data-label="通知渠道">{providerNames[entry.provider]}</td>
            <td role="cell" data-label={isSms ? "云端模板 ID" : "邮件主题"}>{isSms ? entry.providerTemplateId : entry.subject}</td>
            <td role="cell" className="wearbase-config-row-actions">
              {canManage ? (
                <Button variant="ghost" className="wearbase-config-icon" aria-label={`编辑 ${entry.templateId}`}
                  title="编辑模板" disabled={blocked} onClick={() => { setNotice(""); setEditor({ id: entry.templateId }); }}>
                  <Pencil size={16} aria-hidden="true" />
                </Button>
              ) : null}
              <Button variant="ghost" className="wearbase-config-icon" aria-label={`预览 ${entry.templateId}`}
                title="预览模板" onClick={() => setSelected(entry.templateId)}><Eye size={16} aria-hidden="true" /></Button>
            </td>
          </tr>
        )} />
      {current ? (
        <OperationDrawer className="wearbase-config-drawer" title="预览通知模板" subtitle={current.templateId}
          onClose={() => setSelected(undefined)}
          footer={<Button variant="secondary" onClick={() => setSelected(undefined)}>关闭</Button>}>
          {current.text ? <pre className="wearbase-config-preview-text" aria-label={isSms ? "短信正文" : "邮件正文"}>{current.text}</pre> : null}
          <TemplateTest key={`${current.templateId}:${current.revision ?? ""}`} template={current} canSend={canSend} onRecord={onRecord} />
          {resultLookup ? <div className="wearbase-config-result-form">{resultLookup}</div> : null}
        </OperationDrawer>
      ) : null}
      {editor && (editor.id === undefined || editingTemplate) ? (
        <TemplateEditor key={`${editor.id ?? ""}:${editingTemplate?.revision ?? ""}:${editorVersion}`}
          provider={provider} template={editingTemplate} onSaved={saved} onRefresh={refresh} onClose={() => setEditor(undefined)} />
      ) : null}
      {editor?.id !== undefined && !editingTemplate ? (
        <OperationDrawer className="wearbase-config-drawer" title="编辑模板" onClose={() => setEditor(undefined)}>
          <EmptyState title="当前模板已不可用" />
        </OperationDrawer>
      ) : null}
    </>
  );
}
