"use client";

import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { submitSyncRequest } from "./sync-panel";

class LinkError extends Error {}
type Challenge = { id: string; qr: string; code: string; expiresAt: number };

async function exchange<T>(body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/sync/link", {
    method: "POST", body: JSON.stringify(body), cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json" }, credentials: "same-origin", signal: signal ?? null,
  });
  const result = await response.json();
  if (!response.ok) throw new LinkError(result.error ?? "请刷新二维码。");
  return result;
}

export function PhonePairing({ back, manual }: { back: () => void; manual: () => void }) {
  const device = useRef<HTMLInputElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [scan, setScan] = useState<Challenge>();
  const [error, setError] = useState("");
  const [joined, setJoined] = useState(false);

  async function loadLibrary() {
    setJoined(true);
    setError("");
    const synced = await submitSyncRequest({ action: "sync-now" });
    if (synced.ok) window.location.replace("/");
    else setError(synced.message);
  }

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: Challenge | undefined;
    let complete = false;

    async function check() {
      try {
        if (!request) {
          request = await exchange<Challenge>({ operation: "start" }, signal);
          if (signal.aborted) return;
          setScan(request);
        } else {
          if (request.expiresAt <= Date.now()) { setError("二维码已失效，请刷新。"); return; }
          const result = await exchange<{ waiting?: boolean; ok?: boolean }>({
            operation: "poll", id: request.id, deviceLabel: device.current?.value.trim() ?? "",
          }, signal);
          if (signal.aborted) return;
          if (result.ok) { complete = true; await loadLibrary(); return; }
        }
        timer = setTimeout(() => void check(), 2500);
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof LinkError
          ? cause.message : "暂时无法扫码连接，请刷新或使用邀请码。");
      }
    }
    void check();
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (!complete && request) void exchange({ operation: "cancel", id: request.id }).catch(() => {});
    };
  }, [attempt]);

  return (
    <div className="m2-phone-pair">
      <div className="flex items-center gap-3">
        {!joined && <Button variant="ghost" size="icon" aria-label="返回" onClick={back}><ArrowLeft size={18} aria-hidden /></Button>}
        <h2 className="text-xl font-semibold">{joined ? "正在同步片库和观看进度" : "用手机连接影院"}</h2>
      </div>
      {!joined && <>
        <p className="mt-3 text-sm leading-6 text-ink-2">在已连接的手机上打开巡影，进入「设置 → 设备与同步」，选择「连接新电脑」。</p>
        <label className="mt-5 block">
          <span className="m2-field-label">本机名称（可选）</span>
          <input className="m2-input w-full" ref={device} maxLength={80} placeholder="例如，书房电脑" autoComplete="off" />
        </label>
        <div className="m2-pair-code">
          {!error && scan ? <>
            {/* This image contains only a public challenge and must never leave the app. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={scan.qr} width={224} height={224} alt="用已连接的手机扫描" className="rounded-xl" />
            <p className="m2-tabular mt-4 text-xl font-semibold tracking-widest">{scan.code}</p>
            <p className="m2-pref-note">请核对手机上的数字</p>
          </> : !error ? <div aria-label="正在准备二维码" className="size-56 animate-pulse rounded-xl bg-paper-2 motion-reduce:animate-none" /> : null}
        </div>
      </>}
      {error && <p role="alert" className="mt-4 text-sm leading-6 text-warn">{error}</p>}
      <div className="mt-6 flex flex-wrap gap-2">
        {error && (joined ? <Button size="sm" onClick={loadLibrary}>继续同步</Button> :
          <Button size="sm" onClick={() => { setError(""); setScan(undefined); setAttempt(n => n + 1); }}>刷新二维码</Button>)}
        {!joined && <Button size="sm" variant="secondary" onClick={manual}>使用邀请码</Button>}
      </div>
    </div>
  );
}
