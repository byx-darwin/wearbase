import { useRef, useState } from "react";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { VerifyTotpResponse } from "../api/types";
import { Button } from "./Button";
import { Field } from "./Field";

interface TotpLoginFormProps {
  challenge: string;
  binding?: boolean;
  disabled: boolean;
  onVerified: (session: VerifyTotpResponse) => void;
  onExpired: () => void;
}

interface VerificationError {
  message: string;
  reason: string;
  requestId?: string;
}

function verificationError(err: unknown): VerificationError {
  if (!(err instanceof ApiError)) {
    return { message: "验证失败，请重试。", reason: "请求异常" };
  }
  // 只保留服务端生成的请求 ID 和固定文案，不保存原始错误、请求或响应。
  const requestId = err.requestId && /^[a-f0-9]{32}$/i.test(err.requestId) ? err.requestId : undefined;
  if (err.isInvalidTotp()) {
    return {
      message: "验证未通过。请核对验证器中的 WearBase 账号，重新输入当前 6 位验证码。",
      reason: "服务端未通过验证码校验",
      requestId,
    };
  }
  if (err.network) {
    return { message: "网络连接中断，请重新输入当前验证码。", reason: "未收到服务端响应" };
  }
  const reason = err.isRateLimited() ? "请求受限"
    : !err.hasApprovedEnvelope() ? "响应格式异常"
    : err.httpStatus >= 500 ? "服务暂时不可用" : "验证请求失败";
  return { message: err.userMessage(), reason, requestId };
}

export function TotpLoginForm({ challenge, binding, disabled, onVerified, onExpired }: TotpLoginFormProps) {
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<VerificationError>();
  const [submitting, setSubmitting] = useState(false);

  function rejectInput(message: string) {
    setCode("");
    setError({ message, reason: "输入格式不符，未发送请求" });
    input.current?.focus();
  }

  function edit(raw: string, pasted = false) {
    if (submitting) return;
    // 手输、系统自动填充和粘贴均先检查完整输入，不能截取前六位。
    const value = raw.replace(/\s/g, "");
    if (/[^0-9]/.test(value)) {
      rejectInput("验证码只能包含数字 0 到 9，请重新输入。");
      return;
    }
    if (value.length > 6) {
      rejectInput("验证码超过 6 位，请重新输入完整的 6 位数字验证码。");
      return;
    }
    if (pasted && value.length !== 6) {
      rejectInput("请粘贴完整的 6 位数字验证码。");
      return;
    }
    setCode(value);
    setError(undefined);
  }

  function paste(event: React.ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    edit(event.clipboardData.getData("text/plain"), true);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || submitting) return;
    if (!code && error) {
      input.current?.focus();
      return;
    }
    if (!/^[0-9]{6}$/.test(code) || input.current?.value !== code) {
      rejectInput("请重新输入完整的 6 位数字验证码。");
      return;
    }
    setError(undefined);
    setSubmitting(true);
    try {
      onVerified(await api.verifyTotp(challenge, code));
    } catch (err) {
      setCode("");
      if (err instanceof ApiError && err.isChallengeExpired()) {
        onExpired();
        return;
      }
      setError(verificationError(err));
      input.current?.focus();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <Field
        label="6 位验证码"
        htmlFor="totp-code"
        error={error?.message}
        hint={binding ? "验证器上每 30 秒更新一次。" : "若持续失败，请核对设备自动时间是否开启。"}
      >
        <input
          ref={input}
          id="totp-code"
          className="input input--code"
          value={code}
          readOnly={submitting}
          onChange={(event) => edit(event.target.value)}
          onPaste={paste}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000000"
          aria-invalid={!!error}
        />
      </Field>
      {error && (
        <details className="field__hint" style={{ marginBottom: 16, overflowWrap: "anywhere" }}>
          <summary>查看诊断信息</summary>
          <div>{binding ? "首次绑定" : "登录验证"} · {error.reason}</div>
          {error.requestId && <div className="mono">请求 ID：{error.requestId}</div>}
        </details>
      )}
      <Button block type="submit" loading={submitting} disabled={disabled}>
        {binding ? "验证并绑定" : "验证并登录"}
      </Button>
    </form>
  );
}
