"use client";

import { useRef, type MouseEventHandler, type ReactNode } from "react";
import { ChevronRight, X, type LucideIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { useCinemaAccount } from "./sync-client";

export function SyncLine({ name, hint, icon: Icon, graphic, children, onClick, disabled, chevron = true, id, danger }: {
  name: ReactNode; hint?: ReactNode; icon?: LucideIcon; graphic?: ReactNode; children?: ReactNode;
  onClick?: MouseEventHandler<HTMLButtonElement> | undefined; disabled?: boolean; chevron?: boolean; id?: string; danger?: boolean;
}) {
  const content = <>
    {graphic ?? (Icon && <Icon size={19} aria-hidden />)}
    <span className="sync-line-text"><strong>{name}</strong>{hint && <small>{hint}</small>}</span>
    {children}
    {onClick && chevron && <ChevronRight size={16} aria-hidden className="sync-chevron" />}
  </>;
  return onClick
    ? <button type="button" id={id} className="sync-line" data-danger={danger || undefined}
        onClick={onClick} disabled={disabled}>{content}</button>
    : <div id={id} className="sync-line">{content}</div>;
}

export function SyncSheet({ dismiss, restore, children }: {
  dismiss: () => void; restore: () => HTMLElement | null; children: ReactNode;
}) {
  return <Dialog open onOpenChange={open => { if (!open) dismiss(); }}>
    <DialogContent className="m2-sync-sheet" overlayClassName="m2-sync-overlay"
      onCloseAutoFocus={event => {
        event.preventDefault();
        const origin = restore();
        if (origin?.isConnected) origin.focus({ preventScroll: true });
        else document.getElementById("settings-tab-sync")?.focus({ preventScroll: true });
      }}
      onOpenAutoFocus={event => {
        const sheet = event.currentTarget as HTMLElement;
        const focus = sheet.querySelector<HTMLElement>("[data-safe]:not(:disabled), input:not([type=radio]):not([type=checkbox]):enabled")
          ?? sheet.querySelector<HTMLElement>("h2");
        if (focus) { event.preventDefault(); focus.focus({ preventScroll: true }); }
      }}>
      {children}
      <button className="m2-sync-close" aria-label="关闭" type="button" onClick={dismiss}><X size={19} /></button>
    </DialogContent>
  </Dialog>;
}

export function SyncPage({ title, body, children, footer, size = "normal" }: {
  title: ReactNode; body?: ReactNode; children?: ReactNode; footer?: ReactNode; size?: "normal" | "large" | "confirm";
}) {
  return <>
    <header className="sync-sheet-title" data-size={size}><DialogTitle tabIndex={-1}>{title}</DialogTitle></header>
    <div className="sync-sheet-body">
      <DialogDescription className={body ? "sync-description" : "sr-only"}>{body || "按 Esc 返回"}</DialogDescription>
      {children}
    </div>
    {footer && <footer className="sync-sheet-footer">{footer}</footer>}
  </>;
}

export function SyncConfirm({ title, body, yes, danger, cancel, confirm, disabled }: {
  title: string; body: ReactNode; yes: string; danger?: boolean; cancel: () => void; confirm: () => void; disabled?: boolean;
}) {
  const { busy, error, clearMessage } = useCinemaAccount();
  const origin = useRef(typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  function dismiss() {
    if (busy) return;
    clearMessage();
    cancel();
  }
  return <SyncSheet dismiss={dismiss} restore={() => origin.current}>
    <SyncPage size="confirm" title={title} body={body} footer={<>
      <Button variant="ghost" data-safe disabled={!!busy} onClick={dismiss}>取消</Button>
      <Button variant={danger ? "danger" : "primary"} disabled={!!busy || disabled} onClick={confirm}>{yes}</Button>
    </>}>
      {error && <p role="alert" className="m2-sync-error">{error}</p>}
    </SyncPage>
  </SyncSheet>;
}
