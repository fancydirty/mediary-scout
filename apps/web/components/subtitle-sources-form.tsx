"use client";

import { useState, useTransition } from "react";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import {
  clearSubdlApiKeyAction,
  saveSubdlApiKeyAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

export function SubdlApiKeyForm({ apiKeySet }: { apiKeySet: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(apiKeySet);
  const [result, setResult] = useState<string | null>(null);

  const handleSave = () => {
    if (!apiKey.trim()) {
      setResult("❌ 请输入 SubDL API Key 后再保存");
      setTimeout(() => setResult(null), 3000);
      return;
    }
    startTransition(async () => {
      const r = await runAction(
        () => saveSubdlApiKeyAction(apiKey),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 保存成功" : `❌ ${res.message ?? "保存失败"}`);
      if (res.success && apiKey.trim()) {
        setApiKey("");
        setHasKey(true);
        router.refresh();
      }
      setTimeout(() => setResult(null), 3000);
    });
  };

  const handleClear = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearSubdlApiKeyAction(),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 已清除 SubDL API Key" : `❌ ${res.message ?? "清除失败"}`);
      if (res.success) {
        setHasKey(false);
        setApiKey("");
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
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={hasKey ? "已设置(留空不改)" : "SubDL API Key"}
          aria-label="SubDL API Key"
          {...settingsNoAutofill}
        />
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" variant="primary" size="sm" onClick={handleSave} disabled={isPending}>
            {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
            保存
          </Button>
          {hasKey ? (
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
