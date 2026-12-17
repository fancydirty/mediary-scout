"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  createIdGenerator,
  lastAssistantMessageIsCompleteWithApprovalResponses,
} from "ai";
import { ArrowUp, ArrowUpRight, RefreshCw, Square, X } from "lucide-react";
import { CueFace } from "../mediary-brand";
import { useRouter } from "../../lib/use-router";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import type { AskUserChoiceOption, AskUserChoiceOutput } from "../../lib/cue/cue-tools";
import type { CueUIMessage } from "../../lib/cue/shared";
import { useCinemaOverlay } from "../cinema-overlay-context";
import type { ApprovalDecisionOverrides } from "../cue/cue-approval-deck";
import { CueMessageBubble } from "../cue/cue-chat-client";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

export interface SideChatTopic {
  sessionKey: string;
  title: string;
  subtitle?: string | undefined;
  mediaContext: {
    tmdbId: number;
    mediaType: "movie" | "tv" | "anime";
    title: string;
    year?: number | null | undefined;
    seasonNumber?: number | undefined;
    episodeNumber?: number | undefined;
  };
  posterPath?: string | null | undefined;
  seedContext?: string | undefined;
  starterPrompts: string[];
}

const generateSideUserMessageId = createIdGenerator({
  prefix: "muse_u",
  separator: "_",
  size: 16,
});

function formatSideError(err: Error): string {
  const raw = (err?.message ?? "").trim();
  if (!raw) return "侧聊响应暂时中断，请重试。";
  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // fall through
    }
  }
  if (/^<!doctype|<html/i.test(raw) || raw.length > 200) {
    return "连接暂时波动，请点击重试。";
  }
  return raw;
}

export function FeedSideChat({
  topic,
  storageId,
  isDemo,
  canConfigureSources = false,
  onClose,
}: {
  topic: SideChatTopic | null;
  storageId?: string | undefined;
  isDemo: boolean;
  canConfigureSources?: boolean;
  onClose: () => void;
}) {
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1024 : true,
  );

  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 1024);
    onResize();
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!topic) return null;

  if (isDesktop) {
    return (
      <aside
        aria-label="影伴临时侧聊"
        className="sticky top-[calc(var(--m2-nav-height)+20px)] hidden h-[calc(100dvh-var(--m2-nav-height)-40px)] w-[390px] shrink-0 overflow-hidden rounded-[22px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] shadow-[var(--m2-shadow-subtle)] lg:flex lg:flex-col xl:w-[420px]"
      >
        <FeedSideChatSession
          key={topic.sessionKey}
          topic={topic}
          storageId={storageId}
          isDemo={isDemo}
          canConfigureSources={canConfigureSources}
          onClose={onClose}
        />
      </aside>
    );
  }

  return (
    <Dialog open={Boolean(topic)} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="flex h-[84dvh] w-[min(520px,calc(100vw-16px))] flex-col p-0 max-md:w-full">
        <DialogTitle className="sr-only">影伴临时侧聊 · {topic.title}</DialogTitle>
        <FeedSideChatSession
          key={topic.sessionKey}
          topic={topic}
          storageId={storageId}
          isDemo={isDemo}
          canConfigureSources={canConfigureSources}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}

export function FeedSideChatSession({
  topic,
  storageId,
  isDemo,
  canConfigureSources = false,
  onClose,
  onAction,
}: {
  onAction?: () => void;
  topic: SideChatTopic;
  storageId?: string | undefined;
  isDemo: boolean;
  canConfigureSources?: boolean;
  onClose: () => void;
}) {
  const { refreshActivity, showToast } = useCinemaOverlay();
  const router = useRouter();
  const [input, setInput] = useState("");
  const [undoneMemoryKeys, setUndoneMemoryKeys] = useState<Record<string, boolean>>({});
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingApprovalOverridesRef = useRef<Map<string, ApprovalDecisionOverrides>>(new Map());
  const pendingClientToolOutputIdsRef = useRef<Set<string>>(new Set());

  const topicRef = useRef(topic);
  topicRef.current = topic;
  const { seasonNumber, episodeNumber, year } = topic.mediaContext;
  const poster = tmdbImageUrl(topic.posterPath);
  const detail = [
    year, seasonNumber && `第 ${seasonNumber} 季`, episodeNumber && `第 ${episodeNumber} 集`,
    episodeNumber && topic.subtitle,
  ].filter(Boolean).join(" · ");
  const storageIdRef = useRef(storageId);
  storageIdRef.current = storageId;

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/cue/chat",
        prepareSendMessagesRequest: ({ messages: outgoing, trigger }) => {
          const base = {
            sideThread: true as const,
            seedContext: topicRef.current.seedContext?.slice(0, 1500),
            mediaContext: topicRef.current.mediaContext,
            ...(storageIdRef.current ? { storageId: storageIdRef.current } : {}),
          };

          if (trigger === "regenerate-message") {
            const lastAssistant = [...outgoing].reverse().find((m) => m.role === "assistant");
            return {
              body: {
                ...base,
                mode: "regenerate",
                messages: outgoing,
                ...(lastAssistant?.id ? { messageId: lastAssistant.id } : {}),
              },
            };
          }

          const last = outgoing[outgoing.length - 1];
          if (last?.role === "assistant") {
            const approvals: Array<{
              id: string;
              approved: boolean;
              reason?: string;
              overrides?: ApprovalDecisionOverrides;
            }> = [];
            const toolOutputs: Array<{
              toolCallId: string;
              toolName: "askUserChoice";
              output: AskUserChoiceOutput;
            }> = [];

            for (const part of last.parts) {
              const p = part as {
                type?: string;
                toolCallId?: string;
                toolName?: string;
                state?: string;
                output?: AskUserChoiceOutput;
                approval?: { id?: string; approved?: boolean; reason?: string };
              };
              const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
              if (
                typeof p.type === "string" &&
                p.type.startsWith("tool-") &&
                p.state === "approval-responded" &&
                p.approval?.id &&
                typeof p.approval.approved === "boolean"
              ) {
                const overrides = pendingApprovalOverridesRef.current.get(p.approval.id);
                approvals.push({
                  id: p.approval.id,
                  approved: p.approval.approved,
                  ...(p.approval.reason ? { reason: p.approval.reason } : {}),
                  ...(overrides ? { overrides } : {}),
                });
              } else if (
                name === "askUserChoice" &&
                p.state === "output-available" &&
                typeof p.toolCallId === "string" &&
                pendingClientToolOutputIdsRef.current.has(p.toolCallId) &&
                p.output &&
                typeof p.output === "object"
              ) {
                toolOutputs.push({
                  toolCallId: p.toolCallId,
                  toolName: "askUserChoice",
                  output: p.output,
                });
              }
            }

            if (approvals.length > 0 || toolOutputs.length > 0) {
              return {
                body: {
                  ...base,
                  mode: approvals.length > 0 ? "approval" : "tool_output",
                  messageId: last.id,
                  messages: outgoing,
                  ...(approvals.length > 0 ? { approvals } : {}),
                  ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
                },
              };
            }
          }

          return {
            body: {
              ...base,
              mode: "message",
              messages: outgoing,
            },
          };
        },
      }),
    [],
  );

  const {
    messages,
    setMessages,
    sendMessage,
    addToolApprovalResponse,
    addToolOutput,
    stop,
    regenerate,
    clearError,
    status,
    error,
  } = useChat<CueUIMessage>({
    id: `cue-side:${topic.sessionKey}`,
    generateId: generateSideUserMessageId,
    messages: [],
    transport,
    experimental_throttle: 48,
    sendAutomaticallyWhen: ({ messages: currentMessages }) => {
      const last = currentMessages[currentMessages.length - 1];
      if (!last || last.role !== "assistant") return false;
      const lastStepStartIndex = last.parts.reduce(
        (lastIdx, part, idx) => (part.type === "step-start" ? idx : lastIdx),
        -1,
      );
      const stepParts = last.parts.slice(lastStepStartIndex + 1);
      const askParts = stepParts.filter((part) => {
        const p = part as { type?: string; toolName?: string };
        return p.type === "tool-askUserChoice" || (p.type === "dynamic-tool" && p.toolName === "askUserChoice");
      });
      const hasPendingAsk = askParts.some((part) => {
        const p = part as { state?: string };
        return p.state !== "output-available" && p.state !== "output-error";
      });
      const hasPendingApproval = stepParts.some((part) => {
        const p = part as { type?: string; state?: string };
        return (
          typeof p.type === "string" &&
          (p.type.startsWith("tool-") || p.type === "dynamic-tool") &&
          p.state === "approval-requested"
        );
      });
      if (hasPendingAsk || hasPendingApproval) return false;

      if (lastAssistantMessageIsCompleteWithApprovalResponses({ messages: currentMessages })) {
        return true;
      }
      if (pendingClientToolOutputIdsRef.current.size === 0 || askParts.length === 0) return false;
      return askParts.some((part) => {
        const p = part as { toolCallId?: string; state?: string };
        return (
          p.state === "output-available" &&
          typeof p.toolCallId === "string" &&
          pendingClientToolOutputIdsRef.current.has(p.toolCallId)
        );
      });
    },
    onFinish: ({ message }) => {
      if (window.location.pathname === "/feed" && message.parts.some(part =>
        part.type === "tool-rememberPreference" && "output" in part && (part.output as { ok?: boolean } | null)?.ok)) {
        router.refresh();
      }
      if (message.parts.some(part => "output" in part &&
        (part.type === "tool-acquireMovie" || part.type === "tool-acquireSeries" || part.type === "tool-replaceSource") &&
        (part.output as { ok?: boolean } | null)?.ok)) onAction?.();
      pendingApprovalOverridesRef.current.clear();
      pendingClientToolOutputIdsRef.current.clear();
      refreshActivity();
    },
  });

  const isBusy = status === "submitted" || status === "streaming";

  useEffect(() => {
    if (window.matchMedia("(pointer: fine)").matches) textareaRef.current?.focus({ preventScroll: true });
  }, []);

  const following = useRef(true);
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (following.current) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(34, el.scrollHeight))}px`;
  }, [input]);

  const submitPrompt = useCallback(
    (raw: string) => {
      const clean = raw.trim();
      if (!clean || isBusy) return;
      clearError();
      following.current = true;
      setInput("");
      void sendMessage({ text: clean });
    },
    [clearError, isBusy, sendMessage],
  );

  const handleUndoMemory = useCallback(
    async (key: string) => {
      if (isDemo) {
        setUndoneMemoryKeys((prev) => ({ ...prev, [key]: true }));
        showToast("演示模式已撤销该条记忆");
        return;
      }
      try {
        const res = await fetch(`/api/cue/memories?key=${encodeURIComponent(key)}`, { method: "DELETE" });
        if (res.ok) {
          setUndoneMemoryKeys((prev) => ({ ...prev, [key]: true }));
          showToast("已撤销该条记忆");
        }
      } catch {
        showToast("撤销失败");
      }
    },
    [isDemo, showToast],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-3 px-5 py-4">
        {poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={poster} alt="" className="h-[57px] w-[38px] shrink-0 rounded-md object-cover" />
        ) : <CueFace size={35} />}
        <div className="min-w-0 flex-1">
          <h3 className="m-0 truncate text-base font-semibold text-[var(--m2-ink)]">{topic.title}</h3>
          {detail ? <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-2)]">{detail}</div> : null}
        </div>
        <Button variant="ghost" size="icon" aria-label="关闭侧聊" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </Button>
      </div>
      <div
        ref={scrollContainerRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
        }}
        className="m2-theater-scroll flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain px-5 py-3"
      >
        {messages.length === 0 ? (
          <div className="m-auto flex w-full max-w-[310px] flex-col items-center gap-3 py-4">
            <CueFace size={62} expression="idle" />
            <h4 className="m-0 text-[21px] font-semibold tracking-tight">想聊点什么？</h4>
            {topic.subtitle && !episodeNumber ? (
              <p className="m-0 line-clamp-3 text-center text-sm leading-relaxed text-[var(--m2-ink-2)]">{topic.subtitle}</p>
            ) : null}
            <div className="mt-2 flex w-full flex-col divide-y divide-[var(--m2-rule-subtle)]">
              {topic.starterPrompts.map((prompt) => (
                <button key={prompt} type="button" disabled={isBusy} onClick={() => submitPrompt(prompt)}
                  className="group flex min-h-12 cursor-pointer items-center justify-between gap-2 border-x-0 border-t-0 bg-transparent px-1 py-3 text-left text-[14px] text-[var(--m2-ink-2)] transition-colors hover:text-[var(--m2-ink)]">
                  {prompt}
                  <ArrowUpRight size={16} aria-hidden="true" className="shrink-0 opacity-60 transition-transform motion-safe:group-hover:-translate-y-0.5 motion-safe:group-hover:translate-x-0.5" />
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="flex flex-col gap-5">
          {messages.map((msg, idx) => {
            const isHistoricalAssistant =
              msg.role === "assistant" && messages.slice(idx + 1).some((later) => later.role === "user");
            const isLatestAssistant = idx === messages.length - 1 && msg.role === "assistant";
            return (
              <CueMessageBubble
                key={msg.id}
                message={msg}
                storageId={storageId}
                drives={[]}
                canConfigureSources={canConfigureSources}
                undoneMemoryKeys={undoneMemoryKeys}
                isHistoricalAssistant={isHistoricalAssistant}
                isStreamingThis={isBusy && isLatestAssistant}
                isLatestAssistant={isLatestAssistant && !isBusy}
                busy={isBusy}
                isDemo={isDemo}
                onApprove={(item, overrides) => {
                  if (overrides) {
                    pendingApprovalOverridesRef.current.set(item.approvalId, overrides);
                  }
                  void addToolApprovalResponse({
                    id: item.approvalId,
                    approved: true,
                  });
                }}
                onReject={(item, reason) => {
                  void addToolApprovalResponse({
                    id: item.approvalId,
                    approved: false,
                    reason: reason ?? "用户选择暂不执行该操作",
                  });
                }}
                onRetryInterrupted={() => {
                  clearError();
                  void sendMessage();
                }}
                onSelectUserChoice={(toolCallId, option: AskUserChoiceOption) => {
                  if (isBusy) return;
                  clearError();
                  pendingClientToolOutputIdsRef.current.add(toolCallId);
                  void addToolOutput({
                    tool: "askUserChoice",
                    toolCallId,
                    output: {
                      selectedId: option.id,
                      selectedLabel: option.label,
                      ...(option.tmdbId !== undefined ? { tmdbId: option.tmdbId } : {}),
                      ...(option.mediaType !== undefined ? { mediaType: option.mediaType } : {}),
                    },
                  });
                }}
                onRetryUserChoice={(toolCallId) => {
                  if (isBusy) return;
                  clearError();
                  pendingClientToolOutputIdsRef.current.add(toolCallId);
                  void sendMessage();
                }}
                onUndoMemory={handleUndoMemory}
                onRegenerate={() => {
                  clearError();
                  void regenerate();
                }}
                onDelete={() => {
                  setMessages((prev) => prev.filter((m) => m.id !== msg.id));
                }}
                onToast={showToast}
              />
            );
          })}

          {isBusy ? (
            <div className="inline-flex items-center gap-2 px-1 text-xs text-[var(--m2-ink-3)]">
              {messages.at(-1)?.role !== "assistant" && <CueFace size={27} expression="thinking" />}
              影伴正在核对…
            </div>
          ) : null}

          {error ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-[var(--m2-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--m2-danger)]">
              <CueFace size={25} expression="puzzled" />
              <span>{formatSideError(error)}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  clearError();
                  void regenerate();
                }}
              >
                <RefreshCw size={11} aria-hidden="true" />
                重试
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitPrompt(input);
        }}
        className="shrink-0 px-4 pt-3 pb-[max(0.85rem,env(safe-area-inset-bottom))]"
      >
        <div className="m2-cue-input flex items-end gap-2 rounded-[25px] px-2.5 py-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitPrompt(input);
              }
            }}
            placeholder="和 Cue 聊聊…"
            aria-label="在临时侧聊向影伴提问"
            className="m2-no-outline max-h-[120px] min-h-[34px] min-w-0 flex-1 resize-none border-0 bg-transparent py-1.5 pl-1.5 text-base md:text-[15px] leading-[20px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
          />
          {isBusy ? (
            <button
              type="button"
              onClick={() => void stop()}
              aria-label="停止生成"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              aria-label="发送侧聊消息"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] transition-colors hover:bg-[var(--m2-cta-hover)] disabled:cursor-not-allowed disabled:bg-[var(--m2-paper-3)] disabled:text-[var(--m2-ink-3)]"
            >
              <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="mt-2 text-center text-[11px] text-[var(--m2-ink-3)]">仅在这里聊，不加入日常对话</div>
      </form>
    </div>
  );
}
