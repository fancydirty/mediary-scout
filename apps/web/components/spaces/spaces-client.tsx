"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  createIdGenerator,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  type UIMessage,
} from "ai";
import * as Popover from "@radix-ui/react-popover";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { Streamdown } from "streamdown";
import {
  ArrowUp,
  ArrowUpRight,
  Calendar,
  Check,
  ChevronDown,
  Clapperboard,
  Film,
  Grid2x2,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { SpaceDocumentV2 } from "../../lib/spaces/catalog";
import { filterAndSortSpaceEntries } from "../../lib/spaces/recipe";
import type { SpacesPageData, SpaceTabDocumentView } from "../../lib/spaces/server-data";
import {
  MUSE_APPROVAL_TOOL_NAMES,
  type MuseChoiceCardPayload,
  type MuseSpaceProposalPayload,
} from "../../lib/muse/shared";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useIsDesktop } from "../../lib/use-is-desktop";
import { ACTIVITY_REFRESH_EVENT, useCinemaOverlay } from "../cinema-overlay-context";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "../ui/drawer";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { JsonRenderSpace } from "./json-render-space";

const BUILTIN_SLUGS = new Set(["tonight", "schedule", "health"]);

const TUNE_PLACEHOLDERS: Record<string, string> = {
  tonight: "例如：只看 2015 年后的未看科幻或悬疑电影，改成 6 列海报墙，排除恐怖片",
  schedule: "例如：同时展示片源巡检异常栏，优先高亮缺集待补剧集",
  health: "例如：只看待处理的异常事项与掉线网盘，并加上缺集待补栏",
};

const QUICK_TUNE_CHIPS: Record<string, string[]> = {
  tonight: ["只看未看电影", "改成海报墙", "只看近 5 年高分片", "把追更栏加进来"],
  schedule: ["加上片源巡检异常栏", "双栏并排展示"],
  health: ["加上缺集待补栏", "精简异常视图"],
};

const generateSplitUserMsgId = createIdGenerator({ prefix: "muse_sp", separator: "_", size: 12 });

function spaceIconFor(slug: string) {
  if (slug === "tonight") return Clapperboard;
  if (slug === "schedule") return Calendar;
  if (slug === "health") return ShieldCheck;
  return LayoutGrid;
}

export function SpacesClient({
  data,
  storageId,
}: {
  data: SpacesPageData;
  storageId?: string | undefined;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { showToast, refreshActivity } = useCinemaOverlay();

  const initialTab = searchParams.get("space")?.trim() || "tonight";
  const [activeSlug, setActiveSlug] = useState<string>(initialTab);
  const [viewMode, setViewMode] = useState<"space" | "gallery">("space");
  const [mobileSwitcherOpen, setMobileSwitcherOpen] = useState(false);
  const [briefModalOpen, setBriefModalOpen] = useState(false);
  const [splitMuseOpen, setSplitMuseOpen] = useState(false);
  const [splitSeedPrompt, setSplitSeedPrompt] = useState<{ spaceSlug: string; text: string } | null>(null);
  const [playedKeys, setPlayedKeys] = useState<string[]>(data.playedKeys);
  const isDesktop = useIsDesktop(1024);

  const urlSpaceParam = searchParams.get("space")?.trim() || "tonight";
  useEffect(() => {
    setActiveSlug(urlSpaceParam);
  }, [urlSpaceParam]);

  useEffect(() => {
    const onPopState = () => {
      const sp = new URLSearchParams(window.location.search);
      setActiveSlug(sp.get("space")?.trim() || "tonight");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const [builtinSpaces, setBuiltinSpaces] = useState<Record<string, SpaceTabDocumentView>>({
    tonight: data.tonightSpace,
    schedule: data.scheduleSpace,
    health: data.healthSpace,
  });
  const [customSpaces, setCustomSpaces] = useState<SpaceTabDocumentView[]>(data.customSpaces);

  const [tuneInput, setTuneInput] = useState("");
  const [tuning, setTuning] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<{ slug: string; title: string } | null>(null);
  const [deletingCustom, setDeletingCustom] = useState(false);
  const lastFingerprintRef = useRef<string>(data.stateFingerprint);
  const syncInFlightRef = useRef(false);
  const lastSyncAtRef = useRef(0);

  useEffect(() => {
    setPlayedKeys(data.playedKeys);
    setBuiltinSpaces({
      tonight: data.tonightSpace,
      schedule: data.scheduleSpace,
      health: data.healthSpace,
    });
    setCustomSpaces(data.customSpaces);
    lastFingerprintRef.current = data.stateFingerprint;
  }, [data]);

  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const onActivityRefresh = () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        router.refresh();
      }, 600);
    };
    window.addEventListener(ACTIVITY_REFRESH_EVENT, onActivityRefresh);
    return () => {
      window.removeEventListener(ACTIVITY_REFRESH_EVENT, onActivityRefresh);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [router]);

  // Lightweight live sync: check server state fingerprint on tab return (`visibilitychange` / `focus`)
  // and every 20s while focused; refresh ONLY when Emby progress / drive health / notices / spaces changed!
  useEffect(() => {
    if (data.isDemo) return;
    let disposed = false;

    const checkLiveSync = async (force = false) => {
      if (disposed || syncInFlightRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const now = Date.now();
      if (!force && now - lastSyncAtRef.current < 3_000) return;
      syncInFlightRef.current = true;
      lastSyncAtRef.current = now;
      try {
        const qs = storageId ? `?w=${encodeURIComponent(storageId)}` : "";
        const res = await fetch(`/api/muse/spaces${qs}`, { cache: "no-store" });
        if (!res.ok || disposed) return;
        const json = (await res.json().catch(() => null)) as {
          stateFingerprint?: string;
        } | null;
        const nextFp = json?.stateFingerprint;
        if (nextFp && nextFp !== lastFingerprintRef.current) {
          lastFingerprintRef.current = nextFp;
          router.refresh();
          refreshActivity();
        }
      } catch {
        // Ignore transient offline errors during background sync
      } finally {
        syncInFlightRef.current = false;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void checkLiveSync(true);
      }
    };
    const onFocus = () => {
      void checkLiveSync(false);
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus()) {
        void checkLiveSync(false);
      }
    }, 20_000);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      clearInterval(interval);
    };
  }, [data.isDemo, refreshActivity, router, storageId]);

  const allTabs: SpaceTabDocumentView[] = useMemo(
    () => [
      builtinSpaces.tonight!,
      builtinSpaces.schedule!,
      builtinSpaces.health!,
      ...customSpaces,
    ],
    [builtinSpaces, customSpaces],
  );

  const playedSet = useMemo(() => new Set(playedKeys), [playedKeys]);
  const inProgressSet = useMemo(() => new Set(data.inProgressKeys), [data.inProgressKeys]);

  const tuneAbortRef = useRef<AbortController | null>(null);
  const resetAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      tuneAbortRef.current?.abort();
      resetAbortRef.current?.abort();
    };
  }, []);

  const selectTab = useCallback(
    (slug: string) => {
      if (tuneAbortRef.current) {
        tuneAbortRef.current.abort();
        tuneAbortRef.current = null;
        setTuning(false);
      }
      if (resetAbortRef.current) {
        resetAbortRef.current.abort();
        resetAbortRef.current = null;
        setResetting(false);
      }
      setActiveSlug(slug);
      setViewMode("space");
      setMobileSwitcherOpen(false);
      setSplitSeedPrompt(null);
      setTuneInput("");
      const qs = new URLSearchParams();
      if (slug !== "tonight") qs.set("space", slug);
      if (storageId) qs.set("w", storageId);
      const queryStr = qs.toString();
      const nextUrl = queryStr ? `/spaces?${queryStr}` : "/spaces";
      window.history.pushState(null, "", nextUrl);
    },
    [storageId],
  );

  const activeSpace = useMemo(
    () => allTabs.find((t) => t.slug === activeSlug) ?? builtinSpaces.tonight!,
    [activeSlug, allTabs, builtinSpaces.tonight],
  );
  const isCustomActive = !BUILTIN_SLUGS.has(activeSpace.slug);

  const handleOpenSplitMuse = useCallback(
    (prompt?: string) => {
      if (prompt) {
        setSplitSeedPrompt({ spaceSlug: activeSpace.slug, text: prompt });
      }
      setSplitMuseOpen(true);
    },
    [activeSpace.slug],
  );

  const handleTune = async (rawInstruction?: string) => {
    const instruction = (rawInstruction ?? tuneInput).trim();
    if (!instruction || tuning) return;
    tuneAbortRef.current?.abort();
    const ctrl = new AbortController();
    tuneAbortRef.current = ctrl;
    const targetSpace = activeSpace;
    setTuning(true);
    try {
      const res = await fetch("/api/muse/spaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          slug: targetSpace.slug,
          title: targetSpace.title,
          instruction,
          ...(storageId ? { storageId } : {}),
        }),
      });
      if (ctrl.signal.aborted) return;
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        unchanged?: boolean;
        doc?: SpaceDocumentV2;
        source?: string;
        message?: string;
        error?: string;
      };
      if (ctrl.signal.aborted) return;
      if (!res.ok || !json.doc) {
        showToast(json.error ?? "改写空间失败，请稍后重试");
        return;
      }

      if (json.source === "unchanged" || json.unchanged) {
        showToast(json.message ?? "未能识别有效调整条件，已保留当前空间");
        return;
      }

      const updatedView: SpaceTabDocumentView = {
        ...targetSpace,
        doc: json.doc,
        updatedAt: new Date().toISOString(),
        customized: true,
      };
      if (BUILTIN_SLUGS.has(targetSpace.slug)) {
        setBuiltinSpaces((prev) => ({ ...prev, [targetSpace.slug]: updatedView }));
      } else {
        setCustomSpaces((prev) =>
          prev.map((s) => (s.slug === targetSpace.slug ? updatedView : s)),
        );
      }
      setTuneInput("");
      setBriefModalOpen(false);
      showToast(
        json.source === "llm"
          ? `已由影伴重新编排「${targetSpace.title}」`
          : json.source === "partial"
            ? `已由影伴更新筛选条件「${targetSpace.title}」`
            : `已按规则更新「${targetSpace.title}」`,
      );
    } catch {
      if (!ctrl.signal.aborted) {
        showToast("改写空间失败，请检查网络连接");
      }
    } finally {
      if (tuneAbortRef.current === ctrl) {
        tuneAbortRef.current = null;
        setTuning(false);
      }
    }
  };

  const handleReset = async () => {
    if (resetting) return;
    resetAbortRef.current?.abort();
    const ctrl = new AbortController();
    resetAbortRef.current = ctrl;
    const targetSpace = activeSpace;
    setResetting(true);
    try {
      const res = await fetch("/api/muse/spaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          slug: targetSpace.slug,
          title: targetSpace.title,
          reset: true,
          ...(storageId ? { storageId } : {}),
        }),
      });
      if (ctrl.signal.aborted) return;
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        doc?: SpaceDocumentV2;
        error?: string;
      };
      if (ctrl.signal.aborted) return;
      if (!res.ok || !json.doc) {
        showToast(json.error ?? "恢复默认失败");
        return;
      }
      const resetView: SpaceTabDocumentView = {
        ...targetSpace,
        doc: json.doc,
        updatedAt: new Date().toISOString(),
        customized: false,
      };
      if (BUILTIN_SLUGS.has(targetSpace.slug)) {
        setBuiltinSpaces((prev) => ({ ...prev, [targetSpace.slug]: resetView }));
      } else {
        setCustomSpaces((prev) =>
          prev.map((s) => (s.slug === targetSpace.slug ? resetView : s)),
        );
      }
      setBriefModalOpen(false);
      showToast(`「${targetSpace.title}」已恢复默认编排`);
    } catch {
      if (!ctrl.signal.aborted) {
        showToast("恢复默认失败，请检查网络连接");
      }
    } finally {
      if (resetAbortRef.current === ctrl) {
        resetAbortRef.current = null;
        setResetting(false);
      }
    }
  };

  const handleSpaceCreated = useCallback(
    (created: { slug: string; title: string; doc?: SpaceDocumentV2 }) => {
      const slug = created.slug.trim();
      if (!slug) return;
      if (created.doc) {
        const nextView: SpaceTabDocumentView = {
          slug,
          title: created.title,
          doc: created.doc,
          updatedAt: new Date().toISOString(),
          customized: true,
        };
        if (BUILTIN_SLUGS.has(slug)) {
          setBuiltinSpaces((prev) => ({ ...prev, [slug]: nextView }));
        } else {
          setCustomSpaces((prev) => [
            ...prev.filter((s) => s.slug !== slug),
            nextView,
          ]);
        }
      }
      selectTab(slug);
      router.refresh();
    },
    [router, selectTab],
  );

  const handleDeleteCustom = async (slug: string, title: string) => {
    if (deletingCustom) return;
    if (data.isDemo) {
      setDeleteConfirmTarget(null);
      showToast("演示站只读");
      return;
    }
    setDeletingCustom(true);
    try {
      const res = await fetch(`/api/muse/spaces?slug=${encodeURIComponent(slug)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        showToast("删除空间失败");
        return;
      }
      setDeleteConfirmTarget(null);
      setCustomSpaces((prev) => prev.filter((s) => s.slug !== slug));
      selectTab("tonight");
      showToast(`已删除空间「${title}」`);
    } catch {
      showToast("删除空间失败，请检查网络");
    } finally {
      setDeletingCustom(false);
    }
  };

  const newSpaceHref = (() => {
    const qs = new URLSearchParams({ ask: "帮我新建一个专属电影空间，比如周末陪家人看的高分轻松片" });
    if (storageId) qs.set("w", storageId);
    return `/muse?${qs.toString()}`;
  })();

  const placeholder =
    TUNE_PLACEHOLDERS[activeSpace.slug] ??
    `例如：只看 2015 年后的未看高分片，改成海报墙，排除血腥恐怖片`;
  const quickChips = QUICK_TUNE_CHIPS[activeSpace.slug] ?? ["只看未看电影", "改成海报墙", "只看近 5 年高分片"];

  const ActiveIcon = spaceIconFor(activeSpace.slug);

  const tabsValue = viewMode === "gallery" ? "__gallery__" : activeSpace.slug;

  return (
    <MotionConfig reducedMotion="user">
    <Tabs
      value={tabsValue}
      onValueChange={(next) => {
        if (next === "__gallery__") {
          setViewMode("gallery");
        } else if (next) {
          selectTab(next);
        }
      }}
      className="m2-container flex flex-col gap-4 pt-4 pb-16"
    >
      {/* Calm Space Header Bar: Mobile `空间 ⌄` Dropdown / Desktop Tabs + Quiet Right Actions */}
      <div className="flex items-center justify-between gap-2.5 border-b border-[var(--m2-rule-subtle)] pb-3">
        {/* Mobile Space Dropdown Switcher (single-row, zero wrapping) */}
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:hidden">
          <Popover.Root open={mobileSwitcherOpen} onOpenChange={setMobileSwitcherOpen}>
            <Popover.Trigger asChild>
              <button
                type="button"
                aria-label="切换空间"
                className="inline-flex h-9 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-[var(--m2-paper-2)] px-3.5 text-sm font-semibold text-[var(--m2-ink)]"
              >
                {viewMode === "gallery" ? (
                  <Grid2x2 size={14} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                ) : (
                  <ActiveIcon size={14} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                )}
                <span className="truncate">{viewMode === "gallery" ? "全部空间" : activeSpace.title}</span>
                <ChevronDown size={14} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                side="bottom"
                align="start"
                sideOffset={8}
                collisionPadding={12}
                className="z-[520] w-[min(270px,calc(100vw-24px))] rounded-[18px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
              >
                <button
                  type="button"
                  onClick={() => {
                    setViewMode("gallery");
                    setMobileSwitcherOpen(false);
                  }}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[12px] px-3 py-2.5 text-left text-xs font-medium ${
                    viewMode === "gallery"
                      ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                      : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <Grid2x2 size={14} />
                    全部空间总览 ({allTabs.length})
                  </span>
                  {viewMode === "gallery" ? <Check size={13} className="text-[var(--m2-accent-text)]" /> : null}
                </button>
                <div className="my-1 h-px bg-[var(--m2-rule-subtle)]" />
                {allTabs.map((tab) => {
                  const Icon = spaceIconFor(tab.slug);
                  const selected = viewMode === "space" && tab.slug === activeSpace.slug;
                  return (
                    <button
                      key={tab.slug}
                      type="button"
                      onClick={() => selectTab(tab.slug)}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[12px] px-3 py-2.5 text-left text-xs font-medium ${
                        selected
                          ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                          : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)]"
                      }`}
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <Icon size={14} className="shrink-0 text-[var(--m2-ink-3)]" />
                        <span className="truncate">{tab.title}</span>
                        {tab.slug === "health" && data.hasSpaceAttention ? (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-warn)]" />
                        ) : null}
                      </span>
                      {selected ? <Check size={13} className="shrink-0 text-[var(--m2-accent-text)]" /> : null}
                    </button>
                  );
                })}
                <div className="my-1 h-px bg-[var(--m2-rule-subtle)]" />
                <Link
                  href={newSpaceHref}
                  onClick={() => setMobileSwitcherOpen(false)}
                  className="flex w-full items-center gap-2 rounded-[12px] px-3 py-2.5 text-xs font-medium text-[var(--m2-accent-text)] hover:bg-[var(--m2-paper-1)]"
                >
                  <Plus size={14} />
                  让影伴新建专属空间
                </Link>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>

        {/* Desktop Tab Strip + Gallery Tab (Unified Radix Tabs with connected TabsContent panels) */}
        <div className="hidden min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex">
          <TabsList
            aria-label="空间切换"
            className="gap-1 border-0 bg-transparent p-0"
          >
            <TabsTrigger
              value="__gallery__"
              title="全部空间画廊"
              className="h-9 shrink-0 px-3 text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-1)] hover:text-[var(--m2-ink)] data-[state=active]:bg-[var(--m2-paper-3)] data-[state=active]:text-[var(--m2-ink)] data-[state=active]:shadow-none"
            >
              <Grid2x2 size={14} aria-hidden="true" />
              <span>总览</span>
            </TabsTrigger>

            {allTabs.map((tab) => {
              const showAttentionDot = tab.slug === "health" && data.hasSpaceAttention;
              return (
                <TabsTrigger
                  key={tab.slug}
                  value={tab.slug}
                  className="h-9 shrink-0 px-3.5 text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)] hover:text-[var(--m2-ink)] data-[state=active]:bg-[var(--m2-paper-3)] data-[state=active]:text-[var(--m2-ink)] data-[state=active]:shadow-none"
                >
                  <span>{tab.title}</span>
                  {showAttentionDot ? (
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--m2-warn)]" aria-label="有待处理事项" />
                  ) : null}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        {/* Right Action Cluster: Quiet Rewrite + Optional Reset + Split Muse + New Space */}
        <div className="flex shrink-0 items-center gap-1.5">
          {viewMode === "space" ? (
            <>
              <button
                type="button"
                onClick={() => setBriefModalOpen(true)}
                aria-label="改写空间选片规则"
                title="一句话改写当前空间的选片规则或版式"
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--m2-paper-1)] px-3 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
              >
                <Sparkles size={13} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                <span className="hidden md:inline">改写规则</span>
              </button>

              {!isCustomActive && activeSpace.customized ? (
                <button
                  type="button"
                  disabled={resetting || tuning}
                  onClick={() => void handleReset()}
                  aria-label="恢复默认预设"
                  title="恢复该内置空间的出厂默认预设"
                  className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full bg-[var(--m2-paper-1)] px-2.5 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                >
                  {resetting ? (
                    <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw size={12} aria-hidden="true" />
                  )}
                  <span className="hidden lg:inline">恢复默认</span>
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => setSplitMuseOpen((v) => !v)}
                aria-pressed={splitMuseOpen}
                aria-label="并排问影伴"
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                  splitMuseOpen
                    ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                    : "bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                }`}
              >
                <MessageSquare size={13} aria-hidden="true" />
                <span>问影伴</span>
              </button>
            </>
          ) : null}

          {viewMode === "space" && isCustomActive ? (
            <button
              type="button"
              aria-label="删除自定义空间"
              title="删除自定义空间"
              onClick={() =>
                setDeleteConfirmTarget({ slug: activeSpace.slug, title: activeSpace.title })
              }
              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-1)] text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-danger)]"
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
          ) : null}

          <Link
            href={newSpaceHref}
            className="hidden h-8 items-center gap-1 rounded-full bg-[var(--m2-cta-bg)] px-3 text-xs font-semibold text-[var(--m2-cta-ink)] transition-colors hover:bg-[var(--m2-cta-hover)] sm:inline-flex"
          >
            <Plus size={13} aria-hidden="true" />
            新建
          </Link>
        </div>
      </div>

      {/* Mode 1: Visual Space Gallery Grid */}
      <TabsContent value="__gallery__" className="m-0">
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="m2-display m-0 text-[28px] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
                我的空间
              </h1>
              <p className="m-0 mt-1 text-xs text-[var(--m2-ink-2)]">
                每个空间都会随你的片库、观影进度和追更排期实时刷新；随时可以改写选片指令或让影伴新建专题。
              </p>
            </div>
            <Link
              href={newSpaceHref}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m2-cta-bg)] px-4 text-xs font-semibold text-[var(--m2-cta-ink)] hover:bg-[var(--m2-cta-hover)] sm:hidden"
            >
              <Plus size={13} aria-hidden="true" />
              新建空间
            </Link>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {allTabs.map((tab) => {
              const Icon = spaceIconFor(tab.slug);
              const matched = filterAndSortSpaceEntries(
                data.libraryEntries,
                tab.doc.query.filters,
                playedSet,
                inProgressSet,
              );
              const previewEntries =
                tab.slug === "schedule"
                  ? data.airingShows.slice(0, 3)
                  : matched.slice(0, 3);
              const countLabel =
                tab.slug === "schedule"
                  ? `${data.airingShows.length} 部追更`
                  : tab.slug === "health"
                    ? `${data.drives.filter((d) => d.status === "active").length}/${data.drives.length} 网盘在线`
                    : `${matched.length} 部匹配`;

              return (
                <button
                  key={tab.slug}
                  type="button"
                  onClick={() => selectTab(tab.slug)}
                  className="group flex cursor-pointer flex-col overflow-hidden rounded-[22px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-left transition-[border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-[var(--m2-rule-strong)]"
                >
                  {/* Miniature Live Preview */}
                  <div className="relative flex h-[156px] w-full items-center justify-center gap-2 overflow-hidden bg-[var(--m2-paper)] p-4">
                    {tab.slug === "health" ? (
                      <div className="flex w-full max-w-[240px] flex-col gap-2 text-xs">
                        <div className="flex items-center justify-between rounded-[12px] bg-[var(--m2-paper-2)] px-3 py-2">
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--m2-ink)]">
                            <ShieldCheck size={14} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                            网盘在线
                          </span>
                          <span className="m2-tabular font-semibold text-[var(--m2-ink)]">
                            {data.drives.filter((d) => d.status === "active").length}/{data.drives.length}
                          </span>
                        </div>
                        <div className="flex items-center justify-between rounded-[12px] bg-[var(--m2-paper-2)] px-3 py-2">
                          <span className="text-[var(--m2-ink-2)]">待处理事项</span>
                          <span
                            className={`m2-tabular font-semibold ${
                              data.actionableNotices.length > 0 ? "text-[var(--m2-warn)]" : "text-[var(--m2-ok)]"
                            }`}
                          >
                            {data.actionableNotices.length > 0 ? `${data.actionableNotices.length} 条` : "全部正常"}
                          </span>
                        </div>
                      </div>
                    ) : previewEntries.length > 0 ? (
                      previewEntries.map((entry, idx) => {
                        const poster = tmdbImageUrl(entry.posterPath, "w342");
                        return (
                          <div
                            key={`${entry.type}-${entry.tmdbId}`}
                            className={`h-[124px] w-[84px] overflow-hidden rounded-[8px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] shadow-md transition-transform duration-200 ${
                              idx === 1 ? "z-10 scale-105 group-hover:scale-110" : "opacity-85 group-hover:opacity-100"
                            }`}
                          >
                            {poster ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={poster} alt={entry.title} className="h-full w-full object-cover" />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-[var(--m2-ink-3)]">
                                <Film size={16} aria-hidden="true" />
                              </div>
                            )}
                          </div>
                        );
                      })
                    ) : (
                      <div className="flex flex-col items-center gap-2 text-xs text-[var(--m2-ink-3)]">
                        <Icon size={24} className="text-[var(--m2-accent-text)] opacity-80" aria-hidden="true" />
                        <span>{countLabel}</span>
                      </div>
                    )}
                    {tab.customized ? (
                      <span className="absolute top-3 right-3 rounded-full bg-[var(--m2-paper-2)]/90 px-2 py-0.5 text-[10px] font-medium text-[var(--m2-accent-text)] backdrop-blur-sm">
                        已定制
                      </span>
                    ) : null}
                  </div>

                  {/* Card Footer */}
                  <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-[var(--m2-paper-2)] text-[var(--m2-accent-text)]">
                        <Icon size={16} aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-semibold text-[var(--m2-ink)]">
                          {tab.title}
                        </div>
                        <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                          {countLabel}
                          {tab.doc.query.note ? ` · ${tab.doc.query.note}` : ""}
                        </div>
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </TabsContent>

      {/* Mode 2: Active Space Canvas + Optional Split-View `并排问影伴` Drawer.
          Render matching TabsContent elements for every tab slug so no TabsTrigger has a
          dangling `aria-controls` target; inactive TabsContent panels stay empty/unmounted by Radix. */}
      {allTabs.map((tab) => (
        <TabsContent key={tab.slug} value={tab.slug} className="m-0">
          {tab.slug === activeSpace.slug ? (
            <div className={`grid grid-cols-1 gap-6 ${splitMuseOpen ? "lg:grid-cols-[minmax(0,1fr)_370px]" : ""}`}>
              <div className="min-w-0 flex flex-col gap-4">
                <JsonRenderSpace
                  slug={activeSpace.slug}
                  doc={activeSpace.doc}
                  storageId={storageId}
                  isDemo={data.isDemo}
                  libraryEntries={data.libraryEntries}
                  playedKeys={playedKeys}
                  inProgressKeys={data.inProgressKeys}
                  airingShows={data.airingShows}
                  partialTitles={data.partialTitles}
                  reservedMovies={data.reservedMovies}
                  scheduleDays={data.scheduleDays}
                  scheduleSettings={data.scheduleSettings}
                  drives={data.drives}
                  actionableNotices={data.actionableNotices}
                  recentNotices={data.recentNotices}
                  onAskMuse={handleOpenSplitMuse}
                  onPlayedKeyToggle={(key, played) => {
                    setPlayedKeys((prev) =>
                      played
                        ? prev.includes(key)
                          ? prev
                          : [...prev, key]
                        : prev.filter((k) => k !== key),
                    );
                  }}
                />
              </div>

              {/* Desktop Split-View Side Companion — mounted ONLY on `>= 1024px` with tactile spring */}
              <AnimatePresence initial={false}>
                {isDesktop === true && splitMuseOpen ? (
                  <motion.aside
                    key="spaces-desktop-split-muse"
                    initial={{ opacity: 0, x: 24 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 24 }}
                    transition={{ type: "spring", stiffness: 360, damping: 32, mass: 0.8 }}
                    aria-label="并排影伴对话"
                    className="sticky top-[80px] flex h-[calc(100dvh-108px)] flex-col overflow-hidden rounded-[22px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]"
                  >
                    <SplitSpaceMusePanel
                      spaceSlug={activeSpace.slug}
                      spaceTitle={activeSpace.title}
                      spaceHeadline={activeSpace.doc.query.headline}
                      storageId={storageId}
                      isDemo={data.isDemo}
                      isMobileDrawer={false}
                      seedPrompt={
                        splitSeedPrompt?.spaceSlug === activeSpace.slug ? splitSeedPrompt.text : null
                      }
                      onConsumeSeed={() => setSplitSeedPrompt(null)}
                      onClose={() => setSplitMuseOpen(false)}
                      onSpaceCreated={handleSpaceCreated}
                      onRefresh={() => {
                        refreshActivity();
                        router.refresh();
                      }}
                    />
                  </motion.aside>
                ) : null}
              </AnimatePresence>
            </div>
          ) : null}
        </TabsContent>
      ))}

      {/* Mobile Real Swipe-To-Dismiss Drawer (`vaul`) for Split-View — mounted ONLY on `< 1024px` */}
      {isDesktop === false ? (
        <Drawer open={splitMuseOpen} onOpenChange={setSplitMuseOpen} noBodyStyles>
          <DrawerContent className="h-[80dvh] max-h-[80dvh] p-0">
            <DrawerTitle className="sr-only">并排问影伴</DrawerTitle>
            <DrawerDescription className="sr-only">
              围绕当前空间和影片直接与影伴对话，无需离开空间页面
            </DrawerDescription>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <SplitSpaceMusePanel
                spaceSlug={activeSpace.slug}
                spaceTitle={activeSpace.title}
                spaceHeadline={activeSpace.doc.query.headline}
                storageId={storageId}
                isDemo={data.isDemo}
                isMobileDrawer
                seedPrompt={
                  splitSeedPrompt?.spaceSlug === activeSpace.slug ? splitSeedPrompt.text : null
                }
                onConsumeSeed={() => setSplitSeedPrompt(null)}
                onClose={() => setSplitMuseOpen(false)}
                onSpaceCreated={handleSpaceCreated}
                onRefresh={() => {
                  refreshActivity();
                  router.refresh();
                }}
              />
            </div>
          </DrawerContent>
        </Drawer>
      ) : null}

      {/* Top-Level "编辑空间选片指令" Modal */}
      <Dialog open={briefModalOpen} onOpenChange={setBriefModalOpen}>
        <DialogContent className="w-[min(520px,calc(100vw-24px))] rounded-[24px] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] max-md:w-full">
          <div className="flex items-start justify-between gap-3">
            <div>
              <DialogTitle className="text-base font-semibold text-[var(--m2-ink)]">
                编辑「{activeSpace.title}」指令
              </DialogTitle>
              <DialogDescription className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                用一句大白话告诉影伴这个空间该怎么选片、怎么排版，保存后会立刻重新编排当前空间。
              </DialogDescription>
            </div>
            <button
              type="button"
              aria-label="关闭指令编辑框"
              onClick={() => setBriefModalOpen(false)}
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
            >
              <X size={15} />
            </button>
          </div>

          {activeSpace.doc.query.note ? (
            <div className="mt-3 rounded-[14px] bg-[var(--m2-paper)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
              <span className="font-medium text-[var(--m2-ink)]">当前编排：</span>
              {activeSpace.doc.query.note}
            </div>
          ) : null}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleTune();
            }}
            className="mt-4 flex flex-col gap-3"
          >
            <textarea
              rows={4}
              value={tuneInput}
              onChange={(e) => setTuneInput(e.target.value)}
              disabled={tuning}
              placeholder={placeholder}
              aria-label="空间编排指令"
              className="w-full resize-none rounded-[16px] border border-[var(--m2-rule)] bg-[var(--m2-paper)] p-3.5 text-sm leading-relaxed text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
            />

            <div className="flex flex-wrap gap-1.5">
              {quickChips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={tuning}
                  onClick={() => setTuneInput(chip)}
                  className="cursor-pointer rounded-full bg-[var(--m2-paper-2)] px-3 py-1.5 text-xs text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                >
                  {chip}
                </button>
              ))}
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] pt-4">
              <div>
                {!isCustomActive && activeSpace.customized ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={resetting || tuning}
                    onClick={() => void handleReset()}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    恢复默认预设
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setBriefModalOpen(false)}>
                  取消
                </Button>
                <Button type="submit" variant="primary" size="sm" disabled={tuning || !tuneInput.trim()}>
                  {tuning ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Sparkles size={13} aria-hidden="true" />}
                  保存并重排
                </Button>
              </div>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {/* Double-Confirmation Dialog before deleting a custom Space */}
      <Dialog
        open={Boolean(deleteConfirmTarget)}
        onOpenChange={(open) => {
          if (!open && !deletingCustom) setDeleteConfirmTarget(null);
        }}
      >
        <DialogContent className="w-[min(420px,calc(100vw-24px))] rounded-[24px] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] max-md:w-full">
          <DialogTitle className="text-base font-semibold text-[var(--m2-ink)]">
            确认删除空间「{deleteConfirmTarget?.title ?? ""}」？
          </DialogTitle>
          <DialogDescription className="mt-2 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            删除后仅移除这个自定义空间的筛选规则与版式配置，不会删除你片库里的任何影片、观看进度或网盘文件。
          </DialogDescription>
          <div className="mt-5 flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deletingCustom}
              onClick={() => setDeleteConfirmTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={deletingCustom || !deleteConfirmTarget}
              onClick={() => {
                if (deleteConfirmTarget) {
                  void handleDeleteCustom(deleteConfirmTarget.slug, deleteConfirmTarget.title);
                }
              }}
            >
              {deletingCustom ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
              确认删除
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Tabs>
    </MotionConfig>
  );
}

const SPLIT_SPACE_CTX_PREFIX_RE = /^\[当前所在空间：[^\]]+\]\n/;

const SPLIT_APPROVAL_ACTION_LABELS: Record<string, string> = {
  acquireMovie: "获取电影",
  acquireSeries: "全剧追更",
  replaceSource: "换源重找",
  fetchSubtitles: "匹配字幕",
};

function formatSpaceBadgeText(kind: "proposed" | "updated", title: string, buildState?: "building" | "ready"): string {
  if (kind === "updated") return `已更新空间「${title}」`;
  if (buildState === "ready") return `已生成空间「${title}」`;
  return `提议空间「${title}」`;
}

/** In-place Split-View Muse companion panel beside the live Space */
function SplitSpaceMusePanel({
  spaceSlug,
  spaceTitle,
  spaceHeadline,
  storageId,
  isDemo,
  isMobileDrawer,
  seedPrompt,
  onConsumeSeed,
  onClose,
  onSpaceCreated,
  onRefresh,
}: {
  spaceSlug: string;
  spaceTitle: string;
  spaceHeadline?: string | undefined;
  storageId?: string | undefined;
  isDemo: boolean;
  isMobileDrawer: boolean;
  seedPrompt: string | null;
  onConsumeSeed: () => void;
  onClose: () => void;
  onSpaceCreated: (created: { slug: string; title: string; doc?: SpaceDocumentV2 }) => void;
  onRefresh: () => void;
}) {
  const { openMediaSheet, showToast } = useCinemaOverlay();
  const [draft, setDraft] = useState("");
  const [buildingProposalIds, setBuildingProposalIds] = useState<Record<string, "building" | "ready">>({});
  const scrollListRef = useRef<HTMLDivElement | null>(null);
  const pendingClientToolOutputIdsRef = useRef<Set<string>>(new Set());
  const storageIdRef = useRef(storageId);
  storageIdRef.current = storageId;
  const isDemoRef = useRef(isDemo);
  isDemoRef.current = isDemo;
  const spaceContextRef = useRef({
    slug: spaceSlug,
    title: spaceTitle,
    ...(spaceHeadline ? { headline: spaceHeadline } : {}),
  });
  spaceContextRef.current = {
    slug: spaceSlug,
    title: spaceTitle,
    ...(spaceHeadline ? { headline: spaceHeadline } : {}),
  };

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/muse/chat",
        prepareSendMessagesRequest: ({ messages: outgoing }) => {
          const base = {
            ...(storageIdRef.current ? { storageId: storageIdRef.current } : {}),
            spaceContext: spaceContextRef.current,
          };
          if (isDemoRef.current) return { body: { ...base, messages: outgoing } };
          const last = outgoing[outgoing.length - 1];
          if (last?.role === "assistant") {
            const approvals: Array<{ id: string; approved: boolean; reason?: string }> = [];
            const toolOutputs: Array<{
              toolCallId: string;
              toolName: "askUserChoice";
              output: Record<string, unknown>;
            }> = [];
            for (const part of last.parts) {
              const p = part as {
                type?: string;
                toolCallId?: string;
                toolName?: string;
                state?: string;
                output?: Record<string, unknown>;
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
                approvals.push({
                  id: p.approval.id,
                  approved: p.approval.approved,
                  ...(p.approval.reason ? { reason: p.approval.reason } : {}),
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
                  ...(approvals.length > 0 ? { approvals } : {}),
                  ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
                },
              };
            }
          }
          if (last?.role === "user") return { body: { ...base, mode: "message", message: last } };
          return { body: { ...base, messages: outgoing } };
        },
      }),
    [],
  );

  const { messages, sendMessage, addToolApprovalResponse, addToolOutput, stop, status, error } = useChat({
    id: `space-split:${storageId ?? "default"}:${spaceSlug}`,
    generateId: generateSplitUserMsgId,
    transport,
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
    onFinish: () => {
      pendingClientToolOutputIdsRef.current.clear();
      onRefresh();
    },
  });

  const busy = status === "submitted" || status === "streaming";

  // Send CLEAN user text — space context travels structurally via `spaceContext` in request body
  // so `muse_messages` is never polluted with synthetic `[当前所在空间：...]` prefixes!
  const sendWithSpaceContext = useCallback(
    (rawText: string) => {
      const clean = rawText.trim();
      if (!clean) return;
      void sendMessage({ text: clean });
    },
    [sendMessage],
  );

  const handleBuildProposedSpace = useCallback(
    async (cardId: string, proposal: MuseSpaceProposalPayload) => {
      if (buildingProposalIds[cardId]) return;
      setBuildingProposalIds((prev) => ({ ...prev, [cardId]: "building" }));
      try {
        const layoutHints: string[] = [];
        if (proposal.layout === "shelf") layoutHints.push("使用海报墙展示");
        if (proposal.includeAiringRail) layoutHints.push("加上追更栏");
        if (proposal.includeHealthPanel) layoutHints.push("加上片源巡检异常栏");
        if (proposal.twoColumn) layoutHints.push("双栏并排展示");
        const fullInstruction =
          layoutHints.length > 0
            ? `${proposal.instruction}（排版要求：${layoutHints.join("、")}）`
            : proposal.instruction;

        const res = await fetch("/api/muse/spaces", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(proposal.slug ? { slug: proposal.slug } : {}),
            title: proposal.title,
            instruction: fullInstruction,
            ...(storageId ? { storageId } : {}),
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          unchanged?: boolean;
          source?: string;
          slug?: string;
          title?: string;
          doc?: SpaceDocumentV2;
          message?: string;
          error?: string;
        };
        const createdSlug = (json.slug || proposal.slug || "").trim();
        if (
          !res.ok ||
          !json.ok ||
          json.unchanged ||
          json.source === "unchanged" ||
          !createdSlug ||
          (!isDemo && !json.doc)
        ) {
          setBuildingProposalIds((prev) => {
            const copy = { ...prev };
            delete copy[cardId];
            return copy;
          });
          showToast(json.error ?? json.message ?? "未能识别该空间规则，未创建新空间，请调整描述后重试");
          return;
        }
        setBuildingProposalIds((prev) => ({ ...prev, [cardId]: "ready" }));
        showToast(
          isDemo
            ? `演示模式已预览「${proposal.title}」`
            : `已为你生成「${proposal.title}」空间`,
        );
        onSpaceCreated({
          slug: createdSlug,
          title: json.title || proposal.title,
          ...(json.doc ? { doc: json.doc } : {}),
        });
      } catch {
        setBuildingProposalIds((prev) => {
          const copy = { ...prev };
          delete copy[cardId];
          return copy;
        });
        showToast("生成空间失败，请检查网络连接");
      }
    },
    [buildingProposalIds, isDemo, onSpaceCreated, showToast, storageId],
  );

  useEffect(() => {
    if (!seedPrompt || busy) return;
    const text = seedPrompt;
    onConsumeSeed();
    sendWithSpaceContext(text);
  }, [busy, onConsumeSeed, seedPrompt, sendWithSpaceContext]);

  useEffect(() => {
    const el = scrollListRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  const submit = (raw: string) => {
    const clean = raw.trim();
    if (!clean || busy) return;
    setDraft("");
    sendWithSpaceContext(clean);
  };

  const fullMuseHref = storageId ? `/muse?w=${encodeURIComponent(storageId)}` : "/muse";

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--m2-rule-subtle)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[radial-gradient(circle_at_30%_25%,var(--m2-accent),var(--m2-paper-3)_80%)]">
            <Sparkles size={12} className="text-[var(--m2-accent-ink)]" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-[var(--m2-ink)]">并排问影伴</div>
            <div className="truncate text-[11px] text-[var(--m2-ink-3)]">当前参考：{spaceTitle}</div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Link
            href={fullMuseHref}
            title="打开完整影伴页"
            className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            完整页
            <ArrowUpRight size={11} aria-hidden="true" />
          </Link>
          <button
            type="button"
            aria-label="关闭并排对话"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div ref={scrollListRef} data-vaul-no-drag className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="flex flex-col gap-2.5 text-xs text-[var(--m2-ink-2)]">
            <p className="m-0 leading-relaxed">
              一边看「{spaceTitle}」一边聊：让我帮你从这里挑一部今晚看的、解释哪部值得看，或直接帮你改写这个空间。
            </p>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {[
                `结合「${spaceTitle}」帮我挑今晚最适合看的一部`,
                `把「${spaceTitle}」调整得更精简一点`,
                "帮我查查最近有哪些片源需要补齐",
              ].map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => submit(q)}
                  className="cursor-pointer rounded-full bg-[var(--m2-paper-2)] px-3 py-1.5 text-left text-[11px] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((m, msgIdx) => {
              const rawText = m.parts
                .filter((p): p is Extract<UIMessage["parts"][number], { type: "text" }> => p.type === "text")
                .map((p) => p.text)
                .join("\n")
                .trim();
              const text = m.role === "user" ? rawText.replace(SPLIT_SPACE_CTX_PREFIX_RE, "") : rawText;

              if (m.role === "user") {
                if (!text) return null;
                return (
                  <div
                    key={m.id}
                    className="max-w-[85%] self-end rounded-[18px] rounded-br-[5px] bg-[var(--m2-accent)] px-3.5 py-2 text-xs leading-relaxed font-medium text-[var(--m2-accent-ink)]"
                  >
                    {text}
                  </div>
                );
              }

              const approvalItems: Array<{
                id: string;
                approvalId?: string;
                title: string;
                actionLabel: string;
                reason?: string;
                seasonNumber?: number;
                state: string;
                approved?: boolean;
                outputOk?: boolean;
                outputMessage?: string;
              }> = [];
              const choiceItems: MuseChoiceCardPayload["choices"] = [];
              const userChoicePrompts: Array<{
                toolCallId: string;
                state: string;
                question: string;
                options: Array<{
                  id: string;
                  label: string;
                  description?: string;
                  tmdbId?: number;
                  mediaType?: "movie" | "tv" | "anime";
                }>;
                selectedId?: string;
              }> = [];
              const spaceBadges: Array<{
                id: string;
                title: string;
                kind: "proposed" | "updated" | "blocked";
                detail?: string;
                proposal?: MuseSpaceProposalPayload;
              }> = [];
              for (const part of m.parts) {
                if (typeof part.type !== "string" || (!part.type.startsWith("tool-") && part.type !== "dynamic-tool")) {
                  continue;
                }
                const tp = part as {
                  type: string;
                  toolCallId?: string;
                  toolName?: string;
                  state?: string;
                  input?: Record<string, unknown>;
                  output?: Record<string, unknown>;
                  approval?: { id?: string; approved?: boolean };
                };
                const name = tp.toolName ?? tp.type.replace(/^tool-/, "");
                const cid = tp.toolCallId ?? `${m.id}-${name}`;
                if (MUSE_APPROVAL_TOOL_NAMES.has(name) && tp.input && typeof tp.input.title === "string") {
                  const actionLabel = SPLIT_APPROVAL_ACTION_LABELS[name] ?? "匹配字幕";
                  const reason = typeof tp.input.reason === "string" ? tp.input.reason.trim() : undefined;
                  const seasonNumber =
                    typeof tp.input.seasonNumber === "number" ? tp.input.seasonNumber : undefined;
                  const outputOk =
                    typeof tp.output?.ok === "boolean" ? tp.output.ok : undefined;
                  const outputMessage =
                    typeof tp.output?.message === "string" ? tp.output.message.trim() : undefined;
                  approvalItems.push({
                    id: cid,
                    ...(tp.approval?.id ? { approvalId: tp.approval.id } : {}),
                    title: tp.input.title,
                    actionLabel,
                    ...(reason ? { reason } : {}),
                    ...(seasonNumber ? { seasonNumber } : {}),
                    state: tp.state ?? "",
                    ...(typeof tp.approval?.approved === "boolean" ? { approved: tp.approval.approved } : {}),
                    ...(outputOk !== undefined ? { outputOk } : {}),
                    ...(outputMessage ? { outputMessage } : {}),
                  });
                } else if (name === "askUserChoice") {
                  const q = typeof tp.input?.question === "string" ? tp.input.question : "";
                  const opts = Array.isArray(tp.input?.options)
                    ? (tp.input.options as Array<{
                        id?: string;
                        label?: string;
                        description?: string;
                        tmdbId?: number;
                        mediaType?: "movie" | "tv" | "anime";
                      }>).filter((o): o is { id: string; label: string; description?: string; tmdbId?: number; mediaType?: "movie" | "tv" | "anime" } => Boolean(o?.id && o?.label))
                    : [];
                  if (q && opts.length > 0 && tp.toolCallId) {
                    const selectedId =
                      tp.state === "output-available" && typeof tp.output?.selectedId === "string"
                        ? tp.output.selectedId
                        : undefined;
                    userChoicePrompts.push({
                      toolCallId: tp.toolCallId,
                      state: tp.state ?? "",
                      question: q,
                      options: opts,
                      ...(selectedId ? { selectedId } : {}),
                    });
                  }
                } else if (name === "presentMediaChoices") {
                  const cand = (tp.output ?? tp.input) as Partial<MuseChoiceCardPayload> | undefined;
                  if (Array.isArray(cand?.choices)) {
                    choiceItems.push(...cand.choices.slice(0, 4));
                  }
                } else if (name === "upsertSpace" && tp.state === "output-available") {
                  if (
                    tp.output?.ok !== false &&
                    tp.output?.blocked !== true &&
                    tp.output?.conflict !== true
                  ) {
                    const t = typeof tp.output?.title === "string" ? tp.output.title : spaceTitle;
                    spaceBadges.push({ id: cid, title: t, kind: "updated" });
                  } else {
                    const reason =
                      (typeof tp.output?.reason === "string" && tp.output.reason) ||
                      (typeof tp.output?.error === "string" && tp.output.error) ||
                      (typeof tp.output?.note === "string" && tp.output.note) ||
                      "空间更新未生效";
                    spaceBadges.push({
                      id: cid,
                      title: tp.output?.conflict === true ? "空间重名保护已拦截" : "空间更新被安全策略拦截",
                      kind: "blocked",
                      detail: reason,
                    });
                  }
                } else if (
                  (name === "updateMuseProfile" ||
                    name === "saveUserMemory" ||
                    name === "deleteUserMemory") &&
                  tp.state === "output-available" &&
                  (tp.output?.ok === false || tp.output?.blocked === true)
                ) {
                  const reason =
                    (typeof tp.output?.reason === "string" && tp.output.reason) || "写操作被安全策略拦截";
                  spaceBadges.push({
                    id: cid,
                    title: "档案/记忆写入未生效",
                    kind: "blocked",
                    detail: reason,
                  });
                } else if (name === "proposeSpace" && tp.state === "output-available") {
                  const rawProp = (tp.output ?? tp.input) as Partial<MuseSpaceProposalPayload> | undefined;
                  const t = typeof rawProp?.title === "string" ? rawProp.title : "专属空间";
                  const proposal: MuseSpaceProposalPayload | undefined =
                    rawProp?.title && rawProp?.instruction
                      ? {
                          title: rawProp.title,
                          instruction: rawProp.instruction,
                          slug: typeof rawProp.slug === "string" ? rawProp.slug : "",
                          note: typeof rawProp.note === "string" ? rawProp.note : "",
                          layout: rawProp.layout === "shelf" ? "shelf" : "screening",
                          ruleSummary: Array.isArray(rawProp.ruleSummary) ? rawProp.ruleSummary : [],
                          ...(rawProp.includeAiringRail ? { includeAiringRail: true } : {}),
                          ...(rawProp.includeHealthPanel ? { includeHealthPanel: true } : {}),
                          ...(rawProp.twoColumn ? { twoColumn: true } : {}),
                        }
                      : undefined;
                  spaceBadges.push({
                    id: cid,
                    title: t,
                    kind: "proposed",
                    ...(proposal ? { proposal } : {}),
                  });
                }
              }

              if (
                !text &&
                approvalItems.length === 0 &&
                choiceItems.length === 0 &&
                userChoicePrompts.length === 0 &&
                spaceBadges.length === 0
              ) {
                return null;
              }
              const isStreamingThis = busy && msgIdx === messages.length - 1;
              const isHistoricalMsg = messages.slice(msgIdx + 1).some((later) => later.role === "user");

              return (
                <div key={m.id} className="flex max-w-[95%] flex-col gap-2 self-start">
                  {text ? (
                    <div className="rounded-[18px] rounded-bl-[5px] bg-[var(--m2-paper-2)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--m2-ink)] [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0">
                      <Streamdown mode={isStreamingThis ? "streaming" : "static"}>{text}</Streamdown>
                    </div>
                  ) : null}

                  {userChoicePrompts.map((uc) => {
                    const canPick = uc.state === "input-available" && !isHistoricalMsg && !busy;
                    return (
                      <div
                        key={uc.toolCallId}
                        className="flex flex-col gap-1.5 rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper)] p-3 text-xs"
                      >
                        <div className="font-semibold text-[var(--m2-ink)]">{uc.question}</div>
                        <div className="flex flex-col gap-1">
                          {uc.options.map((opt) => {
                            const picked = uc.selectedId === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                disabled={!canPick}
                                onClick={() => {
                                  pendingClientToolOutputIdsRef.current.add(uc.toolCallId);
                                  void addToolOutput({
                                    tool: "askUserChoice",
                                    toolCallId: uc.toolCallId,
                                    output: {
                                      selectedId: opt.id,
                                      selectedLabel: opt.label,
                                      ...(opt.tmdbId ? { tmdbId: opt.tmdbId } : {}),
                                      ...(opt.mediaType ? { mediaType: opt.mediaType } : {}),
                                    },
                                  });
                                }}
                                className={`flex items-center justify-between gap-2 rounded-[10px] border px-2.5 py-2 text-left transition-colors ${
                                  picked
                                    ? "border-[var(--m2-accent)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                                    : canPick
                                      ? "cursor-pointer border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink)] hover:border-[var(--m2-rule-strong)]"
                                      : "border-transparent bg-[var(--m2-paper-1)]/60 text-[var(--m2-ink-3)]"
                                }`}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium">{opt.label}</span>
                                  {opt.description ? (
                                    <span className="block truncate text-[11px] opacity-80">{opt.description}</span>
                                  ) : null}
                                </span>
                                {picked ? <Check size={12} className="shrink-0" aria-hidden="true" /> : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}

                  {choiceItems.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {choiceItems.map((ch) => (
                        <button
                          key={`${ch.mediaType}-${ch.tmdbId}`}
                          type="button"
                          onClick={() => {
                            if (isMobileDrawer) onClose();
                            openMediaSheet({ tmdbId: ch.tmdbId, mediaType: ch.mediaType });
                          }}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-3 py-2 text-left text-xs hover:border-[var(--m2-rule-strong)]"
                        >
                          <span className="truncate font-medium text-[var(--m2-ink)]">
                            {ch.title}
                            {ch.year ? <span className="ml-1 text-[var(--m2-ink-3)]">({ch.year})</span> : null}
                          </span>
                          <span className="shrink-0 text-[11px] text-[var(--m2-accent-text)]">查看</span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {spaceBadges.map((sb) => {
                    if (sb.kind === "blocked") {
                      return (
                        <div
                          key={sb.id}
                          className="flex flex-col gap-0.5 rounded-[12px] border border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] px-3 py-2 text-xs text-[var(--m2-ink)]"
                        >
                          <span className="font-medium text-[var(--m2-warn)]">{sb.title}</span>
                          {sb.detail ? (
                            <span className="text-[11px] leading-relaxed text-[var(--m2-ink-2)]">
                              {sb.detail}
                            </span>
                          ) : null}
                        </div>
                      );
                    }
                    const buildState = buildingProposalIds[sb.id];
                    const badgeLabel = formatSpaceBadgeText(sb.kind, sb.title, buildState);
                    return (
                      <div
                        key={sb.id}
                        className="flex items-center justify-between gap-2 rounded-[12px] border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)]/50 px-3 py-2 text-xs text-[var(--m2-ink)]"
                      >
                        <span className="truncate">{badgeLabel}</span>
                        {sb.kind === "proposed" && sb.proposal && buildState !== "ready" ? (
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={buildState === "building"}
                            onClick={() => void handleBuildProposedSpace(sb.id, sb.proposal!)}
                            className="h-7 shrink-0 px-2.5 text-[11px]"
                          >
                            {buildState === "building" ? (
                              <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                            ) : (
                              <Sparkles size={11} aria-hidden="true" />
                            )}
                            一键生成
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}

                  {approvalItems.map((ap) => {
                    const canDecide = ap.state === "approval-requested" && Boolean(ap.approvalId) && !busy;
                    const failed = ap.state === "output-available" && ap.outputOk === false;
                    let decidedText: string | null = null;
                    if (ap.state === "output-available") {
                      decidedText = failed ? "未完成" : "已执行";
                    } else if (ap.state === "output-denied" || ap.approved === false) {
                      decidedText = "已取消";
                    } else if (ap.state === "approval-responded") {
                      decidedText = "处理中…";
                    }
                    return (
                      <div
                        key={ap.id}
                        className={`flex flex-col gap-1.5 rounded-[12px] border px-3 py-2.5 text-xs text-[var(--m2-ink)] ${
                          failed
                            ? "border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)]"
                            : "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium">
                            {ap.actionLabel}：《{ap.title}》
                            {ap.seasonNumber ? ` 第 ${ap.seasonNumber} 季` : ""}
                          </span>
                          {decidedText ? (
                            <span
                              className={`shrink-0 text-[11px] font-medium ${
                                failed ? "text-[var(--m2-danger)]" : "text-[var(--m2-ink-2)]"
                              }`}
                            >
                              {decidedText}
                            </span>
                          ) : null}
                        </div>
                        {ap.reason ? (
                          <p className="m-0 text-[11px] leading-relaxed text-[var(--m2-ink-2)]">{ap.reason}</p>
                        ) : null}
                        {failed && ap.outputMessage ? (
                          <p className="m-0 text-[11px] leading-relaxed text-[var(--m2-danger)]">
                            {ap.outputMessage}
                          </p>
                        ) : null}
                        {canDecide ? (
                          <div className="mt-0.5 flex items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                void addToolApprovalResponse({
                                  id: ap.approvalId!,
                                  approved: false,
                                  reason: "用户暂不执行",
                                })
                              }
                              className="h-7 px-2.5 text-[11px]"
                            >
                              暂不
                            </Button>
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              onClick={() =>
                                void addToolApprovalResponse({
                                  id: ap.approvalId!,
                                  approved: true,
                                })
                              }
                              className="h-7 px-2.5 text-[11px]"
                            >
                              <Check size={11} aria-hidden="true" />
                              确认执行
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {busy ? (
              <div className="inline-flex items-center gap-1.5 text-[11px] text-[var(--m2-ink-3)]">
                <Loader2 size={12} className="animate-spin text-[var(--m2-accent-text)]" />
                影伴正在思考…
              </div>
            ) : null}
            {error ? (
              <div className="rounded-[12px] bg-[var(--m2-danger-soft)] px-3 py-2 text-[11px] text-[var(--m2-danger)]">
                回复中断，请稍后重试或打开完整影伴页。
              </div>
            ) : null}
          </div>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(draft);
        }}
        className="flex shrink-0 items-center gap-2 border-t border-[var(--m2-rule-subtle)] p-3"
      >
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              if (e.key === "Enter") e.preventDefault();
            }
          }}
          disabled={busy}
          placeholder={`围绕「${spaceTitle}」问影伴…`}
          aria-label="并排问影伴输入"
          className="m2-no-outline h-9 min-w-0 flex-1 rounded-full bg-[var(--m2-paper-2)] px-3.5 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
        />
        {busy ? (
          <button
            type="button"
            onClick={() => void stop()}
            aria-label="停止生成"
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
          >
            <Square size={11} fill="currentColor" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!draft.trim()}
            aria-label="发送给影伴"
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] disabled:cursor-not-allowed disabled:border disabled:border-[var(--m2-rule)] disabled:bg-[var(--m2-paper-3)] disabled:text-[var(--m2-ink-2)] disabled:opacity-100"
          >
            <ArrowUp size={14} />
          </button>
        )}
      </form>
    </div>
  );
}
