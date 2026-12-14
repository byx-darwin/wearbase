import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "../../components/Button";

export function OperationDrawer({ title, subtitle, onClose, children, footer, className, busy = false }: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  busy?: boolean;
}) {
  const headingId = useId();
  const subtitleId = useId();
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    if (!dialog) return;

    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");

    return () => {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={ref} className={className ? "wearbase-operation-drawer " + className : "wearbase-operation-drawer"}
      aria-labelledby={headingId} aria-describedby={subtitle ? subtitleId : undefined}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <header className="wearbase-operation-drawer__header">
        {subtitle ? <div><h2 id={headingId}>{title}</h2><p id={subtitleId}>{subtitle}</p></div> : <h2 id={headingId}>{title}</h2>}
        <Button variant="ghost" className="wearbase-operation-icon" aria-label="关闭侧栏" title="关闭侧栏" disabled={busy} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </Button>
      </header>
      <div className="wearbase-operation-drawer__body">{children}</div>
      {footer ? <footer className="wearbase-operation-drawer__footer">{footer}</footer> : null}
    </dialog>
  );
}
