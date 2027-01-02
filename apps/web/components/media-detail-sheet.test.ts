import fc from "fast-check";
import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestCopyRepairAction, requestTrackingAction } from "../app/actions";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { CinemaWebPlayer, type CinemaWebPlayerProps } from "./cinema-web-player";
import { PlaybackDownloads } from "./client-downloads";
import type { MediaSheetTarget } from "./cinema-overlay-context";
import { ACTIVITY_CHANGE_EVENT } from "../lib/activity-observation";
import { PLAYBACK_CUTOFF_EVENT } from "../lib/playback-updates";
import { MediaDetailSheet } from "./media-detail-sheet";
import { EpisodeGuide } from "./media-sheet/episode-guide";
import { Credits } from "./media-sheet/title-artwork";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

vi.mock("next/dynamic", () => ({ default: () => "mock-player" }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./cinema-overlay-context", () => ({ useCinemaOverlay: () => overlay }));
vi.mock("../app/actions", () => ({
  requestCopyRepairAction: vi.fn(), recheckTitleFilesAction: vi.fn(), requestTrackingAction: vi.fn(), requestSeriesAction: vi.fn(), requestSeasonAction: vi.fn(), untrackTitleAction: vi.fn(),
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

const overlay = { mediaTarget: null as MediaSheetTarget | null, viewScope: undefined as string | undefined,
  viewGeneration: undefined as number | undefined,
  refreshActivity: vi.fn(), closeMediaSheet: vi.fn(),
  dismissMediaSheetForNavigation: vi.fn(), closeSearch: vi.fn(), showToast: vi.fn() };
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
    onPlay: () => void; onPlaying: () => void; onTimeUpdate: () => void; onPause: () => void; onSeeked: () => void;
    onEnded: () => void; onError: (event: { currentTarget: HTMLVideoElement }) => void;
  }>(node, ({ props }) => !!props.onLoadedMetadata)!.props;
}
function trackUrl(node: ReactNode) {
  return find<ComponentProps<"track">>(node, ({ type }) => type === "track")?.props.src;
}

beforeEach(() => {
  overlay.viewScope = undefined;
  overlay.viewGeneration = undefined;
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
  it("releases search, player and detail focus before opening one sync dialog", async () => {
    click(await open(makePayload("movie")), "立即播放");
    const playing = renderSheet();
    const props = playerElement(playing).props;
    const sync = vi.fn();
    props.releaseForSync!(sync);
    expect(overlay.closeSearch).toHaveBeenCalledOnce();
    expect(overlay.closeMediaSheet).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
    const dialog = find<{ size: string; onCloseAutoFocus: (event: Event) => void }>(playing, n => n.props.size === "theater")!;
    const event = new Event("close", { cancelable: true });
    dialog.props.onCloseAutoFocus(event);
    expect(event.defaultPrevented).toBe(true);
    dialog.props.onCloseAutoFocus(event);
    expect(sync).toHaveBeenCalledOnce();
  });

  it.each([["k", 90, true], [" ", 90, true], ["click", 90, true], ["automatic", 90, false],
    ["k", 5, false], [" ", 236, false], ["handoff", 90, false], ["error", 90, false]] as const)(
    "allows the trial hint only for deliberate %s pauses at %i seconds", async (key, seconds, expected) => {
      click(await open(makePayload("movie")), "立即播放");
      const props = playerElement(renderSheet()).props;
      const video = { paused: false, currentTime: seconds, duration: 240, textTracks: [], pause: vi.fn(), ended: false } as unknown as HTMLVideoElement;
      const tree = player.render(() => CinemaWebPlayer(props), node => { videoProps(node).ref.current = video; });
      const events = videoProps(tree);
      events.onLoadedMetadata({ currentTarget: video });
      events.onPlaying();
      if (key === "click") {
        const play = find<{ render: (p: object, s: object) => ReactElement<{ onClickCapture: () => void; "aria-label": string }> }>(tree, n =>
          typeof n.props.render === "function" && n.props.render({}, { paused: false }).props["aria-label"] === "暂停")!;
        play.props.render({}, { paused: false }).props.onClickCapture();
      } else if (key === "handoff") {
        const link = find<ComponentProps<"a">>(tree, n => n.type === "a" && n.props.href?.startsWith("iina:") === true);
        link!.props.onClick!({} as React.MouseEvent<HTMLAnchorElement>);
        expect(video.pause).toHaveBeenCalledOnce();
      } else if (key !== "automatic") {
        const root = find<{ onKeyDown: (e: object) => void; "data-testid": string }>(tree, n => n.props["data-testid"] === "cinema-web-player");
        root!.props.onKeyDown({ key: key === "error" ? "k" : key, preventDefault: vi.fn() });
      }
      if (key === "error") Object.assign(video, { error: { code: 4 } });
      Object.assign(video, { paused: true });
      events.onPause();
      const hint = () => !!find<{ kind: string; visible: boolean }>(renderPlayer(props), n => n.props.kind === "pause" && n.props.visible);
      expect(hint()).toBe(expected);
      events.onPlay();
      expect(hint()).toBe(false);
    },
  );

  it.each(["movie", "tv"] as const)("P5.6 offers apps instead of re-acquiring a public Web proxy-only %s", async kind => {
    const payload = makePayload(kind);
    const rows = payload.view.kind === "movie" ? [payload.view] : payload.view.seasons[0]!.episodes;
    for (const row of rows) {
      delete row.embyItemId;
      row.driveBadges = [{ ...sourceBadges[0]!, playable: false, privateNetworkRequired: true }];
    }
    payload.playbackTokens = {};
    const tree = await open(payload);
    expect(find(tree, node => node.type === PlaybackDownloads)).toBeDefined();
    expect(find<ComponentProps<"button">>(tree, node => node.type === Button && /重抓|立即补齐/.test(String(node.props.children)))).toBeUndefined();
    expect(requestCopyRepairAction).not.toHaveBeenCalled();
  });

  it.each([[403, true], [401, false], [502, false]] as const)(
    "P5.6 keeps the native playback exit for browser decoding and proxy refusal but respects HEAD %i", async (status, offer) => {
      const detail = await open(makePayload("movie"));
      expect(find(detail, node => node.type === PlaybackDownloads)).toBeUndefined();
      click(detail, "立即播放");
      const props = playerElement(renderSheet()).props;
      const video = { src: props.url, textTracks: [], error: { code: 4 } } as unknown as HTMLVideoElement;
      const tree = player.render(() => CinemaWebPlayer(props), node => { videoProps(node).ref.current = video; });
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      videoProps(tree).onError({ currentTarget: video });
      expect(find(renderPlayer(props), node => node.type === PlaybackDownloads)).toBeDefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(Boolean(find(renderPlayer(props), node => node.type === PlaybackDownloads))).toBe(offer);
    },
  );

  it("keeps an ordinary resume on the same cut, but respects a manual source lock", async () => {
    const payload = makePayload("movie");
    if (payload.view.kind !== "movie") throw Error();
    payload.view.driveBadges = [
      { ...sourceBadges[0]!, label: "天翼", brandLabel: "天翼", playable: false, fileStatus: "missing_on_drive", durationSeconds: 7200 },
      { ...sourceBadges[1]!, label: "UC", brandLabel: "UC", durationSeconds: 8120 },
      { ...sourceBadges[1]!, storageId: "c", mediaSourceId: "c", label: "115", brandLabel: "115", quality: "4K", durationSeconds: 7201 },
    ];
    click(await open(payload), "立即播放");
    const selected = playerElement(renderSheet()).props;
    expect(selected.activeMediaSourceId).toBe("c");
    expect(selected.fallback?.from).toBe("天翼");
    selected.onSelectSource!("b");
    expect(playerElement(renderSheet()).props.activeMediaSourceId).toBe("b");
    expect(playerElement(renderSheet()).props.fallback).toBeUndefined();
  });

  it("keeps a 60s provider preview out of progress and auto-next, with immediate recovery actions", async () => {
    const payload = makePayload("movie");
    if (payload.view.kind !== "movie") throw Error();
    payload.view.driveBadges = sourceBadges.map(b => ({ ...b, sizeBytes: 29 * 1024 ** 3 }));
    click(await open(payload), "立即播放");
    const onPlayback = vi.fn(), onSelectSource = vi.fn();
    const props = { ...playerElement(renderSheet()).props, onPlayback, onSelectSource };
    const video = { paused: false, ended: false, currentTime: 0, duration: 60.1, pause: vi.fn(), play: vi.fn(), textTracks: [] } as unknown as HTMLVideoElement;
    const events = videoProps(renderPlayer(props));
    events.ref.current = video;
    fetchMock.mockClear();
    events.onLoadedMetadata({ currentTarget: video });
    video.currentTime = 59;
    events.onPlaying();
    events.onTimeUpdate();
    events.onEnded();
    events.onPause();
    const banner = renderPlayer(props);
    expect(video.pause).toHaveBeenCalled();
    expect(onPlayback).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/playback/progress"))).toBe(false);
    expect(find<ComponentProps<"button">>(banner, el => Children.toArray(el.props.children).includes("重试"))).toBeTruthy();
    click(banner, "切换其他版本");
    expect(onSelectSource).toHaveBeenCalledWith("b");
  });

  it("sends a repair intent without a carrier pin for a lost movie and a tracked episode", async () => {
    const payload = makePayload("movie");
    if (payload.view.kind !== "movie") throw Error();
    payload.view.allMissingOnDrive = true;
    payload.view.driveBadges = sourceBadges.map(b => ({ ...b, playable: false, fileStatus: "missing_on_drive" }));
    delete payload.view.embyItemId;
    vi.mocked(requestCopyRepairAction).mockResolvedValue({ status: "requested", message: "正在补齐" });
    click(await open(payload), "立即补齐");
    await vi.advanceTimersByTimeAsync(0);
    expect(requestTrackingAction).not.toHaveBeenCalled();
    expect(requestCopyRepairAction).toHaveBeenCalledWith({ tmdbId: 42, mediaType: "movie", viewScope: undefined });
    const series = makePayload("tv");
    if (series.view.kind !== "tv") throw Error();
    series.view.seasons[0]!.episodes[1]!.allMissingOnDrive = true;
    const guide = find<ComponentProps<typeof EpisodeGuide>>(await open(series), ({ type }) => type === EpisodeGuide)!;
    guide.props.onAcquireSeason(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestCopyRepairAction).toHaveBeenLastCalledWith({ tmdbId: 42, seasonNumber: 1, mediaType: "tv", viewScope: undefined });
  });

  it("fills late stills without reopening, then reuses only artwork while new playback permissions are pending", async () => {
    const payload = makePayload("tv");
    if (payload.view.kind !== "tv") throw Error();
    payload.credits = [{ id: 71, type: "Actor", name: "Actor", profilePath: "/actor.jpg", role: "A" }];
    payload.enrichmentPending = true;
    const credits = (tree: ReactNode) => find<ComponentProps<typeof Credits>>(tree, ({ type }) => type === Credits)?.props.people;
    const guide = (tree: ReactNode) => find<ComponentProps<typeof EpisodeGuide>>(tree, ({ type }) => type === EpisodeGuide);
    const first = await open(payload);
    expect(credits(first)).toEqual(payload.credits);
    payload.view.seasons[0]!.episodes[0]!.stillPath = "/late.jpg";
    payload.enrichmentPending = false;
    await vi.advanceTimersByTimeAsync(1100);
    expect(guide(renderSheet())?.props.currentSeason.episodes[0]?.stillPath).toBe("/late.jpg");
    const requests = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30000);
    expect(fetchMock).toHaveBeenCalledTimes(requests);

    overlay.mediaTarget = null;
    renderSheet();
    overlay.mediaTarget = { tmdbId: 42, mediaType: "tv" };
    let release!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    renderSheet();
    const warm = renderSheet();
    expect(credits(warm)).toEqual(payload.credits);
    expect(guide(warm)).toBeUndefined();
    expect(playerElement(warm)).toBeUndefined();
    expect(find<ComponentProps<"a">>(warm, ({ props }) => !!props.href?.includes("api_key"))).toBeUndefined();
    const partial = makePayload("tv");
    partial.playbackTokens = {};
    partial.enrichmentPending = true;
    release(Response.json(partial));
    await vi.advanceTimersByTimeAsync(0);
    const next = renderSheet();
    expect(credits(next)).toEqual(payload.credits);
    expect(guide(next)?.props.currentSeason.episodes[0]?.stillPath).toBe("/late.jpg");
    expect(guide(next)?.props.playbackTokens).toEqual({});
  });

  it.each(["title", "scope", "locked"] as const)("invalidates both artwork and outstanding reads on a change of %s", async change => {
    overlay.viewScope = "A";
    const payload = makePayload("movie");
    payload.credits = [{ id: 12, type: "Actor", name: "Old Actor", profilePath: null, role: "" }];
    payload.enrichmentPending = true;
    const cast = (tree: ReactNode) => find<ComponentProps<typeof Credits>>(tree, ({ type }) => type === Credits)?.props.people;
    expect(cast(await open(payload))).toEqual(payload.credits);
    let release!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(1100);
    const last = fetchMock.mock.calls.at(-1)![1]!;
    expect(new Headers(last.headers).get("x-mediary-view")).toBe("A");
    if (change === "locked") {
      release(new Response(null, { status: 403 }));
    } else {
      const next = makePayload("movie");
      next.view.tmdbId = change === "title" ? 43 : 42;
      if (change === "scope") overlay.viewScope = "B";
      else overlay.mediaTarget = { tmdbId: 43, mediaType: "movie" };
      fetchMock.mockResolvedValueOnce(Response.json(next));
      expect(cast(renderSheet())).toBeUndefined();
      expect(last.signal?.aborted).toBe(true);
      release(Response.json(payload));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(cast(renderSheet())).not.toEqual(payload.credits);
  });
  it("shows a local start at the first playing clock and promotes only the matching POST receipt, even on close", async () => {
    click(await open(makePayload("movie")), "立即播放");
    const onPlayback = vi.fn();
    const props = { ...playerElement(renderSheet()).props, onPlayback };
    const video = {
      currentTime: 0, duration: 7200, textTracks: [],
      pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(),
    } as unknown as HTMLVideoElement;
    const tree = player.render(() => CinemaWebPlayer(props), rendered => { videoProps(rendered).ref.current = video; });
    const handlers = videoProps(tree);
    handlers.onLoadedMetadata({ currentTarget: video });
    handlers.onTimeUpdate();
    handlers.onPlaying();
    expect(onPlayback).not.toHaveBeenCalled();
    const posted: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      posted.push(body);
      return Response.json({ ...body, ok: true, played: false, playCount: 0, progressPercent: 1, remainingMinutes: 120,
        positionTicks: body.positionSeconds * 10_000_000, durationTicks: 72000000000,
        lastPlayedAt: new Date().toISOString(), ...(body.positionSeconds < 30 ? { ignored: "below_floor" } : {}) });
    });
    video.currentTime = 0.15;
    handlers.onTimeUpdate();
    expect(onPlayback).toHaveBeenCalledWith(expect.objectContaining({ kind: "clock", positionSeconds: 0.15 }));
    handlers.onPause();
    await vi.advanceTimersByTimeAsync(0);
    expect(onPlayback).toHaveBeenCalledTimes(1);
    video.currentTime = 30;
    handlers.onTimeUpdate();
    await vi.advanceTimersByTimeAsync(0);
    expect(onPlayback).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "saved", event: "timeupdate", receipt: expect.objectContaining({ positionTicks: 300000000 }),
    }));
    video.currentTime = 90;
    if (!props.ref || typeof props.ref === "function") throw Error("missing player handle");
    props.ref.current!.flushProgress();
    await vi.advanceTimersByTimeAsync(0);
    expect(onPlayback).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "saved", event: "close" }));
    expect(new Set(posted.map(row => row.clientSessionId)).size).toBe(1);
    expect(posted[0]?.clientSessionId).toBeTruthy();
    expect(posted.every((row, i) => i === 0 || Number(row.clientTimestampMs) > Number(posted[i - 1]!.clientTimestampMs))).toBe(true);
  });

  it("reopens the exact local-start episode with fresh tokens even when it is not the premiere", async () => {
    await open(makePayload("tv"), { autoPlay: true, localStart: true, seasonNumber: 1, episodeNumber: 2 });
    expect(playerElement(renderSheet()).props).toMatchObject({
      itemId: "ep_tv_42_1_2", startSeconds: 0, url: expect.stringContaining("api_key=tok2"),
    });
  });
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
    const playWithMpv = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true }));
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

    // Real `ms_...` mediaSourceIds hand off full `cinema` catalog without pre-minting a static fallback queue
    playWithMpv.mockClear();
    const cinemaBadges = ["a", "b"].map((id) => ({
      storageId: id, fileId: id, mediaSourceId: `ms_${id}`, label: id, playable: true, quality: "4K", sizeBytes: 100,
    }));
    const cinemaPayload = makePayload("tv");
    if (cinemaPayload.view.kind !== "tv") throw Error();
    for (const ep of cinemaPayload.view.seasons[0]!.episodes) ep.driveBadges = cinemaBadges;
    const cinemaDetails = await open({ ...cinemaPayload, virtualEmbyEnabled: false, desktopPlayback: true });
    click(cinemaDetails, "播放 · 第 1 季第 1 集");
    await vi.advanceTimersByTimeAsync(0);
    expect(playWithMpv).toHaveBeenCalledWith(expect.objectContaining({
      url: "http://localhost/api/playback/local/ep_tv_42_1_1?ticket=tok1&MediaSourceId=ms_a",
      cinema: expect.objectContaining({
        episodes: expect.arrayContaining([
          expect.objectContaining({ itemId: "ep_tv_42_1_1", nextItemId: "ep_tv_42_1_2" }),
        ]),
      }),
    }));
    expect(playWithMpv.mock.calls[0]?.[0]).not.toHaveProperty("queue");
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
    const cue = find<ComponentProps<typeof Button>>(details, ({ type, props }) => type === Button && props["aria-label"] === "聊聊这部（问 Cue）");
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

  it("uses actual Chinese track metadata and keeps HUD overrides local to this playback", async () => {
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
    expect(JSON.parse(raw)).toMatchObject({ subtitles: "zh", preferStyledAss: false, size: "lg", speed: 1.25, autoplayNext: false });
    expect(find<ComponentProps<"div">>(renderPlayer(withTracks), ({ props }) => props.className?.includes("text-[24px]") === true)).toBeUndefined();
    const turnOff = find<ComponentProps<"button">>(renderPlayer(withTracks), ({ type, props }) =>
      type === "button" && Children.toArray(props.children).some(
        child => isValidElement<ComponentProps<"span">>(child) && child.props.children === "关闭字幕",
      ),
    );
    turnOff!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    expect(trackUrl(renderPlayer(withTracks))).toBeUndefined();
    player.unmount();
    player = hookHarness();
    expect(trackUrl(renderPlayer(withTracks))).toContain("chinese");
    const manuallySelected = { ...withTracks, preferredSubSelection: { seq: 1, id: fakeChinese.id } };
    renderPlayer(manuallySelected);
    expect(trackUrl(renderPlayer(manuallySelected))).toContain("caption");
    expect(JSON.parse(raw)).toEqual({ subtitles: "zh", preferStyledAss: false, size: "lg", speed: 1.25, autoplayNext: false });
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

  it("autoplays a movie local-start continue-watching card without a seasonNumber", async () => {
    await open(makePayload("movie"), { autoPlay: true, localStart: true, episodeNumber: 1 });
    expect(playerElement(renderSheet()).props).toMatchObject({
      itemId: "mov_42", startSeconds: 0, url: expect.stringContaining("api_key=tok"),
    });
    expect(overlay.showToast).not.toHaveBeenCalled();
  });

  it("preserves season zero when opening a TV title with specials", async () => {
    const payload = makePayload("tv");
    if (payload.view.kind !== "tv") throw Error();
    payload.view.seasons.unshift({
      ...payload.view.seasons[0]!,
      seasonNumber: 0,
      trackedSeasonId: "tmdb_tv_42_s0",
      episodes: [{ ...payload.view.seasons[0]!.episodes[0]!, episodeCode: "S00E01", embyItemId: "ep_tv_42_0_1" }],
    });
    const details = await open(payload, { seasonNumber: 0 });
    expect(find<ComponentProps<typeof EpisodeGuide>>(details, ({ type }) => type === EpisodeGuide)?.props.currentSeason.seasonNumber).toBe(0);
  });

  it("defers mpv ended refreshes while the initial sheet load is still in flight", async () => {
    let mpvListener!: (ev: { type: string; tmdbId?: number }) => void;
    Object.assign(window, {
      mediaryDesktop: {
        isDesktop: true,
        isMpvAvailable: async () => ({ available: true }),
        playWithMpv: vi.fn(async () => ({ ok: true })),
        onMpvEvent: (cb: (ev: { type: string; tmdbId?: number }) => void) => { mpvListener = cb; return () => {}; },
      },
    });
    let resolveInitial!: (res: Response) => void;
    overlay.mediaTarget = { tmdbId: 42, mediaType: "tv", autoPlay: true, fromTimeline: true, seasonNumber: 1, episodeNumber: 2 };
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveInitial = resolve; }));
    renderSheet();
    const initialSignal = fetchMock.mock.calls[0]?.[1]?.signal;
    mpvListener({ type: "ended", tmdbId: 42 });
    expect(initialSignal?.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const payload = { ...makePayload("tv"), virtualEmbyEnabled: false, desktopPlayback: true };
    fetchMock.mockResolvedValueOnce(Response.json(payload));
    resolveInitial(Response.json(payload));
    await vi.advanceTimersByTimeAsync(0);
    renderSheet();
    await vi.advanceTimersByTimeAsync(0);
    const desktopPlay = (window as unknown as { mediaryDesktop: { playWithMpv: ReturnType<typeof vi.fn> } }).mediaryDesktop.playWithMpv;
    expect(desktopPlay).toHaveBeenCalledWith(expect.objectContaining({ embyItemId: "ep_tv_42_1_2" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("scopes playback cutoff denials from a keepalive progress POST to the originating view generation", async () => {
    const win = Object.assign(new EventTarget(), {
      location: { origin: "http://localhost" }, setInterval, clearInterval,
      localStorage: { getItem: () => null, setItem: vi.fn() },
    });
    vi.stubGlobal("window", win);
    const onCutoff = vi.fn();
    win.addEventListener(PLAYBACK_CUTOFF_EVENT, onCutoff);

    overlay.viewScope = "A";
    overlay.viewGeneration = 1;
    click(await open(makePayload("movie")), "立即播放");
    const props = { ...playerElement(renderSheet()).props, viewScope: "A", viewGeneration: 1 };
    const video = {
      currentTime: 0, duration: 7200, textTracks: [],
      pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(),
    } as unknown as HTMLVideoElement;
    const tree = player.render(() => CinemaWebPlayer(props), rendered => { videoProps(rendered).ref.current = video; });
    const handlers = videoProps(tree);
    handlers.onLoadedMetadata({ currentTarget: video });
    handlers.onPlaying();

    let rejectWith403!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { rejectWith403 = resolve; }));
    video.currentTime = 45;
    handlers.onTimeUpdate();

    // Switch to view B before the old view A keepalive POST resolves with 403.
    overlay.viewScope = "B";
    overlay.viewGeneration = 2;
    const propsB = { ...props, viewScope: "B", viewGeneration: 2 };
    renderPlayer(propsB);
    rejectWith403(new Response(null, { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onCutoff).not.toHaveBeenCalled();

    // A cutoff event scoped to view A must also be ignored by an active sheet in view B.
    click(await open(makePayload("movie")), "立即播放");
    expect(playerElement(renderSheet())).toBeDefined();
    win.dispatchEvent(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "A", viewGeneration: 1 } }));
    expect(playerElement(renderSheet())).toBeDefined();

    // A cutoff event matching view B still clears view B.
    win.dispatchEvent(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "B", viewGeneration: 2 } }));
    expect(playerElement(renderSheet())).toBeUndefined();
  });
});
