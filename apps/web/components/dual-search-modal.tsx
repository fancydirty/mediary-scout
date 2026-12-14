"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Film, Loader2, Search, X } from "lucide-react";
import type { DualSearchExternalItem, DualSearchResponse, SearchItemStatus } from "../app/api/search/route";
import { requestSeriesAction, requestTrackingAction } from "../app/actions";
import { isDemoModeClient } from "../lib/demo-mode";
import { recordDemoAcquisition } from "../lib/demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { ACTIVITY_CHANGE_EVENT, activityKey, type ActivityChange } from "../lib/activity-observation";
import { isAlreadyOwnedSearchItem, reconcileSearchItem, shouldSearchBeforeEnter } from "../lib/dual-search-modal-logic";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useCinemaOverlay } from "./cinema-overlay-context";

const EMPTY_SEARCH: DualSearchResponse = {
  query: "",
  external: [],
  interpretedQuery: null,
  providerError: null,
};

export function DualSearchModal({ storageId }: { storageId?: string | undefined }) {
  const { mediaTarget, searchOpen, searchInitialQuery, closeSearch, openMediaSheet, refreshActivity, showToast } =
    useCinemaOverlay();

  const [query, setQuery] = useState("");
  const [pendingQuery, setPendingQuery] = useState<string | null>(null);
  const [data, setData] = useState(EMPTY_SEARCH);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [acquiringIds, setAcquiringIds] = useState<Set<string>>(new Set());
  const [receipts, setReceipts] = useState<Map<string, string>>(new Map());
  const [changedKeys, setChangedKeys] = useState<Set<string>>(new Set());
  const scrollTop = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const activeSearchRef = useRef<{ query: string; controller: AbortController } | null>(null);
  const dataRef = useRef(EMPTY_SEARCH);
  const loadingRef = useRef(false);

  const resetSearch = useCallback(() => {
    activeSearchRef.current?.controller.abort();
    activeSearchRef.current = null;
    loadingRef.current = false;
    dataRef.current = EMPTY_SEARCH;
    scrollTop.current = 0;
    setPendingQuery(null);
    setReceipts(new Map());
    setChangedKeys(new Set());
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
    setReceipts(new Map());
    setChangedKeys(new Set());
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

  useEffect(() => {
    resetSearch();
    // A legacy ?q= deep link is a draft, just like text the user typed.
    setQuery(searchOpen ? searchInitialQuery.trim() : "");
    return () => activeSearchRef.current?.controller.abort();
  }, [searchOpen, searchInitialQuery, storageId, resetSearch]);

  const trimmed = query.trim();
  const searchingCurrentQuery = pendingQuery === trimmed;
  const resultsReady = Boolean(trimmed) && !searchingCurrentQuery && data.query === trimmed;
  const rows = resultsReady ? data.external : [];
  const providerError = resultsReady ? data.providerError : null;
  const localCount = rows.filter(row => row.inLibrary).length;

  useEffect(() => {
    if (!searchOpen || isDemoModeClient()) return;
    const onChange = (event: Event) => {
      const change = (event as CustomEvent<ActivityChange>).detail;
      const keys = loadingRef.current ? change.changedKeys : dataRef.current.external
        .filter(item => change.unidentified || change.changedKeys.includes(item.id))
        .map(item => item.id);
      if (keys.length) setChangedKeys(prev => new Set([...prev, ...keys]));
    };
    window.addEventListener(ACTIVITY_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(ACTIVITY_CHANGE_EVENT, onChange);
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen || mediaTarget || !resultsReady || !changedKeys.size) return;
    const keys = data.external.filter(item => changedKeys.has(item.id)).map(item => item.id);
    if (!keys.length) return;
    const controller = new AbortController();
    const qs = new URLSearchParams();
    for (const key of keys) qs.append("status", key);
    if (storageId) qs.set("w", storageId);
    void fetch(`/api/search?${qs}`, { cache: "no-store", signal: controller.signal })
      .then(async res => res.ok ? await res.json() as SearchItemStatus[] : null)
      .then(statuses => {
        if (!statuses || controller.signal.aborted || dataRef.current !== data) return;
        const updates = new Map(statuses.map(row => [row.id, row]));
        const next = { ...data, external: data.external.map(item => {
          const status = updates.get(item.id);
          return status ? reconcileSearchItem(item, status) : item;
        }) };
        dataRef.current = next;
        setData(next);
        setReceipts(prev => new Map([...prev].filter(([key]) => !updates.has(key))));
        setChangedKeys(current => current === changedKeys ? new Set() : current);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [searchOpen, mediaTarget, resultsReady, changedKeys, data, storageId]);

  const openItem = (item: DualSearchExternalItem) => {
    scrollTop.current = resultsRef.current?.scrollTop ?? 0;
    openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.libraryType ?? item.mediaType });
  };

  const handleDirectAcquire = async (item: DualSearchExternalItem) => {
    if (isAlreadyOwnedSearchItem(item)) {
      openItem(item);
      return;
    }
    if (acquiringIds.has(item.id) || receipts.has(item.id) || item.acquiring || item.actionDisabled) return;
    if (isDemoModeClient()) {
      recordDemoAcquisition({
        tmdbId: item.tmdbId,
        title: item.title,
        year: item.year,
        type: item.mediaType,
        posterPath: item.posterPath,
      });
      setReceipts((prev) => new Map(prev).set(item.id, "已排队"));
      refreshActivity();
      showToast(`已将《${item.title}》加入演示获取队列`);
      return;
    }

    setAcquiringIds((prev) => new Set(prev).add(item.id));
    try {
      const result =
        item.mediaType === "tv"
          ? await requestSeriesAction({
              title: item.title,
              candidateId: `tmdb_tv_${item.tmdbId}_s${item.seasonNumbers.find((season) => season > 0) ?? item.seasonNumbers[0] ?? 1}`,
              storageId,
            })
          : await requestTrackingAction({
              title: item.title,
              candidateId: `tmdb_movie_${item.tmdbId}`,
              currentState: item.actionState,
              ...(storageId ? { storageId } : {}),
            });
      if (result.status === "requested" || result.status === "reserved" || result.status === "active_workflow") {
        const label = result.queueLabel ?? (result.status === "reserved" ? "已预定" : result.status === "active_workflow" ? "处理中" : "已排队");
        setReceipts((prev) => new Map(prev).set(item.id, label));
        refreshActivity(activityKey(item.mediaType, item.tmdbId));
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
      const index = (selectedIndex + step + rows.length) % rows.length;
      setSelectedIndex(index);
      resultsRef.current?.querySelectorAll("[data-search-item]")[index]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      const currentQuery = event.currentTarget.value.trim();
      if (!currentQuery) return;
      event.preventDefault();
      const result = dataRef.current;
      if (shouldSearchBeforeEnter({ query: currentQuery, loading: loadingRef.current,
        resultsQuery: result.providerError && !result.external.length ? "" : result.query })) {
        void runSearch(currentQuery);
        return;
      }
      const item = rows[selectedIndex];
      if (item && currentQuery === trimmed) openItem(item);
    }
  };

  return (
    <Dialog open={searchOpen && !mediaTarget} onOpenChange={(next) => (!next ? closeSearch() : undefined)}>
      <DialogContent
        position="top"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (!inputRef.current) return;
          event.preventDefault();
          inputRef.current.focus({ preventScroll: true });
          if (resultsRef.current) resultsRef.current.scrollTop = scrollTop.current;
        }}
        className="m2-search-dialog flex max-h-[80dvh] w-[min(680px,calc(100vw-24px))] flex-col rounded-[24px] border-0"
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
            placeholder="搜片名或原名"
            enterKeyHint="search"
            autoComplete="off"
            className="m2-no-outline min-w-0 flex-1 border-0 bg-transparent text-base text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
          />
          {trimmed ? (
            <button
              type="button"
              aria-label="执行搜索"
              onClick={() => void runSearch(trimmed)}
              className="h-9 shrink-0 cursor-pointer rounded-full bg-accent px-4 text-sm font-semibold text-accent-ink hover:bg-[var(--m2-accent-hover)]"
            >
              搜索
            </button>
          ) : null}
          <button
            type="button"
            aria-label="关闭搜索"
            onClick={closeSearch}
            className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div ref={resultsRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 [scrollbar-width:none]">
          {providerError ? (
            <div className="mx-3 my-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-4 py-3 text-xs text-[var(--m2-warn)]">
              {localCount ? "暂时无法搜索片库外的作品，已显示片库结果。" : `元数据搜索暂时不可用：${providerError}`}
            </div>
          ) : null}

          {rows.length > 0 ? (
            <div className="mb-1">
              <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                <span>{rows[0]?.inLibrary ? "片库里" : "搜索结果"}</span>
                {data.interpretedQuery ? (
                  <span className="font-normal text-[var(--m2-ink-2)]">已按「{data.interpretedQuery}」匹配</span>
                ) : null}
              </div>
              {rows.map((item, idx) => {
                const active = idx === selectedIndex;
                const poster = tmdbImageUrl(item.posterPath, "w342");
                const owned = isAlreadyOwnedSearchItem(item);
                const isBusy = acquiringIds.has(item.id);
                const receipt = receipts.get(item.id);
                const isQueued = Boolean(receipt) || item.acquiring;
                const kind = item.libraryType === "anime" ? "动画" : item.mediaType === "tv" ? "剧集" : "电影";
                const seasons = item.seasonNumbers.filter(n => n > 0).length;
                const detail = [item.year || null, kind,
                  seasons ? `${item.inLibrary ? "片库 " : "共 "}${seasons} 季` : null,
                  item.acquisitionStatus === "queued" ? item.queueLabel ?? "排队中" : item.acquisitionStatus === "running" ? "获取中" : null,
                ].filter(Boolean).join(" · ");
                const label = owned
                  ? "打开详情"
                  : isBusy
                    ? "提交中"
                    : isQueued
                      ? receipt ?? item.queueLabel ?? (item.acquisitionStatus === "queued" ? "已排队" : "处理中")
                      : item.actionState === "can_reserve"
                        ? "预约上映"
                        : item.mediaType === "tv"
                          ? "获取全剧"
                          : "一键获取";

                return (
                  <Fragment key={`ext-${item.id}`}>
                    {idx > 0 && !item.inLibrary && rows[idx - 1]?.inLibrary ? (
                      <div className="px-3 pt-3 pb-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">更多作品</div>
                    ) : null}
                  <div
                    data-search-item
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
                        <span className="line-clamp-2 text-[15px] font-semibold leading-snug text-ink">{item.title}</span>
                        <span className="m2-tabular mt-1 block text-[13px] text-ink-2">
                          {detail}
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
                      className={`mr-2 inline-flex h-9 shrink-0 cursor-pointer items-center rounded-full px-3 text-[13px] font-semibold whitespace-nowrap transition-[background-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-55 ${
                        isQueued || owned
                          ? "border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]"
                          : "bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] hover:bg-[var(--m2-cta-hover)]"
                      }`}
                    >
                      {label}
                    </button>
                  </div>
                  </Fragment>
                );
              })}
            </div>
          ) : !providerError ? (
            <div className="px-3 py-7 text-center text-sm text-ink-2" role="status">
              {!trimmed
                ? "同时搜索片库和 TMDB"
                : searchingCurrentQuery
                  ? `正在搜索「${trimmed}」…`
                  : resultsReady
                    ? "暂时没有匹配的影视结果"
                    : `搜索「${trimmed}」`}
            </div>
          ) : null}
        </div>

        <div className="hidden items-center justify-end gap-2 border-t border-[var(--m2-rule-subtle)] px-4 py-2.5 text-[11px] text-[var(--m2-ink-3)] sm:flex sm:px-5">
          {rows.length > 0 ? "↑↓ 选择 · Enter 查看详情 · Esc 关闭" : "Enter 搜索 · Esc 关闭"}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Thumb({ src }: { src: string | null }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt="" className="h-[72px] w-12 shrink-0 rounded-lg bg-[var(--m2-paper-2)] object-cover" />;
  }
  return (
    <span className="flex h-[72px] w-12 shrink-0 items-center justify-center rounded-lg bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
      <Film size={14} aria-hidden="true" />
    </span>
  );
}
