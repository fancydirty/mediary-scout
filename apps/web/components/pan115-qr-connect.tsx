"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useState } from "react";
import { driveQrStatusLabel, LoginCode, useDriveQr, type LoginTarget } from "./drive-qr";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Picker } from "./settings/companion-ui";

type Session = { uid: string; time: number; sign: string; qrcodeContent: string };
type Phase = "idle" | "loading" | "waiting" | "scanned" | "confirming" | "done" | "expired" | "error";

const APP_OPTIONS = [
  { value: "alipaymini", label: "支付宝小程序（推荐，长效）" },
  { value: "wechatmini", label: "微信小程序" },
  { value: "tv", label: "电视端" },
  { value: "android", label: "Android" },
  { value: "ios", label: "iOS" },
  { value: "web", label: "网页端（不推荐，易失效）" },
] as const;

export function Pan115QrConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [app, setApp] = useState<string>("alipaymini");
  const [session, setSession] = useState<Session | null>(null);
  const [message, setMessage] = useState<string>("");
  const begin = useDriveQr();

  async function start() {
    const signal = begin();
    setPhase("loading");
    setMessage("");
    try {
      const response = await fetch("/api/115/qrcode", { method: "POST", signal });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; session?: Session; error?: string } | null;
      if (response.status === 403) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(data?.error ?? "当前环境不允许修改网盘连接。");
        return;
      }
      if (!response.ok || !data?.ok || !data.session) {
        throw new Error(data?.error ?? "无法获取二维码");
      }
      if (signal.aborted) return;
      setSession(data.session);
      setPhase("waiting");
      await pollLoop(data.session, signal);
    } catch {
      if (signal.aborted) return;
      setPhase("error");
      setMessage("暂时无法生成二维码，请稍后再试。");
    }
  }

  async function pollLoop(currentSession: Session, signal: AbortSignal) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      const query = new URLSearchParams({
        uid: currentSession.uid,
        time: String(currentSession.time),
        sign: currentSession.sign,
      });
      let status = "waiting";
      try {
        const response = await fetch(`/api/115/qrcode/status?${query.toString()}`, { signal });
        if (!response.ok) throw new Error("QR status unavailable");
        const data = (await response.json()) as { ok: boolean; status?: string };
        if (data.ok && data.status) {
          status = data.status;
        }
      } catch {
        // Avoid a tight retry loop when a long poll cannot reach the server.
        if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 2000));
      }
      if (signal.aborted) return;
      if (status === "scanned") {
        setPhase("scanned");
      } else if (status === "confirmed") {
        setPhase("confirming");
        await confirm(currentSession, signal);
        return;
      } else if (status === "expired" || status === "canceled") {
        setPhase("expired");
        setMessage(status === "canceled" ? "已在手机上取消。" : "二维码已过期，请重新生成。");
        return;
      }
    }
    if (!signal.aborted) {
      setPhase("expired");
      setMessage("等待超时，请重新生成二维码。");
    }
  }

  async function confirm(currentSession: Session, signal: AbortSignal) {
    try {
      const response = await fetch("/api/115/qrcode/confirm", {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: currentSession, app, expected }),
      });
      const data = (await response.json()) as { ok: boolean; error?: string };
      if (!data.ok) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(data.error ?? "登录失败");
        return;
      }
      if (signal.aborted) return;
      setPhase("done");
      setMessage("已连接");
      router.refresh();
    } catch {
      // Anything here is NOT a clean API error (those returned in `data` above):
      // a network failure (fetch threw) OR a JSON decode failure (response.json()
      // threw on a non-JSON body). Show a generic retry hint, no Error: prefix.
      if (signal.aborted) return;
      setPhase("error");
      setMessage("网络异常，请重试。");
    }
  }

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="field">
          <span>客户端类型</span>
          <Picker label="客户端类型" value={app} disabled={phase === "confirming"}
            options={APP_OPTIONS.map(option => [option.value, option.label] as const)}
            onChange={next => { begin(); setSession(null); setPhase("idle"); setMessage(""); setApp(next); }} />
        </div>
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="h-10 px-4"
          onClick={start}
          disabled={phase === "loading" || phase === "confirming"}
        >
          {phase === "loading" ? (
            <LoaderCircle size={14} className="animate-spin" aria-hidden />
          ) : phase === "waiting" || phase === "scanned" || phase === "expired" ? (
            <RefreshCw size={14} aria-hidden />
          ) : (
            <QrCode size={14} aria-hidden />
          )}
          {phase === "idle" || phase === "done" ? "生成二维码" : "重新生成"}
        </Button>
      </div>

      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        所选客户端类型若已有登录会话，该设备会被登出；小程序类型平时用不到、登录凭证长效，推荐保持默认。
      </p>

      {session && (phase === "waiting" || phase === "scanned" || phase === "confirming") ? (
        <LoginCode src={`/api/115/qrcode/image?uid=${encodeURIComponent(session.uid)}`} alt="115 登录二维码" busy={phase === "confirming"}>
          {driveQrStatusLabel(phase, "用 115 App 扫码")}
        </LoginCode>
      ) : null}

      {phase === "done" ? (
        <p className="flex items-center gap-1.5 text-xs font-medium text-[var(--m2-accent-text)]">
          <Check size={14} aria-hidden />
          <span>{message}</span>
        </p>
      ) : null}
      {(phase === "error" || phase === "expired") && message ? (
        <p
          className={`text-xs leading-relaxed ${
            phase === "expired" ? "text-[var(--m2-warn)]" : "text-[var(--m2-danger)]"
          }`}
        >
          {message}
        </p>
      ) : null}
    </div>
  );
}
