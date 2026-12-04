"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Film, Loader2, Search, X } from "lucide-react";
import type { DualSearchExternalItem, DualSearchResponse } from "../app/api/search/route";
import { requestSeriesAction, requestTrackingAction } from "../app/actions";
import { isDemoModeClient } from "../lib/demo-mode";
import { recordDemoAcquisition } from "../lib/demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { isAlreadyOwnedSearchItem, shouldSearchBeforeEnter } from "../lib/dual-search-modal-logic";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useCinemaOverlay } from "./cinema-overlay-context";

const EMPTY_SEARCH: DualSearchResponse = {
  query: "",
  external: [],
  interpretedQuery: null,
  providerError: null,
};

export function DualSearchModal({ storageId }: { storageId?: string | undefined }) {
  const { searchOpen, searchInitialQuery, closeSearch, openMediaSheet, refreshActivity, showToast } =
    useCinemaOverlay();

  const [query, setQuery] = useState("");
  const [pendingQuery, setPendingQuery] = useState<string | null>(null);
  const [data, setData] = useState(EMPTY_SEARCH);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [acquiringIds, setAcquiringIds] = useState<Set<string>>(new Set());
  const [queuedIds, setQueuedIds] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeSearchRef = useRef<{ query: string; controller: AbortController } | null>(null);
  const dataRef = useRef(EMPTY_SEARCH);
  const loadingRef = useRef(false);

  const resetSearch = useCallback(() => {
    activeSearchRef.current?.controller.abort();
    activeSearchRef.current = null;
    loadingRef.current = false;
    dataRef.current = EMPTY_SEARCH;
    setPendingQuery(null);
    setData(EMPTY_SEARCH);
    setSelectedIndex(0);
  }, []);

  const runSearch = async (trimmed: string) => {
    if (!trimmed || activeSearchRef.current?.query === trimmed) return;
    activeSearchRef.current?.controller.abort();
    const ctrl = new AbortController();
    activeSearchRef.current = { query: trimmed, controller: ctrl };
    loadingRef.current = true;
    dataRef.current = EMPTY_SEARCH;
    setPendingQuery(trimmed);
    setData(EMPTY_SEARCH);
    setSelectedIndex(0);
    try {
      const qs = new URLSearchParams({ q: trimmed });
      if (storageId) qs.set("w", storageId);
      const res = await fetch(`/api/search?${qs.toString()}`, { cache: "no-store", signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (!res.ok) {
        const failure: DualSearchResponse = {
          query: trimmed,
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
        const failure: DualSearchResponse = { query: trimmed, external: [], interpretedQuery: null, providerError: "搜索连接中断，请检查网络后重试" };
        dataRef.current = failure;
        setData(failure);
      }
    } finally {
      if (activeSearchRef.current?.controller === ctrl) {
        activeSearchRef.current = null;
        loadingRef.current = false;
        setPendingQuery(null);
      }
    }
  };

  const searchOnOpen = useEffectEvent(() => {
    const initialQuery = searchInitialQuery.trim();
    setQuery(initialQuery);
    if (initialQuery) void runSearch(initialQuery);
  });

  useEffect(() => {
    if (!searchOpen) {
      setQuery("");
      resetSearch();
      return;
    }
    let cancelled = false;
    // Skip the discarded effect setup in Strict Mode before starting a request.
    queueMicrotask(() => {
      if (!cancelled) searchOnOpen();
    });
    return () => {
      cancelled = true;
      activeSearchRef.current?.controller.abort();
      activeSearchRef.current = null;
    };
  }, [searchOpen, resetSearch]);

  const trimmed = query.trim();
  const searchingCurrentQuery = pendingQuery === trimmed;
  const resultsReady = Boolean(trimmed) && !searchingCurrentQuery && data.query === trimmed;
  const rows = resultsReady ? data.external : [];
  const providerError = resultsReady ? data.providerError : null;

  const openItem = (item: DualSearchExternalItem) => {
    closeSearch();
    openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType });
  };

  const handleDirectAcquire = async (item: DualSearchExternalItem) => {
    if (isAlreadyOwnedSearchItem(item)) {
      openItem(item);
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

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelectedIndex((prev) => (prev + step + rows.length) % rows.length);
    } else if (event.key === "Enter") {
      const currentQuery = event.currentTarget.value.trim();
      if (!currentQuery) return;
      event.preventDefault();
      if (shouldSearchBeforeEnter({ query: currentQuery, loading: loadingRef.current, resultsQuery: dataRef.current.query })) {
        void runSearch(currentQuery);
        return;
      }
      const item = rows[selectedIndex];
      if (item && currentQuery === trimmed) openItem(item);
    }
  };

  return (
    <Dialog open={searchOpen} onOpenChange={(next) => (!next ? closeSearch() : undefined)}>
      <DialogContent
        position="top"
        onOpenAutoFocus={(event) => {
          if (!inputRef.current) return;
          event.preventDefault();
          inputRef.current.focus();
        }}
        className="flex max-h-[82dvh] w-[min(580px,calc(100vw-24px))] flex-col rounded-[24px] border-0 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      >
        <DialogTitle className="sr-only">输入片名搜索并一键获取</DialogTitle>
        <div className="flex shrink-0 items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-4 py-3.5 sm:px-5 sm:py-4">
          {searchingCurrentQuery ? (
            <Loader2 size={16} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
          ) : (
            <Search size={16} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
          )}
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              const draft = event.currentTarget.value;
              setQuery(draft);
              if (!draft.trim()) resetSearch();
            }}
            onKeyDown={onInputKeyDown}
            aria-label="片名"
            placeholder="输入片名搜索…"
            className="m2-no-outline min-w-0 flex-1 border-0 bg-transparent text-[15px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
          />
          {trimmed ? (
            <button
              type="button"
              aria-label="执行搜索"
              onClick={() => void runSearch(trimmed)}
              className="h-8 shrink-0 cursor-pointer rounded-full bg-[var(--m2-paper-2)] px-3 text-xs font-semibold text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
            >
              搜索
            </button>
          ) : null}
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
          {providerError ? (
            <div className="mx-3 my-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-4 py-3 text-xs text-[var(--m2-warn)]">
              元数据搜索暂时不可用：{providerError}
            </div>
          ) : null}

          {rows.length > 0 ? (
            <div className="mb-1">
              <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                <span>搜索结果</span>
                {data.interpretedQuery ? (
                  <span className="font-normal text-[var(--m2-ink-2)]">已按「{data.interpretedQuery}」匹配</span>
                ) : null}
              </div>
              {rows.map((item, idx) => {
                const active = idx === selectedIndex;
                const poster = tmdbImageUrl(item.posterPath, "w342");
                const owned = isAlreadyOwnedSearchItem(item);
                const isBusy = acquiringIds.has(item.id);
                const isQueued = queuedIds.has(item.id) || item.acquiring;
                const label = owned
                  ? "打开详情"
                  : isBusy
                    ? "获取中"
                    : isQueued
                      ? "队列中"
                      : item.actionState === "can_reserve"
                        ? "预约上映"
                        : item.mediaType === "tv"
                          ? "获取全剧"
                          : "一键获取";

                return (
                  <div
                    key={`ext-${item.id}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    className={`flex w-full items-center rounded-[12px] transition-colors duration-150 ${
                      active ? "bg-[var(--m2-paper-2)]" : "hover:bg-[var(--m2-paper-2)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => openItem(item)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2 text-left"
                      aria-label={`查看 ${item.title} 详情`}
                    >
                      <Thumb src={poster} />
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</span>
                        <span className="m2-tabular mt-0.5 block truncate text-xs text-[var(--m2-ink-3)]">
                          {item.year} · {item.mediaType === "tv" ? `剧集 · 共 ${Math.max(1, item.seasonNumbers.length)} 季` : "电影"}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={!owned && (isBusy || isQueued || item.actionDisabled)}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleDirectAcquire(item);
                      }}
                      className={`mr-3 inline-flex h-8 shrink-0 cursor-pointer items-center rounded-full px-3.5 text-xs font-semibold whitespace-nowrap transition-[background-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-55 ${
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
          ) : !providerError ? (
            <div className="px-3 py-10 text-center text-xs text-[var(--m2-ink-3)]">
              {!trimmed
                ? "输入片名后按回车搜索"
                : searchingCurrentQuery
                  ? `正在搜索「${trimmed}」…`
                  : resultsReady
                    ? "暂时没有匹配的影视结果"
                    : `按 Enter 搜索「${trimmed}」`}
            </div>
          ) : null}
        </div>

        <div className="hidden items-center justify-end gap-2 border-t border-[var(--m2-rule-subtle)] px-4 py-2.5 text-[11px] text-[var(--m2-ink-3)] sm:flex sm:px-5">
          {rows.length > 0
            ? "↑↓ 选择 · Enter 查看详情 · 点右侧按钮直接获取 · Esc 关闭"
            : resultsReady || searchingCurrentQuery
              ? "Esc 关闭"
              : "Enter 搜索 · Esc 关闭"}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Thumb({ src }: { src: string | null }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt="" className="h-[52px] w-[36px] shrink-0 rounded-[6px] bg-[var(--m2-paper-2)] object-cover" />;
  }
  return (
    <span className="flex h-[52px] w-[36px] shrink-0 items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
      <Film size={14} aria-hidden="true" />
    </span>
  );
}
