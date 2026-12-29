"use client";

import { useEffect, useId, useState } from "react";
import { BookOpenText, Check, ChevronDown, Copy, Globe2, ShieldCheck, ThumbsDown, ThumbsUp } from "lucide-react";
import {
  cueWhisperLine,
  dedupeCueWebSources,
  safePublicWebUrl,
  type CueClue,
  type CueWebSource,
} from "../../lib/cue/tool-step-blocks";
import type { CueMessageMetadata } from "../../lib/cue/shared";
import { CueFace } from "../mediary-brand";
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

/** Prototype `.assistant` + `.whisper` waiting row for submitted/empty streaming turns. */
export function CueThinkingWhisper({
  label,
  expression = "thinking",
}: {
  label: string;
  expression?: "thinking" | "working";
}) {
  return (
    <div className="assistant" data-testid="cue-thinking-whisper">
      <CueFace size={33} expression={expression} />
      <div className="answer">
        <div className="whisper" role="status" aria-live="polite" aria-atomic="true">
          <i aria-hidden="true" className="motion-safe:animate-pulse" />
          <span className="min-w-0 truncate">{label || "正在思考…"}</span>
        </div>
      </div>
    </div>
  );
}

/** Single public web citation rendered inside the `#6f8a7b50` left rail (parity with mobile `CueSources.tsx`). */
export function CueSourceItem({ source, onToggle }: { source: CueWebSource; onToggle?: (() => void) | undefined }) {
  const [unfolded, setUnfolded] = useState(false);
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status === "idle") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);

  const copy = async () => {
    const url = safePublicWebUrl(source.url);
    if (!url) {
      setStatus("failed");
      return;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        setStatus("copied");
        return;
      }
      const textarea = document.createElement("textarea");
      textarea.value = url;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      setStatus(ok ? "copied" : "failed");
    } catch {
      setStatus("failed");
    }
  };

  const domain = source.domain.replace(/^www\./i, "");
  const title = source.title && source.title !== domain ? source.title : domain;
  const showDomain = title !== domain;

  return (
    <div className="cue-source-item" data-cue-source-domain={domain}>
      <div className="cue-source-head">
        <div className="cue-source-meta">
          <span className="cue-source-title">{title}</span>
          {showDomain ? <span className="cue-source-domain">{domain}</span> : null}
        </div>
        <button
          type="button"
          className="cue-source-copy"
          data-act="copy-source-url"
          data-status={status}
          aria-label={`复制${domain}的链接`}
          onClick={() => void copy()}
        >
          {status === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          <span aria-live="polite">
            {status === "copied" ? "已复制" : status === "failed" ? "复制失败" : "复制链接"}
          </span>
        </button>
      </div>
      {source.snippet ? (
        <button
          type="button"
          className={`cue-source-snippet${unfolded ? "" : " is-clamped"}`}
          aria-expanded={unfolded}
          onClick={() => {
            onToggle?.();
            setUnfolded((v) => !v);
          }}
        >
          {source.snippet}
        </button>
      ) : null}
    </div>
  );
}

/** R4.01: Streaming whisper line (>350ms or >=2 milestones) plus TWO independent
 * capsule buttons once clues or recalled preferences actually exist. */
export function CueWhisper({
  steps,
  streaming,
  preferences = [],
  onManageMemory,
  onToggle,
}: {
  steps: CueClue[];
  streaming: boolean;
  preferences?: CueMessageMetadata["cueRecall"];
  onManageMemory?: (() => void) | undefined;
  onToggle?: (() => void) | undefined;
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
  const webSources = dedupeCueWebSources(
    steps.flatMap((step) => (step.status === "done" && step.sources ? step.sources : [])),
  );
  const internalSteps = steps.filter(
    (step) =>
      step.status === "error" ||
      (step.status === "done" && step.hasEvidence !== false && !(step.sources && step.sources.length > 0)),
  );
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
  const hasWeb = webSources.length > 0 || steps.some((s) => /公开|网页/.test(s.label));

  return (
    <div className="max-w-full min-w-0">
      <div className="source-chips">
        {clueLabel ? (
          <button
            type="button"
            data-act="proof"
            aria-expanded={proofOpen}
            aria-controls={detailsId}
            onClick={() => {
              onToggle?.();
              setProofOpen((v) => !v);
            }}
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
          {proofOpen ? (
            <>
              {webSources.map((source) => (
                <CueSourceItem key={source.url} source={source} onToggle={onToggle} />
              ))}
              {internalSteps.map((step) => (
                <div key={step.id}>
                  <b>{step.label}</b>
                  {step.detail ? <span>{step.detail}</span> : null}
                </div>
              ))}
            </>
          ) : null}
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
