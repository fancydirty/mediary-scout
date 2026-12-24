"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { submitSyncRequest, useCinemaAccount } from "./sync-client";
import type { AccountView } from "../../lib/sync/v2-actions";

export function QuickLoginCode() {
  const { run, summary, busy, close, error } = useCinemaAccount();
  const [qr, setQr] = useState<AccountView["qr"]>();
  const [left, tick] = useState(120);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const scope = summary?.scope;
  useEffect(() => {
    let dismissed = false;
    let issued = false;
    let timer: ReturnType<typeof setInterval>;
    const revoke = () => {
      if (dismissed) return;
      dismissed = true;
      clearInterval(timer);
      setQr(undefined);
      tick(0);
      if (issued) void submitSyncRequest({ op: "revoke-quick" }, scope);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      revoke();
      setFailed(true);
    };
    // Start after mount so a strict-mode probe cannot issue a second ticket.
    const start = setTimeout(() => {
      window.addEventListener("pagehide", revoke);
      window.addEventListener("pageshow", onPageShow);
      void run({ op: "quick" }).then(data => {
        if (!data?.qr) {
          if (!dismissed) setFailed(true);
          return;
        }
        issued = true;
        if (dismissed) { void submitSyncRequest({ op: "revoke-quick" }, scope); return; }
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
      });
    }, 0);
    return () => {
      clearTimeout(start);
      window.removeEventListener("pagehide", revoke);
      window.removeEventListener("pageshow", onPageShow);
      revoke();
    };
  }, [run, scope, attempt]);
  return <div className="text-center">
    <DialogTitle>快捷登录二维码</DialogTitle>
    <DialogDescription>在手机巡影的登录页选择「扫码加入影院」（支持扫一扫或从相册选图）。扫码后与邮箱登录权限一致，请只给本人或信任的设备扫描。</DialogDescription>
    {!error && <div className="m2-sync-code">
      {qr && left ? <Image unoptimized width={224} height={224} src={qr.image} alt="一次性快捷登录二维码" /> :
        <span>{failed ? "未能获取二维码" : busy || left ? "正在准备二维码…" : "二维码已失效"}</span>}
    </div>}
    <p className="m2-pref-note m2-tabular">{qr && left ? "仅限一次，" + left + " 秒后失效" : failed ? "请稍后重试" : "收起后立即撤销"}</p>
    {(failed || (!qr && !busy && !left)) && <Button className="mt-4 w-full" disabled={!!busy} onClick={() => {
      setFailed(false);
      setQr(undefined);
      tick(120);
      setAttempt(n => n + 1);
    }}>重新获取二维码</Button>}
    <Button className="mt-3 w-full" variant="secondary" onClick={close}>收起二维码</Button>
  </div>;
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
  return <>
    <DialogTitle>扫码加入家里的影院</DialogTitle>
    <DialogDescription>在主机的「影院设备」里显示快捷登录二维码，用这台设备扫描。二维码 2 分钟内有效，只能用一次，本机原库会保留。</DialogDescription>
    <video className="m2-sync-camera" muted playsInline ref={video} hidden={failed || used} />
    {failed && <p role="status" className="m2-pref-note">无法使用摄像头，请检查相机权限或用邮箱登录。</p>}
    <div className="m2-sync-actions">
      {(failed || used) && <button disabled={!!busy} onClick={() => { fail(false); found(false); attempt(n => n + 1); }}>重新扫码</button>}
      <button disabled={!!busy} onClick={onEmail}>用邮箱登录</button>
    </div>
  </>;
}
