import { useState, type FormEvent } from "react";
import { integrationApi, type IntegrationSection } from "../../api/integrations";
import { ApiError } from "../../api/errors";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { RateLimitNotice } from "../../components/RateLimitNotice";
import type { IntegrationResult } from "../../generated";

export const providerNames = {
  INTEGRATION_PROVIDER_UNSPECIFIED: "未知提供方",
  OSS: "阿里云 OSS",
  COS: "腾讯云 COS",
  AWS_SMS: "AWS 短信",
  AMAZON_SES: "Amazon SES 邮件",
};

const statusNames: Record<string, string> = { PENDING: "待确认", SUCCEEDED: "成功", FAILED: "失败" };
const operationNames: Record<string, string> = { GET: "读回对象", PUT: "写入对象", SEND: "通知测试" };
const failureNames: Record<string, string> = {
  outside_test_space: "目标超出测试空间",
  provider_rejected: "提供方拒绝请求",
  provider_unavailable: "暂时无法确认提供方结果",
  request_changed: "提交前权限或通道配置已变化",
  object_too_large: "对象超过测试大小上限",
  simulated_delivery_failed: "沙箱返回模拟投递失败",
};
const inputNames: Record<string, string> = {
  objectKey: "对象键",
  content: "测试内容",
  target: "模拟收件目标",
  credentialRef: "凭据引用",
  templateId: "模板 ID",
  subject: "邮件主题",
  text: "纯文本正文",
  html: "HTML 正文",
  variables: "模板变量",
};
function labelFor(values: Record<string, string>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
}

const resultTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

export function ResultSummary({ result }: { result: IntegrationResult }) {
  return (
    <dl className="integration-result" aria-label="测试结果">
      <div><dt>记录 ID</dt><dd className="mono">{result.recordId}</dd></div>
      <div><dt>提供方</dt><dd>{providerNames[result.provider]}</dd></div>
      <div><dt>操作</dt><dd>{operationNames[result.operation] ?? result.operation}</dd></div>
      <div><dt>状态</dt><dd>{statusNames[result.status] ?? result.status}</dd></div>
      <div><dt>时间</dt><dd><time dateTime={result.occurredAt}>{resultTime.format(new Date(result.occurredAt))}</time></dd></div>
      {result.target ? <div><dt>目标</dt><dd>{result.target}</dd></div> : null}
      {result.failureReason ? <div><dt>失败原因</dt><dd>{labelFor(failureNames, result.failureReason) ?? result.failureReason}</dd></div> : null}
    </dl>
  );
}

export function IntegrationError({ error, onRecord }: {
  error: unknown;
  onRecord?: (id: string) => void;
}) {
  if (!error) return null;
  if (!(error instanceof ApiError)) return <Alert kind="error">操作失败，请核对后重试。</Alert>;
  if (error.isRateLimited()) return <RateLimitNotice error={error} />;
  const details = error.data as { integrationRecordId?: unknown } | undefined;
  const recordId = error.hasApprovedEnvelope() && typeof details?.integrationRecordId === "string" &&
    /^[a-z0-9_.:-]{1,128}$/i.test(details.integrationRecordId) ? details.integrationRecordId : undefined;
  const fields = [...new Set(error.fieldErrors().map(({ field }) => labelFor(inputNames, field.split(".")[0])).filter(Boolean))];
  const message = error.isNotFound() ? "找不到该记录，记录可能已过期。"
    : fields.length ? `请检查${fields.join("、")}。` : error.userMessage();
  return (
    <>
      <Alert kind="error">{message}{recordId ? ` 记录 ID 为 ${recordId}。` : null}</Alert>
      {onRecord && recordId ? <Button variant="secondary" onClick={() => onRecord(recordId)}>填入记录 ID</Button> : null}
    </>
  );
}

export function ResultLookup({ section, recordId, onRecordId }: {
  section: IntegrationSection;
  recordId: string;
  onRecordId: (id: string) => void;
}) {
  const { blocked } = useRateLimit();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<IntegrationResult | null>(null);

  async function search(event: FormEvent) {
    event.preventDefault();
    const id = recordId.trim();
    if (busy || blocked || !id) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await integrationApi.getResult(section, id));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" aria-label="按记录 ID 查询" onSubmit={(event) => void search(event)}>
      <div className="card__body">
        <h2>测试结果查询</h2>
        <Field label="记录 ID" htmlFor="integration-result-id" required>
          <input id="integration-result-id" className="input" required maxLength={128} disabled={busy}
            value={recordId} onChange={(event) => { onRecordId(event.target.value); setResult(null); setError(null); }} />
        </Field>
        <Button type="submit" loading={busy} disabled={blocked || !recordId.trim()}>查询结果</Button>
        <IntegrationError error={error} />
        {result?.recordId === recordId.trim() ? <ResultSummary result={result} /> : null}
      </div>
    </form>
  );
}
