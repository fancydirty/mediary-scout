"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, Film, Loader2, Plus, Search, Trash2, X } from "lucide-react";
import type { DualSearchExternalItem, DualSearchResponse } from "../../app/api/search/route";
import type { CollectionItemV3, CollectionView } from "../../lib/feed/collections";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

function itemKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export function CollectionDrawer({
  open,
  initialCollection,
  storageId,
  isDemo,
  onOpenChange,
  onSaved,
  onToast,
}: {
  open: boolean;
  initialCollection: CollectionView | null;
  storageId?: string | undefined;
  isDemo: boolean;
  onOpenChange: (next: boolean) => void;
  onSaved: (saved: CollectionView) => void;
  onToast: (msg: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [items, setItems] = useState<CollectionItemV3[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<DualSearchExternalItem[]>([]);
  const [saving, setSaving] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setSearching(false);
      return;
    }
    if (initialCollection) {
      setTitle(initialCollection.title);
      setDescription(initialCollection.description);
      setItems(
        initialCollection.items.map((it) => ({
          tmdbId: it.tmdbId,
          mediaType: it.mediaType,
          title: it.title,
          year: it.year ?? null,
          posterPath: it.posterPath ?? null,
          backdropPath: it.backdropPath ?? null,
          ...(it.note ? { note: it.note } : {}),
        })),
      );
    } else {
      setTitle("");
      setDescription("");
      setItems([]);
    }
    setSearchQuery("");
    setSearchHits([]);
  }, [open, initialCollection]);

  const executeSearch = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q) {
        setSearchHits([]);
        setSearching(false);
        return;
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setSearching(true);
      try {
        const qs = new URLSearchParams({ q });
        if (storageId) qs.set("w", storageId);
        const res = await fetch(`/api/search?${qs.toString()}`, {
          cache: "no-store",
          signal: ctrl.signal,
        });
        if (!res.ok || ctrl.signal.aborted) {
          if (!ctrl.signal.aborted) setSearchHits([]);
          return;
        }
        const data = (await res.json()) as DualSearchResponse;
        if (!ctrl.signal.aborted) {
          setSearchHits(Array.isArray(data.external) ? data.external.slice(0, 6) : []);
        }
      } catch {
        if (!ctrl.signal.aborted) setSearchHits([]);
      } finally {
        if (!ctrl.signal.aborted) setSearching(false);
      }
    },
    [storageId],
  );

  useEffect(() => {
    if (!open) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      abortRef.current?.abort();
      setSearchHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    debounceRef.current = setTimeout(() => {
      void executeSearch(trimmed);
    }, 240);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [executeSearch, open, searchQuery]);

  const existingKeys = new Set(items.map((it) => itemKey(it.mediaType, it.tmdbId)));

  const handleAddItem = (hit: DualSearchExternalItem) => {
    if (items.length >= 24) {
      onToast("单张片单最多添加 24 部作品");
      return;
    }
    const key = itemKey(hit.mediaType, hit.tmdbId);
    if (existingKeys.has(key)) return;
    setItems((prev) => [
      ...prev,
      {
        tmdbId: hit.tmdbId,
        mediaType: hit.mediaType,
        title: hit.title,
        year: hit.year || null,
        posterPath: hit.posterPath ?? null,
        backdropPath: hit.backdropPath ?? null,
      },
    ]);
  };

  const handleMoveItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    setItems((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      if (moved) copy.splice(target, 0, moved);
      return copy;
    });
  };

  const handleRemoveItem = (index: number) => {
    setItems((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSave = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      onToast("请填写片单标题");
      return;
    }
    if (items.length === 0) {
      onToast("请至少搜索添加 1 部影视作品");
      return;
    }

    if (isDemo) {
      const demoCol: CollectionView = {
        id: initialCollection?.id ?? `demo_col_${Date.now()}`,
        slug: initialCollection?.slug ?? `col_demo_${Date.now().toString(36)}`,
        title: cleanTitle,
        description: description.trim(),
        items: items.map((it) => ({
          ...it,
          liveStatus: "unowned",
        })),
        playableCount: 0,
        acquiringCount: 0,
        unownedCount: items.length,
        totalCount: items.length,
        pinned: initialCollection?.pinned ?? false,
        updatedAt: new Date().toISOString(),
      };
      onSaved(demoCol);
      onOpenChange(false);
      onToast(`演示模式已预览保存片单「${cleanTitle}」`);
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/api/feed/collections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(initialCollection?.slug ? { slug: initialCollection.slug } : {}),
          title: cleanTitle,
          description: description.trim(),
          items,
          ...(storageId ? { storageId } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        collection?: CollectionView;
        error?: string;
      };
      if (!res.ok || !json.ok || !json.collection) {
        onToast(json.error ?? "保存片单失败，请稍后重试");
        return;
      }
      onSaved(json.collection);
      onOpenChange(false);
      onToast(initialCollection ? `已更新片单「${cleanTitle}」` : `已创建活体片单「${cleanTitle}」`);
    } catch {
      onToast("保存片单失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88dvh] w-[min(620px,calc(100vw-24px))] flex-col p-0 max-md:w-full">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
          <div className="min-w-0">
            <DialogTitle className="m-0 text-base font-semibold text-[var(--m2-ink)]">
              {initialCollection ? "编辑活体片单" : "新建活体片单"}
            </DialogTitle>
            <DialogDescription className="m-0 mt-0.5 text-xs text-[var(--m2-ink-3)]">
              已入库作品可直接播放，未入库作品支持单部或整单收齐
            </DialogDescription>
          </div>
          <DialogClose asChild>
            <button
              type="button"
              aria-label="关闭片单抽屉"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </DialogClose>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="col-title-input" className="m2-field-label">
                  片单标题
                </label>
                <input
                  id="col-title-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={60}
                  placeholder="例如：周末陪家人看 / 冷峻科幻夜"
                  className="m2-input"
                />
              </div>
              <div>
                <label htmlFor="col-desc-input" className="m2-field-label">
                  一句话导语（选填）
                </label>
                <input
                  id="col-desc-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={300}
                  placeholder="例如：两小时内、节奏利落的口碑佳作"
                  className="m2-input"
                />
              </div>
            </div>

            {/* Live TMDB Search */}
            <div>
              <label htmlFor="col-tmdb-search" className="m2-field-label">
                搜索添加影视作品
              </label>
              <div className="m2-search-capsule flex items-center gap-2.5 rounded-[12px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-3 min-h-[40px]">
                {searching ? (
                  <Loader2 size={15} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
                ) : (
                  <Search size={15} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
                )}
                <input
                  id="col-tmdb-search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="输入电影、剧集或番剧名…"
                  className="m2-no-outline min-w-0 flex-1 border-0 bg-transparent text-[13px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    aria-label="清空搜索词"
                    onClick={() => setSearchQuery("")}
                    className="cursor-pointer text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              {searchHits.length > 0 ? (
                <div className="mt-2 divide-y divide-[var(--m2-rule-subtle)] rounded-[14px] bg-[var(--m2-paper)]/75 px-3 py-1">
                  {searchHits.map((hit) => {
                    const added = existingKeys.has(itemKey(hit.mediaType, hit.tmdbId));
                    const poster = tmdbImageUrl(hit.posterPath, "w342");
                    return (
                      <div
                        key={`hit-${hit.id}`}
                        className="flex items-center justify-between gap-3 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          {poster ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={poster}
                              alt={hit.title}
                              loading="lazy"
                              className="h-11 w-[30px] shrink-0 rounded-[5px] bg-[var(--m2-paper-2)] object-cover"
                            />
                          ) : (
                            <div className="flex h-11 w-[30px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                              <Film size={12} aria-hidden="true" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                              {hit.title}
                            </div>
                            <div className="m2-tabular text-[11px] text-[var(--m2-ink-3)]">
                              {hit.year || "未知年份"} · {hit.mediaType === "tv" ? "剧集" : "电影"}
                              {hit.inLibrary ? " · 片库已有" : ""}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={added}
                          onClick={() => handleAddItem(hit)}
                          className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-xs font-medium transition-colors disabled:cursor-default ${
                            added
                              ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]"
                              : "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)] hover:bg-[var(--m2-accent)] hover:text-[var(--m2-accent-ink)]"
                          }`}
                        >
                          {added ? (
                            <>
                              <Check size={12} aria-hidden="true" />
                              已加入
                            </>
                          ) : (
                            <>
                              <Plus size={12} aria-hidden="true" />
                              加入
                            </>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : searchQuery.trim() && !searching ? (
                <div className="mt-2 px-1 text-xs text-[var(--m2-ink-3)]">
                  没有找到匹配的影视条目，请换个关键词试试
                </div>
              ) : null}
            </div>

            {/* Selected Items */}
            <div>
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--m2-ink)]">片单条目</span>
                <span className="m2-tabular text-[var(--m2-ink-3)]">{items.length} / 24 部</span>
              </div>

              {items.length === 0 ? (
                <div className="rounded-[14px] bg-[var(--m2-paper)]/60 px-4 py-6 text-center text-xs text-[var(--m2-ink-3)]">
                  在上方搜索影片并点击「加入」，即可编排你的专属片单
                </div>
              ) : (
                <ul className="m-0 flex list-none flex-col divide-y divide-[var(--m2-rule-subtle)] rounded-[14px] bg-[var(--m2-paper)]/60 px-3 py-1">
                  {items.map((item, idx) => {
                    const poster = tmdbImageUrl(item.posterPath ?? null, "w342");
                    return (
                      <li
                        key={itemKey(item.mediaType, item.tmdbId)}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="m2-tabular w-4 shrink-0 text-xs text-[var(--m2-ink-3)]">
                            {idx + 1}
                          </span>
                          {poster ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={poster}
                              alt={item.title}
                              loading="lazy"
                              className="h-11 w-[30px] shrink-0 rounded-[5px] bg-[var(--m2-paper-2)] object-cover"
                            />
                          ) : (
                            <div className="flex h-11 w-[30px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                              <Film size={12} aria-hidden="true" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                              {item.title}
                            </div>
                            <div className="m2-tabular text-[11px] text-[var(--m2-ink-3)]">
                              {item.year ?? "—"} ·{" "}
                              {item.mediaType === "movie"
                                ? "电影"
                                : item.mediaType === "anime"
                                  ? "动画"
                                  : "剧集"}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={`上移 ${item.title}`}
                            disabled={idx === 0}
                            onClick={() => handleMoveItem(idx, -1)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] disabled:cursor-default disabled:opacity-30"
                          >
                            <ArrowUp size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`下移 ${item.title}`}
                            disabled={idx === items.length - 1}
                            onClick={() => handleMoveItem(idx, 1)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] disabled:cursor-default disabled:opacity-30"
                          >
                            <ArrowDown size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`移除 ${item.title}`}
                            onClick={() => handleRemoveItem(idx)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-danger)]"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
          <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
            已选 {items.length} 部
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || !title.trim() || items.length === 0}
              onClick={() => void handleSave()}
            >
              {saving ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
              {initialCollection ? "保存修改" : "保存片单"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
