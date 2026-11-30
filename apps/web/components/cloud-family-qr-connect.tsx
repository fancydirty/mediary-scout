"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
 * → confirmed 拿 service_ticket → /confirm 兑换+绑定。扫码兑换失败时,外层折叠的
 * cookie 粘贴是回退 —— 兑换这一步只有真机扫码才能确认。
 *
 * 外层固定 key={brand}:session/phase/pollLoop 都绑定在某个品牌上,换品牌却沿用
 * 旧状态会让旧二维码继续被轮询、旧 ticket 被拿去兑换别的品牌。当前调用方各品牌用
 * 不同的组件元素因而恰好会重挂,但那是调用方的巧合;key 让这个不变量由组件自己保证。
 */
export function CloudFamilyQrConnect({ brand }: { brand: keyof typeof BRANDS }) {
  return <FamilyQrConnectBody key={brand} brand={brand} />;
}

function FamilyQrConnectBody({ brand }: { brand: keyof typeof BRANDS }) {
  const config = BRANDS[brand];
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [session, setSession] = useState<Session | null>(null);
  const [message, setMessage] = useState<string>("");
  const generation = useRef(0);

  // Stop the 2s poll when the panel is unmounted (user switched brand / left the
  // page): without this the loop keeps hitting the CAS endpoint for up to the
  // 5-minute deadline after the user is gone. Same guard as Pan123QrConnect.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  async function start() {
    const myGen = ++generation.current;
    setPhase("loading");
    setMessage("");
    try {
      const res = await fetch(config.api, { method: "POST" });
      const data = (await res.json()) as { ok: boolean; session?: Session; error?: string };
      if (!data.ok || !data.session) throw new Error(data.error ?? "无法获取二维码");
      if (generation.current !== myGen) return;
      setSession(data.session);
      setPhase("waiting");
      await pollLoop(data.session, myGen);
    } catch (error) {
      if (generation.current !== myGen) return;
      setPhase("error");
      // `String(Error)` yields "Error: <msg>"; strip the prefix — this text is
      // shown verbatim in the panel.
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function pollLoop(s: Session, myGen: number) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && generation.current === myGen) {
      await new Promise((r) => setTimeout(r, 2000));
      if (generation.current !== myGen) return;
      let status = "waiting";
      let serviceTicket: string | undefined;
      try {
        const res = await fetch(`${config.api}/status?token=${encodeURIComponent(s.token)}`);
        const data = (await res.json()) as { ok: boolean; status?: string; serviceTicket?: string };
        if (data.ok && data.status) {
          status = data.status;
          serviceTicket = data.serviceTicket;
        }
      } catch {
        // transient — keep polling
      }
      if (generation.current !== myGen) return;
      if (status === "scanned") {
        setPhase("scanned");
      } else if (status === "confirmed" && serviceTicket) {
        setPhase("confirming");
        await confirm(serviceTicket, myGen);
        return;
      } else if (status === "expired") {
        setPhase("expired");
        setMessage("二维码已过期，请重新生成。");
        return;
      }
    }
    if (generation.current === myGen) {
      setPhase("expired");
      setMessage("等待超时，请重新生成二维码。");
    }
  }

  async function confirm(serviceTicket: string, myGen: number) {
    try {
      const res = await fetch(`${config.api}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceTicket }),
      });
      const data = (await res.json()) as { ok: boolean; providerUid?: string; error?: string };
      if (!data.ok) {
        if (generation.current !== myGen) return;
        setPhase("error");
        setMessage(`${data.error ?? "登录失败"}（可改用下方手动粘 cookie）`);
        return;
      }
      if (generation.current !== myGen) return;
      setPhase("done");
      setMessage(`${config.label}已连接。`);
      router.refresh();
    } catch {
      // Anything here is NOT a clean API error (those returned in `data` above):
      // a network failure (fetch threw) OR a JSON decode failure (response.json()
      // threw on a non-JSON body). Show a generic retry hint + the cookie fallback.
      if (generation.current !== myGen) return;
      setPhase("error");
      setMessage("网络异常，请重试。（可改用下方手动粘 cookie）");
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
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-5 py-6 text-center">
          <div className="rounded-2xl bg-white p-3 shadow-sm">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={`${config.api}/image?content=${encodeURIComponent(session.qrcodeContent)}`}
              alt={`${config.label}登录二维码`}
              className="block h-[184px] w-[184px] max-w-full object-contain"
            />
          </div>
          <span className={phase === "waiting" ? "m2-badge" : "m2-badge m2-badge-ok"}>
            {phase === "confirming" ? <LoaderCircle size={12} className="animate-spin" aria-hidden /> : null}
            {statusLabel(phase, config.app)}
          </span>
        </div>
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
