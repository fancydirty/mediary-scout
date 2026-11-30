"use client";

import { useEffect, useState, useTransition } from "react";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import {
  clearSubdlApiKeyAction,
  saveSubdlApiKeyAction,
  saveXunleiSubtitlesEnabledAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

export function XunleiSubtitlesToggle({ initialEnabled }: { initialEnabled: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  const handleChange = (next: boolean) => {
    setEnabled(next);
    startTransition(async () => {
      const r = await runAction(
        () => saveXunleiSubtitlesEnabledAction(next),
        (msg) => {
          setEnabled(!next);
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setEnabled(!next);
        setResult(`❌ ${r.value.message ?? "保存失败"}`);
      } else {
        setResult(next ? "✅ 已开启迅雷免 Key 字幕源" : "✅ 已关闭迅雷免 Key 字幕源");
        router.refresh();
      }
      setTimeout(() => setResult(null), 3000);
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--m2-ink)]">
            自动从迅雷公开字幕库匹配中文外挂字幕
          </div>
          <div className="mt-0.5 text-xs text-[var(--m2-ink-3)]">
            免注册、免 API Key、直接返回简体/双语 .srt / .ass 文件，默认开启
          </div>
        </div>
        <Switch
          checked={enabled}
          disabled={isPending}
          onCheckedChange={handleChange}
          aria-label="开关迅雷免 Key 字幕源"
        />
      </div>
      {result ? <p className="m-0 text-xs text-[var(--m2-ink-2)]">{result}</p> : null}
    </div>
  );
}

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
          type="password"
          className="m2-input flex-1"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={hasKey ? "已设置(留空不改)" : "SubDL API Key"}
          aria-label="SubDL API Key"
          autoComplete="off"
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
