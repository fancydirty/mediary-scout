"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy } from "lucide-react";
import {
  hostEndpointNames, hostEndpointOrigin, hostEndpointStatus, preferHostEndpoint,
  type HostEndpoint, type HostEndpointKind,
} from "@media-track/workflow/sync";
import { copyText } from "../lib/copy-text";
import { getDesktopBridge } from "../lib/desktop-player";
import { hostPreference, loadHostLinks, rememberDesktopEndpoint, rememberHostPreference } from "../lib/sync/host-links-client";
import type { DeviceSummary } from "../lib/sync/device-summary";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Button } from "./ui/button";

type View = Awaited<ReturnType<typeof loadHostLinks>>;
type Select = (entry?: HostEndpoint, open?: boolean) => void;
const choiceEvent = "mediary:host-entrance-choice";
const clipboardValidationError = new Error("host-endpoint-invalid");

function closePopup(popup: Window | null | undefined) {
  try { popup?.close(); } catch { /* Ignore closed or blocked popups. */ }
}

export function HostLinks({ summary }: { summary: DeviceSummary }) {
  if (!summary.active || summary.draining || summary.upgradeRequired || summary.surface === "mobile") return null;
  return <CurrentHostLinks key={summary.scope} scope={summary.scope} desktop={summary.surface === "desktop"}
    updated={summary.hostEndpointRevision ?? 0} />;
}

function CurrentHostLinks({ scope, desktop, updated }: { scope: string; desktop: boolean; updated: number }) {
  const [view, show] = useState<View>();
  const [feedback, notify] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const session = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  // Keep click-time revalidation decoupled from background refreshes: a newer
  // refresh only wins state updates via `sequence`, never cancels a click.
  const revalidate = useCallback(async () => {
    const active = session.current;
    if (!active || active.signal.aborted) return null;
    const id = ++sequence.current;
    const result = await loadHostLinks(scope, active.signal);
    if (active.signal.aborted) return null;
    const next = result && { ...result, preferred: desktop ? result.preferred : hostPreference(scope) };
    if (id === sequence.current) show(next);
    return next;
  }, [scope, desktop]);
  const refresh = revalidate;
  useEffect(() => {
    if (!/^[a-f0-9]{32}$/.test(scope)) return;
    const active = new AbortController();
    session.current = active;
    const focused = () => { void refresh(); };
    const changed = (event: Event) => {
      const choice = (event as CustomEvent<{ scope: string; kind: HostEndpointKind }>).detail;
      if (choice?.scope === scope) show(old => old && { ...old, preferred: choice.kind });
    };
    window.addEventListener("focus", focused);
    window.addEventListener(choiceEvent, changed);
    return () => {
      active.abort();
      window.removeEventListener("focus", focused);
      window.removeEventListener(choiceEvent, changed);
      clearTimeout(timer.current);
    };
  }, [refresh, scope]);
  useEffect(() => { void refresh(); }, [updated, refresh]);

  function message(text: string) {
    if (session.current?.signal.aborted) return;
    clearTimeout(timer.current);
    notify(text);
    timer.current = setTimeout(() => notify(""), 2100);
  }

  async function select(entry?: HostEndpoint, open = false) {
    // A menu can stay open across a switch, withdrawal or reassignment.
    // Re-read the scoped local projection immediately before each action.
    const resolveValidated = (latest: View | null) => {
      if (!latest) return null;
      const candidate = entry ? latest.endpoints.find(e => e.origin === entry.origin && e.kind === entry.kind)
        : preferHostEndpoint(latest.endpoints, latest.preferred);
      const origin = candidate && hostEndpointOrigin(candidate.kind, candidate.origin);
      return candidate && origin ? { target: candidate, origin } : null;
    };

    let target: HostEndpoint;
    if (open) {
      const bridge = getDesktopBridge();
      const isDesktopBridge = !!bridge?.isDesktop;
      // Preserve WebKit/Safari transient user activation by opening the blank
      // tab synchronously before awaiting revalidation.
      let popup: Window | null | undefined;
      if (!isDesktopBridge) {
        popup = window.open("about:blank", "_blank");
        if (popup) popup.opener = null;
      }
      try {
        const latest = await revalidate();
        if (session.current?.signal.aborted || !latest) {
          closePopup(popup);
          return;
        }
        const resolved = resolveValidated(latest);
        if (!resolved) {
          closePopup(popup);
          return message("入口已变更，请重新选择");
        }
        if (isDesktopBridge) {
          if (!await bridge.openHostEndpoint?.(scope, resolved.origin)) return message("未能打开浏览器");
        } else {
          if (!popup) return message("浏览器拦截了新窗口，请允许弹窗或复制链接");
          popup.location.replace(resolved.origin);
        }
        target = resolved.target;
      } catch {
        closePopup(popup);
        return message("未能打开浏览器");
      }
    } else {
      const supportsClipboardItem =
        typeof ClipboardItem === "function" &&
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.write === "function";
      if (supportsClipboardItem) {
        // Drive ClipboardItem with a promise created synchronously inside the
        // click handler so Safari/WebKit retains transient activation.
        type CheckResult =
          | { status: "ok"; target: HostEndpoint; origin: string }
          | { status: "stale" | "unavailable" | "aborted" };
        const checked: Promise<CheckResult> = revalidate().then(latest => {
          if (session.current?.signal.aborted) return { status: "aborted" as const };
          if (!latest) return { status: "unavailable" as const };
          const resolved = resolveValidated(latest);
          return resolved ? { status: "ok" as const, ...resolved } : { status: "stale" as const };
        });
        const blobPromise = checked.then(result => {
          if (result.status !== "ok") throw clipboardValidationError;
          return new Blob([result.origin], { type: "text/plain" });
        });
        blobPromise.catch(() => {});
        let copied = false;
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": blobPromise })]);
          copied = true;
        } catch {
          copied = false;
        }
        const result = await checked;
        if (result.status !== "ok" || session.current?.signal.aborted) {
          if (result.status === "stale" && !session.current?.signal.aborted) message("入口已变更，请重新选择");
          return;
        }
        if (!copied) {
          try {
            if (!await copyText(result.origin)) return message("复制失败，请重试");
          } catch {
            return message("复制失败，请重试");
          }
        }
        target = result.target;
      } else {
        const latest = await revalidate();
        if (session.current?.signal.aborted || !latest) return;
        const resolved = resolveValidated(latest);
        if (!resolved) return message("入口已变更，请重新选择");
        try {
          if (!await copyText(resolved.origin)) return message("复制失败，请重试");
        } catch {
          return message("复制失败，请重试");
        }
        target = resolved.target;
      }
    }
    if (session.current?.signal.aborted) return;
    if (!open) message("已复制 " + hostEndpointNames[target.kind] + " 地址");
    // A fallback quick copy must not overwrite a temporarily absent choice.
    if (!entry) return;
    if (desktop) {
      const saved = await rememberDesktopEndpoint(scope, entry.kind).catch(() => false);
      if (!saved) return message(open ? "已打开，未记住选择" : "已复制，未记住选择");
    } else rememberHostPreference(scope, entry.kind);
    if (!session.current?.signal.aborted) {
      window.dispatchEvent(new CustomEvent(choiceEvent, { detail: { scope, kind: entry.kind } }));
    }
  }

  if (view === undefined) return <span className="m2-host-links" aria-busy="true" />;
  if (!view) return <button type="button" className="m2-host-note" onClick={() => void refresh()}>重新读取地址</button>;
  return <HostEndpointButtons key={view.endpoints.length ? "ready" : "empty"} {...view} feedback={feedback}
    refresh={() => { notify(""); void refresh(); }} select={select} />;
}

export function HostEndpointButtons({ endpoints, preferred, select, feedback, refresh }: {
  endpoints: HostEndpoint[]; preferred: HostEndpointKind | undefined; select: Select; feedback: string; refresh: () => void;
}) {
  const [open, toggle] = useState(false);
  const best = preferHostEndpoint(endpoints, preferred);
  if (!best) return <span className="m2-host-empty"><span className="m2-host-note">主机尚未开启远程访问</span>{feedback ? <span role="status" className="m2-host-feedback is-inline">{feedback}</span> : null}</span>;
  const copied = feedback.startsWith("已复制");
  const name = hostEndpointNames[best.kind];
  return <span className="m2-host-links" onClick={event => event.stopPropagation()}>
    <Button size="sm" variant="ghost" className="m2-host-copy rounded-none" aria-label={"复制链接 · " + name}
      title={"复制" + name + "地址 · " + hostEndpointStatus(best)} onClick={() => select()}>
      {copied ? <>已复制 <Check size={13} aria-hidden /></> : <>复制链接</>}
    </Button>
    <Popover open={open} onOpenChange={next => { toggle(next); if (next) refresh(); }}>
      <PopoverTrigger asChild>
        <Button size="icon" variant="ghost" className="m2-host-expand rounded-none" aria-label="查看主机访问入口">
          <ChevronDown size={15} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={12} aria-label="主机访问入口" className="m2-host-menu">
        {endpoints.map(e => {
          const label = hostEndpointNames[e.kind], status = hostEndpointStatus(e);
          return <div key={e.origin} className="m2-host-entry">
            <div>
              <strong>{label}{e === best && <Check aria-label="当前首选" size={14} />}</strong>
              <span>{status}</span>
              <bdi dir="ltr">{e.origin}</bdi>
            </div>
            <Button size="icon" variant="ghost" aria-label={"复制" + label + " · " + status} title="复制"
              onClick={() => { toggle(false); select(e); }}><Copy size={16} aria-hidden /></Button>
            <Button size="icon" variant="ghost" aria-label={"在浏览器打开" + label + " · " + status} title="在浏览器打开"
              onClick={() => { toggle(false); select(e, true); }}><ArrowUpRight size={18} aria-hidden /></Button>
          </div>;
        })}
      </PopoverContent>
    </Popover>
    <span role="status" className="m2-host-feedback">{feedback}</span>
  </span>;
}
