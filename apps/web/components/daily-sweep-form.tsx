"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, Moon, MoonStar, Plus, Sun, Sunrise, Sunset, X } from "lucide-react";
import { saveDailySweepTimesAction } from "../app/actions";
import { HHMM_RE, normalizeDailySweepTimes } from "../lib/daily-sweep";
import { runAction } from "../lib/run-action";
import { useNextSweep } from "../lib/use-next-sweep";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

const digits = (n: number) => String(n).padStart(2, "0");
const HOURS = Array.from({ length: 24 }, (_, i) => digits(i));
const MINUTES = Array.from({ length: 60 }, (_, i) => digits(i));
const PRESETS = [
  { name: "清晨追更", times: ["06:00"] },
  { name: "早晚各一次", times: ["06:00", "21:00"] },
  { name: "早中晚三次", times: ["06:00", "12:30", "21:00"] },
];

function sortedTimes(values: string[]) {
  return [...new Set(values)].sort();
}

/** 24:00 is the far edge, never a schedulable time. */
export function sweepPosition(time: string) {
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return minutes / 1440 * 100;
}

export function DailySweepForm({ initial, max, initialTime = "00:00" }: {
  initial: string[];
  max: number;
  initialTime?: string;
}) {
  const router = useRouter();
  const limit = Math.max(1, max);
  const normalizedInitial = normalizeDailySweepTimes(initial, limit);
  const initialKey = normalizedInitial.join();
  const [timesState, setTimes] = useState(normalizedInitial);
  const [syncedKey, setSyncedKey] = useState(initialKey);
  const [draftHour, setDraftHour] = useState("12");
  const [draftMinute, setDraftMinute] = useState("00");
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<{ message: string; error: boolean } | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slotList = useRef<HTMLUListElement>(null);
  const needsSync = !isPending && syncedKey !== initialKey;
  const times = needsSync ? normalizedInitial : timesState;
  if (needsSync) {
    setSyncedKey(initialKey);
    setTimes(normalizedInitial);
  }
  const nextSlot = useNextSweep(times, initialTime);
  const draft = `${draftHour}:${draftMinute}`;
  const full = times.length >= limit;

  useEffect(() => () => {
    if (noteTimer.current) clearTimeout(noteTimer.current);
  }, []);

  const notify = (message: string, error = false) => {
    if (noteTimer.current) clearTimeout(noteTimer.current);
    setNote({ message, error });
    noteTimer.current = setTimeout(() => setNote(null), 3000);
  };

  const apply = (values: string[], focusList = false) => {
    if (isPending || values.some(t => !HHMM_RE.test(t))) return;
    const next = sortedTimes(values);
    if (!next.length || next.length > limit || next.join() === times.join()) return;
    const previous = times;
    const rollback = (message: string) => {
      setTimes(previous);
      notify(message, true);
    };
    // A removal or the last available addition can unmount the invoking control.
    if (focusList) slotList.current?.focus();
    setNote(null);
    setTimes(next);
    startTransition(async () => {
      const result = await runAction(() => saveDailySweepTimesAction(next), rollback);
      if (!result.ok) return;
      if (!result.value.success) {
        rollback(result.value.message || "保存失败，已恢复原来的时间。");
        return;
      }
      notify("已保存");
      // The sibling manual patrol panel receives the persisted schedule from the server.
      router.refresh();
    });
  };

  return (
    <div className="m2-sweep m2-tabular">
      <div className="m2-sweep-sky" role="group" aria-label="北京时间巡检时间线">
        <div className="m2-sweep-rail">
          <div className="m2-sweep-phases" aria-hidden>
            <MoonStar size={16} /><Sunrise size={19} /><Sun size={20} /><Sunset size={19} /><Moon size={16} />
          </div>
          <div className="m2-sweep-track" aria-hidden>
            {[...HOURS, "24"].map((hour, i) => (
              <span key={hour} className="m2-sweep-tick">
                {i % 6 === 0 && <span>{hour}:00</span>}
              </span>
            ))}
            {times.map(time => (
              <span key={time} data-time={time} data-next={time === nextSlot}
                className="m2-sweep-mark" style={{ left: `${sweepPosition(time)}%` }} />
            ))}
          </div>
          {!full && (
            <input type="range" min={0} max={23} step={1} value={Number(draftHour)}
              aria-label="预选巡检整点" aria-valuetext={`${draftHour}:00`} title="选择整点，再点「添加时间」"
              disabled={isPending}
              onPointerDown={() => setDraftMinute("00")}
              onChange={event => {
                setDraftHour(digits(Number(event.currentTarget.value)));
                setDraftMinute("00");
              }} />
          )}
        </div>
      </div>

      <div className="m2-sweep-editor">
        <ul ref={slotList} tabIndex={-1} className="m2-sweep-slots" aria-label="已设巡检时间" aria-live="polite">
          {times.map(time => (
            <li key={time} data-next={time === nextSlot}>
              {time === nextSlot && <span>下次</span>}
              <time dateTime={time}>{time}</time>
              {times.length > 1 && (
                <button type="button" aria-label={`删除 ${time}`} disabled={isPending}
                  onClick={event => apply(times.filter(t => t !== time), event.detail === 0)}>
                  <X size={14} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
        {!full && (
          <div className="m2-sweep-add">
            <select className="m2-select" value={draftHour} disabled={isPending}
              aria-label="新增巡检小时（24小时制）" onChange={event => setDraftHour(event.currentTarget.value)}>
              {HOURS.map(hour => <option key={hour}>{hour}</option>)}
            </select>
            <span aria-hidden>:</span>
            <select className="m2-select" value={draftMinute} disabled={isPending}
              aria-label="新增巡检分钟" onChange={event => setDraftMinute(event.currentTarget.value)}>
              {MINUTES.map(minute => <option key={minute}>{minute}</option>)}
            </select>
            <Button variant="secondary" size="sm" disabled={isPending || times.includes(draft)}
              onClick={event => apply([...times, draft], event.detail === 0)}>
              <Plus size={15} aria-hidden />添加时间
            </Button>
          </div>
        )}
      </div>

      <div className="m2-sweep-presets" role="group" aria-label="巡检快捷方案">
        {PRESETS.filter(preset => preset.times.length <= limit).map(preset => {
          const active = times.join() === preset.times.join();
          return (
            <Button key={preset.name} variant="ghost" size="sm" aria-pressed={active}
              aria-disabled={isPending} onClick={() => apply(preset.times)}>
              <span>{active && <Check size={14} aria-hidden />}{preset.name}</span>
              <span>{preset.times.join(" / ")}</span>
            </Button>
          );
        })}
      </div>

      <div className="m2-sweep-feedback">
        <span>按北京时间，最多 {limit} 个时间点。启动时会合并补跑当天错过的巡检。</span>
        <span role="status">
          {isPending && <><LoaderCircle size={13} aria-hidden className="motion-safe:animate-spin" />保存中</>}
          {!isPending && note && !note.error && <><Check size={14} aria-hidden />{note.message}</>}
        </span>
        {note?.error && <span role="alert">{note.message}</span>}
      </div>
    </div>
  );
}
