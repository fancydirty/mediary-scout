"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { MediaryWordmark } from "./mediary-brand";
import { Button } from "./ui/button";

const signal = "mediary:browser-lock";
type Phase = "open" | "unreachable" | "locking" | "retry" | "locked";

export function lockBrowser(alreadyRevoked = false) {
  window.dispatchEvent(new CustomEvent(signal, { detail: alreadyRevoked }));
}

// Mount only around a password-authenticated browser. The public fingerprint
// identifies this login without ever passing the cookie or session ID to JS.
export function BrowserLock({ sessionKey, expiresAt, children }: { sessionKey: string; expiresAt: string; children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("open");
  const verify = useRef<() => void>(() => {});
  useEffect(() => {
    let generation = 0, locking = false;
    const storageKey = signal + ":" + sessionKey;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(storageKey) : null;
    function apply(next: Phase) {
      if (next === "locking" || next === "retry" || next === "locked") {
        locking = true;
        ++generation;
      }
      delete document.documentElement.dataset.browserHidden;
      setPhase(next);
      if (next === "locked") location.replace("/login?locked=1");
    }
    function publish(next: "locking" | "retry" | "locked") {
      try { localStorage.setItem(storageKey, next); } catch { /* BroadcastChannel still works */ }
      channel?.postMessage(next);
      apply(next);
    }
    async function lock(event: Event) {
      if ((event as CustomEvent<boolean>).detail) return publish("locked");
      publish("locking");
      try {
        const res = await fetch("/api/auth/logout", { method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000) });
        if (!res.ok || (await res.json()).ok !== true) throw Error();
        publish("locked");
      } catch { publish("retry"); }
    }
    async function check(cover = true) {
      if (locking || document.hidden) return;
      const current = ++generation;
      if (cover) document.documentElement.dataset.browserHidden = "true";
      try {
        const res = await fetch("/api/auth/session", { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(10000) });
        if (current !== generation) return;
        if (res.status === 401 || res.status === 403 || res.type === "opaqueredirect") return apply("locked");
        if (!res.ok) throw Error();
        const data = await res.json();
        if (current === generation) apply(data.key === sessionKey ? "open" : "locked");
      } catch { if (current === generation) apply("unreachable"); }
    }
    verify.current = () => { void check(); };
    const onLock = (event: Event) => { void lock(event); };
    const receive = (next: unknown) => {
      if (next === "locking" || next === "retry" || next === "locked") apply(next);
    };
    const storage = (event: StorageEvent) => { if (event.key === storageKey) receive(event.newValue); };
    if (channel) channel.onmessage = event => receive(event.data);
    const hide = () => {
      ++generation;
      if (!locking) document.documentElement.dataset.browserHidden = "true";
    };
    const resume = () => {
      if (!locking) void check();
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
    window.addEventListener("storage", storage);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++generation;
      channel?.close();
      clearInterval(timer);
      clearTimeout(expiry);
      window.removeEventListener(signal, onLock);
      window.removeEventListener("storage", storage);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      document.removeEventListener("visibilitychange", visible);
      delete document.documentElement.dataset.browserHidden;
    };
  }, [sessionKey, expiresAt]);

  if (phase === "open") return children;
  return <main className="m2-cinema-lock">
    <header><MediaryWordmark /></header>
    <section role="status">
      <h1>{phase === "retry" ? "暂时无法确认锁定" : phase === "unreachable" ? "暂时无法确认访问状态" :
        phase === "locked" ? "此浏览器已锁定" : "正在锁定此浏览器…"}</h1>
      {phase === "retry" && <><p>页面已遮挡。重新连接后，请重试以撤销网页会话。</p>
        <Button onClick={() => lockBrowser()}>重试锁定</Button></>}
      {phase === "unreachable" && <Button onClick={() => verify.current()}>重试</Button>}
    </section>
  </main>;
}
