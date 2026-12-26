"use client";

import { useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { SyncPage, SyncSheet } from "./sync-ui";
import { Button } from "../ui/button";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";

export { SyncLine as Row } from "./sync-ui";

export function SettingsDialog({ title, body, children, footer, className, onClose, back, confirm, restore }: {
  title: string; body?: ReactNode; children?: ReactNode; footer?: ReactNode; className?: string;
  onClose: () => void; back?: (() => void) | undefined; confirm?: boolean; restore?: (() => HTMLElement | null) | undefined;
}) {
  const origin = useRef(typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return <SyncSheet key={confirm ? "confirm" : "editor"} dismiss={onClose} restore={restore ?? (() => origin.current)}
    className={"m2-companion-sheet " + (className ?? "")} fallbackId="settings-tab-cue">
    <SyncPage title={title} body={body} footer={footer} size={confirm ? "confirm" : "normal"} back={back}>
      {children}
    </SyncPage>
  </SyncSheet>;
}

export function Confirm({ title, body, yes, onClose, onConfirm, busy, children }: {
  title: string; body: ReactNode; yes: string; onClose: () => void; onConfirm: () => void; busy: boolean; children?: ReactNode;
}) {
  return <SettingsDialog title={title} body={body} confirm onClose={onClose} footer={<>
    <Button data-safe variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
    <Button variant="danger" size="sm" disabled={busy} onClick={onConfirm}>{busy ? "处理中…" : yes}</Button>
  </>}>{children}</SettingsDialog>;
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

export { SettingsDialog as CompanionDialog };

export function State({ tone, busy, children }: { tone?: "dim" | "warn" | "bad" | undefined; busy?: boolean; children: ReactNode }) {
  return <span className={"state" + (tone ? " " + tone : "")}>
    {busy ? <LoaderCircle size={14} aria-hidden className="animate-spin" /> : <i aria-hidden />}{children}
  </span>;
}

export function Picker<T extends string>({ label, options, value, onChange, disabled, name }: {
  label: string; options: readonly (readonly [T, string])[]; value: T; onChange: (value: T) => void; disabled?: boolean; name?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find(([id]) => id === value)?.[1] ?? value;
  return <Popover open={open} onOpenChange={setOpen}>
    {name && <input type="hidden" name={name} disabled={disabled} value={value} />}
    <PopoverTrigger className="settings-picker" aria-label={label + "，" + current} disabled={disabled}>
      {current}<ChevronDown size={13} aria-hidden />
    </PopoverTrigger>
    <PopoverContent aria-label={label} className="settings-options z-[550] w-auto" onOpenAutoFocus={event => {
      const selected = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[aria-checked=true]');
      if (selected) { event.preventDefault(); selected.focus(); }
    }}>
      <div role="menu" aria-label={label} onKeyDown={event => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll("button")];
        const i = buttons.indexOf(event.target as HTMLButtonElement);
        let index: number;
        if (event.key === "Home") index = 0;
        else if (event.key === "End") index = buttons.length - 1;
        else {
          const step = event.key === "ArrowDown" ? 1 : -1;
          index = (i + step + buttons.length) % buttons.length;
        }
        buttons[index]?.focus();
      }}>
        {options.map(([id, title], idx) => {
          const checked = id === value;
          const isTabStop = checked || (!options.some(([opt]) => opt === value) && idx === 0);
          return <button key={id} type="button" role="menuitemradio" aria-checked={checked}
            tabIndex={isTabStop ? 0 : -1}
            onClick={() => { setOpen(false); if (!checked) onChange(id); }}>
            {title}{checked && <Check size={15} aria-hidden />}
          </button>;
        })}
      </div>
    </PopoverContent>
  </Popover>;
}
