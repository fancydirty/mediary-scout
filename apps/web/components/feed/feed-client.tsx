"use client";

import { useCallback, useContext, useEffect, useState } from "react";
import { ACTIVITY_CHANGE_EVENT, type ActivityChange } from "../../lib/activity-observation";
import { ActivityContext, useActivityPageRefresh } from "../use-activity";
import Link from "next/link";
import { ChevronRight, CloudOff, Film } from "lucide-react";
import { useRouter } from "../../lib/use-router";
import { activityStage } from "../../lib/activity-stage";
import { activeRunLabel } from "../../lib/activity-season-label";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { requestSeriesAction, requestTrackingAction } from "../../app/actions";
import { isDemoModeClient } from "../../lib/demo-mode";
import { recordDemoAcquisition } from "../../lib/demo-session";
import type { CollectionView } from "../../lib/feed/collections";
import type { FeedPageData } from "../../lib/feed/feed-server-data";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { CollectionDrawer } from "./collection-drawer";
import { CurationStream, type DirectAcquireTarget } from "./curation-stream";
import { FeedSideChat, type SideChatTopic } from "./feed-side-chat";
import { ReadyNotice } from "../cue/ready-notice";
import { TrackingTimeline } from "./tracking-timeline";

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

function ActiveRequests() {
  const runs = useContext(ActivityContext)?.snapshot?.active ?? [];
  const { openMediaSheet } = useCinemaOverlay();

  if (!runs.length) return null;
  return (
    <section aria-label="正在处理" className="flex flex-col gap-1">
      <h2 className="m-0 mb-2 text-[21px] font-semibold tracking-tight">正在处理</h2>
      {runs.map(run => {
        const poster = tmdbImageUrl(run.posterPath);
        const label = activeRunLabel(run);
        const progress = run.status === "running" ? activityStage(run.progress, run.type === "movie") : null;
        const state = run.status === "queued" ? run.queueLabel ?? (run.queuePosition ? `排队第 ${run.queuePosition} 位` : "已排队")
          : run.progress?.activity || "核对片源中";
        return (
          <button type="button" key={run.runId} onClick={() => openMediaSheet({ tmdbId: run.tmdbId, mediaType: run.type, seasonNumber: run.requestSeason })}
            className="-mx-2 flex min-w-0 cursor-pointer items-center gap-3.5 rounded-xl p-2 text-left transition-colors hover:bg-[var(--m2-paper-2)]">
            {poster ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={poster} alt="" className="h-[81px] w-[54px] shrink-0 rounded-lg object-cover" />
            ) : <span className="grid h-[81px] w-[54px] shrink-0 place-items-center rounded-lg bg-[var(--m2-paper-2)]"><Film size={19} aria-hidden="true" /></span>}
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <strong className="text-[16px] font-semibold">{run.title}</strong>
                {label && <span className="m2-tabular text-[13px] text-[var(--m2-ink-2)]">{label}</span>}
              </span>
              <span className="mt-1 flex max-w-lg flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[13px] text-[var(--m2-ink-2)]">
                <span className="min-w-0 [overflow-wrap:anywhere]">{state}</span>
                {progress && !run.remote && <span className="m2-tabular text-xs text-[var(--m2-accent-text)]">{progress.verified || progress.label}</span>}
              </span>
              {progress?.percent != null && (
                <span aria-hidden="true" className="mt-2 block h-1 max-w-lg overflow-hidden rounded-full bg-[var(--m2-paper-3)]">
                  <span className="block h-full origin-left rounded-full bg-[var(--m2-accent)] transition-transform duration-200 motion-reduce:transition-none"
                    style={{ transform: `scaleX(${progress.percent / 100})` }} />
                </span>
              )}
            </span>
            <ChevronRight size={17} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
          </button>
        );
      })}
    </section>
  );
}

export function FeedClient({ initialData }: { initialData: FeedPageData }) {
  const { refreshActivity, showToast } = useCinemaOverlay();
  const isDemo = initialData.isDemo || isDemoModeClient();
  const storageId = initialData.storageId;
  const today = initialData.timelineDays.find(day => day.isToday)?.dateIso;
  const router = useRouter();
  useEffect(() => {
    if (!today) return;
    const midnight = Date.parse(today + "T00:00:00+08:00") + 86_400_000;
    const refreshDay = () => { if (!document.hidden && Date.now() >= midnight) router.refresh(); };
    const timer = setTimeout(refreshDay, Math.max(0, midnight - Date.now() + 100));
    const onVisible = () => { if (!document.hidden && !isDemo) router.refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, today, isDemo]);

  const [collections, setCollections] = useState<CollectionView[]>(initialData.collections);
  const [demoDoc, setDemoDoc] = useState<FeedPageData["proactiveDoc"] | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingCollection, setEditingCollection] = useState<CollectionView | null>(null);
  const [sideChatTopic, setSideChatTopic] = useState<SideChatTopic | null>(null);
  const [busyAcquireKeys, setBusyAcquireKeys] = useState<Set<string>>(new Set());
  const [pendingKeys, setQueuedAcquireKeys] = useState<Set<string>>(new Set());
  const activity = useContext(ActivityContext)?.snapshot;
  useActivityPageRefresh(initialData.activeMediaKeys);
  const queuedAcquireKeys = new Set([...pendingKeys, ...(activity?.activeKeys ?? initialData.activeMediaKeys ?? [])]);
  useEffect(() => {
    if (isDemo) return;
    const onChange = (event: Event) => {
      const { changedKeys } = (event as CustomEvent<ActivityChange>).detail;
      // Once observed, the live queue owns this title (including same-key retries).
      setQueuedAcquireKeys(prev => prev.size ? new Set([...prev].filter(key => !changedKeys.includes(key))) : prev);
    };
    window.addEventListener(ACTIVITY_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(ACTIVITY_CHANGE_EVENT, onChange);
  }, [isDemo]);

  const enqueueSingleTarget = useCallback(
    async (target: DirectAcquireTarget, silent = false): Promise<{ enqueued: boolean; discoveryBlock?: string }> => {
      const key = mediaNamespaceKey(target.mediaType, target.tmdbId);
      if (busyAcquireKeys.has(key) || queuedAcquireKeys.has(key)) {
        return { enqueued: false };
      }

      if (isDemo) {
        recordDemoAcquisition({
          tmdbId: target.tmdbId,
          title: target.title,
          year: target.year ?? new Date().getFullYear(),
          type: target.mediaType === "movie" ? "movie" : "tv",
          posterPath: target.posterPath ?? null,
        });
        setQueuedAcquireKeys((prev) => new Set(prev).add(key));
        refreshActivity();
        if (!silent) {
          showToast(`已将《${target.title}》加入演示获取队列`);
        }
        return { enqueued: true };
      }

      setBusyAcquireKeys((prev) => new Set(prev).add(key));
      try {
        const result =
          target.mediaType === "movie"
            ? await requestTrackingAction({
                title: target.title,
                candidateId: `tmdb_movie_${target.tmdbId}`,
                ...(storageId ? { storageId } : {}),
              })
            : await requestSeriesAction({
                title: target.title,
                candidateId: `tmdb_tv_${target.tmdbId}_s1`,
                storageId,
              });

        const enqueued =
          result.status === "requested" ||
          result.status === "reserved" ||
          result.status === "active_workflow" ||
          result.status === "already_tracked";

        if (enqueued) {
          setQueuedAcquireKeys((prev) => new Set(prev).add(key));
          refreshActivity(key);
        }
        if (!silent) {
          showToast(result.message);
        }
        const discoveryBlock = !enqueued && result.code
          ? result.message
          : undefined;
        return { enqueued, ...(discoveryBlock ? { discoveryBlock } : {}) };
      } catch (error) {
        if (!silent) {
          showToast(error instanceof Error ? error.message : "发起获取失败，请稍后重试");
        }
        return { enqueued: false };
      } finally {
        setBusyAcquireKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [busyAcquireKeys, isDemo, queuedAcquireKeys, refreshActivity, showToast, storageId],
  );

  const handleAcquireSingle = useCallback(
    async (target: DirectAcquireTarget) => {
      await enqueueSingleTarget(target, false);
    },
    [enqueueSingleTarget],
  );

  const handleAcquireBatch = useCallback(
    async (targets: readonly DirectAcquireTarget[], collectionTitle: string) => {
      if (targets.length === 0) return;
      let okCount = 0;
      for (const target of targets) {
        const result = await enqueueSingleTarget(target, true);
        if (result.discoveryBlock) {
          showToast(okCount > 0 ? `已加入 ${okCount} 部作品；其余未加入：${result.discoveryBlock}` : result.discoveryBlock);
          return;
        }
        if (result.enqueued) okCount += 1;
      }
      if (okCount > 0) {
        showToast(`片单「${collectionTitle}」已有 ${okCount} 部作品加入后台队列`);
      } else {
        showToast("未能将未入库作品加入队列，请检查网盘连接状态");
      }
    },
    [enqueueSingleTarget, showToast],
  );

  // Another device switched Cue's picks off: re-read the page so a later
  // switch back on arrives as a fresh server value.
  const handleAutoRecommendationsOff = useCallback(() => router.refresh(), [router]);

  const handleCollectionSaved = useCallback((saved: CollectionView) => {
    setCollections((prev) => {
      const idx = prev.findIndex((c) => c.slug === saved.slug);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [saved, ...prev];
    });
  }, []);

  const handleDeleteCollection = useCallback(
    async (slug: string, title: string) => {
      if (isDemo) {
        setCollections((prev) => prev.filter((c) => c.slug !== slug));
        showToast(`演示模式已移除片单「${title}」`);
        return;
      }
      try {
        const res = await fetch(`/api/feed/collections?slug=${encodeURIComponent(slug)}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          showToast("删除片单失败，请稍后重试");
          return;
        }
        setCollections((prev) => prev.filter((c) => c.slug !== slug));
        showToast(`已删除片单「${title}」`);
      } catch {
        showToast("删除片单失败，请检查网络连接");
      }
    },
    [isDemo, showToast],
  );

  return (
    <div className="mx-auto w-full max-w-[var(--m2-page-max)] px-[var(--m2-page-gutter)] pt-8 pb-20">
      <div
        className={`mx-auto flex w-full items-start gap-8 ${
          sideChatTopic ? "max-w-[1280px]" : "max-w-[1040px]"
        }`}
      >
        <div className="min-w-0 flex-1 flex flex-col gap-12">
          {initialData.frozenDrives?.length ? (
            <section aria-label="需要重新连接的网盘">
              {initialData.frozenDrives.map(({ id, label }) => (
                <Link key={id} href={initialData.canConfigureSources === false ? "/settings?tab=sync" : `/settings?tab=drives#drive-${encodeURIComponent(id)}`}
                  className="flex min-h-12 items-center gap-3 text-sm text-[var(--m2-ink)] no-underline hover:underline">
                  <CloudOff size={18} className="shrink-0 text-[var(--m2-warn)]" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{label}已掉线</span>
                  <span className="text-[var(--m2-accent-text)]">重新绑定</span>
                  <ChevronRight size={15} aria-hidden />
                </Link>
              ))}
            </section>
          ) : null}
          {initialData.cueNotice && <ReadyNotice key={initialData.cueNotice.id + initialData.cueNotice.revision} notice={initialData.cueNotice} />}
          <ActiveRequests />
          <TrackingTimeline key={today} days={initialData.timelineDays} isDemo={isDemo} />

          <CurationStream
            initialEdition={initialData.edition}
            editionRevision={initialData.editionRevision}
            editionNeedsLazyLoad={initialData.editionNeedsLazyLoad}
            autoRecommendationsEnabled={initialData.autoRecommendationsEnabled !== false}
            collections={collections}
            proactiveDoc={demoDoc ?? initialData.proactiveDoc}
            storageId={storageId}
            isDemo={isDemo}
            busyAcquireKeys={busyAcquireKeys}
            queuedAcquireKeys={queuedAcquireKeys}
            libraryStatus={initialData.libraryStatus}
            onAcquireSingle={handleAcquireSingle}
            onAcquireBatch={handleAcquireBatch}
            onOpenCreateCollection={() => {
              setEditingCollection(null);
              setDrawerOpen(true);
            }}
            onOpenEditCollection={(col) => {
              setEditingCollection(col);
              setDrawerOpen(true);
            }}
            onDeleteCollection={handleDeleteCollection}
            onProactiveDocSaved={doc => isDemo ? setDemoDoc(doc) : router.refresh()}
            onOpenSideChat={setSideChatTopic}
            onAutoRecommendationsOff={handleAutoRecommendationsOff}
          />
        </div>

        <FeedSideChat
          topic={sideChatTopic}
          storageId={storageId}
          isDemo={isDemo}
          canConfigureSources={initialData.canConfigureSources === true}
          onClose={() => setSideChatTopic(null)}
        />
      </div>

      <CollectionDrawer
        open={drawerOpen}
        initialCollection={editingCollection}
        storageId={storageId}
        isDemo={isDemo}
        onOpenChange={setDrawerOpen}
        onSaved={handleCollectionSaved}
        onToast={showToast}
      />
    </div>
  );
}
