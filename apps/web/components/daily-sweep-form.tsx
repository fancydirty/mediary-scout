"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { LoaderCircle, Plus, X } from "lucide-react";
import { saveDailySweepTimesAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

const SWEEP_HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const SWEEP_MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

/**
 * 巡检时间点 chips（1~6 个，北京时间）。即改即存：添加/删除立即持久化整个列表，
 * 失败回滚。上限/去重/格式由服务端 action 再校验一遍。
 */
export function DailySweepForm({ initial, max }: { initial: string[]; max: number }) {
  const router = useRouter();
  const [times, setTimes] = useState(initial);
  const [draftHour, setDraftHour] = useState("12");
  const [draftMinute, setDraftMinute] = useState("00");
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  const noteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showTransientNote = (text: string, ms = 3000) => {
    if (noteTimerRef.current) {
      clearTimeout(noteTimerRef.current);
    }
    setNote(text);
    noteTimerRef.current = setTimeout(() => {
      noteTimerRef.current = null;
      setNote(null);
    }, ms);
  };

  useEffect(() => {
    return () => {
      if (noteTimerRef.current) {
        clearTimeout(noteTimerRef.current);
      }
    };
  }, []);

  const persist = (next: string[], previous: string[]) => {
    startTransition(async () => {
      // 必须 catch(见 runAction 注释)。B2 漏网的调用点,此处补上。
      const r = await runAction(
        () => saveDailySweepTimesAction(next),
        (msg) => {
          // 组件注释承诺「失败回滚」:异常时也要 setTimes(previous),
          // 否则 UI 显示未持久化的最新值(Copilot round 3)。
          setTimes(previous);
          showTransientNote(`❌ ${msg}`, 3000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      if (!res.success) {
        setTimes(previous);
        showTransientNote(`❌ ${res.message}`, 3000);
      } else {
        showTransientNote("✅ 已保存", 3000);
        // 「下次巡检 HH:MM」是服务端渲染的兄弟区块——刷新才能跟上新时间点。
        router.refresh();
      }
    });
  };

  const apply = (next: string[]) => {
    if (next.length === times.length && next.every((t, i) => t === times[i])) return;
    const previous = times;
    setTimes(next);
    persist(next, previous);
  };

  const add = (value: string) => {
    // <input type="time"> 可被清空成 ""——客户端先做同款格式校验，别让空 chip
    // 污染本地状态（服务端 action 会拒，但拒之前 UI 已经闪了）。
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
    const next = [...new Set([...times, value])].sort();
    if (next.length === times.length || next.length > max) return;
    apply(next);
  };

  const remove = (value: string) => {
    if (times.length <= 1) return;
    apply(times.filter((t) => t !== value));
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {times.map((time) => (
          <span
            key={time}
            className="m2-tabular inline-flex items-center gap-1.5 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] py-1.5 pr-2 pl-3 text-[13px] font-medium text-[var(--m2-ink)]"
          >
            {time}
            {times.length > 1 ? (
              <button
                type="button"
                className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                aria-label={`删除 ${time}`}
                disabled={isPending}
                onClick={() => remove(time)}
              >
                <X size={12} aria-hidden />
              </button>
            ) : null}
          </span>
        ))}
        {times.length < max ? (
          <span className="inline-flex items-center gap-1.5">
            <select
              className="m2-select m2-tabular !w-[74px]"
              value={draftHour}
              onChange={(event) => setDraftHour(event.target.value)}
              aria-label="新增巡检小时（24小时制）"
              disabled={isPending}
            >
              {SWEEP_HOURS.map((hour) => (
                <option key={hour} value={hour}>
                  {hour}
                </option>
              ))}
            </select>
            <span className="m2-tabular text-sm font-medium text-[var(--m2-ink-3)]" aria-hidden>
              :
            </span>
            <select
              className="m2-select m2-tabular !w-[74px]"
              value={draftMinute}
              onChange={(event) => setDraftMinute(event.target.value)}
              aria-label="新增巡检分钟"
              disabled={isPending}
            >
              {SWEEP_MINUTES.map((minute) => (
                <option key={minute} value={minute}>
                  {minute}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="ml-0.5"
              disabled={isPending}
              onClick={() => add(`${draftHour}:${draftMinute}`)}
            >
              {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Plus size={14} aria-hidden />}
              添加时间
            </Button>
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isPending}
          onClick={() => apply(["06:00", "21:00"])}
        >
          预设：早晚各一次
        </Button>
      </div>
      <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-3)]">
        按北京时间，最多 {max} 个时间点。启动时，负责巡检的设备会把今天错过的巡检合并补跑一次。
      </p>
      {note ? <p className="m-0 text-xs text-[var(--m2-ink-2)]">{note}</p> : null}
    </div>
  );
}
