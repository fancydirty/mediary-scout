"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useState } from "react";
import { LoginCode, useDriveQr, type LoginTarget } from "./drive-qr";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

type Session = { token: string; qrcodeContent: string };
type Phase = "idle" | "loading" | "waiting" | "scanned" | "confirming" | "done" | "expired" | "error";

/** Per-brand wiring for the family CAS scan flow. The two brands share one
 *  protocol; only the API route prefix, the app name to scan with, and the copy
 *  differ. */
const BRANDS = {
  quark: { label: "夸克", app: "夸克 App", api: "/api/quark/qrcode" },
  uc: { label: "UC网盘", app: "UC 浏览器", api: "/api/uc/qrcode" },
} as const;

/** 二维码框下方的状态文案。只有到达这里的三个相位(waiting/scanned/confirming)
 *  会渲染二维码,其余相位走 message 分支。 */
function statusLabel(phase: Phase, app: string): string {
  if (phase === "waiting") return `用${app}扫码`;
  if (phase === "scanned") return "已扫码，请在手机上确认";
  return "正在完成登录…";
}

/** 按钮图标随之切换:生成中显示 spinner(可重入态显示刷新),其余显示二维码。 */
function buttonIcon(phase: Phase) {
  if (phase === "loading") return <LoaderCircle size={14} className="animate-spin" aria-hidden />;
  if (phase === "waiting" || phase === "scanned" || phase === "expired") {
    return <RefreshCw size={14} aria-hidden />;
  }
  return <QrCode size={14} aria-hidden />;
}

/**
 * 扫码登录(阿里云盘族):生成二维码 → 用户用对应 App 扫 → 每 2s 轮询(非长轮询)
 * → confirmed 拿 service_ticket → /confirm 兑换+绑定。扫码兑换失败时,可改用
 * cookie 粘贴是回退 —— 兑换这一步只有真机扫码才能确认。
 *
 * 外层固定 key={brand}:session/phase/pollLoop 都绑定在某个品牌上,换品牌却沿用
 * 旧状态会让旧二维码继续被轮询、旧 ticket 被拿去兑换别的品牌。当前调用方各品牌用
 * 不同的组件元素因而恰好会重挂,但那是调用方的巧合;key 让这个不变量由组件自己保证。
 */
export function CloudFamilyQrConnect({ brand, expected }: { brand: keyof typeof BRANDS } & LoginTarget) {
  return <FamilyQrConnectBody key={brand} brand={brand} expected={expected} />;
}

function FamilyQrConnectBody({ brand, expected }: { brand: keyof typeof BRANDS } & LoginTarget) {
  const config = BRANDS[brand];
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
      const res = await fetch(config.api, { method: "POST", signal });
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

  async function pollLoop(s: Session, signal: AbortSignal) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 2000));
      if (signal.aborted) return;
      let status = "waiting";
      let serviceTicket: string | undefined;
      try {
        const res = await fetch(`${config.api}/status?token=${encodeURIComponent(s.token)}`, { signal });
        const data = (await res.json()) as { ok: boolean; status?: string; serviceTicket?: string };
        if (data.ok && data.status) {
          status = data.status;
          serviceTicket = data.serviceTicket;
        }
      } catch {
        // transient — keep polling
      }
      if (signal.aborted) return;
      if (status === "scanned") {
        setPhase("scanned");
      } else if (status === "confirmed" && serviceTicket) {
        setPhase("confirming");
        await confirm(serviceTicket, signal);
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

  async function confirm(serviceTicket: string, signal: AbortSignal) {
    try {
      const res = await fetch(`${config.api}/confirm`, {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceTicket, expected }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) {
        if (signal.aborted) return;
        setPhase("error");
        setMessage(`${data.error ?? "登录失败"}（可改用手动填写 Cookie）`);
        return;
      }
      if (signal.aborted) return;
      setPhase("done");
      setMessage(`${config.label}已连接。`);
      router.refresh();
    } catch {
      // Anything here is NOT a clean API error (those returned in `data` above):
      // a network failure (fetch threw) OR a JSON decode failure (response.json()
      // threw on a non-JSON body). Show a generic retry hint + the cookie fallback.
      if (signal.aborted) return;
      setPhase("error");
      setMessage("网络异常，请重试。（可改用手动填写 Cookie）");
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
          {buttonIcon(phase)}
          {phase === "idle" || phase === "done" ? "生成二维码" : "重新生成"}
        </Button>
      </div>
      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        用手机{config.app}扫码登录；凭证持久化到本机数据库，自动用于后续转存。
      </p>
      {session && (phase === "waiting" || phase === "scanned" || phase === "confirming") ? (
        <LoginCode src={`${config.api}/image?content=${encodeURIComponent(session.qrcodeContent)}`} alt={`${config.label}登录二维码`} busy={phase === "confirming"}>
          {statusLabel(phase, config.app)}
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
