"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useState } from "react";
import { driveQrStatusLabel, LoginCode, useDriveQr, type LoginTarget } from "./drive-qr";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

/** 123 的 QR session 是无状态的:{ uniID, qrcodeContent } 就是全部——没有天翼那种
 *  cookie jar 滚动回传,轮询只带 uniID,confirm 只带轮询拿到的 90 天 token。 */
type Session = {
  uniID: string;
  qrcodeContent: string;
};
type Phase = "idle" | "loading" | "waiting" | "scanned" | "confirming" | "done" | "expired" | "error";

/**
 * 123网盘扫码登录:与 115/夸克/天翼 QrConnect 同构的相位机,但链路最短——生成
 * (generate → uniID + 登录 URL 内容)→ 用户 123网盘 App 扫 → 每 2s 轮询 result
 * (只传 uniID;有真实 scanned 相位)→ confirmed 直接带回 ~90 天 token →
 * /confirm 验活并绑定(无 exchange 步骤)。扫码失败时,可切换为 Token 登录。
 */
export function Pan123QrConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [session, setSession] = useState<Session | null>(null);
  const [message, setMessage] = useState<string>("");
  const begin = useDriveQr();

  async function start() {
    const signal = begin();
    setPhase("loading");
    setMessage("");
    try {
      const res = await fetch("/api/pan123/qrcode", { method: "POST", signal });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; session?: Session; error?: string } | null;
      if (res.status === 403) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(data?.error ?? "当前环境不允许修改网盘连接。");
        return;
      }
      if (!res.ok || !data?.ok || !data.session) throw new Error(data?.error ?? "无法获取二维码");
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

  async function pollLoop(current: Session, signal: AbortSignal) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 2000));
      if (signal.aborted) return;
      let status = "waiting";
      let token: string | undefined;
      try {
        const res = await fetch("/api/pan123/qrcode/status", {
          method: "POST", signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uniID: current.uniID }),
        });
        const data = (await res.json()) as { ok: boolean; status?: string; token?: string };
        if (data.ok && data.status) {
          status = data.status;
          token = data.token;
        }
      } catch {
        // transient — keep polling
      }
      if (signal.aborted) return;
      if (status === "scanned") {
        setPhase("scanned");
      } else if (status === "confirmed" && token) {
        setPhase("confirming");
        await confirm(token, signal);
        return;
      } else if (status === "expired") {
        setPhase("expired");
        setMessage("二维码已失效，点击刷新。");
        return;
      }
      // "confirmed" WITHOUT a token: keep polling — the token is the only thing
      // /confirm can bind, and the next result poll normally carries it.
    }
    if (!signal.aborted) {
      setPhase("expired");
      setMessage("等待超时，请重新生成二维码。");
    }
  }

  async function confirm(token: string, signal: AbortSignal) {
    try {
      const res = await fetch("/api/pan123/qrcode/confirm", {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, expected }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(`${data.error ?? "登录失败"}（可改用手动填写 Token）`);
        return;
      }
      if (signal.aborted) return;
      setPhase("done");
      setMessage("123网盘已连接。");
      router.refresh();
    } catch {
      // NOT a clean API error (those return in `data` above): a network failure
      // (fetch threw) or a JSON decode failure. Generic retry hint + fallback.
      if (signal.aborted) return;
      setPhase("error");
      setMessage("网络异常，请重试。（可改用手动填写 Token）");
    }
  }

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center gap-3">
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
        用 123网盘 App 扫码登录（约 90 天有效）；凭证持久化到本机数据库，自动用于后续转存。
      </p>
      {session?.qrcodeContent && (phase === "waiting" || phase === "scanned" || phase === "confirming") ? (
        <LoginCode src={`/api/pan123/qrcode/image?content=${encodeURIComponent(session.qrcodeContent)}`} alt="123网盘登录二维码" busy={phase === "confirming"}>
          {driveQrStatusLabel(phase, "请用 123网盘 App 扫码")}
        </LoginCode>
      ) : null}
      {message ? (
        <p
          className={`flex items-center gap-1.5 text-xs leading-relaxed ${
            phase === "done"
              ? "font-medium text-[var(--m2-accent-text)]"
              : phase === "expired"
                ? "text-[var(--m2-warn)]"
                : "text-[var(--m2-danger)]"
          }`}
        >
          {phase === "done" ? <Check size={14} aria-hidden /> : null}
          <span>{message}</span>
        </p>
      ) : null}
    </div>
  );
}
