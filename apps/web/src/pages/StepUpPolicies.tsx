import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { ListStepUpPoliciesResponse, StepUpOperation, StepUpPolicyItem } from "../api/types";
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

const names: Record<StepUpOperation, string | null> = {
  STEP_UP_OPERATION_UNSPECIFIED: null,
  SET_AWS_SMS_CONFIG: null,
  SET_AMAZON_SES_CONFIG: null,
  ASSIGN_ROLE: "分配用户角色",
  SET_ROLE_PERMISSIONS: "修改角色权限",
  SET_OSS_CONFIG: "保存 OSS 配置",
  SET_COS_CONFIG: "保存 COS 配置",
  SET_ALIYUN_SMS_CONFIG: "保存阿里云短信配置",
  SET_TENCENT_SMS_CONFIG: "保存腾讯云短信配置",
  SET_SMTP_CONFIG: "保存 SMTP 邮件配置",
};

interface PolicyDraft {
  revision: string;
  required: boolean;
  seconds: string;
}

function PolicyForm({ policy, name, onSave, onRead, onForbidden }: {
  policy: StepUpPolicyItem;
  name: string;
  onSave: (updated: StepUpPolicyItem) => void;
  onRead: () => Promise<boolean>;
  onForbidden: () => void;
}) {
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const edit = draft ?? { revision: policy.revision, required: policy.required, seconds: String(policy.ttlSeconds) };
  const { required, seconds } = edit;
  const stale = edit.revision !== policy.revision;
  const ttlSeconds = Number(seconds);
  const inputId = `step-up-ttl-${policy.operation}`;

  async function read() {
    setBusy(true);
    const readOk = await onRead();
    setNeedsRead(!readOk);
    if (readOk) setDraft(null);
    setNotice(readOk ? "已重新读取策略，请核对当前设置。" : "重新读取失败，请重试。");
    setBusy(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || blocked || needsRead || stale) return;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
      setNotice("请输入 30 至 600 秒之间的整数。");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.setStepUpPolicy({
        operation: policy.operation, required, ttlSeconds, expectedRevision: edit.revision,
      });
      setDraft(null);
      onSave(updated);
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) {
        onForbidden();
      } else if (error instanceof ApiError && (error.isRevisionConflict() || error.isUncertainOutcome())) {
        setNeedsRead(true);
        setNotice("请重新读取当前策略后再保存。");
      } else {
        setNotice(error instanceof ApiError ? error.userMessage() : "保存失败，请重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" aria-label={name} onSubmit={(event) => void save(event)}>
      <div className="card__body">
        <h2>{name}</h2>
        {notice ? <Alert kind="warning">{notice}</Alert> : null}
        {stale ? <Alert kind="warning">此策略已变更，请重新读取后编辑。</Alert> : null}
        <div className="field">
          <label>
            <input type="checkbox" checked={required} disabled={busy || needsRead || stale}
              onChange={(event) => setDraft({ ...edit, required: event.target.checked })} /> 要求逐笔验证
          </label>
        </div>
        <Field label="票据有效期（秒）" htmlFor={inputId} required>
          <input id={inputId} className="input" type="number" min={30} max={600} step={1}
            value={seconds} disabled={busy || needsRead || stale}
            onChange={(event) => setDraft({ ...edit, seconds: event.target.value })} required />
        </Field>
        {needsRead || stale ? (
          <Button variant="secondary" loading={busy} onClick={() => void read()}>重新读取策略</Button>
        ) : (
          <Button type="submit" loading={busy} disabled={blocked || (required === policy.required && ttlSeconds === policy.ttlSeconds)}>保存策略</Button>
        )}
      </div>
    </form>
  );
}

export function StepUpPolicies() {
  const queryClient = useQueryClient();
  const { refresh } = useSession();
  const key = useSessionQueryKey(["step-up-policies"]);
  const [notice, setNotice] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const query = useQuery({ queryKey: key, queryFn: () => api.listStepUpPolicies(), retry: false });

  function handleForbidden() {
    setForbidden(true);
    queryClient.removeQueries({ queryKey: key });
    void refresh();
  }

  async function read() {
    try {
      await queryClient.fetchQuery({
        queryKey: key, queryFn: () => api.listStepUpPolicies({ manual: true }), staleTime: 0,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isPermissionDenied()) handleForbidden();
      return false;
    }
  }

  function save(updated: StepUpPolicyItem) {
    queryClient.setQueryData<ListStepUpPoliciesResponse>(key, (current) => current && {
      items: current.items.map((item) => item.operation === updated.operation ? updated : item),
    });
    setNotice("策略已保存");
  }

  if (forbidden || (query.error instanceof ApiError && query.error.isPermissionDenied())) {
    return <ForbiddenPage />;
  }

  return (
    <>
      <PageHeader title="二次验证策略" />
      <RateLimitAlert />
      {notice ? <Alert kind="success">{notice}</Alert> : null}
      <ListState loading={query.isLoading} error={query.data ? null : query.error} onRetry={() => void read()}>
        {query.data?.items.map((item) => {
          const name = names[item.operation];
          return name ? <PolicyForm key={item.operation} policy={item}
            name={name} onSave={save} onRead={read} onForbidden={handleForbidden} /> : null;
        })}
      </ListState>
    </>
  );
}
