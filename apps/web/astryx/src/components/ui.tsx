import { Button } from '@astryxdesign/core/Button';
import type { ButtonProps } from '@astryxdesign/core/Button';
import { useTooltip } from '@astryxdesign/core/Tooltip';
import { ChevronLeft, ChevronRight, ChevronUp, Copy, Download, Eye, Pencil, Plus, RefreshCw, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { statusLabels } from '../data/model';
import type { Tone, UserStatus } from '../data/model';

export function Action({ className = '', size = 'lg', variant = 'secondary', ...props }: ButtonProps) {
  return <Button {...props} size={size} variant={variant} className={`action action-${variant} ${className}`} />;
}

const iconActions = {
  add: { icon: Plus, variant: 'primary' },
  refresh: { icon: RefreshCw, variant: 'secondary' },
  edit: { icon: Pencil, variant: 'ghost' },
  remove: { icon: Trash2, variant: 'ghost' },
  view: { icon: Eye, variant: 'ghost' },
  export: { icon: Download, variant: 'secondary' },
  copy: { icon: Copy, variant: 'ghost' },
  reset: { icon: RotateCcw, variant: 'ghost' },
  search: { icon: Search, variant: 'primary' },
  collapse: { icon: ChevronUp, variant: 'ghost' },
  previous: { icon: ChevronLeft, variant: 'ghost' },
  next: { icon: ChevronRight, variant: 'ghost' },
} as const;

export function IconAction({ kind, label, size = 'sm', variant, isDisabled, onClick, hint, ...props }:
  Omit<ButtonProps, 'icon' | 'isIconOnly' | 'tooltip' | 'ref'> & { kind: keyof typeof iconActions; hint?: string }) {
  const { icon: Icon, variant: defaultVariant } = iconActions[kind];
  const tooltip = useTooltip({ isEnabled: !isDisabled || Boolean(hint) });

  return <>
    <Action {...props} ref={tooltip.ref} label={label} aria-description={hint} variant={variant ?? defaultVariant} size={size}
      icon={<Icon size={16} aria-hidden="true" />} isIconOnly isDisabled={isDisabled} className={`icon-action ${props.className ?? ''}`}
      onClick={event => { tooltip.hide(); onClick?.(event); }} />
    {tooltip.renderTooltip(<span aria-hidden="true">{hint ?? label}</span>)}
  </>;
}

export function PanelActions({ children }: { children: ReactNode }) {
  return <div className="actions panel-actions" role="group" aria-label="面板操作">{children}</div>;
}

export function Avatar({ name, tone = 'mint' }: { name: string; tone?: Tone }) {
  return <span className={`avatar ${tone}`} aria-hidden="true">{Array.from(name.trim())[0] || '?'}</span>;
}

export function StatusBadge({ status }: { status: UserStatus }) {
  const tone = status === 'active' ? 'green' : status === 'pending' ? 'amber' : '';
  return <span className={`badge ${tone}`}><i aria-hidden="true" />{statusLabels[status]}</span>;
}

export function Drawer({ title, subtitle, onClose, children, footer, compact = false }: {
  title: string; subtitle: string; onClose: () => void; children: ReactNode; footer: ReactNode; compact?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const description = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return <dialog ref={ref} className={compact ? 'drawer drawer-compact' : 'drawer'} aria-labelledby={heading} aria-describedby={description}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="drawer-head">
      <div><h2 id={heading}>{title}</h2><p id={description}>{subtitle}</p></div>
      <Action label={compact ? '关闭确认' : '关闭侧栏'} variant="ghost" isIconOnly icon={<X size={19} />} onClick={onClose} />
    </div>
    <div className="drawer-body">{children}</div>
    <div className="drawer-foot">{footer}</div>
  </dialog>;
}
