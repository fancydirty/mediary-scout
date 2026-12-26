"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { saveProwlarrConfigAction, clearProwlarrConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { Button } from "./ui/button";
import { ConnectorCheckForm } from "./connector-check";

export function ProwlarrConfigForm({ baseURL: initialBaseURL, apiKeySet, configured, onChanged }: {
  baseURL: string; apiKeySet: boolean; configured: boolean; onChanged?: () => void;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [baseURL, setBaseURL] = useState(initialBaseURL);
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(apiKeySet);
  const [result, setResult] = useState<string | null>(null);

  const handleSave = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      // 业务错误(success:false)仍走下方原逻辑;这里只拦异常。
      const r = await runAction(
        () => saveProwlarrConfigAction({ baseURL, apiKey }),
        (msg) => {
          setResult(`${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "保存成功" : `${res.message ?? "保存失败"}`);
      if (res.success) {
        setBaseURL(res.baseURL);
        setApiKey("");
        setHasKey(res.apiKeySet);
        onChanged?.();
        router.refresh();
      }
      setTimeout(() => setResult(null), 3000);
    });
  };

  const handleClear = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      // 业务错误(success:false)仍走下方原逻辑;这里只拦异常。
      const r = await runAction(
        () => clearProwlarrConfigAction(),
        (msg) => {
          setResult(`${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "已清除" : `${res.message ?? "清除失败"}`);
      if (res.success) {
        setHasKey(false);
        setApiKey("");
        setBaseURL("");
        onChanged?.();
        router.refresh();
      }
      setTimeout(() => setResult(null), 3000);
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label className="m2-field-label !mb-0">Base URL（Prowlarr 实例地址）</label>
        <input
          type="text"
          className="m2-input"
          value={baseURL}
          onChange={(event) => setBaseURL(event.target.value)}
          placeholder="形如 http://192.168.x.x:9696"
          aria-label="Prowlarr Base URL"
          {...settingsNoAutofill}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label className="m2-field-label !mb-0">API Key（Prowlarr 设置 → General 里获取）</label>
        <input
          type="text"
          className="m2-input m2-secret-masked"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={hasKey ? "已设置(留空不改)" : "粘贴 Prowlarr API Key"}
          aria-label="Prowlarr API Key"
          {...settingsNoAutofill}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <Button type="button" variant="primary" size="sm" onClick={handleSave} disabled={isPending || !baseURL.trim()}>
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </Button>
        {hasKey || initialBaseURL ? (
          <Button type="button" variant="secondary" size="sm" onClick={handleClear} disabled={isPending}>
            <Trash2 size={14} aria-hidden />
            清除
          </Button>
        ) : null}
        {result ? <span className="text-xs text-[var(--m2-ink-2)]">{result}</span> : null}
      </div>
      {configured && !isPending && !apiKey && baseURL === initialBaseURL && <ConnectorCheckForm item="prowlarr" />}
    </div>
  );
}
