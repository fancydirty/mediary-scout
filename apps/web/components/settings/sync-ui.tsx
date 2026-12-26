"use client";

import { useRef, type MouseEventHandler, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, X, type LucideIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { useCinemaAccount } from "./sync-client";

/** A streamed button exists before React has attached its click handler. */
export function markSettingsTrigger(node: HTMLButtonElement | null) {
  if (node) node.dataset.settingsOpen = "ready";
}

export function SyncLine({ name, hint, icon: Icon, graphic, children, onClick, disabled, chevron = true, id, danger, href, chosen, openOnHash }: {
  name: ReactNode; hint?: ReactNode; icon?: LucideIcon; graphic?: ReactNode; children?: ReactNode; href?: string; chosen?: boolean; openOnHash?: boolean;
  onClick?: MouseEventHandler<HTMLButtonElement> | undefined; disabled?: boolean; chevron?: boolean; id?: string; danger?: boolean;
}) {
  const content = <>
    {graphic ?? (Icon && <Icon size={19} aria-hidden />)}
    <span className="sync-line-text"><strong>{name}</strong>{hint && <small>{hint}</small>}</span>
    {children}
    {(onClick || href) && chevron && (chosen ? <Check size={18} aria-hidden className="accent" /> : <ChevronRight size={16} aria-hidden className="sync-chevron" />)}
  </>;
  if (href) return <a href={href} id={id} className="sync-line">{content}</a>;
  return onClick
    ? <button type="button" id={id} data-settings-open={openOnHash ? "pending" : undefined}
        ref={openOnHash ? markSettingsTrigger : undefined} className="sync-line" aria-pressed={chosen} data-danger={danger || undefined}
        onClick={onClick} disabled={disabled}>{content}</button>
    : <div id={id} className="sync-line">{content}</div>;
}

export function SyncSheet({ dismiss, restore, children, className, fallbackId = "settings-tab-sync" }: {
  dismiss: () => void; restore: () => HTMLElement | null; children: ReactNode; className?: string; fallbackId?: string;
}) {
  return <Dialog open onOpenChange={open => { if (!open) dismiss(); }}>
    <DialogContent className={className ? "m2-sync-sheet " + className : "m2-sync-sheet"} overlayClassName="m2-sync-overlay"
      onCloseAutoFocus={event => {
        event.preventDefault();
        const origin = restore();
        if (className && !origin?.closest("[role=dialog]") &&
            document.querySelector(".m2-companion-sheet[data-state=open]:not([aria-hidden=true])")) return;
        if (origin?.isConnected && !origin.closest("[hidden]")) origin.focus({ preventScroll: true });
        else (document.querySelector<HTMLElement>(".m2-settings-rail-tab[aria-selected=true]") ??
          document.getElementById(fallbackId))?.focus({ preventScroll: true });
      }}
      onOpenAutoFocus={event => {
        const sheet = event.currentTarget as HTMLElement;
        const selector = sheet.classList.contains("m2-companion-sheet")
          ? "[data-safe]:not(:disabled)"
          : "[data-safe]:not(:disabled), input:not([type=radio]):not([type=checkbox]):enabled";
        const focus = sheet.querySelector<HTMLElement>(selector) ?? sheet.querySelector<HTMLElement>("h2");
        if (focus) { event.preventDefault(); focus.focus({ preventScroll: true }); }
      }}>
      {children}
      <button className="m2-sync-close" aria-label="关闭" type="button" onClick={dismiss}><X size={19} /></button>
    </DialogContent>
  </Dialog>;
}

export function SyncPage({ title, body, children, footer, size = "normal", back }: {
  title: ReactNode; body?: ReactNode; children?: ReactNode; footer?: ReactNode; back?: (() => void) | undefined; size?: "normal" | "large" | "confirm";
}) {
  return <>
    <header className="sync-sheet-title" data-size={size}>
      {back && <button type="button" className="icon" aria-label="返回" onClick={back}><ArrowLeft size={18} /></button>}
      <DialogTitle tabIndex={-1}>{title}</DialogTitle>
    </header>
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
