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
import type { IntegrationConfig, IntegrationConfigChange } from "../../generated";
import { IntegrationError, providerNames } from "./ResultLookup";

export function ProviderConfig({ provider }: { provider: ActiveProvider }) {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const queryKey = useSessionQueryKey(["integration-config", provider]);
  const query = useQuery({ queryKey, queryFn: () => integrationApi.getConfig(provider), retry: false });
  const [selection, setSelection] = useState<string>();
  const [confirmation, setConfirmation] = useState<IntegrationConfigChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const current = query.data;
  const credentialRef = selection ?? current?.credentialRef ?? "";
  const choices = current?.credentialRefs ?? [];
  const confirmError = error instanceof ApiError ? error.userMessage() : error ? "验证失败，请重试。" : null;

  async function refresh() {
    setBusy(true);
    try {
      await queryClient.fetchQuery({ queryKey, queryFn: () => integrationApi.getConfig(provider, true), staleTime: 0 });
      setSelection(undefined);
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
    setSelection(undefined);
    setConfirmation(null);
    setNotice("配置已保存。");
  }

  function handleError(failure: unknown) {
    setError(failure);
    if (failure instanceof ApiError && (failure.isRevisionConflict() || failure.isUncertainOutcome())) {
      setConfirmation(null);
      setNeedsRefresh(true);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!current || busy || needsRefresh || blocked || !credentialRef || credentialRef === current.credentialRef) return;
    const change = { provider, credentialRef, expectedRevision: current.revision ?? "0" };
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      await write(change);
    } catch (failure) {
      if (failure instanceof ApiError && failure.isStepUpRequired()) setConfirmation(change);
      else handleError(failure);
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

  return (
    <ListState loading={query.isLoading} error={query.error} onRetry={() => void refresh()}>
      {current ? (
        <form className="card" aria-label="提供方配置" onSubmit={(event) => void save(event)}>
          <div className="card__body">
            <h2>{providerNames[provider]}配置</h2>
            {notice ? <Alert kind="success">{notice}</Alert> : null}
            {confirmation ? null : <IntegrationError error={error} />}
            <Field label="凭据引用" htmlFor="integration-credential-ref">
              <select id="integration-credential-ref" className="select" value={credentialRef}
                disabled={busy || needsRefresh || !choices.length} onChange={(event) => setSelection(event.target.value)}>
                <option value="">请选择部署登记的凭据引用</option>
                {current.credentialRef && !choices.includes(current.credentialRef) ?
                  <option value={current.credentialRef} disabled>{current.credentialRef}（部署中已停用）</option> : null}
                {choices.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
              </select>
            </Field>
            {!choices.length ? <p>测试环境尚未登记可用凭据。</p> : null}
            {needsRefresh ? <Button loading={busy} disabled={blocked} onClick={() => void refresh()}>重新读取配置</Button> : (
              <Button type="submit" loading={busy} disabled={blocked || !credentialRef || credentialRef === current.credentialRef}>保存配置</Button>
            )}
            {confirmation ? (
              <StepUpDialog title="验证配置变更" confirmLabel="验证并保存" busy={busy} error={confirmError}
                onVerify={(code) => void verify(code)} onCancel={() => { setConfirmation(null); setError(null); }}>
                <p>为 {providerNames[provider]} 使用凭据引用 <strong>{confirmation.credentialRef}</strong>。</p>
              </StepUpDialog>
            ) : null}
          </div>
        </form>
      ) : null}
    </ListState>
  );
}
