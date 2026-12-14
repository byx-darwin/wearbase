import { useEffect, useRef, type ReactNode } from "react";
import { useRateLimit } from "../auth/ratelimit";
import { Button } from "./Button";
import { RateLimitAlert } from "./RateLimitNotice";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  confirmLabel: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}

/** 敏感操作二次确认弹窗。高影响操作默认聚焦取消，Esc 在可取消阶段关闭。 */
export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  busy = false,
  confirmDisabled = false,
  danger = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const { blocked } = useRateLimit();

  useEffect(() => {
    if (!open) {
      return;
    }
    const previous = document.activeElement as HTMLElement | null;
    return () => {
      previous?.focus();
    };
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      return;
    }
    if (busy) {
      dialog.focus();
    } else if (document.activeElement === dialog || !dialog.contains(document.activeElement)) {
      // 高影响操作默认聚焦「取消」，避免误确认。
      dialog.querySelector<HTMLButtonElement>('button[data-dialog-cancel]')?.focus();
    }
  }, [open, busy]);

  if (!open) {
    return null;
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Tab") {
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      const focusables = dialog.querySelectorAll<HTMLElement>(
        ':is(button, [href], input, select, textarea, [tabindex]):not(:disabled):not([tabindex="-1"])',
      );
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        onKeyDown={handleKeyDown}
      >
        <div className="dialog__header">
          <h2 id="confirm-dialog-title">{title}</h2>
        </div>
        <div className="dialog__body">
          {children}
          <RateLimitAlert />
        </div>
        <div className="dialog__footer">
          <Button
            variant="secondary"
            onClick={onCancel}
            disabled={busy}
            data-dialog-cancel="true"
          >
            取消
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            onClick={onConfirm}
            loading={busy}
            disabled={blocked || confirmDisabled}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
