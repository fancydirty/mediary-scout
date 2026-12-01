"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Film, Loader2, Search, X } from "lucide-react";
import type { DualSearchExternalItem, DualSearchResponse } from "../app/api/search/route";
import { requestSeriesAction, requestTrackingAction } from "../app/actions";
import { isDemoModeClient } from "../lib/demo-mode";
import { recordDemoAcquisition } from "../lib/demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { isAlreadyOwnedSearchItem, shouldSearchBeforeEnter } from "../lib/dual-search-modal-logic";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useCinemaOverlay } from "./cinema-overlay-context";

type FlatRow = { kind: "external"; item: DualSearchExternalItem };

export function DualSearchModal({ storageId }: { storageId?: string | undefined }) {
  const { searchOpen, searchInitialQuery, closeSearch, openMediaSheet, refreshActivity, showToast } =
    useCinemaOverlay();

  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DualSearchResponse>({
    query: "",
    local: [],
    external: [],
    interpretedQuery: null,
    providerError: null,
  });
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [acquiringIds, setAcquiringIds] = useState<Set<string>>(new Set());
  const [queuedIds, setQueuedIds] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeFetchQueryRef = useRef<string | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (searchOpen) {
      setQuery(searchInitialQuery);
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [searchOpen, searchInitialQuery]);

  const runSearch = useCallback(async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;
    if (activeFetchQueryRef.current === trimmed) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    activeFetchQueryRef.current = trimmed;
    loadingRef.current = true;
    dataRef.current = { query: "", local: [], external: [], interpretedQuery: null, providerError: null };
    setLoading(true);
    setData(dataRef.current);
    setSelectedIndex(0);
    try {
      const qs = new URLSearchParams({ q: trimmed });
      if (storageId) qs.set("w", storageId);
      const res = await fetch(`/api/search?${qs.toString()}`, { cache: "no-store", signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (!res.ok) {
        const failure: DualSearchResponse = {
          query: trimmed,
          local: [],
          external: [],
          interpretedQuery: null,
          providerError: res.status === 401 ? "登录状态已过期，请刷新页面重新登录" : "搜索暂时不可用，请稍后重试",
        };
        dataRef.current = failure;
        setData(failure);
        return;
      }
      const json = (await res.json()) as DualSearchResponse;
      if (!ctrl.signal.aborted) {
        dataRef.current = json;
        setData(json);
      }
    } catch (error) {
      if ((error as { name?: string })?.name !== "AbortError" && !ctrl.signal.aborted) {
        const failure: DualSearchResponse = { query: trimmed, local: [], external: [], interpretedQuery: null, providerError: "搜索连接中断，请检查网络后重试" };
        dataRef.current = failure;
        setData(failure);
      }
    } finally {
      if (abortRef.current === ctrl) {
        activeFetchQueryRef.current = null;
      }
      if (!ctrl.signal.aborted) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [storageId]);

  useEffect(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!searchOpen) {
      abortRef.current?.abort();
      activeFetchQueryRef.current = null;
      loadingRef.current = false;
      setLoading(false);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      abortRef.current?.abort();
      activeFetchQueryRef.current = null;
      loadingRef.current = false;
      dataRef.current = { query: "", local: [], external: [], interpretedQuery: null, providerError: null };
      setLoading(false);
      setData(dataRef.current);
      return;
    }
    if (activeFetchQueryRef.current === trimmed || (!loadingRef.current && dataRef.current.query === trimmed)) {
      return;
    }
    abortRef.current?.abort();
    activeFetchQueryRef.current = null;
    loadingRef.current = true;
    dataRef.current = { query: "", local: [], external: [], interpretedQuery: null, providerError: null };
    setLoading(true);
    setData(dataRef.current);
    setSelectedIndex(0);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void runSearch(trimmed);
    }, 220);
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [query, searchOpen, runSearch]);

  const rows: FlatRow[] = data.external.map((item) => ({ kind: "external", item }));
  const resultsReady = !loading && data.query === query.trim();

  const openOwnedItem = (item: DualSearchExternalItem) => {
    closeSearch();
    openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType });
  };

  const handleDirectAcquire = async (item: DualSearchExternalItem) => {
    if (isAlreadyOwnedSearchItem(item)) {
      openOwnedItem(item);
      return;
    }
    if (acquiringIds.has(item.id) || queuedIds.has(item.id) || item.acquiring || item.actionDisabled) return;
    if (isDemoModeClient()) {
      recordDemoAcquisition({
        tmdbId: item.tmdbId,
        title: item.title,
        year: item.year,
        type: item.mediaType,
        posterPath: item.posterPath,
      });
      setQueuedIds((prev) => new Set(prev).add(item.id));
      refreshActivity();
      showToast(`已将《${item.title}》加入演示获取队列`);
      return;
    }

    setAcquiringIds((prev) => new Set(prev).add(item.id));
    try {
      const result =
        item.mediaType === "tv"
          ? await requestSeriesAction({ candidateId: item.id, storageId })
          : await requestTrackingAction({
              candidateId: item.id,
              currentState: item.actionState,
              ...(storageId ? { storageId } : {}),
            });
      if (result.status === "requested" || result.status === "reserved" || result.status === "active_workflow") {
        setQueuedIds((prev) => new Set(prev).add(item.id));
        refreshActivity();
      }
      showToast(result.message);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败，请稍后重试");
    } finally {
      setAcquiringIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  const activateRow = (row: FlatRow) => {
    if (!resultsReady) return;
    void handleDirectAcquire(row.item);
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % Math.max(rows.length, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + Math.max(rows.length, 1)) % Math.max(rows.length, 1));
    } else if (event.key === "Enter") {
      const trimmed = event.currentTarget.value.trim();
      if (!trimmed) return;
      event.preventDefault();
      if (shouldSearchBeforeEnter({ query: trimmed, loading: loadingRef.current, resultsQuery: dataRef.current.query })) {
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        void runSearch(trimmed);
        return;
      }
      const row = rows[selectedIndex];
      if (row) activateRow(row);
    }
  };

  let rowCursor = 0;

  return (
    <Dialog open={searchOpen} onOpenChange={(next) => (!next ? closeSearch() : undefined)}>
      <DialogContent
        position="top"
        className="flex max-h-[82dvh] w-[min(580px,calc(100vw-24px))] flex-col rounded-[24px] border-0 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      >
        <DialogTitle className="sr-only">输入片名搜索并一键获取</DialogTitle>
        <div className="flex shrink-0 items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-4 py-3.5 sm:px-5 sm:py-4">
          {loading ? (
            <Loader2 size={16} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
          ) : (
            <Search size={16} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
          )}
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="输入片名搜索并一键获取…"
            className="m2-no-outline min-w-0 flex-1 border-0 bg-transparent text-[15px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
          />
          <span className="m2-kbd hidden sm:inline-flex">ESC</span>
          <button
            type="button"
            aria-label="关闭搜索"
            onClick={closeSearch}
            className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] sm:hidden"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden p-2">
          {data.providerError ? (
            <div className="mx-3 my-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-4 py-3 text-xs text-[var(--m2-warn)]">
              元数据搜索暂时不可用：{data.providerError}
            </div>
          ) : null}

          {data.external.length > 0 ? (
            <div className="mb-1">
              <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                <span>搜索结果 · 直接获取</span>
                {data.interpretedQuery ? (
                  <span className="font-normal text-[var(--m2-ink-2)]">已按「{data.interpretedQuery}」匹配</span>
                ) : null}
              </div>
              {data.external.map((item) => {
                const idx = rowCursor++;
                const active = idx === selectedIndex;
                const poster = tmdbImageUrl(item.posterPath, "w342");
                const owned = isAlreadyOwnedSearchItem(item);
                const isBusy = acquiringIds.has(item.id);
                const isQueued = queuedIds.has(item.id) || item.acquiring;
                const label = owned
                  ? "打开详情"
                  : isBusy
                    ? "提交中…"
                    : isQueued
                      ? "已在队列"
                      : item.actionState === "can_reserve"
                        ? "预定上线"
                        : item.mediaType === "tv"
                          ? "获取全剧"
                          : "一键获取";

                return (
                  <div
                    key={`ext-${item.id}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    className={`grid w-full grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] px-3 py-2 transition-colors duration-150 ${
                      active ? "bg-[var(--m2-paper-2)]" : "hover:bg-[var(--m2-paper-2)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (owned && resultsReady) openOwnedItem(item);
                      }}
                      disabled={owned && !resultsReady}
                      className="cursor-pointer disabled:cursor-not-allowed"
                      aria-label={`查看 ${item.title} 详情`}
                    >
                      <Thumb src={poster} title={item.title} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (owned && resultsReady) openOwnedItem(item);
                      }}
                      disabled={!owned || !resultsReady}
                      className="min-w-0 cursor-pointer text-left disabled:cursor-default"
                    >
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
                      <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                        {item.year} · {item.mediaType === "tv" ? `剧集 · 共 ${Math.max(1, item.seasonNumbers.length)} 季` : "电影"}
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={!resultsReady || (!owned && (isBusy || isQueued || item.actionDisabled))}
                      onClick={() => void handleDirectAcquire(item)}
                      className={`inline-flex h-8 cursor-pointer items-center rounded-full px-3.5 text-xs font-semibold whitespace-nowrap transition-[background-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-55 ${
                        isQueued || owned
                          ? "border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]"
                          : "bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] hover:bg-[var(--m2-cta-hover)]"
                      }`}
                    >
                      {label}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : query.trim() && loading ? (
            <div className="px-3 py-10 text-center text-xs text-[var(--m2-ink-3)]">正在搜索「{query.trim()}」…</div>
          ) : query.trim() && !loading && data.query === query.trim() && !data.providerError ? (
            <div className="px-3 py-10 text-center text-xs text-[var(--m2-ink-3)]">暂时没有匹配的影视结果</div>
          ) : null}

          {!query.trim() ? (
            <div className="px-3 py-10 text-center text-xs leading-relaxed text-[var(--m2-ink-3)]">
              输入电影、剧集或番剧名称，点击「获取」直接后台入库
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] px-4 py-3 text-xs text-[var(--m2-ink-3)] sm:px-5">
          <span>确定片名可直接一键获取，不经过对话</span>
          <span className="hidden sm:inline">↑ ↓ 移动 · 回车确认</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Thumb({ src, title }: { src: string | null; title: string }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={title} className="h-[52px] w-[36px] rounded-[6px] bg-[var(--m2-paper-2)] object-cover" />;
  }
  return (
    <div className="flex h-[52px] w-[36px] items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
      <Film size={14} aria-hidden="true" />
    </div>
  );
}
