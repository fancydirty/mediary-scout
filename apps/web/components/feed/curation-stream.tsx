"use client";

import { useEffect, useState } from "react";
import {
  Download,
  Film,
  Heart,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type {
  CollectionItemLiveStatus,
  CollectionView,
} from "../../lib/feed/collections";
import type {
  CueEditionUnitWithStatus,
  CueEditionView,
} from "../../lib/feed/edition";
import { hiddenByFeedback } from "../../lib/feed/edition-feedback";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import type { FeedPageData } from "../../lib/feed/feed-server-data";
import { CurationPreferences } from "./curation-preferences";
import { Button } from "../ui/button";
import { CueFace } from "../mediary-brand";
import type { SideChatTopic } from "./feed-side-chat";

export interface DirectAcquireTarget {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number | null | undefined;
  posterPath?: string | null | undefined;
}

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

type CurationLocal = { revision: string; edition: CueEditionView | null; off?: boolean };

/** Picks show only while the server says on and this revision has not
 * learned from `/api/feed/edition` that another device switched them off. */
export function showsCuePicks(local: CurationLocal | null, revision: string, enabled: boolean): boolean {
  return enabled && !(local?.revision === revision && local.off);
}

/** A new server value for the switch supersedes an "off" learned locally, so
 * switching back on is never masked by the previous round's leftover. */
export function afterServerSwitch<T extends CurationLocal>(local: T | null, previous: boolean, enabled: boolean): T | null {
  return previous !== enabled && local?.off ? null : local;
}

export function CurationStream({
  initialEdition,
  editionRevision = "",
  editionNeedsLazyLoad,
  autoRecommendationsEnabled = true,
  collections,
  proactiveDoc,
  storageId,
  isDemo,
  busyAcquireKeys,
  queuedAcquireKeys,
  libraryStatus,
  onAcquireSingle,
  onAcquireBatch,
  onOpenCreateCollection,
  onOpenEditCollection,
  onDeleteCollection,
  onProactiveDocSaved,
  onOpenSideChat,
  onAutoRecommendationsOff,
}: {
  initialEdition: CueEditionView | null;
  editionRevision?: string | undefined;
  editionNeedsLazyLoad: boolean;
  /** 设置 → 自动选片推荐. Off: no picks section and no `/api/feed/edition` request. */
  autoRecommendationsEnabled?: boolean | undefined;
  collections: readonly CollectionView[];
  proactiveDoc: FeedPageData["proactiveDoc"];
  storageId?: string | undefined;
  isDemo: boolean;
  busyAcquireKeys: ReadonlySet<string>;
  queuedAcquireKeys: ReadonlySet<string>;
  libraryStatus?: FeedPageData["libraryStatus"];
  onAcquireSingle: (target: DirectAcquireTarget) => Promise<void>;
  onAcquireBatch: (targets: readonly DirectAcquireTarget[], collectionTitle: string) => Promise<void>;
  onOpenCreateCollection: () => void;
  onOpenEditCollection: (collection: CollectionView) => void;
  onDeleteCollection: (slug: string, title: string) => Promise<void>;
  onProactiveDocSaved: (doc: FeedPageData["proactiveDoc"]) => void;
  onOpenSideChat: (topic: SideChatTopic) => void;
  /** The API reported the switch off while this page still showed it on. */
  onAutoRecommendationsOff?: (() => void) | undefined;
}) {
  const { openMediaSheet, showToast } = useCinemaOverlay();
  const [local, setLocal] = useState<CurationLocal | null>(null);
  const [seenEnabled, setSeenEnabled] = useState(autoRecommendationsEnabled);
  if (seenEnabled !== autoRecommendationsEnabled) {
    setSeenEnabled(autoRecommendationsEnabled);
    setLocal(current => afterServerSwitch(current, seenEnabled, autoRecommendationsEnabled));
  }
  const hasLocal = local?.revision === editionRevision;
  // Another device may switch the picks off before this page refreshes.
  const showPicks = showsCuePicks(local, editionRevision, autoRecommendationsEnabled);
  const edition = hasLocal ? local.edition : initialEdition;
  const loadingInitialEdition = showPicks && !hasLocal && editionNeedsLazyLoad && !initialEdition;
  const [savingFeedback, setSavingFeedback] = useState(false);
  const [refreshingEdition, setRefreshingEdition] = useState(false);
  const [likedKeys, setLikedKeys] = useState<Set<string>>(new Set());
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(new Set());
  const [prefsModalOpen, setPrefsModalOpen] = useState(false);
  const [batchBusySlug, setBatchBusySlug] = useState<string | null>(null);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);

  useEffect(() => {
    if (!loadingInitialEdition) return;
    const ctrl = new AbortController();
    const qs = storageId ? `?w=${encodeURIComponent(storageId)}` : "";
    const received = (edition: CueEditionView | null, off = false) => {
      if (ctrl.signal.aborted) return;
      setLocal({ revision: editionRevision, edition, off });
      if (off) onAutoRecommendationsOff?.();
    };
    void fetch(`/api/feed/edition${qs}`, { cache: "no-store", signal: ctrl.signal })
      .then(res => res.ok ? res.json() : null)
      .then(data => received(data?.ok ? data.edition ?? null : null, data?.ok === true && data.enabled === false))
      .catch(() => received(null));
    return () => ctrl.abort();
  }, [editionRevision, loadingInitialEdition, storageId, onAutoRecommendationsOff]);

  const visibleUnits = (edition?.units ?? []).filter(unit => !hiddenByFeedback(unit, dismissedKeys));

  const handleRefreshEdition = async () => {
    if (refreshingEdition || loadingInitialEdition || savingFeedback) return;
    if (isDemo) {
      showToast("演示站展示预设策展样例，自部署后可随时换一期");
      return;
    }
    const currentKeys = visibleUnits.map((u) => mediaNamespaceKey(u.mediaType, u.tmdbId));
    setRefreshingEdition(true);
    try {
      const res = await fetch("/api/feed/edition", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "refresh",
          ...(storageId ? { storageId } : {}),
          currentKeys,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        enabled?: boolean;
        edition?: CueEditionView;
        exhausted?: boolean;
        source?: "llm" | "fallback";
        error?: string;
      };
      if (res.ok && json.ok && json.enabled === false) {
        setLocal({ revision: editionRevision, edition: null, off: true });
        showToast("已关闭自动选片推荐");
        onAutoRecommendationsOff?.();
        return;
      }
      if (!res.ok || !json.ok || !json.edition) {
        showToast(json.error ?? "换一期暂时失败，请稍后重试");
        return;
      }
      const resolvedSource = json.source ?? json.edition.source;
      setLocal({ revision: editionRevision, edition: json.edition });
      if (json.exhausted) {
        showToast("暂时没有更多合适的作品，可以稍后再试。");
        return;
      }
      if (resolvedSource === "fallback") {
        showToast("影伴暂未选出新片，先看看相关作品");
      } else {
        showToast("已为你换上一期新选片");
      }
    } catch {
      showToast("换一期失败，请检查网络连接");
    } finally {
      setRefreshingEdition(false);
    }
  };

  const handleFeedback = async (
    unit: CueEditionUnitWithStatus,
    sentiment: "like" | "dislike",
  ) => {
    const key = mediaNamespaceKey(unit.mediaType, unit.tmdbId);
    if (savingFeedback || refreshingEdition) return;
    const like = sentiment === "like";
    setSavingFeedback(true);
    try {
      let remembered = false;
      if (!isDemo) {
        const response = await fetch("/api/feed/edition", {
          method: "POST", redirect: "error", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "feedback", tmdbId: unit.tmdbId, mediaType: unit.mediaType,
            title: unit.title, sentiment }),
        });
        const data = response.ok && await response.json();
        if (data?.ok === true && data.enabled === false) {
          setLocal({ revision: editionRevision, edition: null, off: true });
          showToast("已关闭自动选片推荐");
          onAutoRecommendationsOff?.();
          return;
        }
        if (!data?.ok || data.sentiment !== sentiment || data.mediaKey !== key) throw new Error();
        remembered = data.remembered === true;
      }
      if (like) setLikedKeys(prev => new Set(prev).add(key));
      else setDismissedKeys(prev => new Set(prev).add(key));
      showToast(isDemo ? "演示模式下暂时记录了反馈" : like ? `已记住你喜欢《${unit.title}》这类作品`
        : remembered ? `后续将减少推荐《${unit.title}》同类作品` : "已移除这部，长期偏好未更改。");
    } catch {
      showToast("未能确认反馈已保存，请重试。");
    } finally {
      setSavingFeedback(false);
    }
  };

  const openUnitSideChat = (unit: CueEditionUnitWithStatus) => {
    onOpenSideChat({
      sessionKey: `ed:${unit.mediaType}:${unit.tmdbId}`,
      title: unit.title,
      mediaContext: { tmdbId: unit.tmdbId, mediaType: unit.mediaType, title: unit.title, year: unit.year },
      posterPath: unit.posterPath,
      subtitle: unit.reason,
      seedContext: [
        `当前策展推荐作品：《${unit.title}》${unit.year ? ` (${unit.year})` : ""}`,
        `类型：${unit.mediaType === "movie" ? "电影" : unit.mediaType === "anime" ? "动画" : "剧集"} (tmdbId=${unit.tmdbId})`,
        `策展锚点：${unit.anchorLabel}`,
        `推荐理由：${unit.reason}`,
      ].join("\n"),
      starterPrompts: ["不剧透，跟我聊聊看点", "还有气质相近的电影吗？"],
    });
  };

  const resolveEffectiveStatus = (
    mediaType: string,
    tmdbId: number,
    serverStatus: CollectionItemLiveStatus,
  ): CollectionItemLiveStatus => {
    const key = mediaNamespaceKey(mediaType, tmdbId);
    const current = libraryStatus ? libraryStatus[key] ?? "unowned" : serverStatus;
    if (current === "playable") return "playable";
    if (queuedAcquireKeys.has(key) || busyAcquireKeys.has(key)) return "acquiring";
    return current;
  };

  return (
    <div className="flex flex-col gap-12 border-t border-[var(--m2-rule-subtle)] pt-10">
      {/* Part 1 — 本期为你挑的 (Borderless Editorial Stream) */}
      {showPicks ? <section aria-label="本期为你挑的" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="flex items-center gap-2 text-[22px] font-semibold tracking-tight">
              <CueFace size={26} /> 本期为你挑的
            </h2>
            {!isDemo && edition?.source === "fallback" ? (
              <span className="text-xs text-[var(--m2-ink-3)]">
                Cue 暂未选出新片，先看看相关作品
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-3"
              onClick={() => setPrefsModalOpen(true)}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              编辑策展偏好
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-8 px-3.5"
              disabled={refreshingEdition || loadingInitialEdition || savingFeedback}
              onClick={() => void handleRefreshEdition()}
            >
              <RefreshCw
                size={13}
                className={refreshingEdition ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              换一期
            </Button>
          </div>
        </div>

        {loadingInitialEdition ? (
          <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]" aria-busy="true">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="flex gap-5 py-6 first:pt-2">
                <div className="aspect-[2/3] w-[88px] shrink-0 animate-pulse rounded-[10px] bg-[var(--m2-paper-1)] sm:w-[100px]" />
                <div className="flex flex-1 flex-col gap-2.5 pt-1">
                  <div className="h-3.5 w-32 animate-pulse rounded bg-[var(--m2-paper-1)]" />
                  <div className="h-5 w-48 animate-pulse rounded bg-[var(--m2-paper-1)]" />
                  <div className="h-12 w-full max-w-[480px] animate-pulse rounded bg-[var(--m2-paper-1)]" />
                </div>
              </div>
            ))}
          </div>
        ) : visibleUnits.length === 0 ? (
          <div className="py-6 text-sm text-[var(--m2-ink-3)]">
            还没有推荐。试试「换一期」，或去片库挑一部先看。
          </div>
        ) : (
          <div className="m2-edition">
            {visibleUnits.map((unit) => {
              const key = mediaNamespaceKey(unit.mediaType, unit.tmdbId);
              const poster = tmdbImageUrl(unit.posterPath, "w342");
              const status = resolveEffectiveStatus(
                unit.mediaType,
                unit.tmdbId,
                unit.liveStatus,
              );
              const isBusyAcquire = busyAcquireKeys.has(key);
              const isLiked = likedKeys.has(key);
              const typeLabel =
                unit.mediaType === "movie"
                  ? "电影"
                  : unit.mediaType === "anime"
                    ? "动画"
                    : "剧集";

              return (
                <article
                  key={key}
                  className="m2-pick"
                >
                  <button
                    type="button"
                    onClick={() =>
                      openMediaSheet({ tmdbId: unit.tmdbId, mediaType: unit.mediaType })
                    }
                    aria-label={`查看《${unit.title}》详情`}
                    className="group cursor-pointer text-left"
                  >
                    {poster ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={poster}
                        alt={unit.title}
                        loading="lazy"
                        decoding="async"
                        className="aspect-[2/3] w-full rounded-[10px] bg-[var(--m2-paper-1)] object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                    ) : (
                      <div className="flex aspect-[2/3] w-full items-center justify-center rounded-[10px] bg-[var(--m2-paper-1)] text-[var(--m2-ink-3)]">
                        <Film size={20} aria-hidden="true" />
                      </div>
                    )}
                  </button>

                  <div className="min-w-0 flex flex-col gap-2">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <button
                        type="button"
                        onClick={() =>
                          openMediaSheet({ tmdbId: unit.tmdbId, mediaType: unit.mediaType })
                        }
                        className="cursor-pointer text-left text-[17px] font-semibold tracking-[-0.015em] text-[var(--m2-ink)] hover:underline"
                      >
                        {unit.title}
                      </button>
                      <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
                        {unit.year ? `${unit.year} · ` : ""}
                        {typeLabel}
                        {unit.voteAverage ? ` · ${unit.voteAverage.toFixed(1)}` : ""}
                      </span>
                    </div>

                    <span className="text-[13px] text-ink-3">{unit.anchorLabel}</span>
                    <p className="m-0 max-w-[64ch] text-[15px] leading-relaxed text-ink-2">
                      {unit.reason}
                    </p>

                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {status === "playable" ? (
                        <Button
                          variant="primary"
                          size="sm"
                          className="h-8 px-3.5"
                          onClick={() =>
                            openMediaSheet({
                              tmdbId: unit.tmdbId,
                              mediaType: unit.mediaType,
                              autoPlay: true,
                            })
                          }
                        >
                          <Play size={12} fill="currentColor" aria-hidden="true" />
                          立即播放
                        </Button>
                      ) : status === "acquiring" ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 px-3.5"
                          onClick={() =>
                            openMediaSheet({ tmdbId: unit.tmdbId, mediaType: unit.mediaType })
                          }
                        >
                          {isBusyAcquire ? (
                            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                          ) : null}
                          获取中
                        </Button>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={isBusyAcquire}
                          className="h-8 px-3.5"
                          onClick={() =>
                            void onAcquireSingle({
                              tmdbId: unit.tmdbId,
                              mediaType: unit.mediaType,
                              title: unit.title,
                              year: unit.year,
                              posterPath: unit.posterPath,
                            })
                          }
                        >
                          {isBusyAcquire ? (
                            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                          ) : (
                            <Download size={12} aria-hidden="true" />
                          )}
                          一键获取
                        </Button>
                      )}

                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-8 px-3"
                        onClick={() => openUnitSideChat(unit)}
                      >
                        <CueFace size={18} />
                        聊聊这部
                      </Button>

                      <div className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={`对《${unit.title}》感兴趣`}
                          aria-pressed={isLiked}
                          disabled={savingFeedback || refreshingEdition}
                          onClick={() => void handleFeedback(unit, "like")}
                          className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs transition-colors ${
                            isLiked
                              ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                              : "text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          <Heart
                            size={13}
                            fill={isLiked ? "currentColor" : "none"}
                            aria-hidden="true"
                          />
                          <span className="hidden sm:inline">对胃口</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`少推《${unit.title}》这类作品`}
                          disabled={savingFeedback || refreshingEdition}
                          onClick={() => void handleFeedback(unit, "dislike")}
                          className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                        >
                          <X size={13} aria-hidden="true" />
                          <span className="hidden sm:inline">少推这类</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section> : null}

      {/* Part 2 — 活体片单 (Living Collections) */}
      <section aria-label="活体片单" className={showPicks
        ? "flex flex-col gap-5 border-t border-[var(--m2-rule-subtle)] pt-10" : "flex flex-col gap-5"}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[22px] font-semibold tracking-tight">
            活体片单
          </h2>
          <Button
            variant="secondary"
            size="sm"
            className="h-8 px-3.5"
            onClick={onOpenCreateCollection}
          >
            <Plus size={14} aria-hidden="true" />
            新片单
          </Button>
        </div>

        {collections.length === 0 ? (
          <p className="m-0 text-sm text-ink-2">可以按导演、主题或观影计划建一份片单，随时查看哪些已经入库。</p>
        ) : (
          <div className="flex flex-col gap-8">
            {collections.map((col) => {
              const itemsWithEffective = col.items.map((item) => ({
                ...item,
                effectiveStatus: resolveEffectiveStatus(
                  item.mediaType,
                  item.tmdbId,
                  item.liveStatus,
                ),
              }));
              const unownedItems = itemsWithEffective.filter(
                (it) => it.effectiveStatus === "unowned",
              );
              const playableCount = itemsWithEffective.filter(
                (it) => it.effectiveStatus === "playable",
              ).length;
              const isBatching = batchBusySlug === col.slug;
              const isDeleting = deletingSlug === col.slug;

              return (
                <article
                  key={col.slug}
                  className="flex flex-col gap-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="m-0 text-[17px] font-semibold text-[var(--m2-ink)]">
                          {col.title}
                        </h3>
                        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
                          已就绪 {playableCount} / {col.totalCount} 部
                        </span>
                      </div>
                      {col.description ? (
                        <p className="m-0 mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                          {col.description}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {unownedItems.length > 0 ? (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={isBatching}
                          className="h-8 px-3.5"
                          onClick={async () => {
                            setBatchBusySlug(col.slug);
                            try {
                              await onAcquireBatch(unownedItems, col.title);
                            } finally {
                              setBatchBusySlug(null);
                            }
                          }}
                        >
                          {isBatching ? (
                            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                          ) : (
                            <Download size={12} aria-hidden="true" />
                          )}
                          一键收齐未入库 {unownedItems.length} 部
                        </Button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`编辑片单「${col.title}」`}
                        onClick={() => onOpenEditCollection(col)}
                        className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除片单「${col.title}」`}
                        disabled={isDeleting}
                        onClick={async () => {
                          setDeletingSlug(col.slug);
                          try {
                            await onDeleteCollection(col.slug, col.title);
                          } finally {
                            setDeletingSlug(null);
                          }
                        }}
                        className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-danger)] disabled:opacity-40"
                      >
                        {isDeleting ? (
                          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 size={13} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  {/* Pure 2/3 Poster Strip — zero stickers on posters */}
                  <div className="grid grid-cols-3 gap-3.5 sm:grid-cols-4 md:grid-cols-6">
                    {itemsWithEffective.map((item) => {
                      const key = mediaNamespaceKey(item.mediaType, item.tmdbId);
                      const poster = tmdbImageUrl(item.posterPath ?? null, "w342");
                      const isItemBusy = busyAcquireKeys.has(key);

                      return (
                        <div key={key} className="flex min-w-0 flex-col gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              openMediaSheet({
                                tmdbId: item.tmdbId,
                                mediaType: item.mediaType,
                                ...(item.effectiveStatus === "playable" ? { autoPlay: true } : {}),
                              })
                            }
                            aria-label={
                              item.effectiveStatus === "playable"
                                ? `播放《${item.title}》`
                                : `查看《${item.title}》`
                            }
                            className="group cursor-pointer text-left"
                          >
                            {poster ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={poster}
                                alt={item.title}
                                loading="lazy"
                                decoding="async"
                                className="aspect-[2/3] w-full rounded-[10px] bg-[var(--m2-paper-2)] object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                              />
                            ) : (
                              <div className="flex aspect-[2/3] w-full items-center justify-center rounded-[10px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                                <Film size={18} aria-hidden="true" />
                              </div>
                            )}
                          </button>

                          <div className="truncate text-xs font-medium text-[var(--m2-ink)]">
                            {item.title}
                          </div>

                          {item.effectiveStatus === "playable" ? (
                            <button
                              type="button"
                              onClick={() =>
                                openMediaSheet({
                                  tmdbId: item.tmdbId,
                                  mediaType: item.mediaType,
                                  autoPlay: true,
                                })
                              }
                              className="inline-flex w-fit cursor-pointer items-center gap-1 text-[11px] font-medium text-[var(--m2-accent-text)] hover:underline"
                            >
                              <Play size={10} fill="currentColor" aria-hidden="true" />
                              可播放
                            </button>
                          ) : item.effectiveStatus === "acquiring" ? (
                            <span className="text-[11px] text-[var(--m2-ink-3)]">
                              获取中
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={isItemBusy}
                              onClick={() =>
                                void onAcquireSingle({
                                  tmdbId: item.tmdbId,
                                  mediaType: item.mediaType,
                                  title: item.title,
                                  year: item.year,
                                  posterPath: item.posterPath,
                                })
                              }
                              className="inline-flex w-fit cursor-pointer items-center gap-1 text-[11px] font-medium text-[var(--m2-ink-2)] transition-colors hover:text-[var(--m2-ink)] disabled:opacity-50"
                            >
                              {isItemBusy ? (
                                <Loader2 size={10} className="animate-spin" aria-hidden="true" />
                              ) : (
                                <Download size={10} aria-hidden="true" />
                              )}
                              获取
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {showPicks && prefsModalOpen ? (
        <CurationPreferences
          doc={proactiveDoc}
          isDemo={isDemo}
          onClose={() => setPrefsModalOpen(false)}
          onSaved={(updated) => {
            if (!isDemo) setLocal({ revision: editionRevision, edition: null });
            onProactiveDocSaved(updated);
          }}
          onToast={showToast}
        />
      ) : null}
    </div>
  );
}
