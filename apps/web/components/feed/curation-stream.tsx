"use client";

import { useEffect, useRef, useState } from "react";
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
import type { CueBrainDocRecord } from "../../lib/cue/brain-files";
import type {
  CollectionItemLiveStatus,
  CollectionView,
} from "../../lib/feed/collections";
import type {
  CueEditionUnitWithStatus,
  CueEditionView,
} from "../../lib/feed/edition";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { BrainDocEditorModal } from "../cue/cue-companion-inspector";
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

export function CurationStream({
  initialEdition,
  editionNeedsLazyLoad,
  collections,
  proactiveDoc,
  storageId,
  isDemo,
  busyAcquireKeys,
  queuedAcquireKeys,
  onAcquireSingle,
  onAcquireBatch,
  onOpenCreateCollection,
  onOpenEditCollection,
  onDeleteCollection,
  onProactiveDocSaved,
  onOpenSideChat,
}: {
  initialEdition: CueEditionView | null;
  editionNeedsLazyLoad: boolean;
  collections: readonly CollectionView[];
  proactiveDoc: CueBrainDocRecord;
  storageId?: string | undefined;
  isDemo: boolean;
  busyAcquireKeys: ReadonlySet<string>;
  queuedAcquireKeys: ReadonlySet<string>;
  onAcquireSingle: (target: DirectAcquireTarget) => Promise<void>;
  onAcquireBatch: (targets: readonly DirectAcquireTarget[], collectionTitle: string) => Promise<void>;
  onOpenCreateCollection: () => void;
  onOpenEditCollection: (collection: CollectionView) => void;
  onDeleteCollection: (slug: string, title: string) => Promise<void>;
  onProactiveDocSaved: (doc: CueBrainDocRecord) => void;
  onOpenSideChat: (topic: SideChatTopic) => void;
}) {
  const { openMediaSheet, showToast } = useCinemaOverlay();
  const [edition, setEdition] = useState<CueEditionView | null>(initialEdition);
  const [loadingInitialEdition, setLoadingInitialEdition] = useState<boolean>(
    editionNeedsLazyLoad && !initialEdition,
  );
  const [refreshingEdition, setRefreshingEdition] = useState(false);
  const [likedKeys, setLikedKeys] = useState<Set<string>>(new Set());
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(new Set());
  const [prefsModalOpen, setPrefsModalOpen] = useState(false);
  const [batchBusySlug, setBatchBusySlug] = useState<string | null>(null);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);
  const lazyLoadedRef = useRef(false);

  useEffect(() => {
    if (!editionNeedsLazyLoad || initialEdition || lazyLoadedRef.current) return;
    lazyLoadedRef.current = true;
    setLoadingInitialEdition(true);
    const qs = storageId ? `?w=${encodeURIComponent(storageId)}` : "";
    void fetch(`/api/feed/edition${qs}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            ok?: boolean;
            edition?: CueEditionView;
            source?: "llm" | "fallback";
          } | null,
        ) => {
          if (data?.ok && data.edition) {
            setEdition({
              ...data.edition,
              ...(data.source && !data.edition.source ? { source: data.source } : {}),
            });
          }
        },
      )
      .catch(() => undefined)
      .finally(() => {
        setLoadingInitialEdition(false);
      });
  }, [editionNeedsLazyLoad, initialEdition, storageId]);

  const visibleUnits = (edition?.units ?? []).filter(
    (u) => !dismissedKeys.has(mediaNamespaceKey(u.mediaType, u.tmdbId)),
  );

  const handleRefreshEdition = async () => {
    if (refreshingEdition || loadingInitialEdition) return;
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
        edition?: CueEditionView;
        exhausted?: boolean;
        source?: "llm" | "fallback";
        error?: string;
      };
      if (!res.ok || !json.ok || !json.edition) {
        showToast(json.error ?? "换一期暂时失败，请稍后重试");
        return;
      }
      const resolvedSource = json.source ?? json.edition.source;
      if (json.exhausted) {
        if (json.edition.units.length > 0) {
          setDismissedKeys(new Set());
          setEdition({
            ...json.edition,
            ...(resolvedSource ? { source: resolvedSource } : {}),
          });
        } else if (resolvedSource) {
          setEdition((prev) => (prev ? { ...prev, source: resolvedSource } : prev));
        }
        showToast("当前候选池已展示完毕，添加更多藏片或调整偏好后可刷新更多");
        return;
      }
      setDismissedKeys(new Set());
      setEdition({
        ...json.edition,
        ...(resolvedSource ? { source: resolvedSource } : {}),
      });
      if (resolvedSource === "fallback") {
        showToast("当前模型暂不可用，已切换基础关联简版");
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
    if (sentiment === "like") {
      setLikedKeys((prev) => new Set(prev).add(key));
      if (isDemo) {
        showToast(`演示模式已记录对《${unit.title}》的喜好`);
        return;
      }
      try {
        await fetch("/api/feed/edition", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "feedback",
            tmdbId: unit.tmdbId,
            mediaType: unit.mediaType,
            title: unit.title,
            sentiment: "like",
          }),
        });
        showToast(`已记住你喜欢《${unit.title}》这类作品`);
      } catch {
        showToast("记录偏好失败");
      }
      return;
    }

    // Dislike: immediately hide from stream and persist dismissal
    setDismissedKeys((prev) => new Set(prev).add(key));
    if (isDemo) {
      showToast(`已移除《${unit.title}》`);
      return;
    }
    try {
      await fetch("/api/feed/edition", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "feedback",
          tmdbId: unit.tmdbId,
          mediaType: unit.mediaType,
          title: unit.title,
          sentiment: "dislike",
        }),
      });
      showToast(`后续将减少推荐《${unit.title}》同类作品`);
    } catch {
      showToast("反馈提交失败");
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
    if (serverStatus === "playable") return "playable";
    const key = mediaNamespaceKey(mediaType, tmdbId);
    if (queuedAcquireKeys.has(key) || busyAcquireKeys.has(key)) return "acquiring";
    return serverStatus;
  };

  return (
    <div className="flex flex-col gap-12">
      {/* Part 1 — 本期为你挑的 (Borderless Editorial Stream) */}
      <section aria-label="本期为你挑的" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="m2-display m-0 flex items-center gap-2 text-[22px] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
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
              disabled={refreshingEdition || loadingInitialEdition}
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
            向片库添加几部作品或点击「换一期」，影伴会结合你的观影口味生成专属杂志选片。
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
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
                  className="grid grid-cols-[84px_minmax(0,1fr)] items-start gap-4 py-6 first:pt-2 last:pb-0 sm:grid-cols-[100px_minmax(0,1fr)] sm:gap-6"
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
                    <div className="text-xs font-medium text-[var(--m2-accent-text)]">
                      {unit.anchorLabel}
                    </div>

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

                    <p className="m-0 max-w-[64ch] text-[14px] leading-[1.68] text-[var(--m2-ink-2)]">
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
      </section>

      {/* Part 2 — 活体片单 (Living Collections) */}
      <section aria-label="活体片单" className="flex flex-col gap-5 border-t border-[var(--m2-rule-subtle)] pt-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="m2-display m-0 text-[22px] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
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
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-5 py-6">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-[var(--m2-ink)]">
                还没有活体片单
              </div>
              <p className="m-0 mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                将想看的导演作品集、周末合家欢或补番计划收成片单，实时追踪每部是否已入库可播。
              </p>
            </div>
            <Button variant="primary" size="sm" onClick={onOpenCreateCollection}>
              <Plus size={14} aria-hidden="true" />
              创建片单
            </Button>
          </div>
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
                  className="flex flex-col gap-4 rounded-[22px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-5 sm:p-6"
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

      {prefsModalOpen ? (
        <BrainDocEditorModal
          doc={proactiveDoc}
          isDemo={isDemo}
          initialMode="edit"
          onClose={() => setPrefsModalOpen(false)}
          onSaved={(updated) => {
            onProactiveDocSaved(updated);
          }}
          onToast={showToast}
        />
      ) : null}
    </div>
  );
}
