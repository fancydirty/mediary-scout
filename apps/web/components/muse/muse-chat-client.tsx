"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Film,
  Loader2,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type { MuseChoiceCardItem, MuseChoiceCardPayload } from "../../app/api/muse/chat/route";
import type { MuseHistoryResponse, MuseRecapItem } from "../../app/api/muse/history/route";
import { requestSeriesAction, requestTrackingAction } from "../../app/actions";
import { isDemoModeClient } from "../../lib/demo-mode";
import { recordDemoAcquisition } from "../../lib/demo-session";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { useCinemaOverlay } from "../cinema-overlay-context";

const TOOL_HUMAN_LABELS: Record<string, string> = {
  queryLibrary: "已查看你的片库与观看记录",
  searchTmdb: "已核对全网影视资料",
  inspectDrivesAndQueue: "已巡检网盘与后台队列",
  queueAcquireTitle: "已将影片加入后台获取队列",
  upsertSpace: "已为你更新专属空间",
  saveUserMemory: "已记住你的观影偏好",
  presentMediaChoices: "已整理好候选片单",
};

const QUICK_PROMPTS = [
  "今晚只有两个小时，帮我从片库挑一部高分电影",
  "检查一下我所有网盘和后台队列有没有异常",
  "帮我新建一个「周末陪家人看」空间，只看轻松高分电影",
];

export function MuseChatClient() {
  const searchParams = useSearchParams();
  const { openMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const [input, setInput] = useState("");
  const [recaps, setRecaps] = useState<MuseRecapItem[]>([]);
  const [modelLabel, setModelLabel] = useState("加载中…");
  const [historyReady, setHistoryReady] = useState(false);
  const autoAskedRef = useRef(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  const transport = useMemo(() => new DefaultChatTransport({ api: "/api/muse/chat" }), []);

  const { messages, setMessages, sendMessage, status, error } = useChat({
    transport,
    onFinish: () => {
      refreshActivity();
    },
  });

  const isBusy = status === "submitted" || status === "streaming";

  useEffect(() => {
    let alive = true;
    void fetch("/api/muse/history", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: MuseHistoryResponse | null) => {
        if (!alive || !data) return;
        if (data.messages.length > 0) {
          setMessages(data.messages);
        }
        setRecaps(data.recaps);
        setModelLabel(data.modelLabel);
      })
      .catch(() => {
        // ignore transient network error
      })
      .finally(() => {
        if (alive) setHistoryReady(true);
      });
    return () => {
      alive = false;
    };
  }, [setMessages]);

  // Handle `?ask=...` deep handoff from Hero / Detail Sheet / ⌘K / Spaces
  useEffect(() => {
    if (!historyReady || autoAskedRef.current) return;
    const ask = (searchParams.get("ask") ?? "").trim();
    if (!ask) return;
    autoAskedRef.current = true;
    window.history.replaceState(null, "", "/muse");
    void sendMessage({ text: ask });
  }, [historyReady, searchParams, sendMessage]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, isBusy]);

  const submitText = (text: string) => {
    const clean = text.trim();
    if (!clean || isBusy) return;
    setInput("");
    void sendMessage({ text: clean });
  };

  const clearHistory = async () => {
    if (isDemoModeClient()) {
      setMessages([]);
      return;
    }
    const res = await fetch("/api/muse/history", { method: "DELETE" });
    if (res.ok) {
      setMessages([]);
      showToast("已开启一段新的空白对话");
    }
  };

  return (
    <div className="mx-auto max-w-[820px] px-[var(--m2-page-gutter)] pt-6 pb-12">
      {/* Calm Single-Thread Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] pb-5">
        <div className="flex items-center gap-3">
          <h1 className="m-0 text-xl font-semibold text-[var(--m2-ink)]">影伴</h1>
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--m2-ink-3)]">
            <span className="h-[7px] w-[7px] rounded-full bg-[var(--m2-ok)]" aria-hidden="true" />
            单主对话 · 自动记忆偏好
          </span>
        </div>
        {messages.length > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => void clearHistory()}>
            <RotateCcw size={13} aria-hidden="true" />
            清空记录
          </Button>
        ) : null}
      </div>

      {/* Single Continuous Timeline */}
      <div className="mb-8 flex flex-col gap-5">
        {recaps.length > 0 ? (
          <>
            <TimelineDivider label="近期动态" />
            <div className="flex flex-col gap-2">
              {recaps.map((recap) => {
                const thumb = tmdbImageUrl(recap.posterPath, "w342");
                return (
                  <div
                    key={recap.id}
                    className="flex items-center justify-between gap-4 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 py-3 text-xs text-[var(--m2-ink-2)]"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumb}
                          alt={recap.title}
                          className="h-10 w-7 shrink-0 rounded-[4px] bg-[var(--m2-paper-2)] object-cover"
                        />
                      ) : (
                        <div className="flex h-10 w-7 shrink-0 items-center justify-center rounded-[4px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                          <Film size={13} aria-hidden="true" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--m2-ink)]">{recap.title}</div>
                        <div className="truncate text-[var(--m2-ink-3)]">{recap.subtitle}</div>
                      </div>
                    </div>
                    {recap.tmdbId ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openMediaSheet({ tmdbId: recap.tmdbId! })}
                      >
                        查看影片
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        ) : null}

        <TimelineDivider label="今天" />

        {messages.length === 0 ? (
          <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-8">
            <div className="mb-2 inline-flex items-center gap-2 text-xs font-medium text-[var(--m2-accent-text)]">
              <Sparkles size={14} aria-hidden="true" />
              随时像跟朋友聊天一样开口
            </div>
            <p className="m-0 max-w-[60ch] text-[15px] leading-relaxed text-[var(--m2-ink-2)]">
              告诉我今晚想看什么心情的电影、记得模糊剧情的剧集，或者让我替你检查网盘状态、建一个新的专属「空间」。确定片名想直接下也可以随时按{" "}
              <span className="m2-kbd">⌘K</span>。
            </p>
          </div>
        ) : null}

        {messages.map((msg) => (
          <MuseMessageBubble key={msg.id} message={msg} />
        ))}

        {isBusy ? (
          <div className="inline-flex items-center gap-2 text-xs text-[var(--m2-ink-3)]">
            <Loader2 size={14} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
            影伴正在查看片库并思考…
          </div>
        ) : null}

        {error ? (
          <div className="rounded-[14px] border border-[var(--m2-danger)] bg-[var(--m2-danger-soft)] px-4 py-3 text-xs text-[var(--m2-danger)]">
            对话暂时中断：{error.message}
          </div>
        ) : null}

        <div ref={endRef} />
      </div>

      {/* Quick Prompt Chips */}
      <div className="mb-3 flex flex-wrap gap-2" aria-label="快捷提问">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            disabled={isBusy}
            onClick={() => submitText(prompt)}
            className="h-8 cursor-pointer whitespace-nowrap rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3.5 text-xs text-[var(--m2-ink-2)] transition-[background-color,border-color,color] duration-150 hover:border-[var(--m2-rule)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] disabled:opacity-50"
          >
            {prompt}
          </button>
        ))}
      </div>

      {/* HeroUI PromptInput-Inspired Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitText(input);
        }}
        className="rounded-[20px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-4 pt-4 pb-3 transition-[border-color] duration-150 focus-within:border-[var(--m2-rule-strong)]"
      >
        <textarea
          rows={2}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submitText(input);
            }
          }}
          placeholder="像给朋友发消息一样说说想看什么，或让影伴帮你改写空间…"
          className="m2-no-outline min-h-[44px] w-full resize-none border-0 bg-transparent text-[15px] leading-[1.5] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <Link
            href="/spaces"
            className="text-xs font-medium text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
          >
            查看我的空间 →
          </Link>
          <div className="inline-flex items-center gap-2">
            <span className="inline-flex h-[30px] items-center rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 text-xs font-medium text-[var(--m2-ink-2)]">
              {modelLabel}
            </span>
            <button
              type="submit"
              disabled={isBusy || !input.trim()}
              aria-label="发送消息"
              className="inline-flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] transition-colors duration-150 hover:bg-[var(--m2-cta-hover)] active:bg-[var(--m2-cta-active)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

function TimelineDivider({ label }: { label: string }) {
  return (
    <div className="my-1 flex items-center gap-4 text-[11px] font-semibold text-[var(--m2-ink-3)]">
      <span className="h-px flex-1 bg-[var(--m2-rule-subtle)]" aria-hidden="true" />
      <span>{label}</span>
      <span className="h-px flex-1 bg-[var(--m2-rule-subtle)]" aria-hidden="true" />
    </div>
  );
}

function MuseMessageBubble({ message }: { message: UIMessage }) {
  if (message.role === "user") {
    const text = message.parts
      .filter((p): p is Extract<UIMessage["parts"][number], { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return (
      <div className="max-w-[78%] self-end rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-4 py-3 text-[15px] leading-[1.55] text-[var(--m2-ink)] whitespace-pre-wrap">
        {text}
      </div>
    );
  }

  const toolSteps: Array<{ id: string; label: string; done: boolean }> = [];
  const choiceCards: Array<{ id: string; payload: MuseChoiceCardPayload }> = [];
  const textBlocks: string[] = [];

  for (const part of message.parts) {
    if (part.type === "text" && part.text.trim()) {
      textBlocks.push(part.text);
      continue;
    }
    if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
      const p = part as {
        type: string;
        toolCallId?: string;
        toolName?: string;
        state?: string;
        output?: unknown;
        input?: unknown;
      };
      const name = p.toolName ?? p.type.replace(/^tool-/, "");
      const done = p.state === "output-available";
      if (name === "presentMediaChoices") {
        const candidate = (p.output ?? p.input) as Partial<MuseChoiceCardPayload> | undefined;
        if (candidate && Array.isArray(candidate.choices) && candidate.choices.length > 0) {
          choiceCards.push({
            id: p.toolCallId ?? `choice-${choiceCards.length}`,
            payload: {
              question: candidate.question ?? "选一部看看？",
              note: candidate.note ?? "选定后可直接播放或加入获取队列",
              choices: candidate.choices,
            },
          });
        }
      } else {
        toolSteps.push({
          id: p.toolCallId ?? `${name}-${toolSteps.length}`,
          label: TOOL_HUMAN_LABELS[name] ?? "已完成一步检查",
          done,
        });
      }
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {toolSteps.length > 0 ? <AgentStepsDisclosure steps={toolSteps} /> : null}
      {textBlocks.map((block, idx) => (
        <p key={idx} className="m-0 max-w-[65ch] whitespace-pre-wrap text-[15px] leading-[1.65] text-[var(--m2-ink)]">
          {block}
        </p>
      ))}
      {choiceCards.map((card) => (
        <MuseChoiceApprovalCard key={card.id} payload={card.payload} />
      ))}
    </div>
  );
}

function AgentStepsDisclosure({ steps }: { steps: Array<{ id: string; label: string; done: boolean }> }) {
  const [open, setOpen] = useState(false);
  const allDone = steps.every((s) => s.done);

  return (
    <div className="max-w-[440px] rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 py-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 text-xs font-medium text-[var(--m2-ink-2)]"
      >
        <span className="inline-flex items-center gap-2">
          {allDone ? (
            <Check size={14} className="text-[var(--m2-ok)]" aria-hidden="true" />
          ) : (
            <Loader2 size={14} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
          )}
          已完成 {steps.length} 步核对
        </span>
        {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
      </button>
      {open ? (
        <ul className="mt-3 flex list-none flex-col gap-2 border-t border-[var(--m2-rule-subtle)] p-0 pt-3">
          {steps.map((step) => (
            <li key={step.id} className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
              <Check size={13} className="shrink-0 text-[var(--m2-ok)]" aria-hidden="true" />
              <span>{step.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function MuseChoiceApprovalCard({ payload }: { payload: MuseChoiceCardPayload }) {
  const { openMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [busy, setBusy] = useState(false);

  const selected: MuseChoiceCardItem | undefined = payload.choices[selectedIdx] ?? payload.choices[0];

  const handleConfirm = async () => {
    if (!selected) return;
    if (selected.inLibrary) {
      openMediaSheet({ tmdbId: selected.tmdbId, mediaType: selected.mediaType });
      return;
    }
    if (isDemoModeClient()) {
      recordDemoAcquisition({
        tmdbId: selected.tmdbId,
        title: selected.title,
        year: selected.year,
        type: selected.mediaType,
        posterPath: selected.posterPath,
      });
      refreshActivity();
      showToast(`已将《${selected.title}》加入演示获取队列`);
      return;
    }
    setBusy(true);
    try {
      const candidateId =
        selected.candidateId ||
        (selected.mediaType === "tv" ? `tmdb_tv_${selected.tmdbId}` : `tmdb_movie_${selected.tmdbId}`);
      const res =
        selected.mediaType === "tv"
          ? await requestSeriesAction({ candidateId, storageId: undefined })
          : await requestTrackingAction({ candidateId, currentState: "can_request" });
      refreshActivity();
      showToast(res.message);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="max-w-[580px] rounded-[20px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-5"
      role="radiogroup"
      aria-label={payload.question}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="m-0 text-[15px] font-semibold text-[var(--m2-ink)]">{payload.question}</h2>
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{payload.choices.length} 选 1</span>
      </div>

      <div className="mb-5 flex flex-col gap-1">
        {payload.choices.map((item, idx) => {
          const checked = idx === selectedIdx;
          const poster = tmdbImageUrl(item.posterPath, "w342");
          return (
            <button
              key={`${item.mediaType}-${item.tmdbId}`}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => setSelectedIdx(idx)}
              className={`grid w-full cursor-pointer grid-cols-[auto_40px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] border p-3 text-left transition-[background-color,border-color] duration-150 ${
                checked
                  ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)]"
                  : "border-transparent hover:bg-[var(--m2-paper-2)]"
              }`}
            >
              <span
                className={`inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] ${
                  checked ? "border-[var(--m2-accent)]" : "border-[var(--m2-rule-strong)]"
                }`}
                aria-hidden="true"
              >
                <span
                  className={`h-2 w-2 rounded-full bg-[var(--m2-accent)] transition-opacity duration-150 ${
                    checked ? "opacity-100" : "opacity-0"
                  }`}
                />
              </span>

              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={poster}
                  alt={item.title}
                  className="h-[58px] w-[40px] rounded-[6px] bg-[var(--m2-paper-2)] object-cover"
                />
              ) : (
                <div className="flex h-[58px] w-[40px] items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                  <Film size={15} aria-hidden="true" />
                </div>
              )}

              <div className="min-w-0">
                <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
                <div className="mt-0.5 line-clamp-2 text-xs text-[var(--m2-ink-2)]">{item.subtitle}</div>
              </div>

              <span className="m2-tabular hidden whitespace-nowrap text-xs text-[var(--m2-ink-3)] sm:inline">
                {item.meta}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] pt-4">
        <span className="text-xs text-[var(--m2-ink-3)]">
          {selected?.inLibrary ? "已在你的片库里，确认后直接打开" : payload.note}
        </span>
        <div className="flex items-center gap-2">
          {selected ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openMediaSheet({ tmdbId: selected.tmdbId, mediaType: selected.mediaType })}
            >
              看详情
            </Button>
          ) : null}
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleConfirm()}>
            {busy ? "提交中…" : selected?.inLibrary ? "立即播放" : "加入获取队列"}
          </Button>
        </div>
      </div>
    </div>
  );
}
