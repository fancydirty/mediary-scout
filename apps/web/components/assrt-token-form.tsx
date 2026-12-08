"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { saveAssrtTokenAction, clearAssrtTokenAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { Button } from "./ui/button";

export function AssrtTokenForm({ tokenSet }: { tokenSet: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(tokenSet);
  const [result, setResult] = useState<string | null>(null);

  const handleSave = () => {
    // Blank input: the server action would no-op yet report success — guard here
    // so first-time setup never sees a misleading "保存成功".
    if (!token.trim()) {
      setResult("❌ 请输入 Token 后再保存");
      setTimeout(() => setResult(null), 3000);
      return;
    }
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      // 业务错误(success:false)仍走下方原逻辑;这里只拦异常。
      const r = await runAction(
        () => saveAssrtTokenAction(token),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 保存成功" : `❌ ${res.message ?? "保存失败"}`);
      if (res.success && token.trim()) {
        setToken("");
        setHasToken(true);
      }
      if (res.success) router.refresh();
      setTimeout(() => setResult(null), 3000);
    });
  };

  const handleClear = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      // 业务错误(success:false)仍走下方原逻辑;这里只拦异常。
      const r = await runAction(
        () => clearAssrtTokenAction(),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 已清除，字幕补全功能关闭" : `❌ ${res.message ?? "清除失败"}`);
      if (res.success) {
        setHasToken(false);
        setToken("");
        router.refresh();
      }
      setTimeout(() => setResult(null), 3000);
    });
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          type="text"
          className="m2-input flex-1 m2-secret-masked"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder={hasToken ? "已设置(留空不改)" : "assrt Token"}
          aria-label="assrt Token"
          {...settingsNoAutofill}
        />
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" variant="primary" size="sm" onClick={handleSave} disabled={isPending}>
            {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
            保存
          </Button>
          {hasToken ? (
            <Button type="button" variant="secondary" size="sm" onClick={handleClear} disabled={isPending}>
              <Trash2 size={14} aria-hidden />
              清除
            </Button>
          ) : null}
        </div>
      </div>
      {result ? <p className="m-0 text-xs text-[var(--m2-ink-2)]">{result}</p> : null}
    </div>
  );
}
