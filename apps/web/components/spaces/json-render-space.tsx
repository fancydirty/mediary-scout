"use client";

import { useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import { createStateStore, type Spec, type StateStore } from "@json-render/core";
import {
  JSONUIProvider,
  Renderer,
  defineRegistry,
  useActions,
  useStateStore,
  useStateValue,
} from "@json-render/react";
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  Film,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Tv,
  X,
} from "lucide-react";
import {
  queueSpaceFillAction,
  requestRemainingAction,
  runPatrolNowAction,
  saveQualityPreferenceAction,
  testStorageConnectionAction,
  toggleAutoChaseAction,
} from "../../app/actions";
import type { CinemaPosterEntry } from "../../lib/cinema-library";
import {
  isSafeSpaceNavigatePath,
  mediarySpaceCatalog,
  stripProtectedSpaceState,
  type SpaceDocumentV2,
} from "../../lib/spaces/catalog";
import {
  SPACE_MOOD_LABELS,
  deriveRuleSummary,
  filterAndSortSpaceEntries,
  type SpaceFilterSpec,
  type SpaceMood,
  type SpaceSortBy,
} from "../../lib/spaces/recipe";
import {
  formatQualityWatchBadge,
  type SpaceQualityWatchMode,
  type SpaceScheduleSettings,
} from "../../lib/spaces/schedule";
import type {
  SpaceDriveStatus,
  SpaceNoticeItem,
  SpaceScheduleDay,
} from "../../lib/spaces/server-data";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { Button } from "../ui/button";

export interface JsonRenderSpaceProps {
  slug: string;
  doc: SpaceDocumentV2;
  storageId?: string | undefined;
  isDemo: boolean;
  libraryEntries: CinemaPosterEntry[];
  playedKeys: string[];
  inProgressKeys: string[];
  airingShows: CinemaPosterEntry[];
  partialTitles: CinemaPosterEntry[];
  reservedMovies: CinemaPosterEntry[];
  scheduleDays: SpaceScheduleDay[];
  scheduleSettings?: SpaceScheduleSettings | undefined;
  drives: SpaceDriveStatus[];
  actionableNotices: SpaceNoticeItem[];
  recentNotices: SpaceNoticeItem[];
  onPlayedKeyToggle?: (key: string, played: boolean) => void;
  /** Optional handler to open Split-View Muse beside the current Space instead of navigating away. */
  onAskMuse?: ((prompt: string) => void) | undefined;
}

const DEFAULT_SCHEDULE_SETTINGS: SpaceScheduleSettings = {
  qualityPreference: "any",
  dailySweepTimes: ["06:00"],
};

interface ActionRuntimeDeps {
  openMediaSheet: (target: {
    tmdbId: number;
    mediaType?: "movie" | "tv" | "anime";
    autoPlay?: boolean;
  }) => void;
  router: ReturnType<typeof useRouter>;
  showToast: (msg: string) => void;
  refreshActivity: () => void;
  storageId?: string | undefined;
  isDemo: boolean;
  onPlayedKeyToggle?: ((key: string, played: boolean) => void) | undefined;
  onAskMuse?: ((prompt: string) => void) | undefined;
}

interface SpecEmptyBehavior {
  hasMatchedEmptyCallout: boolean;
  primaryMatchedEmptyTarget: "spotlight" | "shelf" | null;
}

interface RuntimeLiveData {
  libraryEntries: CinemaPosterEntry[];
  playedSet: Set<string>;
  inProgressSet: Set<string>;
  baseFilters: SpaceFilterSpec;
  emptyBehavior?: SpecEmptyBehavior | undefined;
  airingShows: CinemaPosterEntry[];
  partialTitles: CinemaPosterEntry[];
  reservedMovies: CinemaPosterEntry[];
  scheduleDays: SpaceScheduleDay[];
  scheduleSettings?: SpaceScheduleSettings | undefined;
  drives: SpaceDriveStatus[];
  actionableNotices: SpaceNoticeItem[];
  recentNotices: SpaceNoticeItem[];
}

function visibilityTargetsMatchedCountZero(visible: unknown): boolean {
  if (!visible || typeof visible !== "object") return false;
  const obj = visible as Record<string, unknown>;
  if (obj.$state === "/stats/matchedCount" && obj.eq === 0) return true;
  for (const val of Object.values(obj)) {
    if (Array.isArray(val) && val.some((item) => visibilityTargetsMatchedCountZero(item))) {
      return true;
    }
    if (val && typeof val === "object" && visibilityTargetsMatchedCountZero(val)) {
      return true;
    }
  }
  return false;
}

function analyzeSpecEmptyBehavior(spec: Spec): SpecEmptyBehavior {
  const elements = (spec?.elements ?? {}) as Record<
    string,
    { type?: string; props?: Record<string, unknown>; visible?: unknown; children?: unknown }
  >;

  let hasMatchedEmptyCallout = false;
  let primaryMatchedEmptyTarget: "spotlight" | "shelf" | null = null;

  const visited = new Set<string>();
  const visit = (key: string) => {
    if (!key || visited.has(key)) return;
    visited.add(key);
    const el = elements[key];
    if (!el) return;
    if (
      el.type === "CalloutCard" &&
      (key === "emptyCallout" || visibilityTargetsMatchedCountZero(el.visible))
    ) {
      hasMatchedEmptyCallout = true;
    }
    if (
      el.type === "ScreeningSpotlight" &&
      (el.props?.dataset === undefined || el.props?.dataset === "matched") &&
      primaryMatchedEmptyTarget === null
    ) {
      primaryMatchedEmptyTarget = "spotlight";
    }
    if (
      el.type === "PosterShelf" &&
      (el.props?.dataset === undefined || el.props?.dataset === "matched") &&
      primaryMatchedEmptyTarget === null
    ) {
      primaryMatchedEmptyTarget = "shelf";
    }
    if (Array.isArray(el.children)) {
      for (const child of el.children) {
        if (typeof child === "string") visit(child);
      }
    }
  };

  if (typeof spec?.root === "string") visit(spec.root);
  for (const key of Object.keys(elements)) {
    visit(key);
  }

  return { hasMatchedEmptyCallout, primaryMatchedEmptyTarget };
}

function hasActiveFilterConstraints(filters: SpaceFilterSpec | undefined): boolean {
  if (!filters) return false;
  return Boolean(
    (filters.mediaTypes && filters.mediaTypes.length > 0) ||
      filters.onlyUnwatched ||
      filters.onlyComplete ||
      filters.onlyAiring ||
      filters.onlyPartial ||
      filters.onlyReserved ||
      filters.onlyInProgress ||
      filters.minYear ||
      filters.maxYear ||
      (filters.mood && filters.mood !== "all") ||
      (typeof filters.maxRuntimeMinutes === "number" && filters.maxRuntimeMinutes > 0) ||
      (filters.keywords && filters.keywords.length > 0) ||
      (filters.excludeKeywords && filters.excludeKeywords.length > 0),
  );
}

export function appendWorkspaceQuery(path: string, storageId?: string): string {
  if (!storageId) return path;
  try {
    const parsed = new URL(path, "http://mediary.local");
    if (!parsed.searchParams.has("w")) {
      parsed.searchParams.set("w", storageId);
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return path;
  }
}

type DialMediaTypeFilter = "preset" | "all" | "movie" | "tv" | "anime";

interface DialFilterState {
  mediaType?: DialMediaTypeFilter | undefined;
  onlyUnwatched?: boolean | undefined;
  mood?: SpaceMood | undefined;
  maxRuntimeMinutes?: number | null | undefined;
  sortBy?: SpaceSortBy | undefined;
  clearedKeys?: string[] | undefined;
}

function buildInitialDialFilters(baseFilters: SpaceFilterSpec): Required<DialFilterState> {
  const mediaType: DialMediaTypeFilter =
    baseFilters.mediaTypes?.length === 1
      ? baseFilters.mediaTypes[0]!
      : baseFilters.mediaTypes && baseFilters.mediaTypes.length > 1
        ? "preset"
        : "all";
  return {
    mediaType,
    onlyUnwatched: Boolean(baseFilters.onlyUnwatched),
    mood: baseFilters.mood ?? "all",
    maxRuntimeMinutes: baseFilters.maxRuntimeMinutes ?? null,
    sortBy: (baseFilters.sortBy ?? "default") as SpaceSortBy,
    clearedKeys: [],
  };
}

function hasRenderableNode(node: unknown): boolean {
  if (node === null || node === undefined || node === false) return false;
  if (Array.isArray(node)) return node.some((item) => hasRenderableNode(item));
  return true;
}

function computeDerivedDatasetPatch(live: RuntimeLiveData, overrideFilters: DialFilterState) {
  const merged: SpaceFilterSpec = { ...live.baseFilters };
  const cleared = new Set(overrideFilters.clearedKeys ?? []);
  if (cleared.has("minYear")) delete merged.minYear;
  if (cleared.has("maxYear")) delete merged.maxYear;
  if (cleared.has("keywords")) delete merged.keywords;
  if (cleared.has("excludeKeywords")) delete merged.excludeKeywords;
  if (cleared.has("onlyComplete")) delete merged.onlyComplete;
  if (cleared.has("onlyAiring")) delete merged.onlyAiring;
  if (cleared.has("onlyPartial")) delete merged.onlyPartial;
  if (cleared.has("onlyReserved")) delete merged.onlyReserved;
  if (cleared.has("onlyInProgress")) delete merged.onlyInProgress;
  if (cleared.has("mood")) delete merged.mood;
  if (cleared.has("maxRuntimeMinutes")) delete merged.maxRuntimeMinutes;

  if (
    overrideFilters.mediaType === "movie" ||
    overrideFilters.mediaType === "tv" ||
    overrideFilters.mediaType === "anime"
  ) {
    merged.mediaTypes = [overrideFilters.mediaType];
  } else if (overrideFilters.mediaType === "all") {
    delete merged.mediaTypes;
  }
  // When `overrideFilters.mediaType === "preset"` or undefined, preserve multi-select `live.baseFilters.mediaTypes`!

  if (overrideFilters.onlyUnwatched !== undefined) {
    if (overrideFilters.onlyUnwatched) merged.onlyUnwatched = true;
    else delete merged.onlyUnwatched;
  }
  if (overrideFilters.mood !== undefined) {
    if (overrideFilters.mood && overrideFilters.mood !== "all") merged.mood = overrideFilters.mood;
    else delete merged.mood;
  }
  if (overrideFilters.maxRuntimeMinutes !== undefined) {
    if (typeof overrideFilters.maxRuntimeMinutes === "number" && overrideFilters.maxRuntimeMinutes > 0) {
      merged.maxRuntimeMinutes = overrideFilters.maxRuntimeMinutes;
    } else {
      delete merged.maxRuntimeMinutes;
    }
  }
  if (overrideFilters.sortBy) {
    merged.sortBy = overrideFilters.sortBy;
  }

  const presetDefaults = buildInitialDialFilters(live.baseFilters);
  const effectiveMood = overrideFilters.mood ?? presetDefaults.mood;
  const effectiveRuntime =
    overrideFilters.maxRuntimeMinutes !== undefined
      ? overrideFilters.maxRuntimeMinutes
      : presetDefaults.maxRuntimeMinutes;
  const isDirtyFromPreset =
    (overrideFilters.mediaType ?? presetDefaults.mediaType) !== presetDefaults.mediaType ||
    Boolean(overrideFilters.onlyUnwatched ?? presetDefaults.onlyUnwatched) !== presetDefaults.onlyUnwatched ||
    effectiveMood !== presetDefaults.mood ||
    effectiveRuntime !== presetDefaults.maxRuntimeMinutes ||
    (overrideFilters.sortBy ?? presetDefaults.sortBy) !== presetDefaults.sortBy ||
    (overrideFilters.clearedKeys?.length ?? 0) > 0;

  const matched = filterAndSortSpaceEntries(
    live.libraryEntries,
    merged,
    live.playedSet,
    live.inProgressSet,
  );
  const inProgress = live.libraryEntries.filter((e) =>
    live.inProgressSet.has(`${e.type === "movie" ? "movie" : "tv"}:${e.tmdbId}`),
  );
  const unwatchedCount = live.libraryEntries.filter(
    (e) => !live.playedSet.has(`${e.type === "movie" ? "movie" : "tv"}:${e.tmdbId}`),
  ).length;
  const onlineDrives = live.drives.filter((d) => d.status === "active").length;
  const rules = deriveRuleSummary(merged);

  return {
    "/datasets/matched": matched,
    "/datasets/inProgress": inProgress,
    "/datasets/airing": live.airingShows,
    "/datasets/partial": live.partialTitles,
    "/datasets/reserved": live.reservedMovies,
    "/datasets/scheduleDays": live.scheduleDays,
    "/datasets/drives": live.drives,
    "/datasets/actionableNotices": live.actionableNotices,
    "/datasets/recentNotices": live.recentNotices,
    "/scheduleSettings": live.scheduleSettings ?? DEFAULT_SCHEDULE_SETTINGS,
    "/pausedChaseKeys": live.scheduleSettings?.pausedChaseKeys ?? [],
    "/playedKeys": [...live.playedSet],
    "/inProgressKeys": [...live.inProgressSet],
    "/derived/rules": rules,
    "/derived/effectiveFilters": merged,
    "/derived/isDirtyFromPreset": isDirtyFromPreset,
    "/derived/hasActiveFilters": hasActiveFilterConstraints(merged),
    "/derived/hasMatchedEmptyCallout": live.emptyBehavior?.hasMatchedEmptyCallout ?? false,
    "/derived/primaryMatchedEmptyTarget": live.emptyBehavior?.primaryMatchedEmptyTarget ?? null,
    "/stats/matchedCount": matched.length,
    "/stats/unwatchedCount": unwatchedCount,
    "/stats/inProgressCount": inProgress.length,
    "/stats/airingCount": live.airingShows.length,
    "/stats/partialCount": live.partialTitles.length,
    "/stats/reservedCount": live.reservedMovies.length,
    "/stats/onlineDrives": `${onlineDrives}/${live.drives.length}`,
    "/stats/actionableCount": live.actionableNotices.length,
    "/stats/libraryCount": live.libraryEntries.length,
  };
}

function renderActionIcon(icon?: string) {
  if (icon === "play") return <Play size={13} fill="currentColor" aria-hidden="true" />;
  if (icon === "sparkles") return <Sparkles size={13} aria-hidden="true" />;
  if (icon === "refresh") return <RefreshCw size={13} aria-hidden="true" />;
  if (icon === "plus") return <Plus size={13} aria-hidden="true" />;
  if (icon === "rotate") return <RotateCcw size={13} aria-hidden="true" />;
  if (icon === "arrow") return <ArrowRight size={13} aria-hidden="true" />;
  return null;
}

/**
 * Module-stable `@json-render` Component Registry!
 * Created ONCE outside React render so `ElementRenderer`'s `React.memo` stays 100% intact.
 * Components read live state exclusively from `StateStore` (`useStateValue`/`useStateStore`)
 * and dispatch all interactions via `useActions().execute` / `emit("press")`!
 */
const { registry: SPACE_COMPONENT_REGISTRY } = defineRegistry(mediarySpaceCatalog, {
  components: {
    SpaceStack: ({ props, children }) => {
      const gapCls = props.gap === "sm" ? "gap-3" : props.gap === "md" ? "gap-5" : "gap-7";
      const dirCls = props.direction === "horizontal" ? "flex-row flex-wrap items-start" : "flex-col";
      return <div className={`flex ${dirCls} ${gapCls}`}>{children}</div>;
    },

    SpaceGrid: ({ props, children }) => {
      const gapCls = props.gap === "md" ? "gap-5" : "gap-6";
      const colsCls =
        props.columns === 1
          ? "grid-cols-1"
          : props.columns === 3
            ? "grid-cols-1 md:grid-cols-3"
            : props.ratio === "wide-left"
              ? "grid-cols-1 lg:grid-cols-[1.35fr_1fr]"
              : props.ratio === "wide-right"
                ? "grid-cols-1 lg:grid-cols-[1fr_1.35fr]"
                : "grid-cols-1 lg:grid-cols-2";
      return <div className={`grid ${colsCls} ${gapCls}`}>{children}</div>;
    },

    SpaceHeader: ({ props, children, slots }) => {
      const actionsNode = hasRenderableNode(slots?.actions)
        ? slots?.actions
        : hasRenderableNode(children)
          ? children
          : null;
      return (
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="m2-display m-0 text-[22px] font-semibold tracking-[-0.02em] text-[var(--m2-ink)] sm:text-[24px]">
              {props.headline}
            </h2>
            {props.note ? (
              <p className="m-0 max-w-[60ch] text-xs leading-relaxed text-[var(--m2-ink-3)]">
                {props.note}
              </p>
            ) : null}
          </div>
          {actionsNode ? <div className="flex flex-wrap items-center gap-2">{actionsNode}</div> : null}
        </div>
      );
    },

    MetricStrip: ({ props }) => {
      const items = Array.isArray(props.items) ? props.items : [];
      let mobileCols = "grid-cols-2 gap-2.5";
      if (items.length <= 1) {
        mobileCols = "grid-cols-1 gap-2.5";
      } else if (items.length === 3) {
        mobileCols = "grid-cols-3 gap-2";
      }
      return (
      <div className={`m2-tabular grid ${mobileCols} sm:flex sm:flex-wrap sm:gap-3`}>
        {items.map((item, idx) => {
          const valColor =
            item.tone === "accent"
              ? "text-[var(--m2-accent-text)]"
              : item.tone === "warn"
                ? "text-[var(--m2-warn)]"
                : item.tone === "ok"
                  ? "text-[var(--m2-ok)]"
                  : "text-[var(--m2-ink)]";
          return (
            <div
              key={`${item.label}-${idx}`}
              className="flex min-w-0 flex-col rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3 py-2.5 sm:min-w-[132px] sm:px-4 sm:py-3"
            >
              <span className="truncate text-[11px] text-[var(--m2-ink-3)]">{item.label}</span>
              <span className={`mt-1 truncate text-base font-semibold sm:text-lg ${valColor}`}>{String(item.value)}</span>
            </div>
          );
        })}
      </div>
      );
    },

    FilterDial: ({ props }) => {
      const { set } = useStateStore();
      const { execute } = useActions();
      const mediaType = (useStateValue<string>("/filters/mediaType") ?? "all") as DialMediaTypeFilter;
      const onlyUnwatched = Boolean(useStateValue<boolean>("/filters/onlyUnwatched"));
      const mood = (useStateValue<string>("/filters/mood") ?? "all") as SpaceMood;
      const maxRuntimeMinutes = useStateValue<number | null>("/filters/maxRuntimeMinutes") ?? null;
      const sortBy = (useStateValue<string>("/filters/sortBy") ?? "default") as SpaceSortBy;
      const effectiveFilters = useStateValue<SpaceFilterSpec>("/derived/effectiveFilters") ?? {};
      const clearedKeys = useStateValue<string[]>("/filters/clearedKeys") ?? [];
      const isDirtyFromPreset = Boolean(useStateValue<boolean>("/derived/isDirtyFromPreset"));

      const toggleClearKey = (key: string) => {
        if (key === "mediaTypes") {
          set("/filters/mediaType", "all");
          set("/ui/leadIdx", 0);
          return;
        }
        if (key === "onlyUnwatched") {
          set("/filters/onlyUnwatched", false);
          set("/ui/leadIdx", 0);
          return;
        }
        if (key === "mood") {
          set("/filters/mood", "all");
          set("/ui/leadIdx", 0);
          return;
        }
        if (key === "maxRuntimeMinutes") {
          set("/filters/maxRuntimeMinutes", null);
          set("/ui/leadIdx", 0);
          return;
        }
        if (key === "sortBy") {
          set("/filters/sortBy", "default");
          set("/ui/leadIdx", 0);
          return;
        }
        const next = clearedKeys.includes(key) ? clearedKeys : [...clearedKeys, key];
        set("/filters/clearedKeys", next);
        set("/ui/leadIdx", 0);
      };

      const showMood = props.showMood !== false;
      const showRuntime = props.showRuntime !== false;
      const hasPopoverFilters =
        Boolean(showMood || showRuntime || props.showUnwatched || props.showSort);

      const activeChips: Array<{ key: string; label: string }> = [];
      if (effectiveFilters.mediaTypes && effectiveFilters.mediaTypes.length > 1) {
        const typeNames = effectiveFilters.mediaTypes
          .map((t) => (t === "movie" ? "电影" : t === "tv" ? "剧集" : "动画"))
          .join("/");
        activeChips.push({ key: "mediaTypes", label: `仅${typeNames}` });
      }
      if (onlyUnwatched) activeChips.push({ key: "onlyUnwatched", label: "只看未看" });
      if (mood !== "all") activeChips.push({ key: "mood", label: SPACE_MOOD_LABELS[mood] });
      if (typeof maxRuntimeMinutes === "number" && maxRuntimeMinutes > 0) {
        activeChips.push({
          key: "maxRuntimeMinutes",
          label: maxRuntimeMinutes === 130 ? "2 小时内" : `${maxRuntimeMinutes} 分钟内`,
        });
      }
      if (sortBy !== "default") {
        const sortLabel =
          sortBy === "year_desc"
            ? "最新年份"
            : sortBy === "year_asc"
              ? "经典老片"
              : "缺集优先";
        activeChips.push({ key: "sortBy", label: sortLabel });
      }
      if (effectiveFilters.minYear) activeChips.push({ key: "minYear", label: `${effectiveFilters.minYear} 年起` });
      if (effectiveFilters.maxYear) activeChips.push({ key: "maxYear", label: `${effectiveFilters.maxYear} 年前` });
      if (effectiveFilters.onlyComplete) activeChips.push({ key: "onlyComplete", label: "仅已收齐" });
      if (effectiveFilters.onlyAiring) activeChips.push({ key: "onlyAiring", label: "仅追更中" });
      if (effectiveFilters.onlyPartial) activeChips.push({ key: "onlyPartial", label: "有缺集" });
      if (effectiveFilters.onlyReserved) activeChips.push({ key: "onlyReserved", label: "仅上映守候" });
      if (effectiveFilters.onlyInProgress) activeChips.push({ key: "onlyInProgress", label: "仅正在追看" });
      if (effectiveFilters.keywords?.length) {
        activeChips.push({ key: "keywords", label: `包含：${effectiveFilters.keywords.slice(0, 2).join("/")}` });
      }
      if (effectiveFilters.excludeKeywords?.length) {
        activeChips.push({
          key: "excludeKeywords",
          label: `避雷：${effectiveFilters.excludeKeywords.slice(0, 2).join("/")}`,
        });
      }

      const activePopoverCount =
        (onlyUnwatched ? 1 : 0) +
        (mood !== "all" ? 1 : 0) +
        (typeof maxRuntimeMinutes === "number" && maxRuntimeMinutes > 0 ? 1 : 0) +
        (sortBy !== "default" ? 1 : 0);

      return (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {props.showMediaType ? (
              <div
                className="inline-flex max-w-full flex-wrap items-center gap-[2px] rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-[3px] sm:flex-nowrap"
                role="group"
                aria-label="筛选影片类型"
              >
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "movie", label: "电影" },
                    { id: "tv", label: "剧集" },
                    { id: "anime", label: "动画" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={mediaType === opt.id}
                    onClick={() => {
                      set("/filters/mediaType", opt.id);
                      set("/ui/leadIdx", 0);
                    }}
                    className={`h-[28px] cursor-pointer whitespace-nowrap rounded-full px-2.5 text-xs font-medium transition-[background-color,color] duration-150 sm:px-3 ${
                      mediaType === opt.id
                        ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                        : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}

            {/* Active removable chips ONLY — zero idle decorative rule clutter */}
            {props.showRules && activeChips.length > 0
              ? activeChips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => toggleClearKey(chip.key)}
                    title="点击移除这条筛选"
                    className="inline-flex h-[30px] max-w-full cursor-pointer items-center gap-1 rounded-full border border-[var(--m2-accent)]/35 bg-[var(--m2-accent-soft)] px-2.5 text-xs font-medium text-[var(--m2-accent-text)] transition-opacity hover:opacity-85"
                  >
                    <span className="truncate">{chip.label}</span>
                    <X size={11} className="shrink-0" aria-hidden="true" />
                  </button>
                ))
              : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isDirtyFromPreset ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void execute({ action: "resetFilters", params: { mode: "preset" } })}
              >
                <RotateCcw size={12} aria-hidden="true" />
                还原
              </Button>
            ) : null}

            {hasPopoverFilters ? (
              <Popover.Root>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    data-testid="space-filter-trigger"
                    aria-label="展开筛选与排序"
                    className={`inline-flex h-[34px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                      activePopoverCount > 0
                        ? "border-[var(--m2-accent)]/40 bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                        : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:border-[var(--m2-rule-strong)] hover:text-[var(--m2-ink)]"
                    }`}
                  >
                    <SlidersHorizontal size={13} aria-hidden="true" />
                    <span>筛选</span>
                    {activePopoverCount > 0 ? (
                      <span className="m2-tabular inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--m2-accent)] px-1 text-[10px] font-semibold text-[var(--m2-accent-ink)]">
                        {activePopoverCount}
                      </span>
                    ) : null}
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    side="bottom"
                    align="end"
                    sideOffset={8}
                    collisionPadding={16}
                    className="z-[520] flex w-[min(360px,calc(100vw-32px))] flex-col gap-4 rounded-[20px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-4 shadow-[var(--m2-shadow-overlay)]"
                  >
                    {showMood ? (
                      <div className="flex flex-col gap-2">
                        <span className="text-[11px] font-medium text-[var(--m2-ink-3)]">观影气氛</span>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label="筛选观影气氛">
                          {(
                            [
                              { id: "all", label: "全部气氛" },
                              { id: "relax", label: SPACE_MOOD_LABELS.relax },
                              { id: "thrill", label: SPACE_MOOD_LABELS.thrill },
                              { id: "scifi", label: SPACE_MOOD_LABELS.scifi },
                              { id: "warm", label: SPACE_MOOD_LABELS.warm },
                            ] as const
                          ).map((opt) => {
                            const active = mood === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                  set("/filters/mood", opt.id);
                                  set("/ui/leadIdx", 0);
                                }}
                                className={`h-[30px] cursor-pointer whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                                  active
                                    ? opt.id === "all"
                                      ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                                      : "border-[var(--m2-accent)]/40 bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    {showRuntime ? (
                      <div className="flex flex-col gap-2">
                        <span className="text-[11px] font-medium text-[var(--m2-ink-3)]">片长上限</span>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label="筛选片长上限">
                          {(
                            [
                              { value: null, label: "不限时" },
                              { value: 100, label: "100 分钟内" },
                              { value: 130, label: "2 小时内" },
                            ] as const
                          ).map((opt) => {
                            const active = maxRuntimeMinutes === opt.value;
                            return (
                              <button
                                key={String(opt.value)}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                  set("/filters/maxRuntimeMinutes", opt.value);
                                  set("/ui/leadIdx", 0);
                                }}
                                className={`inline-flex h-[30px] cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                                  active
                                    ? opt.value === null
                                      ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                                      : "border-[var(--m2-accent)]/40 bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                                }`}
                              >
                                {opt.value !== null ? <Clock size={11} aria-hidden="true" /> : null}
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] pt-3">
                      {props.showUnwatched ? (
                        <button
                          type="button"
                          aria-pressed={onlyUnwatched}
                          onClick={() => {
                            set("/filters/onlyUnwatched", !onlyUnwatched);
                            set("/ui/leadIdx", 0);
                          }}
                          className={`inline-flex h-[32px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                            onlyUnwatched
                              ? "border-[var(--m2-accent)]/40 bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                              : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          <Eye size={13} aria-hidden="true" />
                          只看未看
                        </button>
                      ) : <span />}

                      {props.showSort ? (
                        <select
                          aria-label="排序方式"
                          value={sortBy}
                          onChange={(e) => {
                            set("/filters/sortBy", e.target.value);
                            set("/ui/leadIdx", 0);
                          }}
                          className="h-[32px] cursor-pointer rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3 text-xs text-[var(--m2-ink-2)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
                        >
                          <option value="default">智能排序</option>
                          <option value="year_desc">最新年份优先</option>
                          <option value="year_asc">经典老片优先</option>
                          <option value="missing_desc">缺集待补优先</option>
                        </select>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] pt-2.5">
                      {activePopoverCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => void execute({ action: "resetFilters", params: { mode: "clear" } })}
                          className="cursor-pointer text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                        >
                          清除全部筛选
                        </button>
                      ) : (
                        <span className="text-[11px] text-[var(--m2-ink-3)]">即时筛选片库</span>
                      )}
                      <Popover.Close asChild>
                        <Button type="button" variant="secondary" size="sm">
                          完成
                        </Button>
                      </Popover.Close>
                    </div>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            ) : null}
          </div>
        </div>
      );
    },

    ScreeningSpotlight: ({ props }) => {
      const { set } = useStateStore();
      const { execute } = useActions();
      const dataset = (useStateValue<CinemaPosterEntry[]>(`/datasets/${props.dataset}`) ?? []);
      const leadIdx = useStateValue<number>("/ui/leadIdx") ?? 0;
      const queueExpanded = Boolean(useStateValue<boolean>("/ui/queueExpanded"));
      const playedKeys = useStateValue<string[]>("/playedKeys") ?? [];
      const hasMatchedEmptyCallout = Boolean(useStateValue<boolean>("/derived/hasMatchedEmptyCallout"));
      const hasActiveFilters = Boolean(useStateValue<boolean>("/derived/hasActiveFilters"));
      const effectiveFilters = useStateValue<SpaceFilterSpec>("/derived/effectiveFilters") ?? {};
      const playedSet = useMemo(() => new Set(playedKeys), [playedKeys]);

      const safeIdx = dataset.length > 0 ? Math.min(leadIdx, dataset.length - 1) : 0;
      const lead = dataset[safeIdx];
      const remainingEntries = dataset.filter((_, i) => i !== safeIdx);
      const hasMoreQueue = remainingEntries.length > 6;
      const queue = queueExpanded ? remainingEntries : remainingEntries.slice(0, 6);

      if (!lead) {
        // When the Spec already includes a dedicated empty-state CalloutCard for `/stats/matchedCount === 0`,
        // defer to that single CalloutCard so users never see duplicate stacked empty boxes.
        if (props.dataset === "matched" && hasMatchedEmptyCallout) {
          return null;
        }
        return (
          <div className="flex flex-col items-start gap-3.5 rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:p-7">
            <p className="m-0 text-sm leading-relaxed text-[var(--m2-ink-2)]">
              {props.emptyHint || "当前条件下片库里暂无现片，可以清空筛选或让影伴帮你补几部。"}
            </p>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">
              {props.dataset === "matched" && hasActiveFilters ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void execute({ action: "resetFilters", params: { mode: "clear" } })}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  清除筛选
                </Button>
              ) : null}
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  void execute({
                    action: "askMuse",
                    params: { prompt: "当前空间没有匹配的现片，请根据我的口味推荐 3 部高分作品" },
                  })
                }
              >
                <Sparkles size={13} aria-hidden="true" />
                让影伴挑几部
              </Button>
            </div>
          </div>
        );
      }

      const backdrop = tmdbImageUrl(lead.backdropPath ?? lead.posterPath, "w1280");
      const leadKey = `${lead.type === "movie" ? "movie" : "tv"}:${lead.tmdbId}`;
      const isWatched = playedSet.has(leadKey);
      const isPlayable = lead.obtainedEpisodes > 0;
      const runtimeFilterActive =
        typeof effectiveFilters.maxRuntimeMinutes === "number" && effectiveFilters.maxRuntimeMinutes > 0;

      return (
        <div className={`grid grid-cols-1 gap-6 ${props.showQueue ? "lg:grid-cols-[7fr_5fr]" : ""}`}>
          <div className="relative flex min-h-[300px] flex-col justify-end overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] sm:min-h-[380px]">
            {backdrop ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={backdrop}
                alt={lead.title}
                className="absolute inset-0 h-full w-full object-cover object-[center_22%]"
              />
            ) : null}
            <div className="m2-hero-scrim-bottom" aria-hidden="true" />
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[62%] bg-gradient-to-t from-[var(--m2-paper)] via-[color-mix(in_oklch,var(--m2-paper)_72%,transparent)] to-transparent sm:hidden"
              aria-hidden="true"
            />
            <div className="relative z-10 flex flex-col gap-3 p-5 sm:p-7">
              <div className="m2-tabular flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--m2-ink-2)]">
                <span>{lead.year}</span>
                <span>·</span>
                <span>{lead.type === "movie" ? "电影" : `共 ${lead.seasonCount} 季`}</span>
                {lead.runtimeMinutes ? (
                  <>
                    <span>·</span>
                    <span>{lead.runtimeMinutes} 分钟</span>
                  </>
                ) : runtimeFilterActive ? (
                  <>
                    <span>·</span>
                    <span className="text-[var(--m2-ink-3)]">片长待补</span>
                  </>
                ) : null}
                <span>·</span>
                <span className={isPlayable ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-warn)]"}>
                  {isPlayable
                    ? isWatched
                      ? "已看过 · 可重温"
                      : "片库现片 · 随时可播"
                    : lead.state === "reserved"
                      ? "上映预定 · 等待片源"
                      : "片源待获取"}
                </span>
              </div>
              <h3 className="m2-display m-0 text-[24px] font-semibold leading-[1.12] tracking-[-0.025em] text-[var(--m2-ink)] sm:text-[32px]">
                {lead.title}
              </h3>
              <p className="m-0 line-clamp-2 max-w-[52ch] text-[14px] leading-relaxed text-[var(--m2-ink-2)]">
                {lead.overview ||
                  (isPlayable
                    ? "已在你的私人片库准备就绪，点开即可直接播放。"
                    : "尚未获取可播片源，点开查看片源进度或发起补齐。")}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2.5">
                {isPlayable ? (
                  <Button
                    variant="primary"
                    onClick={() =>
                      void execute({
                        action: "openMedia",
                        params: { tmdbId: lead.tmdbId, mediaType: lead.type, autoPlay: true },
                      })
                    }
                  >
                    <Play size={14} fill="currentColor" aria-hidden="true" />
                    立即播放
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    onClick={() =>
                      void execute({
                        action: "openMedia",
                        params: { tmdbId: lead.tmdbId, mediaType: lead.type, autoPlay: false },
                      })
                    }
                  >
                    <Film size={14} aria-hidden="true" />
                    查看片源 / 补齐
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() =>
                    void execute({
                      action: "markWatched",
                      params: { tmdbId: lead.tmdbId, mediaType: lead.type, played: !isWatched },
                    })
                  }
                >
                  <Check size={14} aria-hidden="true" />
                  {isWatched ? "标为未看" : "标为已看"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() =>
                    void execute({
                      action: "askMuse",
                      params: { prompt: `聊聊《${lead.title}》值不值得今晚看，或者有没有类似风格推荐？` },
                    })
                  }
                >
                  <Sparkles size={13} aria-hidden="true" />
                  问影伴
                </Button>
              </div>
            </div>
          </div>

          {props.showQueue ? (
            <div className="flex flex-col gap-1">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--m2-ink-3)]">
                <span>备选片单</span>
                <span className="m2-tabular">共 {dataset.length} 部匹配</span>
              </div>
              {queue.map((item) => {
                const thumb = tmdbImageUrl(item.posterPath, "w342");
                const idxInDataset = dataset.indexOf(item);
                const itemWatched = playedSet.has(`${item.type === "movie" ? "movie" : "tv"}:${item.tmdbId}`);
                return (
                  <button
                    key={`${item.type}-${item.tmdbId}`}
                    type="button"
                    onClick={() => set("/ui/leadIdx", idxInDataset >= 0 ? idxInDataset : 0)}
                    className="group grid w-full cursor-pointer grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] p-2.5 text-left transition-colors duration-150 hover:bg-[var(--m2-paper-1)]"
                  >
                    {thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={thumb}
                        alt={item.title}
                        className="h-[64px] w-[44px] rounded-[6px] bg-[var(--m2-paper-2)] object-cover"
                      />
                    ) : (
                      <div className="flex h-[64px] w-[44px] items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                        <Film size={14} aria-hidden="true" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-medium text-[var(--m2-ink)]">{item.title}</div>
                      <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-3)]">
                        {item.year} · {item.type === "movie" ? "电影" : `${item.seasonCount} 季`}
                        {itemWatched ? " · 已看" : ""}
                        {item.obtainedEpisodes === 0 ? " · 待获取" : ""}
                      </div>
                    </div>
                    <span className="text-xs text-[var(--m2-ink-3)] transition-opacity duration-150 focus-visible:opacity-100 sm:opacity-75 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100">
                      推到首位
                    </span>
                  </button>
                );
              })}
              {hasMoreQueue ? (
                <button
                  type="button"
                  onClick={() => set("/ui/queueExpanded", !queueExpanded)}
                  className="mt-1.5 inline-flex w-full cursor-pointer items-center justify-center rounded-[10px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3 py-2 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                >
                  {queueExpanded ? "收起" : `展开全部 (${dataset.length} 部)`}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    },

    PosterShelf: ({ props }) => {
      const { execute } = useActions();
      const dataset = (useStateValue<CinemaPosterEntry[]>(`/datasets/${props.dataset}`) ?? []).slice(
        0,
        props.limit ?? 18,
      );
      const playedKeys = useStateValue<string[]>("/playedKeys") ?? [];
      const inProgressKeys = useStateValue<string[]>("/inProgressKeys") ?? [];
      const hasMatchedEmptyCallout = Boolean(useStateValue<boolean>("/derived/hasMatchedEmptyCallout"));
      const primaryMatchedEmptyTarget = useStateValue<"spotlight" | "shelf" | null>(
        "/derived/primaryMatchedEmptyTarget",
      );
      const hasActiveFilters = Boolean(useStateValue<boolean>("/derived/hasActiveFilters"));
      const playedSet = useMemo(() => new Set(playedKeys), [playedKeys]);
      const inProgSet = useMemo(() => new Set(inProgressKeys), [inProgressKeys]);

      if (
        dataset.length === 0 &&
        props.dataset === "matched" &&
        (hasMatchedEmptyCallout || primaryMatchedEmptyTarget !== "shelf")
      ) {
        return null;
      }

      return (
        <section className="m2-shelf-container flex flex-col gap-3">
          {props.title ? (
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 text-sm font-semibold text-[var(--m2-ink)]">{props.title}</h3>
              <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{dataset.length} 部</span>
            </div>
          ) : null}

          {dataset.length === 0 ? (
            <div className="flex flex-col items-start gap-3 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 py-5 text-xs text-[var(--m2-ink-2)] sm:flex-row sm:items-center sm:justify-between sm:px-5 sm:py-6">
              <span className="leading-relaxed">{props.emptyHint || "该分组下暂时没有影片。"}</span>
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">
                {props.dataset === "matched" && hasActiveFilters ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void execute({ action: "resetFilters", params: { mode: "clear" } })}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    清除筛选
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() =>
                    void execute({
                      action: "askMuse",
                      params: { prompt: `帮我找几部适合放进「${props.title || "这个片单"}」的影片` },
                    })
                  }
                >
                  <Sparkles size={12} aria-hidden="true" />
                  让影伴推荐
                </Button>
              </div>
            </div>
          ) : (
            <div
              className={`m2-shelf-grid ${
                props.columns === 4 ? "m2-shelf-grid-4" : "m2-shelf-grid-6"
              }`}
            >
              {dataset.map((entry) => {
                const poster = tmdbImageUrl(entry.posterPath, "w342");
                const k = `${entry.type === "movie" ? "movie" : "tv"}:${entry.tmdbId}`;
                const watched = playedSet.has(k);
                const watching = inProgSet.has(k);
                return (
                  <div
                    key={`${entry.type}-${entry.tmdbId}`}
                    role="group"
                    aria-label={entry.title}
                    className="m2-poster-card group relative flex min-w-0 flex-col gap-2.5 text-left"
                  >
                    <div className="relative aspect-[2/3] w-full overflow-hidden rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] transition-[border-color] duration-150 group-hover:border-[var(--m2-rule-strong)]">
                      <button
                        type="button"
                        onClick={() =>
                          void execute({
                            action: "openMedia",
                            params: { tmdbId: entry.tmdbId, mediaType: entry.type },
                          })
                        }
                        aria-label={`查看《${entry.title}》详情`}
                        className="block h-full w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                      >
                        {poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={poster}
                            alt={entry.title}
                            className="h-full w-full object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-[var(--m2-ink-3)]">
                            <Film size={22} aria-hidden="true" />
                            <span className="line-clamp-2 text-xs font-medium">{entry.title}</span>
                          </div>
                        )}
                        {/* Hover Play CTA matching main cinema library */}
                        <div className="m2-poster-hover" aria-hidden="true">
                          <span className="text-xs font-medium text-[var(--m2-ink)]">
                            {entry.type === "movie" ? "查看详情" : "选集播放"}
                          </span>
                          <span className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] shadow-[var(--m2-shadow-subtle)]">
                            <Play size={13} fill="currentColor" />
                          </span>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void execute({
                            action: "askMuse",
                            params: {
                              prompt: `聊聊《${entry.title}》（${entry.year}），这部值得今晚看吗？`,
                            },
                          });
                        }}
                        title={`向影伴了解《${entry.title}》`}
                        aria-label={`问影伴关于《${entry.title}》`}
                        className="absolute top-2 left-2 z-10 inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-black/75 px-2 text-[10px] font-medium text-white/90 opacity-0 backdrop-blur-sm transition-opacity duration-150 hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-90"
                      >
                        <Sparkles size={10} className="text-[var(--m2-accent)]" aria-hidden="true" />
                        <span>问影伴</span>
                      </button>
                      {watched ? (
                        <span className="pointer-events-none absolute top-2 right-2 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ok)] backdrop-blur-sm">
                          已看
                        </span>
                      ) : watching ? (
                        <span className="pointer-events-none absolute top-2 right-2 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-medium text-[var(--m2-accent)] backdrop-blur-sm">
                          在看
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void execute({
                          action: "openMedia",
                          params: { tmdbId: entry.tmdbId, mediaType: entry.type },
                        })
                      }
                      className="min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left"
                    >
                      <div className="truncate text-[13px] font-medium leading-[1.35] text-[var(--m2-ink)]">
                        {entry.title}
                      </div>
                      <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                        {entry.year} · {entry.type === "movie" ? "电影" : `${entry.seasonCount} 季`}
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      );
    },

    AiringRail: ({ props }) => {
      const { execute } = useActions();
      const scheduleDays = useStateValue<SpaceScheduleDay[]>("/datasets/scheduleDays") ?? [];
      const airingShows = useStateValue<CinemaPosterEntry[]>("/datasets/airing") ?? [];
      const partialTitles = useStateValue<CinemaPosterEntry[]>("/datasets/partial") ?? [];
      const reservedMovies = useStateValue<CinemaPosterEntry[]>("/datasets/reserved") ?? [];
      const scheduleSettings =
        useStateValue<SpaceScheduleSettings>("/scheduleSettings") ?? DEFAULT_SCHEDULE_SETTINGS;
      const pausedChaseKeys = useStateValue<string[]>("/pausedChaseKeys") ?? [];
      const pausedChaseSet = useMemo(() => new Set(pausedChaseKeys), [pausedChaseKeys]);
      const hasCustomSelectionPref = Boolean(scheduleSettings.hasCustomSelectionPreference);
      const qualityBadge = hasCustomSelectionPref
        ? "自定义选源生效"
        : formatQualityWatchBadge(scheduleSettings.qualityPreference);

      return (
        <div className="flex flex-col gap-6">
          {/* Real HD Watch & Daily Patrol Control Strip (高清守候与自动巡检设置) */}
          <div className="flex flex-col gap-2 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--m2-ink)]">
                  <Sparkles size={13} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                  高清守候
                </span>
                <div
                  className="inline-flex flex-wrap items-center gap-1"
                  role="group"
                  aria-label="切换高清守候画质偏好"
                >
                  {(
                    [
                      { key: "high", label: "4K 优先" },
                      { key: "medium", label: "1080p 优先" },
                      { key: "any", label: "不限画质" },
                    ] as const
                  ).map((opt) => {
                    const active = !hasCustomSelectionPref && scheduleSettings.qualityPreference === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        disabled={hasCustomSelectionPref}
                        aria-pressed={active}
                        title={
                          hasCustomSelectionPref
                            ? "已由影伴选源规则接管，点右侧去和影伴调整"
                            : undefined
                        }
                        onClick={() =>
                          void execute({
                            action: "setQualityPreference",
                            params: { quality: opt.key },
                          })
                        }
                        className={`h-[28px] whitespace-nowrap rounded-full border px-2.5 text-xs font-medium transition-colors ${
                          hasCustomSelectionPref
                            ? "cursor-not-allowed border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] text-[var(--m2-ink-3)] opacity-55"
                            : active
                              ? "cursor-pointer border-[var(--m2-accent)]/40 bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                              : "cursor-pointer border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--m2-ink-3)]">
                <span className="m2-tabular inline-flex items-center gap-1">
                  <Clock size={12} aria-hidden="true" />
                  每日 {scheduleSettings.dailySweepTimes.join(" / ")} 自动追更
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void execute({ action: "navigate", params: { path: "/settings?tab=patrol" } })
                  }
                  className="cursor-pointer font-medium text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                >
                  调整排程 →
                </button>
              </div>
            </div>

            {hasCustomSelectionPref ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] pt-2 text-xs text-[var(--m2-ink-2)]">
                <span className="min-w-0 truncate">
                  {scheduleSettings.customSelectionPreview
                    ? `当前由影伴选源规则接管（${scheduleSettings.customSelectionPreview}${scheduleSettings.customSelectionPreview.length >= 48 ? "…" : ""}）`
                    : "当前由影伴选源规则接管"}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void execute({ action: "navigate", params: { path: "/muse" } })
                  }
                  className="shrink-0 cursor-pointer font-medium text-[var(--m2-accent-text)] hover:underline"
                >
                  去和影伴调整 →
                </button>
              </div>
            ) : null}
          </div>

          {/* Real 7-day Calendar derived strictly from EpisodeState.airDate & MediaTitle.releaseDate */}
          {props.showWeekStrip ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
              {scheduleDays.map((day) => (
                <div
                  key={day.dateIso}
                  className={`flex min-h-[120px] min-w-0 flex-col gap-2 rounded-[16px] border p-3.5 ${
                    day.isToday
                      ? "border-[var(--m2-accent)]/50 bg-[var(--m2-paper-2)]"
                      : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]"
                  }`}
                >
                  <div className="flex items-baseline justify-between">
                    <span
                      className={`text-xs font-semibold ${
                        day.isToday ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-ink-2)]"
                      }`}
                    >
                      {day.weekdayLabel}
                    </span>
                    <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{day.dayNumber}日</span>
                  </div>
                  {day.events.length === 0 ? (
                    <div className="mt-auto text-[11px] text-[var(--m2-ink-3)]">暂无排期更新</div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {day.events.slice(0, 3).map((ev, i) => (
                        <button
                          key={`${ev.mediaType}-${ev.tmdbId}-${ev.badge}-${i}`}
                          type="button"
                          onClick={() =>
                            void execute({
                              action: "openMedia",
                              params: { tmdbId: ev.tmdbId, mediaType: ev.mediaType },
                            })
                          }
                          className="cursor-pointer rounded-[8px] bg-[var(--m2-paper)]/80 px-2 py-1.5 text-left text-[11px] hover:bg-[var(--m2-paper-3)]"
                        >
                          <div className="truncate font-medium text-[var(--m2-ink)]">{ev.title}</div>
                          <div className="m2-tabular mt-0.5 flex items-center justify-between gap-1 text-[10px] text-[var(--m2-ink-3)]">
                            <span>{ev.badge}</span>
                            <span className={ev.obtained ? "text-[var(--m2-ok)]" : "text-[var(--m2-warn)]"}>
                              {ev.obtained ? "已入库" : "待收"}
                            </span>
                          </div>
                        </button>
                      ))}
                      {day.events.length > 3 ? (
                        <span className="text-[10px] text-[var(--m2-ink-3)]">
                          还有 {day.events.length - 3} 项更新
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Airing Shows */}
            {props.showAiring ? (
              <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="m-0 inline-flex items-center gap-2 text-sm font-semibold text-[var(--m2-ink)]">
                    <Tv size={14} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                    正在自动追更
                  </h3>
                  <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{airingShows.length} 部</span>
                </div>
                {airingShows.length === 0 ? (
                  <p className="m-0 py-4 text-xs text-[var(--m2-ink-3)]">
                    当前片库暂无连载中剧集，点顶部搜索即可开启新剧或新番自动追更。
                  </p>
                ) : (
                  <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
                    {airingShows.map((show) => {
                      const chaseKey = `tv:${show.tmdbId}`;
                      const isAutoChasing = !pausedChaseSet.has(chaseKey);
                      return (
                        <div
                          key={`${show.type}-${show.tmdbId}`}
                          className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void execute({
                                action: "openMedia",
                                params: { tmdbId: show.tmdbId, mediaType: show.type },
                              })
                            }
                            className="min-w-0 flex-1 cursor-pointer text-left"
                          >
                            <div className="flex items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--m2-ink)] hover:text-[var(--m2-accent-text)]">
                                {show.title}
                              </span>
                              <span className="shrink-0 rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] text-[var(--m2-ink-3)]">
                                {qualityBadge}
                              </span>
                            </div>
                            <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-3)]">
                              共 {show.seasonCount} 季 · 已入库 {show.obtainedEpisodes} 集
                            </div>
                          </button>
                          <div className="flex shrink-0 items-center gap-2.5">
                            {isAutoChasing ? (
                              show.state === "partial" ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() =>
                                    void execute({
                                      action: "fillMissing",
                                      params: { tmdbId: show.tmdbId, mediaType: show.type, title: show.title },
                                    })
                                  }
                                >
                                  一键补齐
                                </Button>
                              ) : (
                                <span className="rounded-full bg-[var(--m2-ok-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--m2-ok)]">
                                  已跟至最新
                                </span>
                              )
                            ) : (
                              <span className="rounded-full bg-[var(--m2-paper-2)] px-2.5 py-0.5 text-[11px] text-[var(--m2-ink-3)]">
                                已暂停追更
                              </span>
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-checked={isAutoChasing}
                              aria-label={`${isAutoChasing ? "暂停" : "开启"}《${show.title}》自动追更`}
                              title={isAutoChasing ? "自动追更已开启（点击暂停，保留网盘文件）" : "自动追更已暂停（点击重新开启）"}
                              onClick={() =>
                                void execute({
                                  action: "toggleAutoChase",
                                  params: {
                                    tmdbId: show.tmdbId,
                                    mediaType: show.type === "anime" ? "anime" : "tv",
                                    title: show.title,
                                    enabled: !isAutoChasing,
                                  },
                                })
                              }
                              className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                                isAutoChasing
                                  ? "border-[var(--m2-accent)]/50 bg-[var(--m2-accent)]"
                                  : "border-[var(--m2-rule)] bg-[var(--m2-paper-2)]"
                              }`}
                            >
                              <span
                                className={`inline-block h-[16px] w-[16px] rounded-full bg-[var(--m2-paper)] shadow-sm transition-transform ${
                                  isAutoChasing ? "translate-x-[18px]" : "translate-x-[2px]"
                                }`}
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {/* Partial & Reserved Queue with 1-click Fill / Ask Muse */}
            {props.showPending ? (
              <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="m-0 inline-flex items-center gap-2 text-sm font-semibold text-[var(--m2-ink)]">
                    <Calendar size={14} className="text-[var(--m2-warn)]" aria-hidden="true" />
                    缺集待补与上映守候
                  </h3>
                  <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
                    {partialTitles.length + reservedMovies.length} 部
                  </span>
                </div>
                {partialTitles.length === 0 && reservedMovies.length === 0 ? (
                  <p className="m-0 py-4 text-xs text-[var(--m2-ink-3)]">
                    所有已入库影片均已收齐，暂无缺集或未上映守候项目。
                  </p>
                ) : (
                  <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
                    {partialTitles.map((item) => (
                      <div
                        key={`p-${item.type}-${item.tmdbId}`}
                        className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-1 last:pb-1"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void execute({
                              action: "openMedia",
                              params: { tmdbId: item.tmdbId, mediaType: item.type },
                            })
                          }
                          className="min-w-0 flex-1 cursor-pointer text-left"
                        >
                          <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                            {item.title}
                          </div>
                          <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-warn)]">
                            {item.type === "movie"
                              ? "电影片源待获取"
                              : item.obtainedEpisodes > 0
                                ? `部分已入库（已收 ${item.obtainedEpisodes} 集）`
                                : "剧集片源待获取"}
                          </div>
                        </button>
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "fillMissing",
                                params: { tmdbId: item.tmdbId, mediaType: item.type, title: item.title },
                              })
                            }
                          >
                            立即补齐
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "askMuse",
                                params: { prompt: `《${item.title}》还有缺集没补齐，帮我查下原因或换个片源` },
                              })
                            }
                          >
                            问影伴
                          </Button>
                        </div>
                      </div>
                    ))}
                    {reservedMovies.map((item) => (
                      <div
                        key={`r-${item.type}-${item.tmdbId}`}
                        className="flex items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void execute({
                              action: "openMedia",
                              params: { tmdbId: item.tmdbId, mediaType: item.type },
                            })
                          }
                          className="min-w-0 flex-1 cursor-pointer text-left"
                        >
                          <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                            {item.title}
                          </div>
                          <div className="mt-0.5 text-xs text-[var(--m2-ink-3)]">上映后自动获取</div>
                        </button>
                        <span className="rounded-full bg-[var(--m2-paper-2)] px-2.5 py-0.5 text-[11px] text-[var(--m2-ink-2)]">
                          守候中
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      );
    },

    HealthPanel: ({ props }) => {
      const { execute } = useActions();
      const drives = useStateValue<SpaceDriveStatus[]>("/datasets/drives") ?? [];
      const actionable = useStateValue<SpaceNoticeItem[]>("/datasets/actionableNotices") ?? [];
      const recent = useStateValue<SpaceNoticeItem[]>("/datasets/recentNotices") ?? [];
      const notices = props.onlyActionable ? actionable : recent;

      return (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
          {props.showNotices ? (
            <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="m-0 inline-flex items-center gap-2 text-sm font-semibold text-[var(--m2-ink)]">
                  <AlertTriangle size={14} className="text-[var(--m2-warn)]" aria-hidden="true" />
                  {props.onlyActionable ? "待处理片源异常" : "片源动态与异常处理"}
                </h3>
                <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{notices.length} 条</span>
              </div>

              {notices.length === 0 ? (
                <div className="flex items-center gap-2 py-5 text-xs text-[var(--m2-ok)]">
                  <CheckCircle2 size={14} aria-hidden="true" />
                  所有近期找片与巡检均运行正常，没有需要操心的事项。
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
                  {notices.map((n) => (
                    <div key={n.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">{n.title}</span>
                          {n.tone === "warn" ? (
                            <span className="shrink-0 rounded-full bg-[var(--m2-warn-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-warn)]">
                              需留意
                            </span>
                          ) : n.tone === "muted" ? (
                            <span className="shrink-0 rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ink-3)]">
                              待片源
                            </span>
                          ) : (
                            <span className="shrink-0 rounded-full bg-[var(--m2-ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ok)]">
                              已就绪
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">{n.headline}</div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {n.isForeignWork && n.workflowRunId ? (
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "navigate",
                                params: { path: `/foreign-work/${encodeURIComponent(n.workflowRunId)}` },
                              })
                            }
                          >
                            核对并入库
                          </Button>
                        ) : null}

                        {n.canRetry && n.workflowRunId ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "retryRun",
                                params: { runId: n.workflowRunId, title: n.title },
                              })
                            }
                          >
                            <RefreshCw size={12} aria-hidden="true" />
                            重试
                          </Button>
                        ) : null}

                        {n.tone === "warn" ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "askMuse",
                                params: { prompt: `《${n.title}》巡检提示「${n.headline}」，帮我排查并换源` },
                              })
                            }
                          >
                            问影伴
                          </Button>
                        ) : null}

                        {n.tmdbId ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void execute({
                                action: "openMedia",
                                params: { tmdbId: n.tmdbId!, mediaType: n.mediaType ?? "movie" },
                              })
                            }
                          >
                            查看
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {props.showDrives ? (
            <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="m-0 inline-flex items-center gap-2 text-sm font-semibold text-[var(--m2-ink)]">
                  <HardDrive size={14} className="text-[var(--m2-ink-2)]" aria-hidden="true" />
                  网盘连接状态
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    void execute({ action: "navigate", params: { path: "/settings?tab=drives" } })
                  }
                  className="cursor-pointer text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                >
                  前往绑定 →
                </button>
              </div>
              {drives.length === 0 ? (
                <p className="m-0 py-4 text-xs text-[var(--m2-ink-3)]">
                  尚未绑定网盘，请前往设置绑定 115 / 夸克 / UC / 光鸭 / 123 / 天翼云盘。
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
                  {drives.map((d) => (
                    <div key={d.id} className="flex items-center justify-between gap-3 py-3 first:pt-1 last:pb-1">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              d.status === "frozen" ? "bg-[var(--m2-danger)]" : "bg-[var(--m2-ok)]"
                            }`}
                            aria-hidden="true"
                          />
                          <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">{d.label}</span>
                        </div>
                        <div className="mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                          {d.status === "frozen"
                            ? d.frozenReason || "登录已失效，需重新扫码"
                            : d.spaceSummary || "连接正常"}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void execute({ action: "testDrive", params: { storageId: d.id } })
                          }
                        >
                          测试连接
                        </Button>
                        {d.status === "frozen" ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void execute({ action: "navigate", params: { path: "/settings?tab=drives" } })
                            }
                          >
                            重新绑定
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      );
    },

    CalloutCard: ({ props, children, slots }) => {
      const toneCls =
        props.tone === "warn"
          ? "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)]"
          : props.tone === "accent"
            ? "border-[var(--m2-accent)]/35 bg-[var(--m2-accent-soft)]/50"
            : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]";
      const actionsNode = hasRenderableNode(slots?.actions)
        ? slots?.actions
        : hasRenderableNode(children)
          ? children
          : null;
      return (
        <div className={`flex flex-col items-start gap-3.5 rounded-[18px] border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5 ${toneCls}`}>
          <div className="w-full min-w-0 sm:flex-1">
            <div className="text-sm font-semibold text-[var(--m2-ink)]">{props.title}</div>
            <p className="mt-1 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">{props.body}</p>
          </div>
          {actionsNode ? (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">{actionsNode}</div>
          ) : null}
        </div>
      );
    },

    ActionButton: ({ props, emit }) => (
      <Button
        variant={props.variant ?? "secondary"}
        size="sm"
        onClick={() => emit("press")}
      >
        {renderActionIcon(props.icon)}
        {props.label}
      </Button>
    ),
  },
  actions: {
    openMedia: async () => undefined,
    askMuse: async () => undefined,
    fillMissing: async () => undefined,
    retryRun: async () => undefined,
    runPatrol: async () => undefined,
    testDrive: async () => undefined,
    markWatched: async () => undefined,
    resetFilters: async () => undefined,
    setQualityPreference: async () => undefined,
    toggleAutoChase: async () => undefined,
    navigate: async () => undefined,
  },
});

export function createSpaceActionHandlers(refs: {
  depsRef: { current: ActionRuntimeDeps };
  liveDataRef: { current: RuntimeLiveData };
  storeRef: { current: StateStore | null };
}) {
  const { depsRef, liveDataRef, storeRef } = refs;
  return {
    openMedia: async (params: Record<string, unknown>) => {
      const tmdbId = Number(params.tmdbId);
      const mediaType = params.mediaType as "movie" | "tv" | "anime" | undefined;
      const autoPlay = params.autoPlay === true;
      if (Number.isInteger(tmdbId) && tmdbId > 0) {
        depsRef.current.openMediaSheet({
          tmdbId,
          ...(mediaType ? { mediaType } : {}),
          ...(autoPlay ? { autoPlay: true } : {}),
        });
      }
    },

    askMuse: async (params: Record<string, unknown>) => {
      const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
      if (!prompt) return;
      if (depsRef.current.onAskMuse) {
        depsRef.current.onAskMuse(prompt);
        return;
      }
      const qs = new URLSearchParams({ ask: prompt });
      if (depsRef.current.storageId) qs.set("w", depsRef.current.storageId);
      depsRef.current.router.push(`/muse?${qs.toString()}`);
    },

    fillMissing: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      if (d.isDemo) {
        d.showToast("演示站仅展示片库，自部署后可一键补齐缺集");
        return;
      }
      const tmdbId = Number(params.tmdbId);
      const mediaType = (params.mediaType as "movie" | "tv" | "anime") ?? "tv";
      const title = typeof params.title === "string" ? params.title : "影片";
      try {
        if (mediaType !== "movie") {
          const res = await requestRemainingAction({ tmdbId, storageId: d.storageId });
          if (res.status !== "already_tracked") {
            d.showToast(res.message);
            d.refreshActivity();
            d.router.refresh();
            return;
          }
          // All seasons are already tracked -> enqueue a real intra-season missing-episode fill!
          const fillRes = await queueSpaceFillAction({
            action: "replace_source",
            tmdbId,
            mediaType,
            title,
            reason: `请优先补齐《${title}》当前缺失的已播剧集`,
            ...(d.storageId ? { storageId: d.storageId } : {}),
          });
          d.showToast(
            fillRes.ok
              ? fillRes.message || `已为《${title}》发起缺集补齐任务`
              : fillRes.message || "发起缺集补齐失败",
          );
          if (fillRes.ok) {
            d.refreshActivity();
            d.router.refresh();
          }
          return;
        }
        const movieRes = await queueSpaceFillAction({
          action: "acquire_movie",
          tmdbId,
          mediaType: "movie",
          title,
          ...(d.storageId ? { storageId: d.storageId } : {}),
        });
        d.showToast(
          movieRes.ok ? movieRes.message || "已发起获取" : movieRes.message || "发起获取失败",
        );
        if (movieRes.ok) {
          d.refreshActivity();
          d.router.refresh();
        }
      } catch {
        d.showToast("发起补齐失败，请稍后重试");
      }
    },

    retryRun: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      if (d.isDemo) {
        d.showToast("演示站只读，自部署后支持一键重试失败任务");
        return;
      }
      const runId = typeof params.runId === "string" ? params.runId : "";
      if (!runId) return;
      try {
        const resp = await fetch("/api/activity/retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId }),
        });
        const json = (await resp.json().catch(() => ({}))) as { status?: string; reason?: string; error?: string };
        if (json.status === "retried") {
          d.showToast("已重新加入后台队列");
          d.refreshActivity();
          d.router.refresh();
        } else if (json.reason === "kind_not_retriable") {
          d.showToast("此类例行巡检请直接点「立即巡检」");
        } else {
          d.showToast(json.error ?? "该任务当前无法重试（可能已在运行或已结束）");
        }
      } catch {
        d.showToast("重试请求失败，请检查网络");
      }
    },

    runPatrol: async () => {
      const d = depsRef.current;
      if (d.isDemo) {
        d.showToast("演示站只读，自部署后可随时触发全库巡检");
        return;
      }
      try {
        const res = await runPatrolNowAction();
        d.showToast(res.message ?? (res.success ? "已发起全库巡检" : "巡检暂未启动"));
        d.refreshActivity();
        d.router.refresh();
      } catch {
        d.showToast("触发巡检失败，请稍后重试");
      }
    },

    testDrive: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      if (d.isDemo) {
        d.showToast("演示站不连接真实网盘");
        return;
      }
      const targetId = typeof params.storageId === "string" ? params.storageId : "";
      if (!targetId) return;
      try {
        const res = await testStorageConnectionAction(targetId);
        d.showToast(res.message || (res.ok ? "网盘连接正常" : "网盘连接异常"));
        d.router.refresh();
      } catch {
        d.showToast("测试网盘连接失败");
      }
    },

    markWatched: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      const tmdbId = Number(params.tmdbId);
      const mediaType = (params.mediaType as "movie" | "tv" | "anime") ?? "movie";
      const played = Boolean(params.played);
      const key = `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
      const prevPlayed = liveDataRef.current.playedSet.has(key);

      const applyPlayedState = (nextPlayed: boolean) => {
        if (nextPlayed) liveDataRef.current.playedSet.add(key);
        else liveDataRef.current.playedSet.delete(key);
        d.onPlayedKeyToggle?.(key, nextPlayed);
        const curFilters = (storeRef.current?.get("/filters") as DialFilterState | undefined) ?? {};
        storeRef.current?.update(computeDerivedDatasetPatch(liveDataRef.current, curFilters));
      };

      // Optimistic update in StateStore & parent
      applyPlayedState(played);

      if (d.isDemo) {
        d.showToast(played ? "演示模式：已标为已看" : "演示模式：已标为未看");
        return;
      }
      try {
        const resp = await fetch("/api/playback/progress", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tmdbId,
            mediaType,
            seasonNumber: 1,
            episodeNumber: 1,
            positionSeconds: 0,
            durationSeconds: 0,
            played,
            ...(mediaType !== "movie" ? { applyToTitle: true } : {}),
            event: "pause",
          }),
        });
        if (resp.ok) {
          d.showToast(played ? "已标为已看" : "已恢复为未看");
        } else {
          applyPlayedState(prevPlayed);
          d.showToast("更新观看状态失败");
        }
      } catch {
        applyPlayedState(prevPlayed);
        d.showToast("网络异常，更新观看状态失败");
      }
    },

    resetFilters: async (params: Record<string, unknown>) => {
      const mode = params?.mode === "preset" ? "preset" : "clear";
      if (mode === "preset") {
        storeRef.current?.update({
          "/filters": buildInitialDialFilters(liveDataRef.current.baseFilters),
          "/ui/leadIdx": 0,
        });
        return;
      }
      storeRef.current?.update({
        "/filters": {
          mediaType: "all",
          onlyUnwatched: false,
          mood: "all",
          maxRuntimeMinutes: null,
          sortBy: "default",
          clearedKeys: [
            "minYear",
            "maxYear",
            "mood",
            "maxRuntimeMinutes",
            "keywords",
            "excludeKeywords",
            "onlyComplete",
            "onlyAiring",
            "onlyPartial",
            "onlyReserved",
            "onlyInProgress",
          ],
        },
        "/ui/leadIdx": 0,
      });
    },

    setQualityPreference: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      const raw = params.quality;
      const quality: SpaceQualityWatchMode =
        raw === "high" || raw === "medium" || raw === "any" ? raw : "any";
      const prevSettings =
        (storeRef.current?.get("/scheduleSettings") as SpaceScheduleSettings | undefined) ??
        liveDataRef.current.scheduleSettings ??
        DEFAULT_SCHEDULE_SETTINGS;
      if (prevSettings.hasCustomSelectionPreference) {
        d.showToast("当前由影伴选源规则接管，请前往影伴调整");
        return;
      }

      const applyQuality = (nextQ: SpaceQualityWatchMode) => {
        const nextSettings: SpaceScheduleSettings = { ...prevSettings, qualityPreference: nextQ };
        liveDataRef.current.scheduleSettings = nextSettings;
        storeRef.current?.update({ "/scheduleSettings": nextSettings });
      };

      applyQuality(quality);

      if (d.isDemo) {
        d.showToast(`演示模式：已预览${formatQualityWatchBadge(quality)}`);
        return;
      }
      try {
        const res = await saveQualityPreferenceAction(quality);
        if (res.success) {
          d.showToast(`已切换为「${formatQualityWatchBadge(quality)}」`);
          d.router.refresh();
        } else {
          applyQuality(prevSettings.qualityPreference);
          d.showToast(res.message || "保存画质偏好失败");
        }
      } catch {
        applyQuality(prevSettings.qualityPreference);
        d.showToast("网络异常，保存画质偏好失败");
      }
    },

    toggleAutoChase: async (params: Record<string, unknown>) => {
      const d = depsRef.current;
      const tmdbId = Number(params.tmdbId);
      const title = typeof params.title === "string" ? params.title : "该剧集";
      const enabled = Boolean(params.enabled);
      if (!Number.isInteger(tmdbId) || tmdbId <= 0) return;

      const chaseKey = `tv:${tmdbId}`;
      const prevPaused = (storeRef.current?.get("/pausedChaseKeys") as string[] | undefined) ?? [];

      const applyPaused = (nextEnabled: boolean) => {
        const nextPaused = nextEnabled
          ? prevPaused.filter((k) => k !== chaseKey)
          : prevPaused.includes(chaseKey)
            ? prevPaused
            : [...prevPaused, chaseKey];
        if (liveDataRef.current.scheduleSettings) {
          liveDataRef.current.scheduleSettings = {
            ...liveDataRef.current.scheduleSettings,
            pausedChaseKeys: nextPaused,
          };
        }
        storeRef.current?.update({ "/pausedChaseKeys": nextPaused });
      };

      applyPaused(enabled);

      if (d.isDemo) {
        d.showToast(
          enabled ? `演示模式：已开启《${title}》自动追更` : `演示模式：已暂停《${title}》自动追更`,
        );
        return;
      }

      try {
        const res = await toggleAutoChaseAction({ tmdbId, enabled });
        if (res.ok) {
          d.showToast(
            enabled
              ? `已恢复《${title}》自动追更`
              : `已暂停《${title}》自动追更（片库记录与网盘文件均保留不变）`,
          );
          d.router.refresh();
        } else {
          applyPaused(!enabled);
          d.showToast(res.message || "更新自动追更状态失败");
        }
      } catch {
        applyPaused(!enabled);
        d.showToast("操作失败，请稍后重试");
      }
    },

    navigate: async (params: Record<string, unknown>) => {
      const rawPath = typeof params.path === "string" ? params.path.trim() : "";
      if (!isSafeSpaceNavigatePath(rawPath)) {
        depsRef.current.showToast("目标页面不在允许范围内");
        return;
      }
      depsRef.current.router.push(appendWorkspaceQuery(rawPath, depsRef.current.storageId));
    },
  };
}

/**
 * Unified Live Declarative Space Renderer powered by Vercel `@json-render/core` + `@json-render/react`.
 *
 * Strictly obeys all verified `@json-render@0.23.2` engineering invariants:
 * - Controlled `StateStore` (`createStateStore`) synced via `store.update()` (NO `key` DOM remounting!).
 * - Ref-backed `useMemo(..., [])` Action handlers (closing `ActionProvider`'s stale `useState` freeze!).
 * - Module-level stable `SPACE_COMPONENT_REGISTRY` (preserving `ElementRenderer` `React.memo`).
 */
export function JsonRenderSpace(props: JsonRenderSpaceProps) {
  const { openMediaSheet, showToast, refreshActivity } = useCinemaOverlay();
  const router = useRouter();

  const playedSet = useMemo(() => new Set(props.playedKeys), [props.playedKeys]);
  const inProgressSet = useMemo(() => new Set(props.inProgressKeys), [props.inProgressKeys]);
  const emptyBehavior = useMemo(() => analyzeSpecEmptyBehavior(props.doc.spec), [props.doc.spec]);

  const liveDataRef = useRef<RuntimeLiveData>({
    libraryEntries: props.libraryEntries,
    playedSet,
    inProgressSet,
    baseFilters: props.doc.query.filters,
    emptyBehavior,
    airingShows: props.airingShows,
    partialTitles: props.partialTitles,
    reservedMovies: props.reservedMovies,
    scheduleDays: props.scheduleDays,
    scheduleSettings: props.scheduleSettings ?? DEFAULT_SCHEDULE_SETTINGS,
    drives: props.drives,
    actionableNotices: props.actionableNotices,
    recentNotices: props.recentNotices,
  });
  liveDataRef.current = {
    libraryEntries: props.libraryEntries,
    playedSet,
    inProgressSet,
    baseFilters: props.doc.query.filters,
    emptyBehavior,
    airingShows: props.airingShows,
    partialTitles: props.partialTitles,
    reservedMovies: props.reservedMovies,
    scheduleDays: props.scheduleDays,
    scheduleSettings: props.scheduleSettings ?? DEFAULT_SCHEDULE_SETTINGS,
    drives: props.drives,
    actionableNotices: props.actionableNotices,
    recentNotices: props.recentNotices,
  };

  const depsRef = useRef<ActionRuntimeDeps>({
    openMediaSheet,
    router,
    showToast,
    refreshActivity,
    storageId: props.storageId,
    isDemo: props.isDemo,
    onPlayedKeyToggle: props.onPlayedKeyToggle,
    onAskMuse: props.onAskMuse,
  });
  depsRef.current = {
    openMediaSheet,
    router,
    showToast,
    refreshActivity,
    storageId: props.storageId,
    isDemo: props.isDemo,
    onPlayedKeyToggle: props.onPlayedKeyToggle,
    onAskMuse: props.onAskMuse,
  };

  const querySignature = `${props.slug}:${JSON.stringify(props.doc.query.filters)}`;
  const emptyBehaviorSignature = `${emptyBehavior.hasMatchedEmptyCallout}:${emptyBehavior.primaryMatchedEmptyTarget ?? "none"}`;
  const safeSpecState = useMemo(
    () => stripProtectedSpaceState(props.doc.spec.state as Record<string, unknown> | undefined),
    [props.doc.spec.state],
  );
  const specStateSignature = `${props.slug}:${JSON.stringify(safeSpecState)}`;

  // Controlled `StateStore` initialized ONCE with live datasets + safe spec state defaults
  const storeRef = useRef<StateStore | null>(null);
  const prevQuerySignatureRef = useRef<string>(querySignature);
  const prevSpecStateSignatureRef = useRef<string>(specStateSignature);
  const prevEmptyBehaviorSignatureRef = useRef<string>(emptyBehaviorSignature);
  const customSpecStateKeysRef = useRef<Set<string>>(new Set(Object.keys(safeSpecState)));
  const lastFilterJsonRef = useRef<string>("");
  const isFirstEffectRef = useRef<boolean>(true);

  if (!storeRef.current) {
    const initialOverrides = buildInitialDialFilters(props.doc.query.filters);
    const store = createStateStore({
      ui: { leadIdx: 0, queueExpanded: false },
      pausedChaseKeys: props.scheduleSettings?.pausedChaseKeys ?? [],
      ...safeSpecState,
      filters: initialOverrides,
    });
    lastFilterJsonRef.current = JSON.stringify(initialOverrides);
    store.update(computeDerivedDatasetPatch(liveDataRef.current, initialOverrides));
    storeRef.current = store;
  }
  const store = storeRef.current;

  // Synchronize live server datasets, Space query changes, AND dynamic `spec.state` on Tab switch / AI rewrite!
  useEffect(() => {
    const isQueryChange = prevQuerySignatureRef.current !== querySignature;
    const isSpecStateChange = prevSpecStateSignatureRef.current !== specStateSignature;
    const isEmptyBehaviorChange = prevEmptyBehaviorSignatureRef.current !== emptyBehaviorSignature;

    // Skip redundant recomputation on initial mount (store was already hydrated synchronously above)
    if (isFirstEffectRef.current && !isQueryChange && !isSpecStateChange && !isEmptyBehaviorChange) {
      isFirstEffectRef.current = false;
      return;
    }
    isFirstEffectRef.current = false;
    prevQuerySignatureRef.current = querySignature;
    prevSpecStateSignatureRef.current = specStateSignature;
    prevEmptyBehaviorSignatureRef.current = emptyBehaviorSignature;

    const currentFilters = (store.get("/filters") as DialFilterState | undefined) ?? {};
    const nextFilters = isQueryChange
      ? buildInitialDialFilters(props.doc.query.filters)
      : currentFilters;

    const patch: Record<string, unknown> = {
      ...computeDerivedDatasetPatch(liveDataRef.current, nextFilters),
    };

    if (isSpecStateChange) {
      // Clear stale custom keys from the previous Space before merging the new Space's `spec.state`
      for (const oldKey of customSpecStateKeysRef.current) {
        if (!(oldKey in safeSpecState) && oldKey !== "ui") {
          patch[`/${oldKey}`] = undefined;
        }
      }
      for (const [k, v] of Object.entries(safeSpecState)) {
        patch[`/${k}`] = v;
      }
      customSpecStateKeysRef.current = new Set(Object.keys(safeSpecState));
    }

    if (isQueryChange) {
      patch["/filters"] = nextFilters;
      patch["/ui/leadIdx"] = 0;
      patch["/ui/queueExpanded"] = false;
      lastFilterJsonRef.current = JSON.stringify(nextFilters);
    }

    store.update(patch);
  }, [
    store,
    querySignature,
    specStateSignature,
    emptyBehaviorSignature,
    safeSpecState,
    props.doc.query.filters,
    props.libraryEntries,
    props.playedKeys,
    props.inProgressKeys,
    props.airingShows,
    props.partialTitles,
    props.reservedMovies,
    props.scheduleDays,
    props.scheduleSettings,
    props.drives,
    props.actionableNotices,
    props.recentNotices,
  ]);

  // Subscribe to `/filters/*` changes inside `StateStore` to recompute `/datasets/matched` instantaneously!
  useEffect(() => {
    return store.subscribe(() => {
      const f = (store.get("/filters") as DialFilterState | undefined) ?? {};
      const sig = JSON.stringify(f);
      if (sig === lastFilterJsonRef.current) return;
      lastFilterJsonRef.current = sig;
      store.update(computeDerivedDatasetPatch(liveDataRef.current, f));
    });
  }, [store]);

  // Stable ref-backed Action handlers — NEVER stale despite `ActionProvider`'s `useState(initialHandlers)`!
  const actionHandlers = useMemo(
    () => createSpaceActionHandlers({ depsRef, liveDataRef, storeRef }),
    [],
  );

  return (
    <JSONUIProvider
      store={store}
      registry={SPACE_COMPONENT_REGISTRY}
      handlers={actionHandlers}
    >
      <Renderer spec={props.doc.spec} registry={SPACE_COMPONENT_REGISTRY} />
    </JSONUIProvider>
  );
}
