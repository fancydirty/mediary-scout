"use client";

import { useCallback, useState } from "react";
import { requestSeriesAction, requestTrackingAction } from "../../app/actions";
import type { CueBrainDocRecord } from "../../lib/cue/brain-files";
import { isDemoModeClient } from "../../lib/demo-mode";
import { recordDemoAcquisition } from "../../lib/demo-session";
import type { CollectionView } from "../../lib/feed/collections";
import type { FeedPageData } from "../../lib/feed/feed-server-data";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { CollectionDrawer } from "./collection-drawer";
import { CurationStream, type DirectAcquireTarget } from "./curation-stream";
import { FeedSideChat, type SideChatTopic } from "./feed-side-chat";
import { TrackingTimeline } from "./tracking-timeline";

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export function FeedClient({ initialData }: { initialData: FeedPageData }) {
  const { refreshActivity, showToast } = useCinemaOverlay();
  const isDemo = initialData.isDemo || isDemoModeClient();
  const storageId = initialData.storageId;

  const [collections, setCollections] = useState<CollectionView[]>(initialData.collections);
  const [proactiveDoc, setProactiveDoc] = useState<CueBrainDocRecord>(initialData.proactiveDoc);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingCollection, setEditingCollection] = useState<CollectionView | null>(null);
  const [sideChatTopic, setSideChatTopic] = useState<SideChatTopic | null>(null);
  const [busyAcquireKeys, setBusyAcquireKeys] = useState<Set<string>>(new Set());
  const [queuedAcquireKeys, setQueuedAcquireKeys] = useState<Set<string>>(new Set());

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
                candidateId: `tmdb_movie_${target.tmdbId}`,
                ...(storageId ? { storageId } : {}),
              })
            : await requestSeriesAction({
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
          refreshActivity();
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
          <TrackingTimeline
            days={initialData.timelineDays}
            isDemo={isDemo}
            onOpenSideChat={setSideChatTopic}
          />

          <div className="border-t border-[var(--m2-rule-subtle)] pt-10">
            <CurationStream
              initialEdition={initialData.edition}
              editionNeedsLazyLoad={initialData.editionNeedsLazyLoad}
              collections={collections}
              proactiveDoc={proactiveDoc}
              storageId={storageId}
              isDemo={isDemo}
              busyAcquireKeys={busyAcquireKeys}
              queuedAcquireKeys={queuedAcquireKeys}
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
              onProactiveDocSaved={setProactiveDoc}
              onOpenSideChat={setSideChatTopic}
            />
          </div>
        </div>

        <FeedSideChat
          topic={sideChatTopic}
          storageId={storageId}
          isDemo={isDemo}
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
