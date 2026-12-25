"use client";

import { useEffect, useId, useState } from "react";
import { BookOpenText, ChevronDown, ShieldCheck, ThumbsDown, ThumbsUp } from "lucide-react";
import { cueWhisperLine, type CueClue } from "../../lib/cue/tool-step-blocks";
import type { CueMessageMetadata } from "../../lib/cue/shared";
import { Button } from "../ui/button";

type Recalled = NonNullable<CueMessageMetadata["cueRecall"]>[number];
const PRIVACY_API = "/api/cue/privacy";

function RecallFeedback({ feedback, value, onVoted }: {
  feedback: NonNullable<Recalled["feedback"]>;
  value: boolean | undefined;
  onVoted: (useful: boolean) => void;
}) {
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const vote = async (useful: boolean) => {
    if (state === "saving" || value === useful) return;
    setState("saving");
    try {
      const response = await fetch(PRIVACY_API, { method: "PUT", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "feedback", id: feedback.id, target: feedback.target, useful }) });
      if (!response.ok || !(await response.json()).ok) throw Error();
      onVoted(useful);
      setState("idle");
    } catch { setState("failed"); }
  };
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 align-middle">
      {[true, false].map(useful => {
        const Icon = useful ? ThumbsUp : ThumbsDown;
        const label = useful ? "这条偏好有帮助" : "这次不相关";
        return <Button key={label} size="icon" variant="ghost" className="size-8 aria-pressed:text-[var(--m2-accent-text)]"
          title={label} aria-label={label} aria-pressed={value === useful} disabled={state === "saving"}
          onClick={() => void vote(useful)}><Icon size={13} aria-hidden /></Button>;
      })}
      {state === "failed" && <span role="alert" className="text-xs">反馈未保存</span>}
    </span>
  );
}

export function CueWhisper({ steps, streaming, preferences = [] }: {
  steps: CueClue[]; streaming: boolean; preferences?: CueMessageMetadata["cueRecall"];
}) {
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const [slow, setSlow] = useState(false);
  const [votes, setVotes] = useState<Record<string, boolean>>({});
  const running = steps.some(step => step.status === "running");
  const waiting = streaming && !slow && steps.length < 2;
  useEffect(() => {
    if (!waiting || !running) return;
    const timer = window.setTimeout(() => setSlow(true), 350);
    return () => window.clearTimeout(timer);
  }, [waiting, running]);

  const line = steps.length ? cueWhisperLine(steps, streaming) : "";
  const preferenceLabel = preferences.some(p => p.kind === "spoiler") ? "防剧透" : "已顾及偏好";
  const label = [line, preferences.length ? preferenceLabel : ""].filter(Boolean).join(" · ");
  if (waiting || !label) return null;
  return (
    <div className="max-w-full min-w-0">
      <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={detailsId}
        onClick={() => setOpen(v => !v)}
        className="h-8 max-w-full gap-2 bg-[var(--m2-paper-2)]/55 px-3 font-medium text-[var(--m2-ink-2)] motion-reduce:transition-none">
        {streaming && running
          ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--m2-accent)] motion-safe:animate-pulse" />
          : steps.length ? <BookOpenText size={14} aria-hidden className="shrink-0" />
            : <ShieldCheck size={14} aria-hidden className="shrink-0 text-[var(--m2-accent-text)]" />}
        <span aria-live="polite" aria-atomic="true" className="min-w-0 truncate">{label}</span>
        <ChevronDown size={13} aria-hidden className={`shrink-0 motion-safe:transition-transform ${open ? "rotate-180" : ""}`} />
      </Button>
      <div id={detailsId} hidden={!open} className="max-w-[480px] pt-2 pl-3 text-[13px] leading-5 text-[var(--m2-ink-2)]">
        {open && <>
          {!!steps.length && <ul className="grid list-none gap-1.5 border-l border-[var(--m2-rule)] pl-3">
            {steps.map(step => (
              <li key={step.id} className="flex flex-wrap gap-x-3">
                <span>{step.label}</span>
                {step.detail && <span className="text-[var(--m2-ink-3)]">{step.detail}</span>}
              </li>
            ))}
          </ul>}
          {!!preferences.length && <div className={steps.length ? "mt-3" : ""}>
            <p className="mb-1 text-xs font-medium text-[var(--m2-accent-text)]">本轮参考的偏好</p>
            <ul className="grid list-none gap-1.5">
              {preferences.map((item, i) => <li key={item.feedback?.id ?? i} className="flex items-start gap-2">
                <span className="min-w-0 self-center whitespace-pre-line [overflow-wrap:anywhere]">{item.text}</span>
                {item.feedback && <RecallFeedback feedback={item.feedback}
                  value={votes[item.feedback.id] ?? item.feedback.useful}
                  onVoted={useful => setVotes(prev => ({ ...prev, [item.feedback!.id]: useful }))} />}
              </li>)}
            </ul>
          </div>}
        </>}
      </div>
    </div>
  );
}
