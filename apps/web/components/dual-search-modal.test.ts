import {
  Children,
  createElement,
  isValidElement,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestSeriesAction, requestTrackingAction } from "../app/actions";
import type { DualSearchExternalItem, DualSearchResponse } from "../app/api/search/route";
import { ACTIVITY_CHANGE_EVENT } from "../lib/activity-observation";
import { DualSearchModal } from "./dual-search-modal";

const searchState = {
  searchOpen: false,
  searchInitialQuery: "",
  closeSearch: vi.fn(),
  openMediaSheet: vi.fn(),
  refreshActivity: vi.fn(),
  showToast: vi.fn(),
};
vi.mock("./cinema-overlay-context", () => ({ useCinemaOverlay: () => searchState }));
vi.mock("../app/actions", () => ({ requestSeriesAction: vi.fn(), requestTrackingAction: vi.fn() }));
vi.mock("../lib/demo-mode", () => ({ isDemoModeClient: () => false }));
vi.mock("../lib/demo-session", () => ({ recordDemoAcquisition: vi.fn() }));
vi.mock("./ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? createElement("div", null, children) : null,
  DialogContent: ({ children, className }: ComponentProps<"div">) => createElement("div", { className }, children),
  DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
}));

// Like the other node-only component tests, exercise the rendered handlers without a DOM dependency.
let cursor = 0;
let slots: unknown[] = [];
let effects: Array<() => void> = [];
const cleanups = new Map<number, () => void>();

function slot<T>(initial: () => T): [number, T] {
  const idx = cursor++;
  if (!(idx in slots)) slots[idx] = initial();
  return [idx, slots[idx] as T];
}

function sameDeps(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((value, idx) => Object.is(value, b[idx]));
}

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState<T>(initial: T) {
    const [idx, value] = slot(() => initial);
    return [value, (next: T | ((prev: T) => T)) => {
      slots[idx] = typeof next === "function" ? (next as (prev: T) => T)(slots[idx] as T) : next;
    }];
  },
  useRef<T>(initial: T) {
    return slot(() => ({ current: initial }))[1];
  },
  useCallback<T>(callback: T, deps: readonly unknown[]) {
    const [idx, prev] = slot(() => ({ callback, deps }));
    if (sameDeps(prev.deps, deps)) return prev.callback;
    slots[idx] = { callback, deps };
    return callback;
  },
  useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
    const [idx, prev] = slot<readonly unknown[] | null>(() => null);
    if (prev && sameDeps(prev, deps)) return;
    slots[idx] = deps;
    effects.push(() => {
      cleanups.get(idx)?.();
      cleanups.delete(idx);
      const cleanup = effect();
      if (cleanup) cleanups.set(idx, cleanup);
    });
  },
}));

function render() {
  cursor = 0;
  const tree = DualSearchModal({ storageId: "drive-1" });
  for (const effect of effects.splice(0)) effect();
  return tree;
}

function find<T extends "input" | "button">(
  node: ReactNode,
  tag: T,
  matches: (props: ComponentProps<T>) => boolean = () => true,
): ComponentProps<T> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (node.type === tag && matches(node.props as ComponentProps<T>)) return node.props as ComponentProps<T>;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, tag, matches);
    if (found) return found;
  }
}

function typeQuery(value: string) {
  find(render(), "input")!.onChange!({ currentTarget: { value } } as ChangeEvent<HTMLInputElement>);
  render();
}

function pressKey(key: string, isComposing = false, keyCode = 0) {
  const input = find(render(), "input")!;
  input.onKeyDown!({
    key,
    keyCode,
    currentTarget: { value: input.value },
    nativeEvent: { isComposing },
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent<HTMLInputElement>);
  render();
}

function clickButton(matches: (props: ComponentProps<"button">) => boolean) {
  const button = find(render(), "button", matches)!;
  expect(button.disabled).not.toBe(true);
  const stopPropagation = vi.fn();
  button.onClick!({ stopPropagation } as unknown as MouseEvent<HTMLButtonElement>);
  render();
  return stopPropagation;
}

const dune: DualSearchExternalItem = {
  id: "movie:438631",
  tmdbId: 438631,
  title: "沙丘",
  year: 2021,
  mediaType: "movie",
  posterPath: null,
  overview: "",
  seasonNumbers: [],
  acquiring: false,
  actionState: "can_request",
  actionLabel: "获取",
  actionDisabled: false,
  inLibrary: false,
};
const owned: DualSearchExternalItem = { ...dune, id: "movie:693134", title: "沙丘 2", tmdbId: 693134, inLibrary: true };
const fetchSearch = vi.fn<typeof fetch>();
const response = (query = "沙丘", external = [dune, owned]) =>
  Response.json({ query, external, interpretedQuery: null, providerError: null } satisfies DualSearchResponse);

async function openSearch(initialQuery = "") {
  searchState.searchOpen = true;
  searchState.searchInitialQuery = initialQuery;
  render();
  await vi.advanceTimersByTimeAsync(0);
  return render();
}

async function searchForDune() {
  await openSearch("沙丘");
  pressKey("Enter");
  await vi.advanceTimersByTimeAsync(0);
  return render();
}

function expectOpenDetail(item: DualSearchExternalItem) {
  // Details cover the results until dismissed, so Back restores this exact list.
  expect(searchState.closeSearch).not.toHaveBeenCalled();
  expect(searchState.openMediaSheet).toHaveBeenCalledExactlyOnceWith({ tmdbId: item.tmdbId, mediaType: item.mediaType });
  expect(requestTrackingAction).not.toHaveBeenCalled();
  expect(requestSeriesAction).not.toHaveBeenCalled();
}

describe("DualSearchModal", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchSearch);
    vi.stubGlobal("window", new EventTarget());
    searchState.searchOpen = false;
    searchState.searchInitialQuery = "";
  });

  afterEach(() => {
    for (const cleanup of cleanups.values()) cleanup();
    cleanups.clear();
    slots = [];
    effects = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stays idle while typing or composing and submits only on Enter or the search button", async () => {
    fetchSearch.mockResolvedValueOnce(response());
    const idle = renderToStaticMarkup(await openSearch("  "));
    expect(idle).toContain("同时搜索片库和 TMDB");
    expect(idle).toContain("Enter 搜索 · Esc 关闭");
    expect(idle).not.toContain('aria-label="执行搜索"');
    expect(idle).toContain("scrollbar-width:none");
    expect(fetchSearch).not.toHaveBeenCalled();

    typeQuery("沙");
    typeQuery("  沙丘 ");
    pressKey("Enter", true);
    pressKey("Enter", false, 229);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchSearch).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(render())).toContain("搜索「沙丘」");

    pressKey("Enter");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSearch).toHaveBeenCalledTimes(1);
    expect(fetchSearch.mock.calls[0]?.[0]).toBe(`/api/search?${new URLSearchParams({ q: "沙丘", w: "drive-1" })}`);
    expect(renderToStaticMarkup(render())).toContain('aria-label="查看 沙丘 详情"');

    typeQuery("银翼杀手");
    await vi.advanceTimersByTimeAsync(1000);
    const draft = renderToStaticMarkup(render());
    expect(draft).toContain("搜索「银翼杀手」");
    expect(draft).not.toContain("搜索结果");
    expect(fetchSearch).toHaveBeenCalledTimes(1);
    fetchSearch.mockResolvedValueOnce(response("银翼杀手", []));
    clickButton((props) => props["aria-label"] === "执行搜索");
    expect(fetchSearch).toHaveBeenCalledTimes(2);
    expect(fetchSearch.mock.calls[1]?.[0]).toBe(`/api/search?${new URLSearchParams({ q: "银翼杀手", w: "drive-1" })}`);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("prefills a legacy query without searching and aborts a submitted search when cleared", async () => {
    let completeSearch!: (value: Response) => void;
    fetchSearch.mockImplementationOnce(() => new Promise((resolve) => { completeSearch = resolve; }));
    const initial = await openSearch("  沙丘 ");
    expect(find(initial, "input")?.value).toBe("沙丘");
    expect(renderToStaticMarkup(initial)).toContain("搜索「沙丘」");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchSearch).not.toHaveBeenCalled();
    pressKey("Enter");
    expect(renderToStaticMarkup(render())).toContain("正在搜索「沙丘」");
    pressKey("Enter");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchSearch).toHaveBeenCalledTimes(1);

    const signal = fetchSearch.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    typeQuery("  ");
    expect(signal?.aborted).toBe(true);
    completeSearch(response());
    await vi.advanceTimersByTimeAsync(0);
    expect(renderToStaticMarkup(render())).toContain("同时搜索片库和 TMDB");
    expect(renderToStaticMarkup(render())).not.toContain("正在搜索");
    typeQuery("沙丘");
    expect(renderToStaticMarkup(render())).toContain("搜索「沙丘」");
    expect(fetchSearch).toHaveBeenCalledTimes(1);
  });

  it.each(["HTTP", "network", "provider"])("retries an unchanged query on Enter after a %s error", async (failure) => {
    if (failure === "network") fetchSearch.mockRejectedValueOnce(new Error("offline"));
    else if (failure === "HTTP") fetchSearch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    else fetchSearch.mockResolvedValueOnce(Response.json({ query: "沙丘", external: [], providerError: "offline" }));
    const failed = await searchForDune();
    expect(renderToStaticMarkup(failed)).toContain("元数据搜索暂时不可用");
    fetchSearch.mockResolvedValueOnce(response());
    pressKey("Enter");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSearch).toHaveBeenCalledTimes(2);
    expect(renderToStaticMarkup(render())).toContain('aria-label="查看 沙丘 详情"');
  });

  it("keeps the local row available on Enter during an external search outage", async () => {
    fetchSearch.mockResolvedValueOnce(Response.json({ query: "沙丘", external: [owned], providerError: "offline" }));
    const html = renderToStaticMarkup(await searchForDune());
    expect(html).toContain("片库里");
    pressKey("Enter");
    expectOpenDetail(owned);
    expect(fetchSearch).toHaveBeenCalledTimes(1);
  });

  it.each([dune, owned])("opens the detail sheet from the $title row body", async (item) => {
    fetchSearch.mockResolvedValueOnce(response());
    const tree = await searchForDune();
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("↑↓ 选择 · Enter 查看详情 · Esc 关闭");
    expect(html).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<button\b/);
    clickButton((props) => props["aria-label"] === `查看 ${item.title} 详情`);
    expectOpenDetail(item);
  });

  it("opens the highlighted row on Enter after results are shown", async () => {
    fetchSearch.mockResolvedValueOnce(response());
    await searchForDune();
    pressKey("ArrowDown");
    pressKey("Enter");
    expectOpenDetail(owned);
    expect(fetchSearch).toHaveBeenCalledTimes(1);
  });

  it("queues acquisition via the right pill without closing or opening details", async () => {
    fetchSearch.mockResolvedValueOnce(response());
    vi.mocked(requestTrackingAction).mockResolvedValueOnce({ status: "requested", message: "已加入后台队列" });
    await searchForDune();
    expect(clickButton((props) => props.children === "一键获取")).toHaveBeenCalledTimes(1);
    expect(requestTrackingAction).toHaveBeenCalledExactlyOnceWith({
      candidateId: `tmdb_movie_${dune.tmdbId}`, title: dune.title, currentState: "can_request", storageId: "drive-1",
    });
    expect(find(render(), "button", (props) => props.children === "提交中")?.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(find(render(), "button", (props) => props.children === "已排队")?.disabled).toBe(true);
    expect(searchState.refreshActivity).toHaveBeenCalledTimes(1);
    expect(searchState.showToast).toHaveBeenCalledExactlyOnceWith("已加入后台队列");
    expect(searchState.closeSearch).not.toHaveBeenCalled();
    expect(searchState.openMediaSheet).not.toHaveBeenCalled();
  });

  it.each([true, false])("reconciles a submitted row in place when inLibrary becomes %s", async (inLibrary) => {
    fetchSearch.mockResolvedValueOnce(response());
    vi.mocked(requestTrackingAction).mockResolvedValueOnce({ status: "requested", message: "已加入后台队列" });
    await searchForDune();
    clickButton(props => props.children === "一键获取");
    await vi.advanceTimersByTimeAsync(0);
    pressKey("ArrowDown");
    expect(renderToStaticMarkup(render())).toContain("已排队");
    const notify = (key: string) => window.dispatchEvent(new CustomEvent(ACTIVITY_CHANGE_EVENT, {
      detail: { completed: true, changedKeys: [key], activeKeys: [] },
    }));
    notify("tv:" + dune.tmdbId);
    render();
    expect(fetchSearch).toHaveBeenCalledTimes(1);
    fetchSearch.mockResolvedValueOnce(Response.json([{ id: dune.id, inLibrary }]));
    notify(dune.id);
    render();
    await vi.advanceTimersByTimeAsync(0);
    const html = renderToStaticMarkup(render());
    expect(html).not.toContain("已排队");
    expect(html.match(/打开详情/g)?.length).toBe(inLibrary ? 2 : 1);
    if (!inLibrary) expect(find(render(), "button", props => props.children === "一键获取")?.disabled).toBe(false);
    expect(fetchSearch).toHaveBeenCalledTimes(2);
    expect(String(fetchSearch.mock.calls[1]?.[0])).toContain("status=movie%3A438631");
    expect(String(fetchSearch.mock.calls[1]?.[0])).toContain("w=drive-1");
    expect(find(render(), "input")!.value).toBe("沙丘");
    pressKey("Enter");
    expect(searchState.openMediaSheet).toHaveBeenCalledExactlyOnceWith({ tmdbId: owned.tmdbId, mediaType: owned.mediaType });
  });

  it.each([
    { seasonNumbers: [1], anchor: 1 },
    { seasonNumbers: [0, 2, 3], anchor: 2 },
    { seasonNumbers: [0], anchor: 0 },
    { seasonNumbers: [], anchor: 1 },
  ])("anchors a title-level TV result with seasons $seasonNumbers to S$anchor", async ({ seasonNumbers, anchor }) => {
    const item: DualSearchExternalItem = { ...dune, id: "tmdb_tv_224810", tmdbId: 224810, title: "漫长的季节", mediaType: "tv", seasonNumbers };
    fetchSearch.mockResolvedValueOnce(response(item.title, [item]));
    vi.mocked(requestSeriesAction).mockResolvedValueOnce({ status: "requested", message: "已加入后台队列" });
    await openSearch(item.title);
    pressKey("Enter");
    await vi.advanceTimersByTimeAsync(0);
    clickButton((props) => props.children === "获取全剧");
    expect(requestSeriesAction).toHaveBeenCalledExactlyOnceWith({ candidateId: `tmdb_tv_224810_s${anchor}`, title: item.title, storageId: "drive-1" });
    expect(requestTrackingAction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(searchState.openMediaSheet).not.toHaveBeenCalled();
  });

  it("opens details from the owned item's right pill instead of acquiring", async () => {
    fetchSearch.mockResolvedValueOnce(response());
    await searchForDune();
    expect(clickButton((props) => props.children === "打开详情")).toHaveBeenCalledTimes(1);
    expectOpenDetail(owned);
  });
});
