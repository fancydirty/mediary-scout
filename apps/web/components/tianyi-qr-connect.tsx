"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useState } from "react";
import { driveQrStatusLabel, LoginCode, useDriveQr, type LoginTarget } from "./drive-qr";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

/** The FULL TianyiQrSession round-trips through the browser (the 天翼 poll needs
 *  uuid/paramId/lt/… — not just a token like quark). `cookies` is the STATEFUL
 *  login jar: every /status response returns an updated copy that must replace
 *  ours before the next poll / the final confirm. */
type CookieJar = Array<[string, string]>;
type Session = {
  uuid: string;
  encryuuid: string;
  paramId: string;
  reqId: string;
  lt: string;
  appId: string;
  clientType: string;
  returnUrl: string;
  cookies: CookieJar;
  qrcodeContent?: string;
};
type Phase = "idle" | "loading" | "waiting" | "scanned" | "confirming" | "done" | "expired" | "error";

/**
 * 天翼扫码登录:与 Quark/Pan115 QrConnect 同构的相位机。生成二维码(内容=getUUID.do
 * 的 uuid 字段,live 实证其值是完整 qrClinentLogin.do 登录 URL)→
 * 用户天翼云盘 App 扫 → 每 2s 轮询(天翼非长轮询;有真实 scanned 相位)→ confirmed 拿
 * redirectUrl → /confirm 兑换全套 session + 绑定。
 * 🔴 cookie jar 滚动回传:每次 /status 都会带回更新过的 cookies,必须替换进 session
 * 再发起下一轮/最终 confirm —— 用旧 jar 会丢掉天翼轮换过的登录 cookie,真机上兑换会失败。
 * 扫码兑换失败时，可切换为 SSON 登录。
 */
const TIANYI_QR_API = "/api/tianyi/qrcode";

export function TianyiQrConnect({ expected }: LoginTarget) {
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
      const res = await fetch(TIANYI_QR_API, { method: "POST", signal });
      const data = (await res.json()) as { ok: boolean; session?: Session; error?: string };
      if (!data.ok || !data.session) throw new Error(data.error ?? "无法获取二维码");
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

  async function pollLoop(initial: Session, signal: AbortSignal) {
    // `current` is the freshest session — its jar is replaced from EVERY poll
    // response (rolling round-trip), and it is what the final confirm sends.
    let current = initial;
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 2000));
      if (signal.aborted) return;
      let status = "waiting";
      let redirectUrl: string | undefined;
      try {
        const res = await fetch(`${TIANYI_QR_API}/status`, {
          method: "POST", signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session: current }),
        });
        const data = (await res.json()) as {
          ok: boolean;
          status?: string;
          redirectUrl?: string;
          cookies?: CookieJar;
        };
        if (data.ok && data.status) {
          status = data.status;
          redirectUrl = data.redirectUrl;
          if (data.cookies && !signal.aborted) {
            // 🔴 make-or-break: store the poll's updated jar back into the
            // session so nothing 天翼 rotated mid-poll is dropped.
            current = { ...current, cookies: data.cookies };
            setSession(current);
          }
        }
      } catch {
        // transient — keep polling
      }
      if (signal.aborted) return;
      if (status === "scanned") {
        setPhase("scanned");
      } else if (status === "confirmed" && redirectUrl) {
        setPhase("confirming");
        await confirm(current, redirectUrl, signal);
        return;
      } else if (status === "expired") {
        setPhase("expired");
        setMessage("二维码已过期，请重新生成。");
        return;
      }
    }
    if (!signal.aborted) {
      setPhase("expired");
      setMessage("等待超时，请重新生成二维码。");
    }
  }

  async function confirm(currentSession: Session, redirectUrl: string, signal: AbortSignal) {
    try {
      const res = await fetch(`${TIANYI_QR_API}/confirm`, {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: currentSession, redirectUrl, expected }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(`${data.error ?? "登录失败"}（可改用手动填写 SSON）`);
        return;
      }
      if (signal.aborted) return;
      setPhase("done");
      setMessage("天翼云盘已连接。");
      router.refresh();
    } catch {
      // Anything here is NOT a clean API error (those returned in `data` above):
      // a network failure (fetch threw) OR a JSON decode failure (response.json()
      // threw on a non-JSON body). Show a generic retry hint + the SSON fallback.
      if (signal.aborted) return;
      setPhase("error");
      setMessage("网络异常，请重试。（可改用手动填写 SSON）");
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
        用天翼云盘 App 扫码登录；凭证持久化到本机数据库，自动用于后续转存。
      </p>
      {session?.qrcodeContent && (phase === "waiting" || phase === "scanned" || phase === "confirming") ? (
        <LoginCode src={`${TIANYI_QR_API}/image?content=${encodeURIComponent(session.qrcodeContent)}`} alt="天翼云盘登录二维码" busy={phase === "confirming"}>
          {driveQrStatusLabel(phase, "用天翼云盘 App 扫码")}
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
