"use client";

import Image from "next/image";
import { Download, TvMinimal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SyncPage } from "./sync-ui";
import { Button } from "../ui/button";
import { submitSyncRequest, useCinemaAccount } from "./sync-client";
import type { AccountView } from "../../lib/sync/v2-actions";

const pendingQuickByScope = new Map<string, Promise<boolean>>();
// A settled task can leave an unconfirmed ticket behind. Only a successful
// DELETE clears this marker, even after its queue entry has been collected.
const unconfirmedRevokeByScope = new Set<string>();
const latestIssueByScope = new Map<string, string>();
const QUICK_LOGIN_CHANNEL = "mediary-quick-login";
export const QUICK_REVOKE_TIMEOUT_MS = 8_000;
const QUICK_ISSUE_TIMEOUT_MS = 12_000;

function nextIssueId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function openQuickChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try { return new BroadcastChannel(QUICK_LOGIN_CHANNEL); }
  catch { return null; }
}

function isSupersedeMessage(data: unknown, scope: string, ownIssueId?: string): string | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as { type?: unknown; scope?: unknown; issueId?: unknown };
  if (msg.type !== "supersede" || msg.scope !== scope || typeof msg.issueId !== "string" || !msg.issueId) return null;
  return msg.issueId === ownIssueId ? null : msg.issueId;
}

async function revokeQuick(scope: string, issueId?: string): Promise<boolean> {
  if (issueId && latestIssueByScope.get(scope) !== issueId) return true;
  unconfirmedRevokeByScope.add(scope);
  let superseded = false;
  const channel = issueId ? openQuickChannel() : null;
  if (channel && issueId) {
    channel.addEventListener("message", (event: MessageEvent) => {
      const next = isSupersedeMessage(event.data, scope, issueId);
      if (!next) return;
      latestIssueByScope.set(scope, next);
      unconfirmedRevokeByScope.delete(scope);
      superseded = true;
    });
  }
  try {
    for (const delay of [0, 200, 600]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (superseded || (issueId && latestIssueByScope.get(scope) !== issueId)) return true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), QUICK_REVOKE_TIMEOUT_MS);
      try {
        const reply = await submitSyncRequest({ op: "revoke-quick" }, scope, { signal: controller.signal });
        if (superseded || (issueId && latestIssueByScope.get(scope) !== issueId)) return true;
        if (controller.signal.aborted) break;
        if (reply.ok) {
          unconfirmedRevokeByScope.delete(scope);
          return true;
        }
        if (reply.code === "partition_changed" || reply.code === "unauthorized") break;
      } finally {
        clearTimeout(timeout);
      }
    }
    console.warn("未能确认快捷登录二维码已撤销。");
    return false;
  } finally {
    channel?.close();
  }
}

export function QuickLoginCode({ onDownload }: { onDownload?: () => void } = {}) {
  const { run, summary, busy, close, open, clearMessage, error } = useCinemaAccount();
  const [qr, setQr] = useState<AccountView["qr"]>();
  const [left, tick] = useState(120);
  const [failed, setFailed] = useState(false);
  const [revokeFailed, setRevokeFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const scope = summary?.scope;
  useEffect(() => {
    if (!scope) return;
    let dismissed = false;
    let requested = false;
    let superseded = false;
    let myIssueId: string | undefined;
    let cleanup: Promise<boolean> | undefined;
    let release!: () => void;
    const closed = new Promise<void>(resolve => { release = resolve; });
    let timer: ReturnType<typeof setInterval>;
    const channel = openQuickChannel();
    const onSupersede = (event: MessageEvent) => {
      const next = isSupersedeMessage(event.data, scope, myIssueId);
      if (!next) return;
      latestIssueByScope.set(scope, next);
      unconfirmedRevokeByScope.delete(scope);
      if (myIssueId) {
        superseded = true;
        dismissed = true;
        clearInterval(timer);
        setQr(undefined);
        tick(0);
        release();
      }
    };
    channel?.addEventListener("message", onSupersede);
    const revoke = () => {
      if (dismissed) return;
      dismissed = true;
      clearInterval(timer);
      setQr(undefined);
      tick(0);
      // Start keepalive immediately on pagehide, even while the POST is in flight.
      if (requested && !superseded) cleanup = revokeQuick(scope, myIssueId);
      release();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      revoke();
      setFailed(true);
    };
    window.addEventListener("pagehide", revoke);
    window.addEventListener("pageshow", onPageShow);
    // Start after mount so a strict-mode probe cannot issue a second ticket.
    const start = setTimeout(() => {
      if (dismissed) return;
      const issue = async (priorConfirmed: boolean): Promise<boolean> => {
        if (dismissed) return priorConfirmed;
        if (!priorConfirmed || unconfirmedRevokeByScope.has(scope)) {
          const cleared = await revokeQuick(scope);
          if (!cleared) {
            if (!dismissed) {
              setRevokeFailed(true);
              setFailed(true);
              tick(0);
            }
            return false;
          }
          if (dismissed) return true;
        }
        myIssueId = nextIssueId();
        latestIssueByScope.set(scope, myIssueId);
        channel?.postMessage({ type: "supersede", scope, issueId: myIssueId });
        requested = true;
        unconfirmedRevokeByScope.add(scope);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), QUICK_ISSUE_TIMEOUT_MS);
        const data = await run({ op: "quick" }, { signal: controller.signal }).catch(() => null)
          .finally(() => clearTimeout(timeout));
        if (superseded) return true;
        if (dismissed) {
          // The early DELETE can win the race with issuance. Even a lost POST
          // response needs a second DELETE after both requests have settled.
          await cleanup;
          if (superseded) return true;
          return revokeQuick(scope, myIssueId);
        }
        if (controller.signal.aborted || !data?.qr) {
          setRevokeFailed(false);
          setFailed(true);
          revoke();
          return cleanup ?? true;
        }
        setRevokeFailed(false);
        setFailed(false);
        setQr(data.qr);
        const end = Date.now() + Math.min(120000, data.qr.expiresAt - data.serverNow);
        const update = () => {
          const remaining = Math.max(0, Math.ceil((end - Date.now()) / 1000));
          tick(remaining);
          if (!remaining) { setQr(undefined); revoke(); }
        };
        timer = setInterval(update, 1000);
        update();
        await closed;
        return cleanup ?? true;
      };
      // The tail owns the entire ticket lifetime, including every DELETE retry.
      const prior = pendingQuickByScope.get(scope) ?? Promise.resolve(true);
      const task = prior.then(issue);
      pendingQuickByScope.set(scope, task);
      void task.finally(() => {
        if (pendingQuickByScope.get(scope) === task) pendingQuickByScope.delete(scope);
      });
    }, 0);
    return () => {
      clearTimeout(start);
      window.removeEventListener("pagehide", revoke);
      window.removeEventListener("pageshow", onPageShow);
      channel?.removeEventListener("message", onSupersede);
      channel?.close();
      revoke();
    };
  }, [run, scope, attempt]);
  let statusText = "二维码已失效";
  if (failed) statusText = revokeFailed ? "未能确认旧二维码已撤销" : "未能获取二维码";
  else if (busy || left) statusText = "正在准备二维码…";
  let hintText = "收起后立即撤销";
  if (qr && left) hintText = "仅限一次，" + left + " 秒后失效";
  else if (failed) hintText = revokeFailed ? "请重试撤销后再获取新二维码" : "请稍后重试";
  return <SyncPage title="快捷登录" body="在手机巡影登录页点击「扫码加入影院」，直接扫描或从相册选取二维码即可加入。" footer={<>
    {summary?.canAddTv && <Button variant="ghost" disabled={!!busy} onClick={() => open("setup-tv")}>
      <TvMinimal size={16} aria-hidden />连接客厅电视
    </Button>}
    <Button variant="secondary" onClick={close}>收起二维码</Button>
  </>}>
    {(!error || revokeFailed) && <div className="m2-sync-code">
      {qr && left ? <Image unoptimized width={224} height={224} src={qr.image} alt="一次性快捷登录二维码" /> :
        <span>{statusText}</span>}
    </div>}
    <p className="m2-pref-note m2-tabular text-center">{hintText}</p>
    {onDownload && <div className="m2-pair-install">
      <span>手机还没装巡影？</span>
      <button type="button" className="m2-client-link" onClick={() => { clearMessage(); onDownload(); }}>
        <Download size={15} aria-hidden />下载 Android 客户端
      </button>
    </div>}
    {(failed || (!qr && !busy && !left)) && <Button className="mt-4 w-full" disabled={!!busy} onClick={() => {
      clearMessage();
      setRevokeFailed(false);
      setFailed(false);
      setQr(undefined);
      tick(120);
      setAttempt(n => n + 1);
    }}>重新获取二维码</Button>}
  </SyncPage>;
}

export function QuickLoginScanner({ onTicket, onEmail, busy }: { onTicket: (ticket: string) => void; onEmail: () => void; busy?: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, fail] = useState(false);
  const [retry, attempt] = useState(0);
  const [used, found] = useState(false);
  const handler = useRef(onTicket);
  useEffect(() => { handler.current = onTicket; }, [onTicket]);
  useEffect(() => {
    let stop = false;
    let camera: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const element = video.current!;
    const release = () => {
      stop = true;
      clearTimeout(timer);
      camera?.getTracks().forEach(track => track.stop());
      element.srcObject = null;
    };
    const onPageHide = () => {
      if (!stop) fail(true);
      release();
    };
    async function scan() {
      const { default: decode } = await import("jsqr");
      if (stop) return;
      camera = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" } } });
      if (stop) return release();
      element.srcObject = camera;
      await element.play();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("Camera unavailable");
      function read() {
        if (stop) return;
        const width = element.videoWidth, height = element.videoHeight;
        if (width && height) {
          canvas.width = Math.min(720, width);
          canvas.height = Math.round(height * canvas.width / width);
          context!.drawImage(element, 0, 0, canvas.width, canvas.height);
          const pixels = context!.getImageData(0, 0, canvas.width, canvas.height);
          const ticket = decode(pixels.data, pixels.width, pixels.height, { inversionAttempts: "dontInvert" })?.data;
          if (ticket && /^[\w-]{43}$/.test(ticket)) {
            release();
            found(true);
            handler.current(ticket);
            return;
          }
        }
        timer = setTimeout(read, 160);
      }
      read();
    }
    void scan().catch(() => { if (!stop) fail(true); release(); });
    window.addEventListener("pagehide", onPageHide);
    return () => { window.removeEventListener("pagehide", onPageHide); release(); };
  }, [retry]);
  return <SyncPage title="扫码加入家里的影院"
    body="在主机上打开「多端同步」里的「快捷登录」，用这台设备扫描。二维码 2 分钟内有效，只能用一次，本机原库会保留。">
    <video className="m2-sync-camera" muted playsInline ref={video} hidden={failed || used} />
    {failed && <p role="status" className="m2-pref-note">无法使用摄像头，请检查相机权限或用邮箱登录。</p>}
    <div className="m2-sync-actions">
      {(failed || used) && <button disabled={!!busy} onClick={() => { fail(false); found(false); attempt(n => n + 1); }}>重新扫码</button>}
      <button disabled={!!busy} onClick={onEmail}>用邮箱登录</button>
    </div>
  </SyncPage>;
}
