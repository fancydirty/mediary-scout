"use client";

import { Check, ExternalLink, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useState } from "react";
import { LoginCode, useDriveQr, type LoginTarget } from "./drive-qr";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

type Session = {
  sessionId: string; mode: "device" | "pkce"; verificationUrl: string; image: string;
  expiresIn: number; interval: number; userCode?: string; automatic?: boolean;
};
type Result = { ok: boolean; error?: string; status?: "pending" | "confirmed" | "expired" | "denied"; interval?: number };
const api = "/api/pikpak/qrcode";

function post(path: string, payload: object, signal: AbortSignal) {
  return fetch(api + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal,
  });
}

export function PikPakQrConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const begin = useDriveQr();
  const [session, setSession] = useState<Session | null>(null);
  const [phase, setPhase] = useState<"idle" | "loading" | "waiting" | "submitting" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const busy = phase === "loading" || phase === "submitting";

  function finish(ok: boolean, text: string) {
    setSession(null);
    setCallbackUrl("");
    setMessage(text);
    setPhase(ok ? "done" : "error");
    if (ok) router.refresh();
  }

  async function check(current: Session, signal: AbortSignal, pasted?: string) {
    const deadline = Date.now() + current.expiresIn * 1000;
    let interval = current.interval;
    try {
      while (!signal.aborted && Date.now() < deadline) {
        if (!pasted) await new Promise(resolve => setTimeout(resolve, interval * 1000));
        if (signal.aborted) return;
        const response = await post("/status", { sessionId: current.sessionId, callbackUrl: pasted }, signal);
        const result: Result = await response.json();
        if (signal.aborted) return;
        if (!result.ok) {
          if (pasted && response.status === 400) {
            setPhase("waiting");
            setMessage(result.error ?? "请检查授权返回地址。");
            if (current.automatic) {
              pasted = undefined;
              continue;
            }
            return;
          }
          return finish(false, result.error ?? "授权失败，请重新生成二维码。");
        }
        if (result.status === "confirmed") return finish(true, "PikPak 网盘已连接。");
        if (result.status === "denied") return finish(false, "PikPak 未授予访问权限，请重新授权。");
        if (result.status !== "pending") break;
        interval = Math.max(1, result.interval ?? interval);
        pasted = undefined;
      }
      if (!signal.aborted) finish(false, "授权已过期，请重新生成二维码。");
    } catch {
      if (!signal.aborted) finish(false, "未收到授权结果，请先刷新网盘列表再重试。");
    }
  }

  async function start() {
    const signal = begin();
    setSession(null);
    setMessage("");
    setCallbackUrl("");
    setPhase("loading");
    try {
      const response = await post("", { expected }, signal);
      const data: Session & Result = await response.json();
      if (signal.aborted) return;
      if (!data.ok || !data.image || !data.verificationUrl || !data.sessionId) {
        return finish(false, data.error ?? "暂时无法获取二维码。");
      }
      setSession(data);
      setPhase("waiting");
      if (data.mode === "device" || data.automatic) await check(data, signal);
    } catch {
      if (!signal.aborted) finish(false, "无法连接 PikPak，请检查网络后重试。");
    }
  }

  return <div className="space-y-3.5">
    <div className="flex flex-wrap items-center gap-3">
      {session && <Button asChild size="sm">
        <a href={session.verificationUrl} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={14} aria-hidden />打开授权页
        </a>
      </Button>}
      <Button size="sm" variant={session ? "secondary" : "primary"} onClick={start} disabled={busy}>
        {phase === "loading" ? <LoaderCircle size={14} className="animate-spin" aria-hidden />
          : session ? <RefreshCw size={14} aria-hidden /> : <QrCode size={14} aria-hidden />}
        {session ? "重新生成" : "生成二维码"}
      </Button>
    </div>
    <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
      使用 PikPak 账号授权巡影读取和整理文件，支持磁力链接与 HTTP 直链云下载。暂不支持分享转存。
    </p>
    {session && <>
      <LoginCode src={session.image} alt="PikPak 网盘授权二维码" busy={phase === "submitting"}>
        {session.mode === "device" ? `扫码授权 · 验证码 ${session.userCode}` : "用浏览器扫码或打开授权页"}
      </LoginCode>
      {session.mode === "pkce" && <form className="space-y-2.5" onSubmit={event => {
        event.preventDefault();
        if (busy || !callbackUrl.trim()) return;
        setMessage("");
        setPhase("submitting");
        void check(session, begin(), callbackUrl.trim());
      }}>
        <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
          {session.automatic ? "本机浏览器授权后会自动连接。若在其他设备扫码，请复制授权后的完整返回地址。"
            : "同意授权后，复制浏览器地址栏里的完整返回地址。即使页面提示找不到，也可复制该地址。"}
        </p>
        <div className="model-entry">
          <input type="text" aria-label="授权返回地址" {...settingsNoAutofill}
            className="m2-secret-masked"
            placeholder="粘贴授权返回地址" value={callbackUrl} disabled={busy}
            onChange={event => setCallbackUrl(event.currentTarget.value)} />
          <Button type="submit" size="sm" disabled={busy || !callbackUrl.trim()}>完成连接</Button>
        </div>
      </form>}
    </>}
    {message && <p role="status" className={`flex items-center gap-1.5 text-xs leading-relaxed ${phase === "done"
      ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-danger)]"}`}>
      {phase === "done" && <Check size={14} aria-hidden />}{message}
    </p>}
  </div>;
}
