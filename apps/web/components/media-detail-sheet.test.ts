import fc from "fast-check";
import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestTrackingAction } from "../app/actions";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { CinemaWebPlayer, type CinemaWebPlayerProps } from "./cinema-web-player";
import type { MediaSheetTarget } from "./cinema-overlay-context";
import { ACTIVITY_CHANGE_EVENT } from "../lib/activity-observation";
import { MediaDetailSheet } from "./media-detail-sheet";
import { EpisodeGuide } from "./media-sheet/episode-guide";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

vi.mock("next/dynamic", () => ({ default: () => "mock-player" }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./cinema-overlay-context", () => ({ useCinemaOverlay: () => overlay }));
vi.mock("../app/actions", () => ({
  requestTrackingAction: vi.fn(), requestSeriesAction: vi.fn(), requestSeasonAction: vi.fn(), untrackTitleAction: vi.fn(),
}));

// As in the search tests, drive the actual component handlers without needing a DOM.
let current: ReturnType<typeof hookHarness>;
function hookHarness() {
  let cursor = 0;
  const slots: unknown[] = [];
  const pending: Array<() => void> = [];
  const cleanups = new Map<number, () => void>();
  function slot<T>(init: () => T): [number, T] {
    const idx = cursor++;
    if (!(idx in slots)) slots[idx] = init();
    return [idx, slots[idx] as T];
  }
  function changed(a?: readonly unknown[], b?: readonly unknown[]) {
    return !a || !b || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
  }
  function memo<T>(init: () => T, deps: readonly unknown[]) {
    const [, cell] = slot(() => ({ value: init(), deps }));
    if (changed(cell.deps, deps)) Object.assign(cell, { value: init(), deps });
    return cell.value;
  }
  function effect(run: () => void | (() => void), deps?: readonly unknown[]) {
    const [idx, cell] = slot(() => ({ deps: undefined as readonly unknown[] | undefined }));
    if (!changed(cell.deps, deps)) return;
    cell.deps = deps;
    pending.push(() => {
      cleanups.get(idx)?.();
      cleanups.delete(idx);
      const cleanup = run();
      if (cleanup) cleanups.set(idx, cleanup);
    });
  }
  return {
    slot, memo, effect, slots,
    render<T>(run: () => T, attach?: (tree: T) => void) {
      current = this;
      cursor = 0;
      const tree = run();
      attach?.(tree);
      for (const execute of pending.splice(0)) execute();
      return tree;
    },
    unmount() { for (const cleanup of cleanups.values()) cleanup(); },
  };
}

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useId: () => "test-source-group",
  useState<T>(initial: T | (() => T)) {
    const [i, value] = current.slot(() => typeof initial === "function" ? (initial as () => T)() : initial);
    const { slots } = current;
    return [value, (next: T | ((prev: T) => T)) => {
      slots[i] = typeof next === "function" ? (next as (prev: T) => T)(slots[i] as T) : next;
    }];
  },
  useRef: <T,>(value: T) => current.slot(() => ({ current: value }))[1],
  useMemo: <T,>(init: () => T, deps: readonly unknown[]) => current.memo(init, deps),
  useCallback: <T,>(cb: T, deps: readonly unknown[]) => current.memo(() => cb, deps),
  useEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
  useLayoutEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
  useEffectEvent<T extends unknown[]>(cb: (...args: T) => void) {
    const [, cell] = current.slot(() => ({ cb }));
    cell.cb = cb;
    return (...args: T) => cell.cb(...args);
  },
  useImperativeHandle<T>(ref: RefObject<T | null> | undefined, init: () => T) {
    current.effect(() => { if (ref) ref.current = init(); });
  },
}));

const overlay = { mediaTarget: null as MediaSheetTarget | null, refreshActivity: vi.fn(), closeMediaSheet: vi.fn(),
  dismissMediaSheetForNavigation: vi.fn(), showToast: vi.fn() };
const router = { refresh: vi.fn(), push: vi.fn() };
const fetchMock = vi.fn<typeof fetch>();
const sourceBadges = ["a", "b"].map((id) => ({ storageId: id, fileId: id, mediaSourceId: id, label: id, playable: true, quality: null, sizeBytes: 100 }));
const meta = { tmdbId: 42, title: "Title", originalTitle: "Title", year: 2026, overview: "", posterPath: null,
  backdropPath: null, acquiring: false };
const subtitle = (id: string, episodeNumber: number, isDefault = false): MediaSheetSubtitle => ({ id, displayTitle: id, language: "eng",
  ext: "vtt", episodeCode: `S01E0${episodeNumber}`, seasonNumber: 1, source: "local", deletable: true, isDefault });
function makePayload(kind: "movie" | "tv", obtained = true): MediaSheetResponse {
  const view: MediaSheetResponse["view"] = kind === "movie"
    ? { ...meta, kind, obtained, state: obtained ? "acquired" : "untracked", releaseDate: null,
      ...(obtained ? { embyItemId: "mov_42", driveBadges: sourceBadges } : {}) }
    : { ...meta, kind, aggregate: "complete", airing: false, untrackedSeasonNumbers: [], seasons: [{
      seasonNumber: 1, totalEpisodes: 2, latestAiredEpisode: 2, tracked: true, status: "completed", trackedSeasonId: "tmdb_tv_42_s1",
      obtainedCount: 2, missingAiredCount: 0, episodes: [1, 2].map((n) => ({ episodeCode: `S01E0${n}`, airStatus: "aired",
        obtained: true, metadataStatus: "confirmed", verifiedFileCount: 1, displayState: "obtained", embyItemId: `ep_tv_42_1_${n}`,
        driveBadges: sourceBadges })),
    }] };
  return { view, genres: [], runtimeMinutes: null, playbackTokens: obtained ? { mov_42: "tok", ep_tv_42_1_1: "tok1", ep_tv_42_1_2: "tok2" } : {},
    subtitleCount: 3, subtitles: [subtitle("default", 1, true), subtitle("chosen", 1), subtitle("next", 2, true)],
    progressByEpisode: {}, isDemo: false, virtualEmbyEnabled: true,
    playbackIndex: { obtainedEpisodes: 1, indexedEpisodes: 1, unindexedEpisodes: 0, repairable: false } };
}

function find<P>(node: ReactNode, match: (node: ReactElement<P>) => boolean): ReactElement<P> | undefined {
  if (!isValidElement<P & { children?: ReactNode }>(node)) return undefined;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}
function click(tree: ReactNode, button: string) {
  const el = find<ComponentProps<"button">>(tree, ({ type, props }) => (type === "button" || type === Button) &&
    Children.toArray(props.children).at(-1) === button);
  el!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
}
const playerElement = (tree: ReactNode) => find<CinemaWebPlayerProps>(tree, ({ type }) => type === "mock-player")!;

let sheet: ReturnType<typeof hookHarness>;
let player: ReturnType<typeof hookHarness>;
const renderSheet = () => sheet.render(() => MediaDetailSheet({}));
const renderPlayer = (props: CinemaWebPlayerProps) => player.render(() => CinemaWebPlayer(props));
async function open(payload: MediaSheetResponse, target?: Partial<MediaSheetTarget>) {
  overlay.mediaTarget = { tmdbId: payload.view.tmdbId, mediaType: payload.view.kind, ...target };
  fetchMock.mockImplementation(async (url) => String(url).startsWith("/api/media/") ? Response.json(payload) : Response.json({}));
  renderSheet();
  await vi.advanceTimersByTimeAsync(0);
  return renderSheet();
}
function videoProps(node: ReactNode) {
  return find<{
    src: string; autoPlay: boolean; ref: RefObject<HTMLVideoElement>; onLoadedMetadata: (event: { currentTarget: HTMLVideoElement }) => void;
    onEnded: () => void; onError: (event: { currentTarget: HTMLVideoElement }) => void;
  }>(node, ({ props }) => !!props.onLoadedMetadata)!.props;
}
function trackUrl(node: ReactNode) {
  return find<ComponentProps<"track">>(node, ({ type }) => type === "track")?.props.src;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", { location: { origin: "http://localhost" }, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    setInterval, clearInterval, localStorage: { getItem: () => null, setItem: vi.fn() } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  sheet = hookHarness();
  player = hookHarness();
});
afterEach(() => {
  sheet.unmount();
  player.unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Theater playback and acquisitions", () => {
  it("starts from the main play button and dismisses the video before the underlying details", async () => {
    const details = await open(makePayload("movie"));
    expect(playerElement(details)).toBeUndefined();
    click(details, "立即播放");
    const playing = renderSheet();
    expect(playerElement(playing).props.itemId).toBe("mov_42");
    const dialog = find<ComponentProps<typeof Dialog>>(playing, ({ type }) => type === Dialog)!;
    dialog.props.onOpenChange!(false);
    expect(playerElement(renderSheet())).toBeUndefined();
    expect(overlay.closeMediaSheet).not.toHaveBeenCalled();
  });

  it("opens the desktop player directly from the primary action and the rail, with a private stream per episode", async () => {
    const playWithMpv = vi.fn(async () => ({ ok: true }));
    Object.assign(window, { mediaryDesktop: { isDesktop: true, isMpvAvailable: async () => ({available:true}), playWithMpv } });
    const payload = { ...makePayload("tv"), virtualEmbyEnabled: false, desktopPlayback: true };
    const details = await open(payload);
    expect(playerElement(details)).toBeUndefined();
    expect(playWithMpv).not.toHaveBeenCalled();
    click(details, "播放 · 第 1 季第 1 集");
    await vi.advanceTimersByTimeAsync(0);
    expect(playWithMpv).toHaveBeenCalledWith(expect.objectContaining({
      url: "http://localhost/api/playback/local/ep_tv_42_1_1?ticket=tok1&MediaSourceId=a",
      queue: [expect.objectContaining({url: "http://localhost/api/playback/local/ep_tv_42_1_2?ticket=tok2&MediaSourceId=a"})],
    }));
    expect(playerElement(renderSheet())).toBeUndefined();
    await open(payload, {autoPlay: true, seasonNumber: 1, episodeNumber: 1});
    await vi.advanceTimersByTimeAsync(0);
    expect(playWithMpv).toHaveBeenCalledTimes(2);
  });

  it("reserves unreleased movies and does not submit again while waiting for release", async () => {
    const payload = makePayload("movie", false);
    if (payload.view.kind !== "movie") throw Error();
    payload.view.canReserve = true;
    payload.view.releaseDate = "2100-01-01";
    vi.mocked(requestTrackingAction).mockResolvedValueOnce({ status: "reserved", message: "已预定" });
    click(await open(payload), "预约上映");
    expect(requestTrackingAction).toHaveBeenCalledWith({ candidateId: "tmdb_movie_42", title: "Title", currentState: "can_reserve" });
    payload.view.state = "reserved";
    payload.view.canReserve = false;
    const reserved = await open(payload);
    expect(find<ComponentProps<"button">>(reserved, ({props}) => props.children === "等待上映")?.props.disabled).toBe(true);
  });

  it("never starts a different episode when the rail and refreshed title disagree", async () => {
    const payload = makePayload("tv");
    await open(payload, { autoPlay: true, seasonNumber: 1, episodeNumber: 2 });
    expect(playerElement(renderSheet())).toBeUndefined();
    expect(overlay.showToast).toHaveBeenCalledWith(expect.stringContaining("选择分集"));
    expect(fetchMock.mock.calls.map(([url]) => url).filter(url => String(url).includes("/api/media/")))
      .toEqual(["/api/media/42?t=tv&intent=play", "/api/media/42?t=tv"]);
  });

  it("reopening the same title never autoplays a file from the previous sheet while revalidating", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 2 }), async (closeFirst, episodeNumber) => {
      sheet.unmount();
      sheet = hookHarness();
      const target = { fromTimeline: true, seasonNumber: 1, episodeNumber };
      await open(makePayload("tv"), target);
      if (closeFirst) {
        overlay.mediaTarget = null;
        renderSheet();
      }
      const now = makePayload("tv");
      if (now.view.kind !== "tv") throw Error();
      now.view.seasons[0]!.episodes[episodeNumber - 1]!.allMissingOnDrive = true;
      await open(now, { ...target, autoPlay: true });
      expect(playerElement(renderSheet())).toBeUndefined();
    }), { numRuns: 12 });
  });

  it("opens the specific arrival even when it differs from continue-watching", async () => {
    const payload = makePayload("tv");
    await open(payload, { autoPlay: true, fromTimeline: true, seasonNumber: 1, episodeNumber: 2 });
    expect(playerElement(renderSheet()).props.itemId).toBe("ep_tv_42_1_2");
  });

  it("uses a single accessible Cue icon next to the primary action", async () => {
    const details = await open(makePayload("tv"));
    const cue = find<ComponentProps<typeof Button>>(details, ({ type, props }) => type === Button && props["aria-label"] === "聊聊这部");
    expect(cue?.props.size).toBe("icon");
    expect(Children.toArray(cue?.props.children).filter(child => typeof child === "string")).toEqual([]);
  });

  it.each([true, false])("shows the premiere for a first-time batch and waits for a play tap (autoplay %s)", async autoPlay => {
    const details = await open(makePayload("tv"), { fromTimeline: true, seasonNumber: 1, autoPlay });
    expect(playerElement(details)).toBeUndefined();
    click(details, "播放 · 第 1 季第 1 集");
    expect(playerElement(renderSheet()).props.itemId).toBe("ep_tv_42_1_1");
  });

  it.each([{ seasonNumber: 2, episodeNumber: 1 }, { seasonNumber: 1, episodeNumber: 3 }])(
    "requires a choice when a named timeline episode is stale (%j)", async focus => {
      await open(makePayload("tv"), { autoPlay: true, fromTimeline: true, ...focus });
      const sheet = renderSheet();
      expect(playerElement(sheet)).toBeUndefined();
      expect(find<ComponentProps<typeof Button>>(sheet, ({props}) => props.children === "选择分集")).toBeDefined();
    },
  );

  it("switching seasons changes the primary button, including which episode it actually launches", async () => {
    const payload = makePayload("tv");
    if (payload.view.kind !== "tv") throw Error();
    const s = payload.view.seasons[0]!;
    payload.view.seasons.push({ ...s, seasonNumber: 2, episodes: [
      { ...s.episodes[0]!, episodeCode: "S02E01", embyItemId: "ep_tv_42_2_1" },
    ] });
    payload.playbackTokens["ep_tv_42_2_1"] = "next";
    const details = await open(payload);
    find<ComponentProps<typeof EpisodeGuide>>(details, ({ type }) => type === EpisodeGuide)!.props.onSelectSeason(2);
    click(renderSheet(), "播放 · 第 2 季第 1 集");
    expect(playerElement(renderSheet()).props.itemId).toBe("ep_tv_42_2_1");
  });

  it("attaches a cold stream at commit, then seeks on its first metadata event", async () => {
    click(await open(makePayload("movie")), "立即播放");
    const props = { ...playerElement(renderSheet()).props, startSeconds: 71 };
    const media = { src: "", currentTime: 0, duration: 240, textTracks: [] } as unknown as HTMLVideoElement;
    const node = player.render(() => CinemaWebPlayer(props), tree => {
      expect(videoProps(tree).src).toBeUndefined();
      videoProps(tree).ref.current = media;
    });
    expect(media.src).toBe(props.url);
    videoProps(node).onLoadedMetadata({ currentTarget: media });
    expect(media.currentTime).toBe(71);
  });

  it("applies the saved rate at launch, keeps a temporary rate through reload, and resets it for the next episode", async () => {
    window.localStorage.getItem = (key) => key === "mediary.webPlayer.subPrefs.v1" ? '{"speed":1.5}' : null;
    click(await open(makePayload("tv")), "播放 · 第 1 季第 1 集");
    const props = playerElement(renderSheet()).props;
    const video = { src: "", currentTime: 71, duration: 240, textTracks: [], error: { code: 2 } } as unknown as HTMLVideoElement;
    let tree = player.render(() => CinemaWebPlayer(props), node => { videoProps(node).ref.current = video; });
    expect(video.playbackRate).toBe(1.5);
    videoProps(tree).onLoadedMetadata({ currentTarget: video });
    const speedButton = find<ComponentProps<"button">>(tree, ({ props }) => props.title === "切换倍速")!;
    speedButton.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    expect(video.playbackRate).toBe(2);
    tree = renderPlayer(props);
    videoProps(tree).onError({ currentTarget: video });
    await vi.advanceTimersByTimeAsync(1000);
    tree = renderPlayer(props);
    expect(video.src).toContain("_r=1");
    video.currentTime = 0;
    videoProps(tree).onLoadedMetadata({ currentTarget: video });
    expect(video.playbackRate).toBe(2);
    expect(video.currentTime).toBe(71);
    props.nextEpisode!.onPlay();
    const next = playerElement(renderSheet()).props;
    videoProps(renderPlayer(next)).onLoadedMetadata({ currentTarget: video });
    expect(video.playbackRate).toBe(1.5);
  });

  it("uses actual Chinese track metadata, honors manual selection and persists existing subtitle controls", async () => {
    let raw = '{"subtitles":"zh","preferStyledAss":false,"size":"lg","speed":1.25,"autoplayNext":false}';
    window.localStorage.getItem = (key) => key === "mediary.webPlayer.subPrefs.v1" ? raw : null;
    window.localStorage.setItem = (key, value) => { if (key === "mediary.webPlayer.subPrefs.v1") raw = value; };
    click(await open(makePayload("tv")), "播放 · 第 1 季第 1 集");
    const props = playerElement(renderSheet()).props;
    const chinese: MediaSheetSubtitle = { ...subtitle("chinese", 1), language: "zho-Hant" };
    const fakeChinese = { ...subtitle("caption", 1, true), displayTitle: "中文字幕", language: "en" };
    const bitmap: MediaSheetSubtitle = { ...chinese, id: "bitmap", ext: "sup", isDefault: true };
    const withTracks = { ...props, subtitles: [fakeChinese, bitmap, chinese] };
    const tree = renderPlayer(withTracks);
    expect(trackUrl(tree)).toContain("chinese");
    expect(find<ComponentProps<"div">>(tree, ({ props }) => props.className?.includes("text-[24px]") === true)).toBeDefined();
    expect(find<ComponentProps<"button">>(tree, ({ props })=>props.children==="小")).toBeUndefined();
    const more = find<ComponentProps<"button">>(tree, ({ type, props })=>
      type === "button" && Children.toArray(props.children).some(child=>isValidElement<ComponentProps<"span">>(child) && child.props.children==="更多字幕"));
    more!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    click(renderPlayer(withTracks), "小");
    expect(JSON.parse(raw)).toMatchObject({ subtitles: "zh", preferStyledAss: false, size: "sm", speed: 1.25, autoplayNext: false });
    const turnOff = find<ComponentProps<"button">>(renderPlayer(withTracks), ({ type, props }) =>
      type === "button" && Children.toArray(props.children).some(
        child => isValidElement<ComponentProps<"span">>(child) && child.props.children === "关闭字幕",
      ),
    );
    turnOff!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    expect(trackUrl(renderPlayer(withTracks))).toBeUndefined();
    player.unmount();
    player = hookHarness();
    expect(trackUrl(renderPlayer(withTracks))).toBeUndefined();
    const manuallySelected = { ...withTracks, preferredSubSelection: { seq: 1, id: fakeChinese.id } };
    renderPlayer(manuallySelected);
    expect(trackUrl(renderPlayer(manuallySelected))).toContain("caption");
    expect(JSON.parse(raw)).toMatchObject({ subtitles: "zh", disabled: false, size: "sm", speed: 1.25, autoplayNext: false });
  });

  it.each([true, false])("gates only episode auto-advance when autoplayNext is %s", async (autoplayNext) => {
    window.localStorage.getItem = (key) => key === "mediary.webPlayer.subPrefs.v1" ? JSON.stringify({ autoplayNext }) : null;
    click(await open(makePayload("tv")), "播放 · 第 1 季第 1 集");
    const active = playerElement(renderSheet()).props;
    const next = vi.fn();
    const props = { ...active, nextEpisode: { ...active.nextEpisode!, onPlay: next } };
    let tree = renderPlayer(props);
    expect(videoProps(tree).autoPlay).toBe(true);
    videoProps(tree).onEnded();
    tree = renderPlayer(props);
    expect(Boolean(find<ComponentProps<"button">>(tree, ({ type, props }) => type === "button" && props.children === "取消"))).toBe(autoplayNext);
    for (let sec = 0; sec < 5; sec += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      tree = renderPlayer(props);
    }
    expect(next).toHaveBeenCalledTimes(autoplayNext ? 1 : 0);
  });

  it("hot-swaps the movie from the hero radio at the live position, preserving captions and pause", async () => {
    click(await open(makePayload("movie")), "立即播放");
    const active = playerElement(renderSheet());
    const props = { ...active.props, preferredSubSelection: { seq: 1, id: "chosen" } };
    renderPlayer(props);
    const video = { paused: true, ended: false, currentTime: 9, duration: 300, play: vi.fn() } as unknown as HTMLVideoElement;
    videoProps(renderPlayer(props)).ref.current = video;
    const radioB = find<ComponentProps<"input">>(renderSheet(), ({ type, props }) => type === "input" && props.value === "b");
    radioB!.props.onChange!({} as React.ChangeEvent<HTMLInputElement>);
    const changed = playerElement(renderSheet());
    expect(changed.props.url).toContain("MediaSourceId=b");
    video.currentTime = 0; // New media resets native currentTime until the seek.
    const swapped = renderPlayer({ ...changed.props, preferredSubSelection: props.preferredSubSelection });
    videoProps(swapped).onLoadedMetadata({ currentTarget: video });
    expect(video.currentTime).toBe(9);
    expect(videoProps(swapped).autoPlay).toBe(false);
    expect(video.play).not.toHaveBeenCalled();
    expect(trackUrl(swapped)).toContain("chosen");
  });

  it("uses a native IINA link with clipboard fallback in both playback menus", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(window, { isSecureContext: true });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const getIinaLink = (tree: ReactNode) => find<ComponentProps<"a">>(tree, ({ type, props }) =>
      type === "a" && props.href?.startsWith("iina://weblink?url=") === true,
    )!;

    const tree = await open(makePayload("movie"));
    const link = getIinaLink(tree);
    expect(link).toBeDefined();
    const stream = "http://localhost/emby/Videos/mov_42/stream?Static=true&api_key=tok&MediaSourceId=a";
    expect(new URL(link.props.href!).searchParams.get("url")).toBe(stream);
    link.props.onClick!({} as React.MouseEvent<HTMLAnchorElement>);
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(stream);
    expect(overlay.showToast).toHaveBeenLastCalledWith("正在拉起 IINA（播放地址已同步复制）");

    click(renderSheet(), "立即播放");
    const playerTree = renderPlayer(playerElement(renderSheet()).props);
    const webLink = getIinaLink(playerTree);
    expect(webLink.props.href).toBe(link.props.href);
    const pause = vi.fn();
    videoProps(playerTree).ref.current = { paused: false, currentTime: 0, duration: 300, pause } as unknown as HTMLVideoElement;
    webLink.props.onClick!({} as React.MouseEvent<HTMLAnchorElement>);
    await vi.advanceTimersByTimeAsync(0);
    expect(pause).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(stream);
    expect(overlay.showToast).toHaveBeenLastCalledWith("正在拉起 IINA（播放地址已同步复制）");
  });

  it("switches a playing episode in-place from the guide and keeps the fullscreen host on next episode", async () => {
    const series = await open(makePayload("tv"));
    const guide = (tree: ReactNode) => find<ComponentProps<typeof EpisodeGuide>>(tree, ({ type }) => type === EpisodeGuide)!.props;
    const first = { embyItemId: "ep_tv_42_1_1", title: "First", token: "tok1", seasonNumber: 1, episodeNumber: 1, startSeconds: 0 };
    guide(series).onPlayEpisode(first);
    const active = playerElement(renderSheet());
    const host = renderPlayer(active.props);
    const video = { paused: false, ended: false, currentTime: 117, duration: 300,
      textTracks: [], play: vi.fn(async () => undefined) } as unknown as HTMLVideoElement;
    videoProps(host).ref.current = video;
    guide(renderSheet()).onPlayEpisode({ ...first, startSeconds: 50, rememberSource: true, mediaSourceId: "b" });
    const switched = playerElement(renderSheet());
    expect(switched.props.startSeconds).toBe(0);
    expect(switched.props.url).toContain("MediaSourceId=b");
    video.currentTime = 0;
    videoProps(renderPlayer(switched.props)).onLoadedMetadata({ currentTarget: video });
    expect(video.currentTime).toBe(117);
    expect(video.play).toHaveBeenCalledOnce();
    switched.props.nextEpisode!.onPlay();
    const next = playerElement(renderSheet());
    expect(next.props.itemId).toBe("ep_tv_42_1_2");
    expect(next.type).toBe(active.type);
    expect(next.key).toBe(active.key);
    renderPlayer(next.props);
    expect(trackUrl(renderPlayer(next.props))).toContain("next");
  });

  it("refreshes the matching open title on completion even without an observed acquiring state", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: window.location }));
    await open(makePayload("movie", false));
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(Response.json(makePayload("movie")));
    const notify = (key: string) => window.dispatchEvent(new CustomEvent(ACTIVITY_CHANGE_EVENT, {
      detail: { completed: true, changedKeys: [key], activeKeys: [] },
    }));
    notify("tv:42");
    expect(fetchMock).not.toHaveBeenCalled();
    notify("movie:42");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/media/"))).toHaveLength(1);
    click(renderSheet(), "立即播放");
    expect(playerElement(renderSheet()).props.itemId).toBe("mov_42");
  });

  it.each(["closed", "switched"])("refreshes global activity after an acquisition from a %s sheet", async (change) => {
    let complete!: (value: Awaited<ReturnType<typeof requestTrackingAction>>) => void;
    vi.mocked(requestTrackingAction).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    click(await open(makePayload("movie", false)), "一键获取");
    overlay.mediaTarget = change === "closed" ? null : { tmdbId: 43, mediaType: "tv" };
    renderSheet();
    await vi.advanceTimersByTimeAsync(0);
    fetchMock.mockClear();
    complete({ status: "requested", message: "queued" });
    await vi.advanceTimersByTimeAsync(0);
    expect(overlay.refreshActivity).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
