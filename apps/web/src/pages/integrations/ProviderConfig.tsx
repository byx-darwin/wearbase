import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { ApiError } from "../../api/errors";
import { integrationApi, type ActiveProvider } from "../../api/integrations";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { ListState } from "../../components/ListState";
import { StepUpDialog } from "../../components/StepUpDialog";
import type { IntegrationConfig, IntegrationConfigChange, ManagedSmtpConfig, ManagedStorageConfig, StorageCredentials } from "../../generated";
import { IntegrationError, providerNames } from "./ResultLookup";

const managedRef = "console-managed";
const emptyTarget = { region: "", bucket: "", objectPrefix: "" };
const emptyCredentials = { accessKeyId: "", secretAccessKey: "", sessionToken: "" };
const emptySmtpCredentials = { username: "", password: "" };
const emptySmtp = { host: "", port: "465", sender: "", senderName: "", emails: "" };
type SmtpDraft = typeof emptySmtp;
const credentialFields = [
  { key: "accessKeyId", label: "Access Key ID", maxLength: 128 },
  { key: "secretAccessKey", label: "Secret Access Key", maxLength: 256 },
  { key: "sessionToken", label: "会话令牌", maxLength: 8192 },
] as const;

type ConfigMode = "reference" | "managed";

export function ProviderConfig({ provider }: { provider: ActiveProvider }) {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const queryKey = useSessionQueryKey(["integration-config", provider]);
  const query = useQuery({ queryKey, queryFn: () => integrationApi.getConfig(provider), retry: false });
  const [selection, setSelection] = useState<string>();
  const [selectedMode, setSelectedMode] = useState<ConfigMode>();
  const [targetDraft, setTargetDraft] = useState<ManagedStorageConfig>();
  const [credentials, setCredentials] = useState(emptyCredentials);
  const [smtpDraft, setSmtpDraft] = useState<SmtpDraft>();
  const [smtpCredentials, setSmtpCredentials] = useState(emptySmtpCredentials);
  const [confirmation, setConfirmation] = useState<IntegrationConfigChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const current = query.data;
  const existingTarget = current?.managedStorage;
  const existingSmtp = current?.managedSmtp;
  const smtp = provider === "SMTP";
  const choices = current?.credentialRefs ?? [];
  const defaultMode = existingTarget || existingSmtp || (!current?.credentialRef && (smtp || choices.length === 0))
    ? "managed" : "reference";
  const managedAllowed = smtp ? current?.managedSmtpAllowed === true
    : (provider === "OSS" || provider === "COS") && current?.managedStorageAllowed === true;
  const managed = managedAllowed && (selectedMode ?? defaultMode) === "managed";
  const target = targetDraft ?? existingTarget ?? emptyTarget;
  const credentialRef = selection ?? (current?.credentialRef === managedRef && managedAllowed ? "" : current?.credentialRef) ?? "";
  const editingCredentials = Object.values(credentials).some(Boolean);
  const pairRequired = !existingTarget || editingCredentials;
  const havePair = Boolean(credentials.accessKeyId && credentials.secretAccessKey);
  const changedTarget = !existingTarget || target.region !== existingTarget.region || target.bucket !== existingTarget.bucket ||
    target.objectPrefix !== existingTarget.objectPrefix;
  const smtpBase = existingSmtp ? {
    host: existingSmtp.host, port: String(existingSmtp.port), sender: existingSmtp.sender,
    senderName: existingSmtp.senderName ?? "", emails: existingSmtp.allowedTestEmails.join("\n"),
  } : emptySmtp;
  const mail = smtpDraft ?? smtpBase;
  const smtpPort = Number(mail.port);
  const smtpEmails = mail.emails.split(/[\n,;]/).map((address) => address.trim()).filter(Boolean);
  const smtpPairRequired = !existingSmtp || Boolean(smtpCredentials.username || smtpCredentials.password) ||
    mail.host.toLowerCase() !== existingSmtp.host || smtpPort !== existingSmtp.port;
  const haveSmtpPair = Boolean(smtpCredentials.username && smtpCredentials.password);
  const changedSmtp = mail.host !== smtpBase.host || mail.port !== smtpBase.port || mail.sender !== smtpBase.sender ||
    mail.senderName !== smtpBase.senderName || mail.emails !== smtpBase.emails;
  const canSaveSmtp = Boolean(mail.host && mail.sender && Number.isInteger(smtpPort) && smtpPort >= 1 && smtpPort <= 65535 &&
    smtpEmails.length > 0 && smtpEmails.length <= 64 && (!smtpPairRequired || haveSmtpPair) && (changedSmtp || haveSmtpPair));
  const changed = managed
    ? smtp ? canSaveSmtp
      : Boolean(target.region && target.bucket && target.objectPrefix && (!pairRequired || havePair) && (changedTarget || havePair))
    : Boolean(credentialRef && credentialRef !== current?.credentialRef);
  const formDisabled = busy || needsRefresh || confirmation !== null;
  const confirmError = error instanceof ApiError ? error.userMessage() : error ? "验证失败，请重试。" : null;

  function clearManagedDraft() {
    setTargetDraft(undefined);
    setCredentials(emptyCredentials);
    setSmtpDraft(undefined);
    setSmtpCredentials(emptySmtpCredentials);
  }

  function resetDraft() {
    setSelection(undefined);
    setSelectedMode(undefined);
    clearManagedDraft();
  }

  async function refresh() {
    setBusy(true);
    try {
      await queryClient.fetchQuery({ queryKey, queryFn: () => integrationApi.getConfig(provider, true), staleTime: 0 });
      resetDraft();
      setNeedsRefresh(false);
      setError(null);
      setNotice("已读取最新配置。");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function write(change: IntegrationConfigChange, stepUpToken?: string) {
    const updated = await integrationApi.setConfig(provider, { ...change, stepUpToken });
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData<IntegrationConfig>(queryKey, updated);
    resetDraft();
    setConfirmation(null);
    setNotice("配置已保存。");
  }

  function handleError(failure: unknown) {
    setError(failure);
    if (failure instanceof ApiError && (failure.isRevisionConflict() || failure.isUncertainOutcome())) {
      setConfirmation(null);
      clearManagedDraft();
      setNeedsRefresh(true);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!current || formDisabled || blocked || !changed) return;
    const replacingCredentials: StorageCredentials | undefined = managed && !smtp && havePair ? {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken || undefined,
    } : undefined;
    const change: IntegrationConfigChange = {
      provider,
      credentialRef: managed ? managedRef : credentialRef,
      expectedRevision: current.revision ?? "0",
      storageConnection: managed && !smtp ? { ...target, credentials: replacingCredentials } : undefined,
      smtpConnection: managed && smtp ? {
        settings: { host: mail.host, port: smtpPort, sender: mail.sender, senderName: mail.senderName || undefined,
          allowedTestEmails: smtpEmails },
        credentials: haveSmtpPair ? smtpCredentials : undefined,
      } : undefined,
    };
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      await write(change);
    } catch (failure) {
      if (failure instanceof ApiError && failure.isStepUpRequired()) {
        setConfirmation(change);
        setCredentials(emptyCredentials);
        setSmtpCredentials(emptySmtpCredentials);
      } else {
        handleError(failure);
      }
    } finally {
      setBusy(false);
    }
  }

  async function verify(code: string) {
    if (!confirmation || busy || blocked) return;
    setBusy(true);
    setError(null);
    try {
      const grant = await api.verifyStepUp({ code, integrationConfig: confirmation });
      await write(confirmation, grant.stepUpToken);
    } catch (failure) {
      handleError(failure);
    } finally {
      setBusy(false);
    }
  }

  function cancelConfirmation() {
    if (confirmation?.storageConnection || confirmation?.smtpConnection) clearManagedDraft();
    setConfirmation(null);
    setError(null);
  }

  const confirmedTarget = confirmation?.storageConnection;
  const confirmedMail = confirmation?.smtpConnection?.settings;
  return (
    <ListState loading={query.isLoading} error={query.error} onRetry={() => void refresh()}>
      {current ? (
        <form className="card" aria-label="提供方配置" onSubmit={(event) => void save(event)}>
          <div className="card__body">
            <h2>{providerNames[provider]}配置</h2>
            {notice ? <Alert kind="success">{notice}</Alert> : null}
            {confirmation ? null : <IntegrationError error={error} />}
            {managedAllowed ? (
              <Field label="配置方式" htmlFor="integration-config-mode">
                <select id="integration-config-mode" className="select" value={managed ? "managed" : "reference"}
                  disabled={formDisabled} onChange={(event) => {
                    setSelectedMode(event.target.value === "managed" ? "managed" : "reference");
                    clearManagedDraft();
                  }}>
                  <option value="reference">部署登记的凭据引用</option>
                  <option value="managed">控制台配置</option>
                </select>
              </Field>
            ) : null}
            {managed && smtp ? (
              <SmtpFields draft={mail} onDraft={setSmtpDraft} credentials={smtpCredentials}
                onCredentials={setSmtpCredentials} pairRequired={smtpPairRequired}
                hasCredentials={Boolean(existingSmtp)} disabled={formDisabled} />
            ) : managed ? (
              <>
                <Field label="地域" htmlFor="integration-storage-region" required>
                  <input id="integration-storage-region" className="input" autoCapitalize="none" maxLength={32}
                    disabled={formDisabled} required value={target.region}
                    placeholder={provider === "OSS" ? "cn-shenzhen" : "ap-guangzhou"}
                    onChange={(event) => setTargetDraft({ ...target, region: event.target.value })} />
                </Field>
                <Field label="存储桶" htmlFor="integration-storage-bucket" required>
                  <input id="integration-storage-bucket" className="input" autoCapitalize="none" maxLength={63}
                    disabled={formDisabled} required value={target.bucket}
                    placeholder={provider === "COS" ? "bucket-1250000000" : undefined}
                    onChange={(event) => setTargetDraft({ ...target, bucket: event.target.value })} />
                </Field>
                <Field label="对象前缀" htmlFor="integration-storage-prefix" required hint="填写独立的测试对象前缀。">
                  <input id="integration-storage-prefix" className="input" autoCapitalize="none" maxLength={512}
                    disabled={formDisabled} required value={target.objectPrefix} placeholder="wearbase-test/"
                    onChange={(event) => setTargetDraft({ ...target, objectPrefix: event.target.value })} />
                </Field>
                {existingTarget ? <p id="integration-storage-key-policy">密钥和会话令牌全部留空时，继续使用已保存的凭据。填写一对新密钥时，会话令牌留空即清除原令牌。</p> : null}
                {credentialFields.map(({ key, label, maxLength }) => {
                  const id = `integration-storage-${key}`;
                  const required = key !== "sessionToken" && pairRequired;
                  return (
                    <Field key={key} label={label} htmlFor={id} required={required}>
                      <input id={id} className="input" type="password" autoComplete="new-password" spellCheck={false}
                        aria-describedby={existingTarget ? "integration-storage-key-policy" : undefined}
                        disabled={formDisabled} maxLength={maxLength} required={required} value={credentials[key]}
                        onChange={(event) => setCredentials({ ...credentials, [key]: event.target.value })} />
                    </Field>
                  );
                })}
              </>
            ) : (
              <>
                <Field label="凭据引用" htmlFor="integration-credential-ref">
                  <select id="integration-credential-ref" className="select" value={credentialRef}
                    disabled={formDisabled || !choices.length} onChange={(event) => setSelection(event.target.value)}>
                    <option value="">请选择部署登记的凭据引用</option>
                    {credentialRef && !choices.includes(credentialRef) ?
                      <option value={credentialRef} disabled>{credentialRef}（部署中已停用）</option> : null}
                    {choices.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                  </select>
                </Field>
                {!choices.length ? <p>测试环境尚未登记可用凭据。</p> : null}
              </>
            )}
            {needsRefresh ? <Button loading={busy} disabled={blocked} onClick={() => void refresh()}>重新读取配置</Button> : (
              <Button type="submit" loading={busy} disabled={blocked || formDisabled || !changed}>保存配置</Button>
            )}
            {confirmation ? (
              <StepUpDialog title="验证配置变更" confirmLabel="验证并保存" busy={busy} error={confirmError}
                onVerify={(code) => void verify(code)} onCancel={cancelConfirmation}>
                {confirmedMail ? <SmtpSummary settings={confirmedMail} /> : confirmedTarget ? (
                  <dl className="integration-result">
                    <div><dt>存储提供方</dt><dd>{providerNames[provider]}</dd></div>
                    <div><dt>地域</dt><dd>{confirmedTarget.region}</dd></div>
                    <div><dt>存储桶</dt><dd>{confirmedTarget.bucket}</dd></div>
                    <div><dt>对象前缀</dt><dd>{confirmedTarget.objectPrefix}</dd></div>
                  </dl>
                ) : <p>为 {providerNames[provider]} 使用凭据引用 <strong>{confirmation.credentialRef}</strong>。</p>}
              </StepUpDialog>
            ) : null}
          </div>
        </form>
      ) : null}
    </ListState>
  );
}

function SmtpFields({ draft, onDraft, credentials, onCredentials, pairRequired, hasCredentials, disabled }: {
  draft: SmtpDraft;
  onDraft: (draft: SmtpDraft) => void;
  credentials: typeof emptySmtpCredentials;
  onCredentials: (credentials: typeof emptySmtpCredentials) => void;
  pairRequired: boolean;
  hasCredentials: boolean;
  disabled: boolean;
}) {
  return <>
    <Field label="SMTP 主机" htmlFor="smtp-host" required>
      <input id="smtp-host" className="input" disabled={disabled} required maxLength={253}
        autoCapitalize="none" placeholder="smtp.example.com" value={draft.host}
        onChange={(event) => onDraft({ ...draft, host: event.target.value.trim() })} />
    </Field>
    <Field label="SMTP 端口" htmlFor="smtp-port" hint="填写邮件服务的隐式 TLS 端口，通常为 465。" required>
      <input id="smtp-port" className="input" type="number" min={1} max={65535} disabled={disabled} required
        value={draft.port} onChange={(event) => onDraft({ ...draft, port: event.target.value })} />
    </Field>
    <Field label="发件邮箱" htmlFor="smtp-sender" required>
      <input id="smtp-sender" className="input" type="email" disabled={disabled} required maxLength={254}
        value={draft.sender} onChange={(event) => onDraft({ ...draft, sender: event.target.value })} />
    </Field>
    <Field label="发件人名称" htmlFor="smtp-sender-name">
      <input id="smtp-sender-name" className="input" disabled={disabled} maxLength={256}
        value={draft.senderName} onChange={(event) => onDraft({ ...draft, senderName: event.target.value })} />
    </Field>
    <Field label="测试收件白名单" htmlFor="smtp-test-emails" hint="每行一个测试邮箱，最多 64 个。" required>
      <textarea id="smtp-test-emails" className="input" disabled={disabled} required rows={3} maxLength={16320}
        value={draft.emails} onChange={(event) => onDraft({ ...draft, emails: event.target.value })} />
    </Field>
    {hasCredentials ? <p id="smtp-credential-policy">保持主机和端口时，账号与密码同时留空可保留已保存的凭据。</p> : null}
    <Field label="SMTP 账号" htmlFor="smtp-username" required={pairRequired}>
      <input id="smtp-username" className="input" autoComplete="off" spellCheck={false} maxLength={256}
        aria-describedby={hasCredentials ? "smtp-credential-policy" : undefined} required={pairRequired}
        disabled={disabled} value={credentials.username}
        onChange={(event) => onCredentials({ ...credentials, username: event.target.value })} />
    </Field>
    <Field label="SMTP 密码" htmlFor="smtp-password" required={pairRequired}>
      <input id="smtp-password" className="input" type="password" autoComplete="new-password" maxLength={512}
        aria-describedby={hasCredentials ? "smtp-credential-policy" : undefined} required={pairRequired}
        disabled={disabled} value={credentials.password}
        onChange={(event) => onCredentials({ ...credentials, password: event.target.value })} />
    </Field>
  </>;
}

function SmtpSummary({ settings }: { settings: ManagedSmtpConfig }) {
  return <dl className="integration-result">
    <div><dt>SMTP 主机</dt><dd>{settings.host}</dd></div>
    <div><dt>SMTP 端口</dt><dd>{settings.port}</dd></div>
    <div><dt>发件邮箱</dt><dd>{settings.sender}</dd></div>
    {settings.senderName ? <div><dt>发件人名称</dt><dd>{settings.senderName}</dd></div> : null}
    <div><dt>测试收件白名单</dt><dd>{settings.allowedTestEmails.join("、")}</dd></div>
  </dl>;
}
