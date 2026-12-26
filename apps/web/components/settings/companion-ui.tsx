"use client";

import { useRef, type ReactNode } from "react";
import { SyncPage, SyncSheet } from "./sync-ui";
import { Button } from "../ui/button";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";

export { SyncLine as Row } from "./sync-ui";

export function CompanionDialog({ title, body, children, footer, className, onClose, back, confirm, restore }: {
  title: string; body?: ReactNode; children?: ReactNode; footer?: ReactNode; className?: string;
  onClose: () => void; back?: (() => void) | undefined; confirm?: boolean; restore?: (() => HTMLElement | null) | undefined;
}) {
  const origin = useRef(typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return <SyncSheet dismiss={onClose} restore={restore ?? (() => origin.current)}
    className={"m2-companion-sheet " + (className ?? "")} fallbackId="settings-tab-cue">
    <SyncPage title={title} body={body} footer={footer} size={confirm ? "confirm" : "normal"} back={back}>
      {children}
    </SyncPage>
  </SyncSheet>;
}

export function Confirm({ title, body, yes, onClose, onConfirm, busy, children }: {
  title: string; body: ReactNode; yes: string; onClose: () => void; onConfirm: () => void; busy: boolean; children?: ReactNode;
}) {
  return <CompanionDialog title={title} body={body} confirm onClose={onClose} footer={<>
    <Button data-safe variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
    <Button variant="danger" size="sm" disabled={busy} onClick={onConfirm}>{busy ? "处理中…" : yes}</Button>
  </>}>{children}</CompanionDialog>;
}

export function Segments<T extends string>({ label, options, value, onChange, disabled }: {
  label: string; options: readonly (readonly [T, ReactNode])[]; value: T; onChange: (value: T) => void; disabled?: boolean;
}) {
  return <Tabs className="seg" value={value} onValueChange={next => onChange(next as T)}>
    <TabsList aria-label={label}>
      {options.map(([id, title]) => <TabsTrigger key={id} value={id} disabled={disabled}>{title}</TabsTrigger>)}
    </TabsList>
  </Tabs>;
}
