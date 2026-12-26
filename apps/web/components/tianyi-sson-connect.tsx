"use client";

import { useState, useTransition } from "react";
import { Check, ExternalLink, LoaderCircle } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { connectTianyiSsonAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { settingsNoAutofill } from "../lib/settings-inputs";
import type { LoginTarget } from "./drive-qr";

const CODE_CHIP =
  "rounded bg-[var(--m2-paper-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--m2-ink)]";

/**
 * 天翼手动 SSON 连接 —— 扫码登录(TianyiQrConnect)的折叠回退。用户从 cloud.189.cn
 * 的浏览器 cookie 里复制 SSON 的值粘贴进来,服务端用它走 loginBySsoCooike 换全套 session。
 */
export function TianyiSsonConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const [sson, setSson] = useState("");
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const handleConnect = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      const r = await runAction(
        () => connectTianyiSsonAction(sson, expected),
        (msg) => setResult({ ok: false, text: msg }),
      );
      if (!r.ok) return;
      const res = r.value;
      setResult({ ok: res.ok, text: res.message });
      if (res.ok) {
        setSson("");
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        扫码登录失败时的手动回退：登录 <code className={CODE_CHIP}>cloud.189.cn</code>{" "}
        后，在浏览器开发者工具的 Application → Cookies 里找到{" "}
        <code className={CODE_CHIP}>SSON</code>，复制它的值粘贴到下面（仅粘值，不带{" "}
        <code className={CODE_CHIP}>SSON=</code> 前缀）。
      </p>
      <p className="text-xs text-[var(--m2-ink-3)]">
        天翼云盘{" "}
        <a
          href="https://cloud.189.cn/"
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
        value={sson}
        onChange={(event) => setSson(event.target.value)}
        placeholder="把 SSON cookie 的值粘到这里"
        aria-label="天翼 SSON cookie"
        rows={3}
      />
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="h-9 px-4"
          onClick={handleConnect}
          disabled={isPending || !sson.trim()}
        >
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          连接天翼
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
