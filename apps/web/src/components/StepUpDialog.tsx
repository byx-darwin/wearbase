import { useId, useState, type ReactNode } from "react";
import { Alert } from "./Alert";
import { ConfirmDialog } from "./ConfirmDialog";
import { Field } from "./Field";

interface StepUpDialogProps {
  title: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onVerify: (code: string) => void;
  onCancel: () => void;
  children: ReactNode;
}

export function StepUpDialog({ title, confirmLabel, busy, error, onVerify, onCancel, children }: StepUpDialogProps) {
  const inputId = useId();
  const [code, setCode] = useState("");
  const valid = /^\d{6}$/.test(code);

  function verify() {
    if (!valid || busy) return;
    setCode("");
    onVerify(code);
  }

  return (
    <ConfirmDialog
      open
      title={title}
      confirmLabel={confirmLabel}
      confirmDisabled={!valid}
      busy={busy}
      onConfirm={verify}
      onCancel={onCancel}
    >
      {children}
      {error ? <Alert kind="error">{error}</Alert> : null}
      <Field label="6 位验证码" htmlFor={inputId} required>
        <input
          id={inputId}
          className="input"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          disabled={busy}
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
        />
      </Field>
    </ConfirmDialog>
  );
}
