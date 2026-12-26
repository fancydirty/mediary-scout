"use client";

import { useState, useTransition } from "react";
import { Check, ExternalLink, LoaderCircle } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { connectPan123TokenAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { settingsNoAutofill } from "../lib/settings-inputs";
import type { LoginTarget } from "./drive-qr";

const CODE_CHIP =
  "rounded bg-[var(--m2-paper-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--m2-ink)]";

/**
 * 123网盘手动粘 token —— 扫码登录(Pan123QrConnect)的折叠回退。123 的登录凭证是
 * 一个 ~90 天有效的 JWT token(形如 eyJ…),用户从 App 扫码登录网页版后,可在浏览器
 * localStorage 里抓到它粘进来;服务端解 uid + probe 验活后绑定。
 */
export function Pan123TokenConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const handleConnect = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      const r = await runAction(
        () => connectPan123TokenAction(token, expected),
        (msg) => setResult({ ok: false, text: msg }),
      );
      if (!r.ok) return;
      const res = r.value;
      setResult({ ok: res.ok, text: res.message });
      if (res.ok) {
        setToken("");
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        扫码不便时的手动回退：用 App 扫码登录 <code className={CODE_CHIP}>123pan.com</code>{" "}
        网页版后，在浏览器开发者工具的 Application → Local Storage 里找到登录 token（一段{" "}
        <code className={CODE_CHIP}>eyJ…</code> 开头的长字符串，约 90 天有效），复制粘贴到下面。
      </p>
      <p className="text-xs text-[var(--m2-ink-3)]">
        123网盘{" "}
        <a
          href="https://www.123pan.com/"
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
        value={token}
        onChange={(event) => setToken(event.target.value)}
        placeholder="把 123网盘登录 token 粘到这里（形如 eyJ…）"
        aria-label="123网盘登录 token"
        rows={3}
      />
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="h-9 px-4"
          onClick={handleConnect}
          disabled={isPending || !token.trim()}
        >
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          连接 123网盘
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
