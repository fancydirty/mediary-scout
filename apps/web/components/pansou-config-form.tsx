"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle } from "lucide-react";
import { savePanSouBaseUrlAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

export function PanSouConfigForm({ baseURL: initialBaseURL }: { baseURL: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [baseURL, setBaseURL] = useState(initialBaseURL);
  const [result, setResult] = useState<string | null>(null);

  const handleSave = () => {
    startTransition(async () => {
      // 必须 catch:server action 会 throw(demo 门禁、运行时错误、网络中断),
      // 不 catch 就是未处理 rejection,界面上什么都不变(见 runAction 注释)。
      // 业务错误(success:false)仍走下方原逻辑;这里只拦异常。
      const r = await runAction(
        () => savePanSouBaseUrlAction(baseURL),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 保存成功" : `❌ ${res.message ?? "保存失败"}`);
      if (res.success) router.refresh();
      setTimeout(() => setResult(null), 3000);
    });
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1.5">
        <label className="m2-field-label !mb-0">服务地址（网盘搜索源）</label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="text"
            className="m2-input flex-1"
            value={baseURL}
            onChange={(event) => setBaseURL(event.target.value)}
            placeholder="例如 https://search.example.test"
            aria-label="网盘搜索服务地址"
          />
          <Button type="button" variant="primary" size="sm" className="shrink-0 self-start sm:self-auto" onClick={handleSave} disabled={isPending}>
            {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
            保存
          </Button>
        </div>
      </div>
      {result ? <p className="m-0 text-xs text-[var(--m2-ink-2)]">{result}</p> : null}
    </div>
  );
}
