"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, ChevronDown, Clock3, Minus, Plus, Trash2 } from "lucide-react";
import { saveDailySweepTimesAction } from "../app/actions";
import { HHMM_RE, normalizeDailySweepTimes } from "../lib/daily-sweep";
import { runAction } from "../lib/run-action";
import { useNextSweep } from "../lib/use-next-sweep";
import { useRouter } from "../lib/use-router";
import { PatrolNowButton, type PatrolStatus } from "./patrol-now-button";
import { Picker, SettingsDialog, State } from "./settings/companion-ui";
import { Button } from "./ui/button";

const digits = (n: number) => String(n).padStart(2, "0");
const hours = Array.from({ length: 24 }, (_, i) => digits(i));
const minutes = Array.from({ length: 60 }, (_, i) => digits(i));
const presets = [
  { name: "清晨追更", times: ["06:00"] },
  { name: "早晚各一次", times: ["06:00", "21:00"] },
  { name: "早中晚三次", times: ["06:00", "12:30", "21:00"] },
];
const beijing = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function sweepPosition(time: string) {
  return (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) / 1440 * 100;
}

export function timelineTime(x: number, left: number, width: number) {
  const t = width > 0 ? Math.min(1439, Math.max(0, Math.round((x - left) / width * 96) * 15)) : 720;
  return digits(Math.floor(t / 60)) + ":" + digits(t % 60);
}

function Horizon({ times, now, next, full, add }: {
  times: string[]; now: string; next: string; full: boolean; add: (v: string) => void;
}) {
  return <div className="horizon">
  <svg viewBox="0 0 940 180" preserveAspectRatio="none" className="skyline" aria-hidden>
   <defs>
    <linearGradient id="patrol-sk"><stop stopColor="#172439"/><stop offset=".22" stopColor="#325356"/><stop offset=".37" stopColor="#57967d"/><stop offset=".6" stopColor="#6da888"/><stop offset=".78" stopColor="#3b635c"/><stop offset=".92" stopColor="#153536"/><stop offset="1" stopColor="#132d32"/></linearGradient>
    <linearGradient id="patrol-skyfloor" x1="0" x2="0" y1="0" y2="1"><stop stopColor="#0d131a" stopOpacity=".53"/><stop offset=".58" stopColor="#17392d" stopOpacity="0"/><stop offset=".9" stopColor="#0b2421" stopOpacity=".8"/></linearGradient>
    <radialGradient id="patrol-haze"><stop stopColor="#ffeeae" stopOpacity=".78"/><stop offset=".72" stopColor="#ffe8a0" stopOpacity=".13"/><stop offset="1" stopColor="#ffe9b0" stopOpacity="0"/></radialGradient>
    <linearGradient id="patrol-dusk"><stop stopColor="#182c39"/><stop offset=".58" stopColor="#244b40"/><stop offset="1" stopColor="#0c2c2d"/></linearGradient>
   </defs>
   <path fill="url(#patrol-sk)" d="M0 0h940v180H0z"/><path fill="url(#patrol-skyfloor)" d="M0 0h940v180H0z"/>
   <ellipse fill="url(#patrol-haze)" cx="314" cy="85" rx="186" ry="105"/><ellipse fill="url(#patrol-haze)" opacity=".38" cx="680" cy="90" rx="174" ry="69"/>
   <circle cx="314" cy="85" r="23" fill="#ffedb5"/>
    {Array.from({ length: 96 }, (_, i) => {
      const p = i * 177.8 % 940;
      const edge = p < 170 || p > 730;
      const x = edge ? p : i % 2 ? p % 170 : 730 + p % 210;
      return <circle key={i} cx={x} cy={i * i * 3.57 % 94} r={(i % 4 + 1) * .32}
        opacity={edge ? .3 + i % 6 * .08 : .16} fill="#dbfff5" />;
    })}
   <path d="M0 76L55 80L108 62L175 80L215 69L300 93L364 78L405 87L444 68L490 64L535 78L587 52L653 75L691 67L765 96L832 61L891 33L940 49V180H0Z" fill="#305a50" opacity=".48"/>
   <path d="M0 74L69 64L124 86L184 91L237 83L323 106L354 96L398 103L468 77L494 84L526 80L602 95L644 85L688 91L754 68L813 70L899 49L940 42V180H0Z" fill="url(#patrol-dusk)" opacity=".78"/>
   <path d="M0 70Q109 97 263 101L320 113L369 107L385 110L448 96L525 106L574 92L644 103L718 88L805 86L875 69L940 61V180H0Z" fill="#15332e"/>
   <path d="M0 85L46 92L92 89L167 103L240 113L420 116L554 101L632 119L713 95L780 104L863 88L940 78V180H0Z" fill="#102720"/>
   <path d="M0 103Q176 118 387 116T738 114T940 98V180H0Z" fill="#0e211c"/>
  </svg>
    <div className="h-scale">
      <div className="h-bars" aria-hidden>{Array.from({ length: 97 }, (_, i) =>
        <i key={i} className={i % 24 === 0 ? "main-tick" : i % 4 === 0 ? "hour" : ""} />)}</div>
      <button type="button" aria-label="在时间线上新增时刻" title="点选时间线可新增时刻" className="h-area" disabled={full}
        onClick={event => {
          const r = event.currentTarget.getBoundingClientRect();
          add(event.detail ? timelineTime(event.clientX, r.left, r.width) : "12:00");
        }} />
      {times.map(time => <span key={time} className="h-dot" data-time={time} data-next={time === next}
        style={{ left: sweepPosition(time) + "%" }} />)}
      <span className="now-marker" style={{ left: sweepPosition(now) + "%" }} title={"现在 " + now} />
      <div className="h-text"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    </div>
  </div>;
}

type Edit = { old?: string; value: string };
type ModalControls = {
  times: string[]; busy: boolean; error: string; close: () => void; save: (times: string[]) => void;
};

function editTimeSubmitLabel(busy: boolean, error: string): string {
  if (busy) return "保存中…";
  if (error) return "重试";
  return "保存";
}

function nextSweepDayLabel(next: string, now: string): string {
  if (next <= now) return "明天";
  if (next >= "18:00") return "今晚";
  return "今天";
}

export function EditTime({ entry, onChange, times, busy, error, close, save }: ModalControls & {
  entry: Edit; onChange: (v: string) => void;
}) {
  const { old, value } = entry;
  const duplicate = value !== old && times.includes(value);
  const rest = times.filter(t => t !== old);
  const unit = (label: string, options: string[], n: string, apply: (v: string) => void) => {
    const step = (delta: number) => apply(options[(Number(n) + delta + options.length) % options.length]!);
    return <div className="pick-unit">
      <button type="button" disabled={busy} aria-label={"增加" + label} onClick={() => step(1)}><Plus size={18} /></button>
      <Picker label={label} value={n} disabled={busy} onChange={apply} options={options.map(v => [v, v] as const)} />
      <button type="button" disabled={busy} aria-label={"减少" + label} onClick={() => step(-1)}><Minus size={18} /></button>
    </div>;
  };
  return <SettingsDialog title={old ? "调整巡检时间" : "添加巡检时间"} className="edit-time" onClose={close} footer={<>
    {old && <Button variant="ghost" className="mr-auto" aria-label="移除" disabled={busy || !rest.length}
      onClick={() => save(rest)}><Trash2 size={14} />移除</Button>}
    <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
    <Button disabled={busy || duplicate || old === value} onClick={() => save([...rest, value].sort())}>
      {editTimeSubmitLabel(busy, error)}
    </Button>
  </>}>
    <div className="picker-time">
      {unit("小时", hours, value.slice(0, 2), hour => onChange(hour + value.slice(2)))}
      {unit("分钟", minutes, value.slice(3), minute => onChange(value.slice(0, 3) + minute))}
      <span aria-hidden>:</span>
    </div>
    <div className="mini-options">
      {["06:00", "12:00", "18:00", "21:00"].map(t =>
        <button type="button" key={t} disabled={busy} aria-pressed={value === t} onClick={() => onChange(t)}>{t}</button>)}
    </div>
    <small>每天 · 北京时间</small>
    {(duplicate || error) && <p className="notice warn" role="alert">{duplicate ? "这个时间已在日程里。" : error}</p>}
  </SettingsDialog>;
}

export function PresetTimes({ index, select, limit, times, busy, error, close, save }: ModalControls & {
  index: number; select: (n: number) => void; limit: number;
}) {
  const preset = presets[index]!;
  return <SettingsDialog title={"改成" + preset.name + "？"} confirm onClose={close} body={
    "当前时间表将替换为 " + preset.times.join("、") + "。手动巡检不受影响。"
  } footer={<>
    <Button data-safe variant="ghost" disabled={busy} onClick={close}>取消</Button>
    <Button disabled={busy || times.join() === preset.times.join()} onClick={() => save(preset.times)}>
      {busy ? "保存中…" : "应用预设"}
    </Button>
  </>}>
    <div className="between mb-4"><small>选择预设</small>
      <Picker label="选择预设" value={String(index)} disabled={busy} onChange={n => select(Number(n))}
        options={presets.flatMap((p, i) => p.times.length <= limit ? [[String(i), p.name] as const] : [])} />
    </div>
    {error && <p className="notice warn" role="alert">{error}</p>}
  </SettingsDialog>;
}

export function DailySweepForm({ initial, max, initialTime = "00:00", revision = null, initialStatus }: {
  initial: string[]; max: number; initialTime?: string; revision?: string | null; initialStatus?: PatrolStatus;
}) {
  const router = useRouter();
  const limit = Math.max(1, max);
  const incoming = normalizeDailySweepTimes(initial, limit);
  const key = JSON.stringify([revision, incoming]);
  const [saved, setSaved] = useState({ times: incoming, revision, key });
  const [undo, setUndo] = useState<{ before: string[]; revision: string }>();
  const [entry, edit] = useState<Edit>();
  const [preset, select] = useState<number>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const serverStatus: PatrolStatus = initialStatus ?? { running: false, lastCompletedAt: null };
  const serverStatusKey = JSON.stringify([serverStatus.running, serverStatus.lastCompletedAt]);
  const [statusState, setStatusState] = useState({ source: serverStatusKey, value: serverStatus });
  const status = statusState.source !== serverStatusKey ? serverStatus : statusState.value;
  if (statusState.source !== serverStatusKey) {
    setStatusState({ source: serverStatusKey, value: serverStatus });
  }
  const updateStatus = useCallback((next: PatrolStatus) => {
    setStatusState(prev => ({ source: prev.source, value: next }));
  }, []);
  const [pending, start] = useTransition();
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 6500);
    return () => clearTimeout(timer);
  }, [note]);
  const writing = useRef(false);
  const refreshed = !pending && saved.key !== key;
  const current = refreshed ? { times: incoming, revision, key } : saved;
  if (refreshed) {
    setSaved(current);
    if (saved.revision !== revision) {
      setUndo(undefined);
      edit(undefined);
      select(undefined);
    }
  }
  const { times } = current;
  const { now, next } = useNextSweep(times, initialTime);
  const full = times.length >= limit;
  const last = Date.parse(status.lastCompletedAt ?? "");
  const close = () => { if (!pending) { edit(undefined); select(undefined); setError(""); } };
  const open = (value: string, old?: string) => {
    if (pending || (!old && full)) return;
    setError("");
    edit({ value, ...(old ? { old } : {}) });
  };

  function apply(values: string[], kind: "edit" | "preset" | "undo") {
    if (pending || writing.current || !values.length || values.length > limit || values.some(v => !HHMM_RE.test(v)) ||
      new Set(values).size !== values.length || values.join() === times.join()) return;
    if (kind === "undo" && (!undo || undo.revision !== current.revision)) return;
    writing.current = true;
    setError("");
    start(async () => {
      try {
        const result = await runAction(() => saveDailySweepTimesAction(values, current.revision), setError);
        if (!result.ok) return;
        const reply = result.value;
        if (!reply.success || !reply.revision) {
          setError(reply.message || "这次没保存，原来的时间表还在。可以重试。");
          if (reply.conflict) {
            edit(undefined); select(undefined); setUndo(undefined); router.refresh();
          }
          return;
        }
        setSaved({ times: values, revision: reply.revision, key });
        setUndo(kind === "preset" ? { before: times, revision: reply.revision } : undefined);
        edit(undefined);
        select(undefined);
        router.refresh();
      } finally { writing.current = false; }
    });
  }

  return <div className="patrol-schedule">
    <div className="setting-heading between">
      <h2>自动追更</h2>
      <PatrolNowButton running={status.running} onStatus={updateStatus} onNote={setNote} />
    </div>
    <div className="schedule">
      <div className="schedule-meta">
        <div><span>{nextSweepDayLabel(next, now)} · 下次巡检</span><b>{next}</b></div>
        <div className="last-run">{status.running ? <State busy>正在检查新集</State> :
          Number.isFinite(last) ? <><Check size={15} aria-hidden />上次 {beijing.format(last)}</> : "尚未巡检"}</div>
      </div>
      <Horizon times={times} next={next} now={now} full={full || pending} add={open} />
    </div>
    <div className="between schedule-edit">
      <div className="time-list">
        {times.map(t => <button key={t} type="button" className="schedule-time" aria-label={"调整 " + t}
          disabled={pending} onClick={() => open(t, t)}>
          <Clock3 size={14} aria-hidden /><time dateTime={t}>{t}</time><ChevronDown size={13} aria-hidden />
        </button>)}
        {!full && <button type="button" aria-label="添加时间" disabled={pending} onClick={() =>
          open(!times.includes("12:00") ? "12:00" : hours.map(h => h + ":00").find(t => !times.includes(t))!)}>
          <Plus size={15} aria-hidden />添加时间
        </button>}
      </div>
      {limit >= 2 && <button type="button" className="textbtn" disabled={pending}
        onClick={() => { setError(""); select(1); }}>早晚各一次</button>}
    </div>
    <p className="schedule-caption">北京时间 · 每天 {times.length} / {limit} 次。开机后把错过的检查合并为一次。</p>
    {note && <p role="status" className="patrol-note">{note}</p>}
    {!entry && preset === undefined && error && <p role="alert" className="notice warn">{error}</p>}
    {undo && undo.revision === current.revision && <p className="patrol-note" role="status">
      已应用预设　<button type="button" className="accent" disabled={pending} onClick={() => apply(undo.before, "undo")}>撤销</button>
    </p>}
    {entry && <EditTime entry={entry} times={times} busy={pending} error={error} onChange={value => {
      setError(""); edit({ ...entry, value });
    }} close={close} save={values => apply(values, "edit")} />}
    {preset !== undefined && <PresetTimes times={times} index={preset} limit={limit} busy={pending} error={error}
      select={n => { setError(""); select(n); }} close={close} save={values => apply(values, "preset")} />}
  </div>;
}
