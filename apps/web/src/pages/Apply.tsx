import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import {
  beginApplicationSubmission,
  getApplicationDraftFor,
  subscribeApplicationDraft,
} from "../auth/applicationDraft";
import { beginEnterpriseAuth, DEFAULT_MOCK_CODE, MOCK_IDENTITIES } from "../auth/enterprise";
import {
  clearApplicationProof,
  getApplicationProof,
  getApplicationProofSubject,
  setLastApplicationId,
} from "../auth/proof";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";

export function Apply() {
  const navigate = useNavigate();
  const { blocked } = useRateLimit();
  const proof = getApplicationProof();
  const subjectId = getApplicationProofSubject() ?? undefined;
  const draft = useSyncExternalStore(subscribeApplicationDraft, () => getApplicationDraftFor(proof, subjectId));
  const draftStatus = draft?.status ?? "none";
  const [mockCode, setMockCode] = useState(DEFAULT_MOCK_CODE);
  const [verifying, setVerifying] = useState(false);
  const [displayName, setDisplayName] = useState(() => draft?.displayName ?? "");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | undefined>(undefined);

  const blockSubmit = draftStatus !== "none";

  async function handleVerify() {
    setVerifying(true);
    setError(null);
    try {
      await beginEnterpriseAuth("APPLY", mockCode, navigate);
    } catch (err) {
      setError(err instanceof ApiError ? err.userMessage() : "无法核验身份，请稍后重试。");
    } finally {
      setVerifying(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!proof || blocked || getApplicationProof() !== proof ||
        (getApplicationProofSubject() ?? undefined) !== subjectId) {
      return;
    }
    const trimmed = displayName.trim();
    if (trimmed.length === 0) {
      setFieldErrors({ displayName: "请填写姓名或必要基本信息。" });
      return;
    }
    const finish = beginApplicationSubmission(proof, subjectId, trimmed);
    if (!finish) return;

    const isCurrentProof = () =>
      getApplicationProof() === proof && (getApplicationProofSubject() ?? undefined) === subjectId;
    setFieldErrors({});
    setError(null);
    setErrorRequestId(undefined);
    try {
      const result = await api.apply(proof, trimmed);
      if (finish({ displayName: trimmed, status: "accepted", ownerSubjectId: subjectId }) &&
          isCurrentProof()) {
        setLastApplicationId(result.applicationId, subjectId);
        if (mounted.current) navigate("/access/status", { state: { justSubmitted: true } });
      }
    } catch (err) {
      const kind = err instanceof ApiError ? err.classify() : "uncertain";
      const requestId = err instanceof ApiError ? err.requestId : undefined;
      if (kind === "uncertain") {
        finish({ displayName: trimmed, status: "pending", ownerSubjectId: subjectId, requestId });
        return;
      }

      const proofRejected = err instanceof ApiError && err.isApplicationProofRejected();
      if (!finish(proofRejected ? { displayName: trimmed, status: "none", ownerSubjectId: subjectId } : null) ||
          !isCurrentProof()) return;

      if (proofRejected) clearApplicationProof();
      if (!mounted.current) return;
      setErrorRequestId(requestId);
      if (kind === "invalid_field" && err instanceof ApiError) {
        const fields = Object.fromEntries(err.fieldErrors().map(({ field, reason }) => [field, reason]));
        setFieldErrors(fields);
        if (Object.keys(fields).length === 0) setError(err.userMessage());
      } else {
        setError(proofRejected
          ? "企业身份核验已过期，请重新核验后再提交。"
          : err instanceof ApiError ? err.userMessage() : "提交失败，请稍后重试。");
      }
    }
  }

  return (
    <main className="centered centered--narrow">
      <PageHeader title="申请开通" subtitle="提交 WearBase 运营后台开通申请" />

      <div className="card">
        <div className="card__body">
          {error ? <Alert kind="error">{error}</Alert> : null}
          {draftStatus === "pending" ? (
            <Alert kind="warning">提交结果未确认，请先查询申请是否已受理，再决定是否重新提交。</Alert>
          ) : null}
          {draft?.requestId || errorRequestId ? (
            <p className="mono" style={{ fontSize: 12, overflowWrap: "anywhere" }}>
              请求 ID：{draft?.requestId ?? errorRequestId}
            </p>
          ) : null}
          {draftStatus === "accepted" ? (
            <Alert kind="success">
              该企业身份已有受理记录，请前往查询进度，无需重复提交。
            </Alert>
          ) : null}
          <RateLimitAlert />

          {!proof ? (
            <>
              <p style={{ color: "var(--muted)", marginBottom: 16 }}>
                请先使用企业身份完成核验，再填写申请信息。
              </p>
              {import.meta.env.DEV ? (
                <div className="field">
                  <label className="field__label" htmlFor="apply-identity">
                    模拟企业身份（仅开发环境）
                  </label>
                  <select
                    id="apply-identity"
                    className="select"
                    value={mockCode}
                    onChange={(event) => setMockCode(event.target.value)}
                  >
                    {MOCK_IDENTITIES.map((identity) => (
                      <option key={identity.code} value={identity.code}>
                        {identity.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <Button block onClick={handleVerify} loading={verifying} disabled={blocked}>
                核验企业身份
              </Button>
            </>
          ) : (
            <form onSubmit={handleSubmit} noValidate>
              <Alert kind="info">已核验企业身份，请补充必要信息后提交。</Alert>
              <Field
                label="姓名 / 必要基本信息"
                htmlFor="displayName"
                required
                error={fieldErrors.displayName}
                hint="申请字段以产品负责人确认的最终清单为准。"
              >
                <input
                  id="displayName"
                  className="input"
                  value={blockSubmit ? draft?.displayName ?? "" : displayName}
                  readOnly={blockSubmit}
                  onChange={(event) => setDisplayName(event.target.value)}
                  autoComplete="name"
                  aria-invalid={fieldErrors.displayName ? "true" : undefined}
                />
              </Field>
              <Button block type="submit" loading={draftStatus === "submitting"} disabled={blocked || blockSubmit}>
                提交申请
              </Button>
              {draftStatus === "pending" ? (
                <Button
                  block
                  variant="secondary"
                  onClick={() => navigate("/access/status")}
                  disabled={blocked}
                >
                  查询申请进度
                </Button>
              ) : null}
              {draftStatus === "accepted" ? (
                <Button
                  block
                  variant="secondary"
                  onClick={() => navigate("/access/status")}
                  disabled={blocked}
                >
                  前往查询进度
                </Button>
              ) : null}
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
