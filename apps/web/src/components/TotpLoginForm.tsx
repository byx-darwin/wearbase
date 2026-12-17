import { useRef, useState } from "react";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { VerifyTotpResponse } from "../api/types";
import { isValidTotpCode, normalizeTotpInput } from "../lib/totp";
import { Button } from "./Button";
import { Field } from "./Field";

interface TotpLoginFormProps {
  challenge: string;
  binding?: boolean;
  disabled: boolean;
  onVerified: (session: VerifyTotpResponse) => void;
  onExpired: () => void;
}

export function TotpLoginForm({ challenge, binding, disabled, onVerified, onExpired }: TotpLoginFormProps) {
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  function edit(value: string) {
    setCode(value);
    setError(undefined);
  }

  function paste(event: React.ClipboardEvent<HTMLInputElement>) {
    // 浏览器在触发 onChange 前就会按 maxLength 截断带分组空格的验证码。
    event.preventDefault();
    if (submitting) return;
    const value = event.clipboardData.getData("text/plain").replace(/\s/g, "");
    if (!isValidTotpCode(value)) {
      setCode("");
      setError("请粘贴完整的 6 位数字验证码。");
      return;
    }
    edit(value);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || submitting) return;
    if (!isValidTotpCode(code)) {
      setError("请输入 6 位数字验证码。");
      input.current?.focus();
      return;
    }
    setError(undefined);
    setSubmitting(true);
    try {
      onVerified(await api.verifyTotp(challenge, code));
    } catch (err) {
      if (err instanceof ApiError && err.isChallengeExpired()) {
        onExpired();
        return;
      }
      if (err instanceof ApiError && err.isInvalidTotp()) {
        setCode("");
        setError("验证未通过。请核对验证器中的 WearBase 账号，重新输入当前 6 位验证码。");
        input.current?.focus();
        return;
      }
      setError(err instanceof ApiError ? err.userMessage() : "验证失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <Field
        label="6 位验证码"
        htmlFor="totp-code"
        error={error}
        hint={binding ? "验证器上每 30 秒更新一次。" : "若持续失败，请核对设备自动时间是否开启。"}
      >
        <input
          ref={input}
          id="totp-code"
          className="input input--code"
          value={code}
          readOnly={submitting}
          onChange={(event) => edit(normalizeTotpInput(event.target.value))}
          onPaste={paste}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="000000"
          aria-invalid={!!error}
        />
      </Field>
      <Button block type="submit" loading={submitting} disabled={disabled}>
        {binding ? "验证并绑定" : "验证并登录"}
      </Button>
    </form>
  );
}
