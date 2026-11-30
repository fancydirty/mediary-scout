"use client";

import { useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { savePatrolConcurrencyAction } from "../app/actions";
import { runAction } from "../lib/run-action";

/**
 * 同时处理几部作品，巡检和手动获取共用这个数。和时间点 chips 一样即改即存，失败回滚；
 * 范围由服务端 action 再校验一遍。
 */
export function PatrolConcurrencyForm({ initial, max }: { initial: number; max: number }) {
  const [value, setValue] = useState(initial);
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);

  const flash = (text: string) => {
    setNote(text);
    setTimeout(() => setNote(null), 3000);
  };

  const change = (next: number) => {
    if (next === value) return;
    const previous = value;
    setValue(next);
    startTransition(async () => {
      const r = await runAction(
        () => savePatrolConcurrencyAction(next),
        (msg) => {
          setValue(previous);
          flash(`❌ ${msg}`);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setValue(previous);
        flash(`❌ ${r.value.message}`);
        return;
      }
      flash("✅ 已保存");
    });
  };

  return (
    <div className="mt-4 flex flex-col gap-2.5 border-t border-[var(--m2-rule-subtle)] pt-4">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="patrol-concurrency" className="text-[13px] font-medium text-[var(--m2-ink)]">
          同时处理
        </label>
        <select
          id="patrol-concurrency"
          className="m2-select !w-[164px]"
          value={value}
          disabled={isPending}
          onChange={(event) => change(Number(event.target.value))}
        >
          {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n === 1 ? "1 部（默认）" : `最多 ${n} 部`}
            </option>
          ))}
        </select>
        {isPending ? <LoaderCircle size={14} className="animate-spin text-[var(--m2-ink-2)]" aria-hidden /> : null}
      </div>
      <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-3)]">
        巡检和手动点的「获取」都按这个数：放在不同网盘上的作品才会一起跑；同一块网盘上的仍是一部接一部，免得触发网盘风控。调高后 AI 模型也会同时收到多路请求，免费模型容易撞到限额。
      </p>
      {note ? <p className="m-0 text-xs text-[var(--m2-ink-2)]">{note}</p> : null}
    </div>
  );
}
