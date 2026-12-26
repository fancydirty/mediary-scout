"use client";

import { useState, useTransition } from "react";
import { Check, ExternalLink, LoaderCircle, Wand2 } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { connectGuangYaAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { extractGuangYaTokens, parseTokenPaste, sanitizeToken } from "../lib/guangya-token-paste";
import { Button } from "./ui/button";
import { settingsNoAutofill } from "../lib/settings-inputs";
import type { LoginTarget } from "./drive-qr";

const CODE_CHIP =
  "rounded bg-[var(--m2-paper-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--m2-ink)]";

/**
 * 光鸭云盘 token 连接 —— 光鸭用 access_token + refresh_token 鉴权(非 cookie)。
 * 用户从光鸭 app/web 抓出这两个 token 粘进来;refresh_token 用于 401 时自动续期,
 * 续期后新 token 会持久化回该盘。
 */
export function GuangYaTokenConnect({ expected }: LoginTarget) {
  const router = useRouter();
  const [accessToken, setAccessToken] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [extractNote, setExtractNote] = useState<{ ok: boolean; text: string } | null>(null);

  // 智能粘贴:Console snippet 拷出的整块 JSON({"accessToken":…,"refreshToken":…})
  // 粘进任一框 → 自动拆填两个字段;裸 token → 仅清洗当前字段。
  const handleTokenInput = (value: string, setSelf: (v: string) => void) => {
    setExtractNote(null);
    const blob = parseTokenPaste(value);
    if (blob) {
      setAccessToken(blob.accessToken);
      setRefreshToken(blob.refreshToken);
      return;
    }
    setSelf(sanitizeToken(value));
  };

  // 显式「识别并拆分」:鲁棒提取(JSON / 标签文本 / 启发式),不管粘的是 Console 打印的
  // 两段还是复制的 JSON,一次粘 box1 + 一次点击就能把两个框都填好。
  const handleExtract = () => {
    const r = extractGuangYaTokens(accessToken);
    if (r) {
      setAccessToken(r.accessToken);
      setRefreshToken(r.refreshToken);
      setExtractNote({ ok: true, text: "已识别 access + refresh" });
    } else {
      setExtractNote({
        ok: false,
        text: "没识别出两个 token —— 请确认粘贴内容里同时含 access_token 和 refresh_token(可直接粘 Console 打印的两段或复制的 JSON)。",
      });
    }
  };

  const handleConnect = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      const r = await runAction(
        () => connectGuangYaAction(accessToken, refreshToken, expected),
        (msg) => setResult({ ok: false, text: msg }),
      );
      if (!r.ok) return;
      const res = r.value;
      setResult({ ok: res.ok, text: res.message });
      if (res.ok) {
        setAccessToken("");
        setRefreshToken("");
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">
        从光鸭云盘 app/网页端的登录态中复制 <code className={CODE_CHIP}>access_token</code> 与{" "}
        <code className={CODE_CHIP}>refresh_token</code>，分别粘到下面两个框。access_token
        用于鉴权，refresh_token 在过期时自动续期（续期后新 token 会自动保存）。最省事：把粘贴内容（Console
        打印的两段、或复制的 JSON 都行）粘到第一个框，再点
        <strong className="font-medium text-[var(--m2-ink)]">「识别并拆分」</strong>，两个框会自动填好。
      </p>
      <p className="text-xs text-[var(--m2-ink-3)]">
        光鸭云盘{" "}
        <a
          href="https://www.guangyapan.com"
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
        value={accessToken}
        onChange={(event) => handleTokenInput(event.target.value, setAccessToken)}
        placeholder="粘贴 access_token（形如 eyJ…），或整块 JSON"
        aria-label="光鸭 access_token"
        rows={3}
      />
      {accessToken.trim() ? (
        <div className="space-y-2">
          <Button type="button" variant="secondary" size="sm" onClick={handleExtract}>
            <Wand2 size={13} aria-hidden />
            识别并拆分 token
          </Button>
          {extractNote ? (
            <p
              className={`text-xs leading-relaxed ${
                extractNote.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-warn)]"
              }`}
            >
              {extractNote.text}
            </p>
          ) : null}
        </div>
      ) : null}
      <textarea
        className="m2-textarea m2-secret-masked font-mono text-xs"
        {...settingsNoAutofill}
        value={refreshToken}
        onChange={(event) => handleTokenInput(event.target.value, setRefreshToken)}
        placeholder="粘贴 refresh_token"
        aria-label="光鸭 refresh_token"
        rows={3}
      />
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="h-9 px-4"
          onClick={handleConnect}
          disabled={isPending || !accessToken.trim() || !refreshToken.trim()}
        >
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          连接光鸭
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
