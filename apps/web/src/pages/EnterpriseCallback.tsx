import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import {
  clearApplicationDraftIfDifferentSubject,
  getApplicationDraftFor,
  setApplicationDraft,
} from "../auth/applicationDraft";
import {
  handOffVerifiedApplication,
  handOffVerifyFailure,
} from "../auth/applicationHandoff";
import { useAuthFlow } from "../auth/flow";
import { takeAdminReturnTo } from "../auth/landing";
import { consumeTotpReplacementIntent } from "../auth/totpReplacement";
import {
  clearLastApplicationIdIfNotOwnedBy,
  consumeResumeToStatus,
  getApplicationProof,
  getApplicationProofSubject,
  setApplicationProof,
  setLastApplicationId,
} from "../auth/proof";
import { Button } from "../components/Button";
import { FullPageLoader } from "../components/FullPageLoader";

export function EnterpriseCallback() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { setChallenge, setReplacementChallenge } = useAuthFlow();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;

    const [state, ...extraStates] = searchParams.getAll("state");
    const [code, ...extraCodes] = [
      ...searchParams.getAll("code"),
      ...searchParams.getAll("authCode"),
    ];

    // 立即移除地址栏中的回调 code/state，成功与失败均不留在浏览器历史。
    navigate("/login/callback", { replace: true });
    const replacingDevice = state && !extraStates.length && consumeTotpReplacementIntent(state);
    if (replacingDevice) {
      const returnToProfile = (message?: string) => {
        navigate("/admin/profile", { replace: true, state: message ? { replacementError: message } : undefined });
      };
      if (!code || extraCodes.length || searchParams.has("error")) {
        returnToProfile("企业身份核验失败，请重新发起设备更换。");
        return;
      }
      void api.verifyTotpReplacementIdentity(state, code).then(
        ({ challenge }) => {
          setReplacementChallenge(challenge);
          returnToProfile();
        },
        (err: unknown) => {
          returnToProfile(err instanceof ApiError && !err.isChallengeExpired()
            ? err.userMessage()
            : "企业身份核验已失效，请重新发起设备更换。");
        },
      );
      return;
    }
    if (!state || !code || extraStates.length || extraCodes.length || searchParams.has("error")) {
      setError("企业身份核验失败，请重新发起企业登录。");
      return;
    }

    api
      .completeEnterpriseLogin(state, code)
      .then(async (result) => {
        if (result.kind === "apply") {
          // proof 仅存内存，不进浏览器历史；用稳定的非凭据主体标识（subjectId）做隔离。
          setApplicationProof(result.applicationProof, result.subjectId);
          // 清除无法确认归属的旧草稿/旧编号/恢复意图，避免串用给其他主体。
          clearApplicationDraftIfDifferentSubject(result.subjectId);
          clearLastApplicationIdIfNotOwnedBy(result.subjectId);
          // 消费一次性恢复意图（去向由本人核对结果决定，无论是否恢复都清除陈旧标记）。
          consumeResumeToStatus(result.subjectId);
          const readDraft = () => getApplicationDraftFor(result.applicationProof, result.subjectId);
          const attempt = readDraft();
          if (attempt?.status === "submitting") {
            setApplicationDraft(attempt);
            navigate("/access/apply", { replace: true });
            return;
          }
          const isCurrent = () =>
            getApplicationProof() === result.applicationProof &&
            (getApplicationProofSubject() ?? undefined) === result.subjectId && readDraft() === attempt;
          try {
            // 回跳后的安全核对作为独立流程：用新 proof 自动查询本人，不带旧编号。
            const application = await api.getApplication({ applicationProof: result.applicationProof });
            if (!isCurrent()) return;
            // 查到已受理：保持只读，禁止重复提交。
            setApplicationDraft({
              displayName: application.displayName ?? "",
              status: "accepted",
              ownerSubjectId: result.subjectId,
            });
            setLastApplicationId(application.applicationId, result.subjectId);
            // 受理记录仅通过与本轮 proof 绑定的一次性内存交接给进度页，
            // 不把业务响应/凭据写入浏览器历史。
            handOffVerifiedApplication(result.applicationProof, application);
            navigate("/access/status", { replace: true });
          } catch (err) {
            if (!isCurrent()) return;
            if (err instanceof ApiError && err.isAuthoritativeNotFound()) {
              // 仅 HTTP 404 + 40401 + not_found 三者一致才算权威无记录，允许返回申请页重新提交。
              if (attempt?.status === "pending") {
                setApplicationDraft({
                  displayName: attempt.displayName,
                  status: "none",
                  ownerSubjectId: result.subjectId,
                });
              }
              navigate("/access/apply", { replace: true });
            } else {
              // 读取失败（5xx/429/网络/错配错误）：保持待核对，仅允许手动重读，不落到可填写表单。
              setApplicationDraft({
                displayName: attempt?.displayName ?? "",
                status: "pending",
                ownerSubjectId: result.subjectId,
                requestId: attempt?.requestId,
              });
              // 失败结果与请求 ID 同样走一次性内存交接，不进入浏览器历史。
              handOffVerifyFailure(
                result.applicationProof,
                err instanceof ApiError ? err.requestId : undefined,
              );
              navigate("/access/status", { replace: true });
            }
          }
          return;
        }
        setChallenge(result.challenge);
        navigate(result.totpBindingRequired ? "/security/totp/setup" : "/security/totp/verify", {
          replace: true,
          state: { returnTo: takeAdminReturnTo(state) },
        });
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.userMessage() : "企业身份核验失败，请重试。");
      });
  }, [navigate, searchParams, setChallenge, setReplacementChallenge]);

  if (error) {
    return (
      <main className="centered centered--narrow">
        <div className="card">
          <div className="card__body">
            <h1 tabIndex={-1}>无法完成登录</h1>
            <p className="subtitle" style={{ color: "var(--muted)", margin: "12px 0 20px" }}>
              {error}
            </p>
            <Button block onClick={() => navigate("/login", { replace: true })}>
              重新发起企业登录
            </Button>
            <div style={{ textAlign: "center", marginTop: 16 }}>
              <Link to="/access/status">查询申请进度</Link>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return <FullPageLoader label="正在核验企业身份" />;
}
