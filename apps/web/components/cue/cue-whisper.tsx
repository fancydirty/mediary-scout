"use client";

import { useEffect, useId, useState } from "react";
import { BookOpenText, ChevronDown, Globe2, ShieldCheck, ThumbsDown, ThumbsUp } from "lucide-react";
import { cueWhisperLine, type CueClue } from "../../lib/cue/tool-step-blocks";
import type { CueMessageMetadata } from "../../lib/cue/shared";
import { Button } from "../ui/button";
import { CompanionDialog, Row } from "../settings/companion-ui";

type Recalled = NonNullable<CueMessageMetadata["cueRecall"]>[number];
const PRIVACY_API = "/api/cue/privacy";
const RECALL_KIND_LABELS: Readonly<Record<string, string>> = {
  spoiler: "防剧透",
  avoid: "避雷偏好",
};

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
      const response = await fetch(PRIVACY_API, {
        method: "PUT",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "feedback", id: feedback.id, target: feedback.target, useful }),
      });
      if (!response.ok || !(await response.json()).ok) throw Error();
      onVoted(useful);
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 align-middle">
      {[true, false].map((useful) => {
        const Icon = useful ? ThumbsUp : ThumbsDown;
        const label = useful ? "这条偏好有帮助" : "这次不相关";
        return (
          <Button
            key={label}
            size="icon"
            variant="ghost"
            className="size-8 aria-pressed:text-[var(--m2-accent-text)]"
            title={label}
            aria-label={label}
            aria-pressed={value === useful}
            disabled={state === "saving"}
            onClick={() => void vote(useful)}
          >
            <Icon size={13} aria-hidden />
          </Button>
        );
      })}
      {state === "failed" && <span role="alert" className="text-xs">反馈未保存</span>}
    </span>
  );
}

/** R4.01: Streaming whisper line (>350ms or >=2 milestones) plus TWO independent
 * capsule buttons once clues or recalled preferences actually exist. */
export function CueWhisper({
  steps,
  streaming,
  preferences = [],
  onManageMemory,
}: {
  steps: CueClue[];
  streaming: boolean;
  preferences?: CueMessageMetadata["cueRecall"];
  onManageMemory?: (() => void) | undefined;
}) {
  const detailsId = useId();
  const [proofOpen, setProofOpen] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [slow, setSlow] = useState(false);
  const [votes, setVotes] = useState<Record<string, boolean>>({});

  const running = steps.some((step) => step.status === "running");
  const waiting = streaming && !slow && steps.length < 2;
  useEffect(() => {
    if (!waiting || !running) return;
    const timer = window.setTimeout(() => setSlow(true), 350);
    return () => window.clearTimeout(timer);
  }, [waiting, running]);

  const clueLabel = steps.length ? cueWhisperLine(steps, streaming) : "";
  const hasPrefs = preferences.length > 0;
  const hasSpoiler = preferences.some((p) => p.kind === "spoiler");
  const hasAvoid = preferences.some((p) => p.kind === "avoid");
  let prefLabel = "已顾及偏好";
  if (hasSpoiler) {
    prefLabel = "防剧透";
  } else if (hasAvoid) {
    prefLabel = "已避雷";
  }

  if (waiting || (!clueLabel && !hasPrefs)) return null;

  // During active tool streaming, show a calm single-line whisper without gluing preferences.
  if (streaming && running) {
    return (
      <div className="whisper" role="status" aria-live="polite" aria-atomic="true">
        <i aria-hidden="true" className="motion-safe:animate-pulse" />
        <span className="min-w-0 truncate">{clueLabel || "正在核对资料…"}</span>
      </div>
    );
  }

  const hasCatalogue = steps.some((s) => /影视资料|片库/.test(s.label));
  const hasWeb = steps.some((s) => /公开|网页/.test(s.label));

  return (
    <div className="max-w-full min-w-0">
      <div className="source-chips">
        {clueLabel ? (
          <button
            type="button"
            data-act="proof"
            aria-expanded={proofOpen}
            aria-controls={detailsId}
            onClick={() => setProofOpen((v) => !v)}
          >
            {hasCatalogue || hasWeb ? (
              <>
                {hasCatalogue ? <span className="dbdot" aria-hidden="true">T</span> : null}
                {hasWeb ? (
                  <span className={hasCatalogue ? "webdot" : "dbdot"} aria-hidden="true">
                    <Globe2 size={11} />
                  </span>
                ) : null}
              </>
            ) : (
              <BookOpenText size={13} aria-hidden="true" />
            )}
            <span aria-live="polite" aria-atomic="true">{clueLabel}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        ) : null}

        {hasPrefs ? (
          <button
            type="button"
            data-act="why"
            aria-haspopup="dialog"
            onClick={() => setWhyOpen(true)}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{prefLabel}</span>
          </button>
        ) : null}
      </div>

      {clueLabel ? (
        <div id={detailsId} hidden={!proofOpen} className="clues">
          {proofOpen
            ? steps.map((step) => (
                <div key={step.id}>
                  <b>{step.label}</b>
                  {step.detail ? <span>{step.detail}</span> : null}
                </div>
              ))
            : null}
        </div>
      ) : null}

      {whyOpen && hasPrefs ? (
        <CompanionDialog
          confirm
          title="这次用到了哪条记忆？"
          onClose={() => setWhyOpen(false)}
          footer={
            <>
              <Button variant="ghost" size="sm" onClick={() => setWhyOpen(false)}>关闭</Button>
              {onManageMemory ? (
                <Button
                  size="sm"
                  onClick={() => {
                    setWhyOpen(false);
                    onManageMemory();
                  }}
                >
                  管理偏好
                </Button>
              ) : null}
            </>
          }
        >
          <div className="mt-2 flex flex-col gap-2">
            {preferences.map((item, i) => (
              <div key={item.feedback?.id ?? i} className="flex items-start justify-between gap-2">
                <Row
                  icon={ShieldCheck}
                  name={RECALL_KIND_LABELS[item.kind] ?? "观影口味"}
                  hint={<span className="whitespace-pre-line [overflow-wrap:anywhere]">{item.text}</span>}
                />
                {item.feedback ? (
                  <RecallFeedback
                    feedback={item.feedback}
                    value={votes[item.feedback.id] ?? item.feedback.useful}
                    onVoted={(useful) => setVotes((prev) => ({ ...prev, [item.feedback!.id]: useful }))}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </CompanionDialog>
      ) : null}
    </div>
  );
}
