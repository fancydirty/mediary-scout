"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowUp,
  Loader2,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { SpaceDocumentV2 } from "../../lib/spaces/catalog";
import type { SpacesPageData, SpaceTabDocumentView } from "../../lib/spaces/server-data";
import { ACTIVITY_REFRESH_EVENT, useCinemaOverlay } from "../cinema-overlay-context";
import { Button } from "../ui/button";
import { JsonRenderSpace } from "./json-render-space";

const BUILTIN_SLUGS = new Set(["tonight", "schedule", "health"]);

const TUNE_PLACEHOLDERS: Record<string, string> = {
  tonight: "一句话改写「今晚片单」，例如：只看 2015 年后的未看科幻电影，改成海报墙",
  schedule: "一句话改写「追更日历」，例如：加一个片源巡检异常栏，或者只保留缺集待补",
  health: "一句话改写「片源巡检」，例如：只看待处理的异常事项，并加上缺集待补栏",
};

export function SpacesClient({
  data,
  storageId,
}: {
  data: SpacesPageData;
  storageId?: string | undefined;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { showToast } = useCinemaOverlay();

  const initialTab = searchParams.get("space")?.trim() || "tonight";
  const [activeSlug, setActiveSlug] = useState<string>(initialTab);
  const [playedKeys, setPlayedKeys] = useState<string[]>(data.playedKeys);

  // Sync URL `?space=` changes (e.g. clicking a Muse space card or browser Back/Forward)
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

  // Maintain live SpaceDocumentV2 map for built-in + custom spaces so NL tuning updates instantaneously
  const [builtinSpaces, setBuiltinSpaces] = useState<Record<string, SpaceTabDocumentView>>({
    tonight: data.tonightSpace,
    schedule: data.scheduleSpace,
    health: data.healthSpace,
  });
  const [customSpaces, setCustomSpaces] = useState<SpaceTabDocumentView[]>(data.customSpaces);

  const [tuneInput, setTuneInput] = useState("");
  const [tuning, setTuning] = useState(false);
  const [resetting, setResetting] = useState(false);

  // Keep synced with server refresh props
  useEffect(() => {
    setPlayedKeys(data.playedKeys);
    setBuiltinSpaces({
      tonight: data.tonightSpace,
      schedule: data.scheduleSpace,
      health: data.healthSpace,
    });
    setCustomSpaces(data.customSpaces);
  }, [data]);

  // Subscribe to `ACTIVITY_REFRESH_EVENT` (debounced) so Spaces live-update when background acquisitions finish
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

  const allTabs: SpaceTabDocumentView[] = useMemo(
    () => [
      builtinSpaces.tonight!,
      builtinSpaces.schedule!,
      builtinSpaces.health!,
      ...customSpaces,
    ],
    [builtinSpaces, customSpaces],
  );

  const tuneAbortRef = useRef<AbortController | null>(null);
  const resetAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      tuneAbortRef.current?.abort();
      resetAbortRef.current?.abort();
    };
  }, []);

  // Sync URL `?space=<slug>` whenever user switches tabs (preserving `?w=${storageId}` & browser history)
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
      const qs = new URLSearchParams();
      if (slug !== "tonight") qs.set("space", slug);
      if (storageId) qs.set("w", storageId);
      const queryStr = qs.toString();
      const nextUrl = queryStr ? `/spaces?${queryStr}` : "/spaces";
      window.history.pushState(null, "", nextUrl);
    },
    [storageId],
  );

  // Keep activeSlug valid if a custom space was deleted
  const activeSpace = useMemo(
    () => allTabs.find((t) => t.slug === activeSlug) ?? builtinSpaces.tonight!,
    [activeSlug, allTabs, builtinSpaces.tonight],
  );
  const isCustomActive = !BUILTIN_SLUGS.has(activeSpace.slug);

  const handleTune = async (e: React.FormEvent) => {
    e.preventDefault();
    const instruction = tuneInput.trim();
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
        doc?: SpaceDocumentV2;
        source?: string;
        error?: string;
      };
      if (ctrl.signal.aborted) return;
      if (!res.ok || !json.doc) {
        showToast(json.error ?? "改写空间失败，请稍后重试");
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

  const handleDeleteCustom = async (slug: string, title: string) => {
    if (data.isDemo) {
      showToast("演示站只读");
      return;
    }
    try {
      const res = await fetch(`/api/muse/spaces?slug=${encodeURIComponent(slug)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        showToast("删除空间失败");
        return;
      }
      setCustomSpaces((prev) => prev.filter((s) => s.slug !== slug));
      selectTab("tonight");
      showToast(`已删除空间「${title}」`);
    } catch {
      showToast("删除空间失败，请检查网络");
    }
  };

  const newSpaceHref = (() => {
    const qs = new URLSearchParams({ ask: "帮我新建一个专属电影空间，比如周末陪家人看的高分轻松片" });
    if (storageId) qs.set("w", storageId);
    return `/muse?${qs.toString()}`;
  })();

  const placeholder =
    TUNE_PLACEHOLDERS[activeSpace.slug] ??
    `一句话改写「${activeSpace.title}」，例如：只看 2015 年后的未看高分片，改成海报墙`;

  return (
    <div className="m2-container flex flex-col gap-7 pt-6 pb-16">
      {/* Stable Space Chrome: Tab Strip + Contextual Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] pb-4">
        <div
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="空间切换"
        >
          {allTabs.map((tab) => {
            const active = tab.slug === activeSpace.slug;
            const showAttentionDot = tab.slug === "health" && data.hasSpaceAttention;
            return (
              <button
                key={tab.slug}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectTab(tab.slug)}
                className={`inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs font-medium transition-colors duration-150 ${
                  active
                    ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                    : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)] hover:text-[var(--m2-ink)]"
                }`}
              >
                <span>{tab.title}</span>
                {showAttentionDot ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--m2-warn)]" aria-label="有待处理事项" />
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isCustomActive && activeSpace.customized ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={resetting}
              onClick={() => void handleReset()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              恢复默认
            </Button>
          ) : null}
          {isCustomActive ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleDeleteCustom(activeSpace.slug, activeSpace.title)}
            >
              <Trash2 size={12} aria-hidden="true" />
              删除空间
            </Button>
          ) : null}
          <Link
            href={newSpaceHref}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:border-[var(--m2-rule-strong)] hover:text-[var(--m2-ink)]"
          >
            <Plus size={13} aria-hidden="true" />
            新建空间
          </Link>
        </div>
      </div>

      {/* Unified `@json-render/react` Live Canvas (ALL built-in + custom Spaces!) */}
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
        drives={data.drives}
        actionableNotices={data.actionableNotices}
        recentNotices={data.recentNotices}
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

      {/* In-Place Natural-Language Space Refinement Bar (Available for ALL Spaces!) */}
      <form
        onSubmit={(e) => void handleTune(e)}
        className="mt-2 flex items-center gap-2.5 rounded-[18px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-4 py-2.5 transition-colors focus-within:border-[var(--m2-rule-strong)]"
      >
        <Sparkles size={15} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
        <input
          type="text"
          value={tuneInput}
          onChange={(e) => setTuneInput(e.target.value)}
          disabled={tuning}
          placeholder={placeholder}
          aria-label="一句话改写当前空间"
          className="m2-no-outline h-8 min-w-0 flex-1 border-0 bg-transparent text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
        />
        <button
          type="submit"
          disabled={tuning || !tuneInput.trim()}
          aria-label="应用空间改写"
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--m2-cta-bg)] px-3.5 text-xs font-medium text-[var(--m2-cta-ink)] transition-colors hover:bg-[var(--m2-cta-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {tuning ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <ArrowUp size={13} aria-hidden="true" />}
          改写空间
        </button>
      </form>
    </div>
  );
}
