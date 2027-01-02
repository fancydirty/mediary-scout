"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useRouter } from "../lib/use-router";
import { MediaryWordmark } from "./mediary-brand";
import { Button } from "./ui/button";

const signal = "mediary:browser-lock";
const transitionSignal = "mediary:browser-session-transition";
const LOCKING_WATCHDOG_MS = 14_000;
const SESSION_TRANSITION_TIMEOUT_MS = 15_000;
type Phase = "open" | "unreachable" | "locking" | "retry" | "locked";

let inFlightTransitions = 0;
let mountedSessionKey: string | null = null;
let supersededSessionKey: string | null = null;
let supersededTimer: ReturnType<typeof setTimeout> | undefined;

type TransitionMessage = {
  kind: "pause" | "commit" | "resume" | "expire";
  supersededKey?: string | null;
};

function clearSupersededSession() {
  supersededSessionKey = null;
  if (supersededTimer !== undefined) {
    clearTimeout(supersededTimer);
    supersededTimer = undefined;
  }
}

function holdSupersededSession(key: string) {
  clearSupersededSession();
  supersededSessionKey = key;
  supersededTimer = setTimeout(() => {
    clearSupersededSession();
    notifyTransition({ kind: "expire" });
  }, SESSION_TRANSITION_TIMEOUT_MS);
}

function notifyTransition(detail: TransitionMessage, broadcast = false) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(transitionSignal, { detail }));
  }
  if (broadcast && typeof BroadcastChannel === "function") {
    try {
      const ch = new BroadcastChannel(transitionSignal);
      ch.postMessage(detail);
      ch.close();
    } catch { /* BroadcastChannel optional */ }
  }
}

export function beginBrowserSessionTransition() {
  let ended = false;
  const targetKey = mountedSessionKey;
  inFlightTransitions += 1;
  notifyTransition({ kind: "pause", supersededKey: targetKey }, true);
  return {
    commit() {
      if (ended) return;
      ended = true;
      inFlightTransitions = Math.max(0, inFlightTransitions - 1);
      if (targetKey) {
        holdSupersededSession(targetKey);
        notifyTransition({ kind: "commit", supersededKey: targetKey }, true);
      } else {
        notifyTransition({ kind: "resume", supersededKey: null }, true);
      }
    },
    abort() {
      if (ended) return;
      ended = true;
      inFlightTransitions = Math.max(0, inFlightTransitions - 1);
      notifyTransition(
        { kind: inFlightTransitions > 0 || supersededSessionKey !== null ? "pause" : "resume", supersededKey: targetKey },
        true,
      );
    },
  };
}

export function _resetBrowserLockTransitionsForTest() {
  inFlightTransitions = 0;
  mountedSessionKey = null;
  clearSupersededSession();
}

const LOCK_HEADINGS: Record<Exclude<Phase, "open">, string> = {
  retry: "暂时无法确认锁定",
  unreachable: "暂时无法确认访问状态",
  locked: "此浏览器已锁定",
  locking: "正在锁定此浏览器…",
};

export function lockBrowser(alreadyRevoked = false) {
  window.dispatchEvent(new CustomEvent(signal, { detail: alreadyRevoked }));
}

// The public fingerprint identifies a login without passing the cookie or session ID to JS.
export function BrowserLock({ sessionKey, expiresAt, children }: { sessionKey: string | null; expiresAt: string | null; children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("open");
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const verify = useRef<() => void>(() => {});
  const hiddenPortalsRef = useRef<Array<{ el: HTMLElement; hidden: boolean; inert: boolean; ariaHidden: string | null }>>([]);
  useEffect(() => {
    function restoreHiddenPortals() {
      for (const saved of hiddenPortalsRef.current) {
        saved.el.hidden = saved.hidden;
        saved.el.inert = saved.inert;
        if (saved.ariaHidden === null) saved.el.removeAttribute?.("aria-hidden");
        else saved.el.setAttribute?.("aria-hidden", saved.ariaHidden);
      }
      hiddenPortalsRef.current = [];
    }
    if (!sessionKey || !expiresAt) {
      mountedSessionKey = null;
      clearSupersededSession();
      verify.current = () => {};
      restoreHiddenPortals();
      if (typeof document !== "undefined") delete document.documentElement.dataset.browserHidden;
      setPhase("open");
      return;
    }
    mountedSessionKey = sessionKey;
    if (supersededSessionKey !== null && supersededSessionKey !== sessionKey) {
      clearSupersededSession();
    }
    let remoteInFlight = false;
    let remotePauseTimer: ReturnType<typeof setTimeout> | undefined;
    function clearRemotePauseTimer() {
      if (remotePauseTimer !== undefined) {
        clearTimeout(remotePauseTimer);
        remotePauseTimer = undefined;
      }
    }
    const isTransitionPaused = () => remoteInFlight || inFlightTransitions > 0 || supersededSessionKey === sessionKey;
    let generation = 0;
    let locking = false;
    let settled = false;
    let disposed = false;
    let lockWatchdog: ReturnType<typeof setTimeout> | undefined;
    const storageKey = signal + ":" + sessionKey;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(storageKey) : null;
    function clearWatchdog() {
      if (lockWatchdog !== undefined) {
        clearTimeout(lockWatchdog);
        lockWatchdog = undefined;
      }
    }
    function apply(next: Phase) {
      if (disposed || settled) return;
      if (next === "locking") {
        locking = true;
        ++generation;
        clearWatchdog();
        lockWatchdog = setTimeout(() => {
          if (!disposed && !settled) apply("retry");
        }, LOCKING_WATCHDOG_MS);
      } else if (next === "retry" || next === "locked") {
        locking = true;
        if (next === "locked") settled = true;
        ++generation;
        clearWatchdog();
      }
      // Radix dialogs/popovers render in portals outside the hidden shell.
      // Close or hide+inert only those portal nodes on failed verification,
      // keeping the hidden, inert page mounted so unsaved edits survive retry.
      const commit = () => {
        if (next === "open") {
          restoreHiddenPortals();
        } else if (next === "unreachable") {
          if (typeof KeyboardEvent === "function") {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          }
          const nodes = document.querySelectorAll?.(
            '[role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]',
          );
          if (nodes && nodes.length > 0) {
            const seen = new Set(hiddenPortalsRef.current.map(entry => entry.el));
            for (const node of Array.from(nodes)) {
              const el = node as HTMLElement;
              if (seen.has(el)) continue;
              hiddenPortalsRef.current.push({
                el,
                hidden: Boolean(el.hidden),
                inert: Boolean(el.inert),
                ariaHidden: el.getAttribute?.("aria-hidden") ?? null,
              });
              el.hidden = true;
              el.inert = true;
              el.setAttribute?.("aria-hidden", "true");
            }
          }
        }
        setPhase(next);
      };
      if (document.documentElement.dataset.browserHidden && next !== "open") flushSync(commit);
      else commit();
      delete document.documentElement.dataset.browserHidden;
      if (next === "locked") location.replace("/login?locked=1");
    }
    function publish(next: "locking" | "retry" | "locked") {
      try { localStorage.setItem(storageKey, next); } catch { /* BroadcastChannel still works */ }
      if (!disposed && channel) {
        try { channel.postMessage(next); } catch { /* closing channel must not turn a completed lock into retry */ }
      }
      if (!disposed) apply(next);
    }
    async function lock(event: Event) {
      if ((event as CustomEvent<boolean>).detail) return publish("locked");
      publish("locking");
      let next: "locked" | "retry" = "retry";
      try {
        const res = await fetch("/api/auth/logout", {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionKey }),
          signal: AbortSignal.timeout(12000),
        });
        const data = await res.json().catch(() => null);
        if ((res.ok && data?.ok === true) || (res.status === 409 && data?.mismatch === true)) {
          next = "locked";
        }
      } catch {
        next = "retry";
      }
      publish(next);
    }
    async function check(cover = true) {
      if (locking || isTransitionPaused() || document.hidden || disposed) return;
      const current = ++generation;
      if (cover) document.documentElement.dataset.browserHidden = "true";
      try {
        const res = await fetch("/api/auth/session", { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(10000) });
        if (current !== generation || isTransitionPaused()) return;
        if (res.status === 401 || res.status === 403 || res.type === "opaqueredirect") return apply("locked");
        if (!res.ok) throw Error();
        const data = await res.json();
        if (current === generation && !isTransitionPaused()) apply(data.key === sessionKey ? "open" : "locked");
      } catch { if (current === generation && !isTransitionPaused()) apply("unreachable"); }
    }
    verify.current = () => { void check(); };
    const onLock = (event: Event) => { void lock(event); };
    const transitionChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(transitionSignal) : null;
    const handleTransition = (msg: TransitionMessage | undefined, fromPeerTab: boolean) => {
      if (!msg) return;
      if (fromPeerTab) {
        if (msg.kind === "pause" && (!msg.supersededKey || msg.supersededKey === sessionKey)) {
          remoteInFlight = true;
          clearRemotePauseTimer();
          remotePauseTimer = setTimeout(() => {
            remotePauseTimer = undefined;
            remoteInFlight = false;
            if (!locking && !disposed && !document.hidden) {
              void check(false);
            }
          }, SESSION_TRANSITION_TIMEOUT_MS);
          ++generation;
          delete document.documentElement.dataset.browserHidden;
          return;
        }
        if (msg.kind === "commit" && msg.supersededKey === sessionKey) {
          clearRemotePauseTimer();
          remoteInFlight = false;
          holdSupersededSession(sessionKey);
          ++generation;
          delete document.documentElement.dataset.browserHidden;
          routerRef.current.refresh();
          return;
        }
        if (msg.kind === "resume" && (!msg.supersededKey || msg.supersededKey === sessionKey)) {
          clearRemotePauseTimer();
          remoteInFlight = false;
          return;
        }
      }
      if (msg.kind === "pause" || msg.kind === "commit" || isTransitionPaused()) {
        ++generation;
        delete document.documentElement.dataset.browserHidden;
        return;
      }
      if (msg.kind === "expire" && !locking && !disposed && !document.hidden) {
        void check(false);
      }
    };
    const onTransition = (event: Event) => {
      handleTransition((event as CustomEvent<TransitionMessage>).detail, false);
    };
    if (transitionChannel) {
      transitionChannel.onmessage = (event) => handleTransition(event.data as TransitionMessage, true);
    }
    const receive = (next: unknown) => {
      if (next === "locking" || next === "retry" || next === "locked") apply(next);
    };
    const storage = (event: StorageEvent) => { if (event.key === storageKey) receive(event.newValue); };
    if (channel) channel.onmessage = event => receive(event.data);
    const hide = () => {
      ++generation;
      if (!locking && !isTransitionPaused()) document.documentElement.dataset.browserHidden = "true";
    };
    const resume = () => {
      if (!locking && !isTransitionPaused()) void check();
    };
    const show = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    const visible = () => document.hidden ? hide() : resume();
    try {
      const pending = localStorage.getItem(storageKey);
      if (pending) apply(pending === "locked" ? "locked" : "retry");
    } catch { /* storage may be disabled */ }
    const timer = setInterval(() => void check(false), 60_000);
    const remaining = Date.parse(expiresAt) - Date.now();
    const expiry = remaining <= 2147483647 ? setTimeout(() => void check(), Math.max(0, remaining)) : undefined;
    window.addEventListener(signal, onLock);
    window.addEventListener(transitionSignal, onTransition);
    window.addEventListener("storage", storage);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      ++generation;
      if (mountedSessionKey === sessionKey) mountedSessionKey = null;
      clearRemotePauseTimer();
      clearWatchdog();
      channel?.close();
      transitionChannel?.close();
      clearInterval(timer);
      clearTimeout(expiry);
      window.removeEventListener(signal, onLock);
      window.removeEventListener(transitionSignal, onTransition);
      window.removeEventListener("storage", storage);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      document.removeEventListener("visibilitychange", visible);
      delete document.documentElement.dataset.browserHidden;
    };
  }, [sessionKey, expiresAt]);

  const activePhase: Phase = sessionKey && expiresAt ? phase : "open";
  const keepMounted = activePhase === "open" || activePhase === "unreachable";
  return (
    <>
      {keepMounted && (
        <div
          style={{ display: activePhase === "unreachable" ? "none" : "contents" }}
          hidden={activePhase === "unreachable"}
          inert={activePhase === "unreachable" ? true : undefined}
        >
          {children}
        </div>
      )}
      {activePhase !== "open" && (
        <main className="m2-cinema-lock">
          <header><MediaryWordmark /></header>
          <section role="status">
            <h1>{LOCK_HEADINGS[activePhase]}</h1>
            {activePhase === "retry" && (
              <>
                <p>未能完成锁定，请点击下方按钮重试。</p>
                <Button onClick={() => lockBrowser()}>重试锁定</Button>
              </>
            )}
            {activePhase === "unreachable" && <Button onClick={() => verify.current()}>重试</Button>}
          </section>
        </main>
      )}
    </>
  );
}
