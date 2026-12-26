"use client";

import { useState, useTransition } from "react";
import { Check, ExternalLink, LoaderCircle } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { connectQuarkAction, connectUcAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { settingsNoAutofill } from "../lib/settings-inputs";
import type { LoginTarget } from "./drive-qr";

/** Per-brand copy and wiring for the 阿里云盘族 cookie fallback. The two brands
 *  speak one protocol and expose identical cookie key names, so the ONLY things
 *  that differ are the site the user copies from and the action that binds it. */
const BRANDS = {
  quark: {
    label: "夸克",
    site: "pan.quark.cn",
    apiHost: "drive-pc.quark.cn",
    homeUrl: "https://pan.quark.cn/",
  },
  uc: {
    label: "UC网盘",
    site: "drive.uc.cn",
    apiHost: "pc-api.uc.cn",
    homeUrl: "https://drive.uc.cn/",
  },
} as const;

const CODE_CHIP =
  "rounded bg-[var(--m2-paper-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--m2-ink)]";

/**
 * 手动 cookie 连接 —— 扫码登录的手动回退。用户从网盘 web 请求头复制 Cookie
 * (需含 httpOnly 的 __pus,document.cookie 抓不全)粘贴进来。夸克与 UC 同族,
 * 共用这一个组件,由 brand 决定文案与调用的 action。
 */
export function CloudFamilyCookieConnect({ brand, expected }: { brand: keyof typeof BRANDS } & LoginTarget) {
  const config = BRANDS[brand];
  const router = useRouter();
  const [cookie, setCookie] = useState("");
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const handleConnect = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      const r = await runAction(
        () => (brand === "uc" ? connectUcAction : connectQuarkAction)(cookie, expected),
        (msg) => setResult({ ok: false, text: msg }),
      );
      if (!r.ok) return;
      const res = r.value;
      setResult({ ok: res.ok, text: res.message });
      if (res.ok) {
        setCookie("");
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        扫码登录失败时的手动回退：打开 <code className={CODE_CHIP}>{config.site}</code>{" "}
        登录后，在浏览器开发者工具的 Network 里点任意一个{" "}
        <code className={CODE_CHIP}>{config.apiHost}</code> 请求 → 复制其请求头里的完整 Cookie（需包含{" "}
        <code className={CODE_CHIP}>__pus</code> 与 <code className={CODE_CHIP}>__uid</code>），粘贴到下面。
      </p>
      <p className="text-xs text-[var(--m2-ink-3)]">
        {config.label}{" "}
        <a
          href={config.homeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[var(--m2-accent-text)] underline underline-offset-4 hover:opacity-90"
        >
          官网 <ExternalLink size={12} aria-hidden />
        </a>
      </p>
      <textarea
        className="m2-textarea m2-secret-masked font-mono text-xs"
        {...settingsNoAutofill}
        value={cookie}
        onChange={(event) => setCookie(event.target.value)}
        placeholder="把完整的 Cookie 粘到这里（形如 __pus=…; __uid=…; __kps=…）"
        aria-label={`${config.label} Cookie`}
        rows={4}
      />
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="h-9 px-4"
          onClick={handleConnect}
          disabled={isPending || !cookie.trim()}
        >
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          连接{config.label}
        </Button>
      </div>
      {result ? (
        <p
          className={`text-xs leading-relaxed ${
            result.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-danger)]"
          }`}
        >
          {result.text}
        </p>
      ) : null}
    </div>
  );
}
