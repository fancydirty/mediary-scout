"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Brain, Clapperboard, Film, Loader2, MessageCircle, Search, Settings, ShieldCheck, Sparkles, X } from "lucide-react";
import type {
  DualSearchExternalItem,
  DualSearchLocalItem,
  DualSearchResponse,
} from "../app/api/search/route";
import { requestSeriesAction, requestTrackingAction } from "../app/actions";
import { isDemoModeClient } from "../lib/demo-mode";
import { recordDemoAcquisition } from "../lib/demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useCinemaOverlay } from "./cinema-overlay-context";

type FlatRow =
  | { kind: "local"; item: DualSearchLocalItem }
  | { kind: "external"; item: DualSearchExternalItem }
  | { kind: "jump"; id: string; label: string; subtitle: string; href: string }
  | { kind: "muse"; query: string };

export function DualSearchModal({ storageId }: { storageId?: string | undefined }) {
  const router = useRouter();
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

  useEffect(() => {
    if (searchOpen) {
      setQuery(searchInitialQuery);
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [searchOpen, searchInitialQuery]);

  useEffect(() => {
    if (!searchOpen) return;
    const trimmed = query.trim();
    // Immediately abort any prior in-flight search and clear stale results so pressing Enter
    // during debounce or after a failed query can NEVER open/acquire a title for the old query.
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setData({
      query: trimmed,
      local: [],
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
    setSelectedIndex(0);
    setLoading(true);

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const qs = new URLSearchParams();
          if (trimmed) qs.set("q", trimmed);
          if (storageId) qs.set("w", storageId);
          const res = await fetch(`/api/search?${qs.toString()}`, {
            cache: "no-store",
            signal: ctrl.signal,
          });
          if (ctrl.signal.aborted) return;
          if (!res.ok) {
            setData({
              query: trimmed,
              local: [],
              external: [],
              interpretedQuery: null,
              providerError:
                res.status === 401
                  ? "登录状态已过期，请刷新页面重新登录"
                  : "搜索暂时不可用，请稍后重试",
            });
            return;
          }
          const json = (await res.json()) as DualSearchResponse;
          if (ctrl.signal.aborted) return;
          setData(json);
          setSelectedIndex(0);
        } catch (error) {
          if ((error as { name?: string })?.name !== "AbortError" && !ctrl.signal.aborted) {
            setData({
              query: trimmed,
              local: [],
              external: [],
              interpretedQuery: null,
              providerError: "搜索连接中断，请检查网络后重试",
            });
          }
        } finally {
          if (!ctrl.signal.aborted) setLoading(false);
        }
      })();
    }, trimmed ? 220 : 0);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, searchOpen, storageId]);

  const wQuery = storageId ? `?w=${encodeURIComponent(storageId)}` : "";
  const quickJumps: Array<{ id: string; label: string; subtitle: string; href: string }> =
    query.trim().length === 0
      ? [
          { id: "muse", label: "打开影伴", subtitle: "和私人影院搭子聊片、查网盘、改空间", href: `/muse${wQuery}` },
          { id: "brain", label: "影伴档案与观影记忆", subtitle: "查看或编辑性格、口味记忆与提醒边界", href: storageId ? `/muse?panel=brain&w=${encodeURIComponent(storageId)}` : "/muse?panel=brain" },
          { id: "tonight", label: "今晚片单空间", subtitle: "随时开播的私人精选放映厅", href: `/spaces${wQuery}` },
          { id: "health", label: "片源巡检", subtitle: "检查网盘健康度与待补齐片源", href: storageId ? `/spaces?space=health&w=${encodeURIComponent(storageId)}` : "/spaces?space=health" },
          { id: "settings", label: "设置", subtitle: "管理网盘、模型、字幕源与远程通道", href: `/settings${wQuery}` },
        ]
      : [];

  const rows: FlatRow[] = [
    ...data.local.map((item): FlatRow => ({ kind: "local", item })),
    ...data.external.map((item): FlatRow => ({ kind: "external", item })),
    ...quickJumps.map((j): FlatRow => ({ kind: "jump", ...j })),
    { kind: "muse", query: query.trim() },
  ];

  const handleDirectAcquire = async (item: DualSearchExternalItem) => {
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
    if (row.kind === "local") {
      closeSearch();
      openMediaSheet({ tmdbId: row.item.tmdbId, mediaType: row.item.type });
      return;
    }
    if (row.kind === "external") {
      void handleDirectAcquire(row.item);
      return;
    }
    if (row.kind === "jump") {
      closeSearch();
      router.push(row.href);
      return;
    }
    closeSearch();
    const ask = row.query || "帮我挑一部今晚适合看的高分影片";
    const qs = new URLSearchParams({ ask });
    if (storageId) qs.set("w", storageId);
    router.push(`/muse?${qs.toString()}`);
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % Math.max(rows.length, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + Math.max(rows.length, 1)) % Math.max(rows.length, 1));
    } else if (event.key === "Enter" && rows[selectedIndex]) {
      event.preventDefault();
      activateRow(rows[selectedIndex]!);
    }
  };

  let rowCursor = 0;

  return (
    <Dialog open={searchOpen} onOpenChange={(next) => (!next ? closeSearch() : undefined)}>
      <DialogContent
        position="top"
        className="flex max-h-[82dvh] w-[min(580px,calc(100vw-24px))] flex-col rounded-[24px] border-0 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      >
        <DialogTitle className="sr-only">搜索片库与全网影视</DialogTitle>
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
            placeholder="搜片名，或描述想看的问影伴…"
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

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {data.local.length > 0 ? (
            <div className="mb-1">
              <div className="px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                片库已有 · 直接打开
              </div>
              {data.local.map((item) => {
                const idx = rowCursor++;
                const active = idx === selectedIndex;
                const poster = tmdbImageUrl(item.posterPath, "w342");
                const isSeries = item.type !== "movie";
                return (
                  <button
                    key={`local-${item.type}-${item.tmdbId}`}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => activateRow({ kind: "local", item })}
                    className={`grid w-full cursor-pointer grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] px-3 py-2 text-left transition-colors duration-150 ${
                      active ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]" : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)]"
                    }`}
                  >
                    <Thumb src={poster} title={item.title} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
                      <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                        {item.year} · {isSeries ? `${item.seasonCount} 季 · 已入库 ${item.obtainedEpisodes} 集` : "电影 · 已在片库"}
                      </div>
                    </div>
                    <span className="inline-flex h-8 items-center rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-3.5 text-xs font-medium text-[var(--m2-ink)]">
                      {isSeries ? "选集" : "打开"}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {data.providerError ? (
            <div className="mx-3 my-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-4 py-3 text-xs text-[var(--m2-warn)]">
              元数据搜索暂时不可用：{data.providerError}
            </div>
          ) : null}

          {data.external.length > 0 ? (
            <div className="mb-1">
              <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                <span>全网影视 · 不经过对话直接获取</span>
                {data.interpretedQuery ? (
                  <span className="font-normal text-[var(--m2-ink-2)]">已按「{data.interpretedQuery}」匹配</span>
                ) : null}
              </div>
              {data.external.map((item) => {
                const idx = rowCursor++;
                const active = idx === selectedIndex;
                const poster = tmdbImageUrl(item.posterPath, "w342");
                const isBusy = acquiringIds.has(item.id);
                const isQueued = queuedIds.has(item.id) || item.acquiring;
                const label = isBusy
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
                        closeSearch();
                        openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType });
                      }}
                      className="cursor-pointer"
                      aria-label={`查看 ${item.title} 详情`}
                    >
                      <Thumb src={poster} title={item.title} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closeSearch();
                        openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType });
                      }}
                      className="min-w-0 cursor-pointer text-left"
                    >
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
                      <div className="m2-tabular mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">
                        {item.year} · {item.mediaType === "tv" ? `剧集 · 共 ${Math.max(1, item.seasonNumbers.length)} 季` : "电影"}
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy || isQueued || item.actionDisabled}
                      onClick={() => void handleDirectAcquire(item)}
                      className={`inline-flex h-8 cursor-pointer items-center rounded-full px-3.5 text-xs font-semibold whitespace-nowrap transition-[background-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-55 ${
                        isQueued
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
          ) : null}

          {quickJumps.length > 0 ? (
            <div className="mb-1">
              <div className="px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">快捷跳转</div>
              {quickJumps.map((item) => {
                const idx = rowCursor++;
                const active = idx === selectedIndex;
                const jumpIcons = {
                  muse: MessageCircle,
                  brain: Brain,
                  tonight: Clapperboard,
                  health: ShieldCheck,
                  settings: Settings,
                } as const;
                const Icon = jumpIcons[item.id as keyof typeof jumpIcons] ?? Settings;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => activateRow({ kind: "jump", ...item })}
                    className={`flex w-full cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2.5 text-left transition-colors duration-150 ${
                      active ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]" : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)]"
                    }`}
                  >
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]">
                      <Icon size={14} aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">{item.label}</div>
                      <div className="truncate text-[11px] text-[var(--m2-ink-3)]">{item.subtitle}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}

          <div>
            <div className="px-3 py-2 text-[11px] font-semibold text-[var(--m2-ink-3)]">拿不定主意？交给影伴</div>
            {(() => {
              const idx = rowCursor++;
              const active = idx === selectedIndex;
              return (
                <button
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => activateRow({ kind: "muse", query: query.trim() })}
                  className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[12px] px-3 py-3 text-left text-[13px] transition-colors duration-150 ${
                    active ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]" : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)]"
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-2.5 truncate">
                    <Sparkles size={14} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                    <span className="truncate">
                      {query.trim() ? `让影伴帮我找：「${query.trim()}」` : "描述今晚心情或剧情印象，让影伴挑片"}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-[var(--m2-ink-3)]">去影伴</span>
                </button>
              );
            })()}
          </div>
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
