import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { Application } from "../api/types";
import {
  getApplicationDraftFor,
  setApplicationDraft,
  subscribeApplicationDraft,
} from "../auth/applicationDraft";
import { consumeApplicationHandoff } from "../auth/applicationHandoff";
import { beginEnterpriseAuth, DEFAULT_MOCK_CODE } from "../auth/enterprise";
import {
  clearApplicationProof,
  getApplicationProof,
  getApplicationProofSubject,
  getLastApplicationId,
  setLastApplicationId,
} from "../auth/proof";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { ErrorState } from "../components/ErrorState";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { StatusBadge } from "../components/StatusBadge";

interface LocationState {
  justSubmitted?: boolean;
}

export function ApplicationStatus() {
  const location = useLocation();
  const navigate = useNavigate();
  const { blocked } = useRateLimit();
  const locationState = (location.state ?? {}) as LocationState;
  // proof 与最近提交的编号仅存内存，不落浏览器历史。
  const [proof, setProof] = useState<string | null>(() => getApplicationProof());
  const [applicationId, setApplicationId] = useState(
    () => getLastApplicationId(getApplicationProofSubject() ?? undefined) ?? "",
  );
  const [application, setApplication] = useState<Application | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error" | "notfound">(
    () => (proof && applicationId ? "loading" : "idle"),
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | undefined>(undefined);
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);
  // 首挂恢复只执行一次：StrictMode 的开发期二次 effect 不得重复消费交接或补发查询。
  const restored = useRef(false);
  const handedOffFailure = useRef(false);
  const subjectId = getApplicationProofSubject() ?? undefined;
  const draft = useSyncExternalStore(subscribeApplicationDraft, () => getApplicationDraftFor(proof, subjectId));
  const checkedAutomatically = useRef<typeof draft>(null);
  const pending = draft?.status === "pending";
  const submitting = draft?.status === "submitting";
  const [checkedSubmission, setCheckedSubmission] = useState(false);

  async function query(targetId?: string, manual = false) {
    if (!proof || getApplicationProof() !== proof) return;
    const current = getApplicationDraftFor(proof, subjectId);
    if (current?.status === "pending" || current?.status === "submitting") return;
    const isCurrent = () =>
      getApplicationProof() === proof && (getApplicationProofSubject() ?? undefined) === subjectId &&
      getApplicationDraftFor(proof, subjectId) === current;
    const id = (targetId ?? applicationId).trim();
    setStatus("loading");
    setErrorMessage(null);
    setErrorRequestId(undefined);
    try {
      // 本人查询必须携带 proof；编号本身不能授权。省略编号时按本人查询。
      // manual 区分「用户点查询/刷新」与「挂载/重挂/回跳自动查询」：只有前者绕过限流门控。
      const result = id
        ? await api.getApplication(
            { applicationId: id, applicationProof: proof },
            { manual },
          )
        : await api.getApplication({ applicationProof: proof }, { manual });
      if (!isCurrent()) return;
      setApplication(result);
      setStatus("success");
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ApiError && err.isAuthoritativeNotFound()) {
        setApplication(null);
        setStatus("notfound");
      } else {
        // 统一按 HTTP 状态 + 业务码 + msg 三元组分类；只有已批准的 401/40103
        // 才清除 proof，错配的 503/40103 保留凭据并按可恢复失败展示请求 ID。
        const kind = err instanceof ApiError ? err.classify() : "other";
        setErrorRequestId(err instanceof ApiError ? err.requestId : undefined);
        if (kind === "challenge_expired") {
          clearApplicationProof();
          setProof(null);
          setErrorMessage("企业身份核验已过期，请重新核验后再查询。");
        } else {
          setErrorMessage(err instanceof ApiError ? err.userMessage() : "查询失败，请稍后重试。");
        }
        setStatus("error");
      }
    }
  }

  // 按本人核对本次提交（不依赖旧申请编号）：提交结果未明时用 proof 查询本人申请。
  // manual 区分「用户点重新核对」与「进入页面自动核对」。
  async function checkPendingSubmission(manual = false) {
    if (!proof || getApplicationProof() !== proof) return;
    const attempt = getApplicationDraftFor(proof, subjectId);
    if (attempt?.status !== "pending") return;
    const isCurrent = () =>
      getApplicationProof() === proof && (getApplicationProofSubject() ?? undefined) === subjectId &&
      getApplicationDraftFor(proof, subjectId) === attempt;
    setStatus("loading");
    setErrorMessage(null);
    setErrorRequestId(undefined);
    try {
      const result = await api.getApplication({ applicationProof: proof }, { manual });
      if (!isCurrent()) return;
      setApplication(result);
      setApplicationId(result.applicationId);
      setStatus("success");
      // 已受理：标记为 accepted，禁止重复提交（返回申请页仍保持阻断）。
      setApplicationDraft({
        displayName: result.displayName ?? "",
        status: "accepted",
        ownerSubjectId: subjectId,
      });
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ApiError && err.isAuthoritativeNotFound()) {
        // 权威 404（HTTP/业务码/msg 三者一致）：本次提交未被受理，可返回申请页重新提交。
        setApplication(null);
        setStatus("notfound");
        setCheckedSubmission(true);
        setApplicationDraft({ displayName: attempt.displayName, status: "none", ownerSubjectId: subjectId });
      } else {
        // 读失败（含 503 携带 40103 或 40401 的错配错误）不等于未受理或凭据失效：
        // 保持待核对并保留请求 ID。只有已批准 401/40103 才清除 proof 并要求重新核验。
        const kind = err instanceof ApiError ? err.classify() : "other";
        setErrorMessage(err instanceof ApiError ? err.userMessage() : "查询失败，请稍后重试。");
        setErrorRequestId(err instanceof ApiError ? err.requestId : undefined);
        if (kind === "challenge_expired") {
          clearApplicationProof();
          setProof(null);
          setErrorMessage("企业身份核验已过期，请重新核验后再核对本次申请。");
        }
        setStatus("error");
      }
    }
  }

  useEffect(() => {
    if (restored.current) {
      return;
    }
    restored.current = true;
    // 回调页完成的本人核对通过与本轮 proof 绑定的一次性内存交接；历史里没有业务数据。
    // 没有匹配的交接（重挂/后退/切换主体）时不回显旧结果，按当前 proof 重新决定。
    const handoff = consumeApplicationHandoff(proof);
    if (handoff?.application) {
      setApplication(handoff.application);
      setApplicationId(handoff.application.applicationId);
      setStatus("success");
      return;
    }
    if (handoff?.verifyFailed) {
      handedOffFailure.current = true;
      // 回跳后本人核对失败：保持待核对，仅允许手动「重新核对」，不自动补发。
      setStatus("error");
      setErrorMessage("查询失败，请稍后重试。");
      setErrorRequestId(handoff.requestId);
      return;
    }
    if (proof && applicationId && !pending && !submitting) {
      void query(applicationId);
    }
    // 仅首次进入时按编号自动查询一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // 从回跳交接的失败只允许手动重试。
    if (!pending || !proof || handedOffFailure.current || checkedAutomatically.current === draft) return;
    checkedAutomatically.current = draft;
    void checkPendingSubmission();
    // 仅在进入待核对状态时自动查询。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, pending, proof]);

  async function handleReverify() {
    const id = applicationId.trim();
    if (id) {
      setLastApplicationId(id, getApplicationProofSubject() ?? undefined);
    }
    setVerifying(true);
    setErrorMessage(null);
    try {
      await beginEnterpriseAuth("APPLY", DEFAULT_MOCK_CODE, navigate, { resumeToStatus: true });
    } catch (err) {
      setErrorMessage(err instanceof ApiError ? err.userMessage() : "无法核验身份，请稍后重试。");
    } finally {
      setVerifying(false);
    }
  }

  async function copyId() {
    if (!application) {
      return;
    }
    try {
      await navigator.clipboard.writeText(application.applicationId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <main className="centered centered--narrow">
      <PageHeader title="查询申请" subtitle="凭申请编号查看审批进度" />

      {locationState.justSubmitted && !pending && !submitting ? (
        <Alert kind="success">申请已提交，请保存下方申请编号以便后续查询。</Alert>
      ) : null}
      <RateLimitAlert />
      {submitting ? <Alert kind="info">正在提交申请，请稍候。</Alert> : null}
      {draft?.requestId ? (
        <p className="mono" style={{ fontSize: 12, overflowWrap: "anywhere" }}>请求 ID：{draft.requestId}</p>
      ) : null}

      {!proof ? (
        <div className="card">
          <div className="card__body">
            {errorMessage ? <Alert kind="error">{errorMessage}</Alert> : null}
            <EmptyState
              title="需重新核验企业身份"
              description="查询本人申请需先核验企业身份，申请编号本身不能代替身份核验。"
            >
              <Button onClick={handleReverify} loading={verifying} disabled={blocked}>
                重新核验企业身份
              </Button>
            </EmptyState>
          </div>
        </div>
      ) : (
        <>
          {!pending && !submitting ? (
            <div className="card">
              <div className="card__body">
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void query(undefined, true);
                  }}
                  noValidate
                >
                  <Field label="申请编号" htmlFor="applicationId" hint="例如 a1、a-pending">
                    <input
                      id="applicationId"
                      className="input mono"
                      value={applicationId}
                      onChange={(event) => setApplicationId(event.target.value)}
                    />
                  </Field>
                  <Button block type="submit" loading={status === "loading"} disabled={blocked}>
                    查询
                  </Button>
                </form>
              </div>
            </div>
          ) : null}

          {status === "loading" ? (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card__body">
                <div className="skeleton skeleton-row" aria-hidden="true" />
                <div className="skeleton skeleton-row" aria-hidden="true" />
              </div>
            </div>
          ) : null}

          {status === "error" ? (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card__body">
                {pending ? (
                  <div className="state" role="alert">
                    <p className="state__title">提交结果待核对</p>
                    <p>无法确认本次申请是否已受理，请点击「重新核对」。</p>
                    {errorRequestId && errorRequestId !== draft?.requestId ? (
                      <p className="mono" style={{ fontSize: 12 }}>
                        请求 ID：{errorRequestId}
                      </p>
                    ) : null}
                    <Button
                      variant="secondary"
                      onClick={() => void checkPendingSubmission(true)}
                      disabled={blocked}
                    >
                      重新核对
                    </Button>
                  </div>
                ) : (
                  <ErrorState message={errorMessage ?? "查询失败"} requestId={errorRequestId} />
                )}
              </div>
            </div>
          ) : null}

          {status === "notfound" ? (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card__body">
                <EmptyState
                  title="查无结果"
                  description={
                    checkedSubmission
                      ? "未查到本次申请，可能尚未受理，可返回申请页重新提交。"
                      : "请核对申请编号；如不确定是否已受理，可尝试重新提交或联系审批人。"
                  }
                >
                  {checkedSubmission ? (
                    <Link className="btn btn--primary" to="/access/apply">
                      返回申请
                    </Link>
                  ) : (
                    <Button variant="secondary" onClick={handleReverify} disabled={blocked}>
                      重新核验企业身份
                    </Button>
                  )}
                </EmptyState>
              </div>
            </div>
          ) : null}

          {status === "success" && application ? (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card__body">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    marginBottom: 16,
                  }}
                >
                  <StatusBadge status={application.status} />
                  <Button variant="ghost" onClick={copyId}>
                    {copied ? "已复制" : "复制编号"}
                  </Button>
                </div>

                <dl style={{ margin: 0 }}>
                  <div className="card-row__label">申请编号</div>
                  <div className="card-row__value mono" style={{ marginBottom: 12 }}>
                    {application.applicationId}
                  </div>
                  {application.displayName ? (
                    <>
                      <div className="card-row__label">申请人</div>
                      <div className="card-row__value" style={{ marginBottom: 12 }}>
                        {application.displayName}
                      </div>
                    </>
                  ) : null}
                </dl>

                {application.status === "PENDING" ? (
                  <Alert kind="warning">申请正在审批中，请耐心等待或稍后刷新。</Alert>
                ) : null}
                {application.status === "REJECTED" ? (
                  <Alert kind="error">未通过审批，请联系审批人了解原因。</Alert>
                ) : null}
                {application.status === "APPROVED" ? (
                  <Alert kind="success">申请已批准，可前往登录并完成首次 TOTP 绑定。</Alert>
                ) : null}

                <div style={{ display: "flex", gap: 8 }}>
                  {application.status === "APPROVED" ? (
                    <Link className="btn btn--primary" to="/login">
                      前往登录
                    </Link>
                  ) : null}
                  <Button variant="secondary" onClick={() => void query(undefined, true)}>
                    刷新
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </main>
  );
}
