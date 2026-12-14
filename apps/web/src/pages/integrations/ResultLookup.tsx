import { useState, type FormEvent } from "react";
import { integrationApi, type IntegrationSection } from "../../api/integrations";
import { ApiError } from "../../api/errors";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { RateLimitNotice } from "../../components/RateLimitNotice";
import type { IntegrationProvider, IntegrationResult } from "../../generated";

export const providerNames: Record<IntegrationProvider, string> = {
  INTEGRATION_PROVIDER_UNSPECIFIED: "未知提供方",
  OSS: "阿里云 OSS",
  COS: "腾讯云 COS",
  AWS_SMS: "AWS 短信",
  ALIYUN_SMS: "阿里云短信",
  TENCENT_SMS: "腾讯云短信",
  AMAZON_SES: "Amazon SES 邮件",
  SMTP: "SMTP 邮件",
};

const statusNames: Record<string, string> = {
  PENDING: "待确认", SUCCEEDED: "成功", FAILED: "失败", ACCEPTED: "SMTP 已受理",
};
const operationNames: Record<string, string> = { GET: "读回对象", PUT: "写入对象", SEND: "通知测试" };
const failureNames: Record<string, string> = {
  outside_test_space: "目标超出测试空间",
  provider_rejected: "提供方拒绝请求",
  invalid_message: "邮件内容无效",
  provider_unavailable: "暂时无法确认提供方结果",
  request_changed: "提交前权限或通道配置已变化",
  object_too_large: "对象超过测试大小上限",
  delivery_failed: "短信投递失败",
  simulated_delivery_failed: "沙箱返回模拟投递失败",
};
const inputNames: Record<string, string> = {
  objectKey: "对象键",
  content: "测试内容",
  target: "收件目标",
  credentialRef: "凭据引用",
  storageConnection: "存储连接配置",
  "storageConnection.region": "地域",
  "storageConnection.bucket": "存储桶",
  "storageConnection.objectPrefix": "对象前缀",
  "storageConnection.credentials": "存储凭据",
  "storageConnection.credentials.accessKeyId": "Access Key ID",
  "storageConnection.credentials.secretAccessKey": "Secret Access Key",
  "storageConnection.credentials.sessionToken": "会话令牌",
  templateId: "模板 ID",
  providerTemplateId: "云端模板 ID",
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
      {result.status === "ACCEPTED" ? <div><dt>投递</dt><dd>收件箱投递状态未知</dd></div> : null}
      <div><dt>时间</dt><dd><time dateTime={result.occurredAt}>{resultTime.format(new Date(result.occurredAt))}</time></dd></div>
      {result.target ? <div><dt>目标</dt><dd>{result.target}</dd></div> : null}
      {result.failureReason ? (
        <div><dt>{result.provider === "SMTP" && result.status === "PENDING" ? "说明" : "失败原因"}</dt>
          <dd>{labelFor(failureNames, result.failureReason) ?? result.failureReason}</dd></div>
      ) : null}
    </dl>
  );
}

export function IntegrationError({ error, onRecord, sendChannel }: {
  error: unknown;
  onRecord?: (id: string) => void;
  sendChannel?: "邮件" | "短信";
}) {
  if (!error) return null;
  if (!(error instanceof ApiError)) return <Alert kind="error">操作失败，请核对后重试。</Alert>;
  if (error.isRateLimited()) return <RateLimitNotice error={error} />;
  const details = error.data as { integrationRecordId?: unknown } | undefined;
  const recordId = error.hasApprovedEnvelope() && typeof details?.integrationRecordId === "string" &&
    /^[a-z0-9_.:-]{1,128}$/i.test(details.integrationRecordId) ? details.integrationRecordId : undefined;
  const violations = error.isInvalidField() ? error.fieldErrors() : [];
  const keyConflict = violations.some((detail) => detail.field === "idempotencyKey");
  const usedByScene = violations.some((detail) => detail.field === "template" && detail.reason === "used_by_sms_scene");
  const smsNotAllowed = violations.some((detail) => detail?.field === "target" && detail.reason === "not_in_sms_test_allowlist");
  const emailNotAllowed = violations.some((detail) => detail?.field === "target" && detail.reason === "not_in_smtp_test_allowlist");
  const uncertain = sendChannel && error.isUncertainOutcome();
  const fields = violations.flatMap((detail) => {
    if (typeof detail?.field !== "string") return [];
    const label = labelFor(inputNames, detail.field) ?? labelFor(inputNames, detail.field.split(".")[0]);
    return label ? [label] : [];
  });
  const message = error.isNotFound() ? "找不到该记录，记录可能已过期。"
    : keyConflict ? "本次发送标识已失效或与原请求不符。请核对发送记录，再重新打开测试窗口。"
    : usedByScene ? "该模板已用于验证码场景。请先替换场景中的模板，再修改此模板的验证码变量。"
    : uncertain ? `${sendChannel}发送结果待确认。请先查询记录。在当前窗口以相同内容重试会沿用原发送标识。`
    : smsNotAllowed ? "该手机号未加入部署白名单。"
    : emailNotAllowed ? "该邮箱未加入部署白名单。"
    : fields.length ? `请检查${[...new Set(fields)].join("、")}。` : error.userMessage();
  return (
    <>
      <Alert kind={uncertain ? "warning" : "error"}>{message}{recordId ? ` 记录 ID 为 ${recordId}。` : null}</Alert>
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
