import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import type { SubtitleModalHeader } from "./subtitle-manager";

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
  return {
    slot,
    memo<T>(init: () => T, deps: readonly unknown[]) {
      const [, cell] = slot(() => ({ value: init(), deps }));
      if (changed(cell.deps, deps)) Object.assign(cell, { value: init(), deps });
      return cell.value;
    },
    effect(run: () => void | (() => void), deps?: readonly unknown[]) {
      const [idx, cell] = slot(() => ({ deps: undefined as readonly unknown[] | undefined }));
      if (!changed(cell.deps, deps)) return;
      cell.deps = deps;
      pending.push(() => {
        cleanups.get(idx)?.();
        cleanups.delete(idx);
        const cleanup = run();
        if (cleanup) cleanups.set(idx, cleanup);
      });
    },
    slots,
    render<T>(run: () => T) {
      current = this;
      cursor = 0;
      const tree = run();
      for (const execute of pending.splice(0)) execute();
      return tree;
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup();
    },
  };
}

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState<T>(initial: T | (() => T)) {
    const [i, value] = current.slot(() => (typeof initial === "function" ? (initial as () => T)() : initial));
    const { slots } = current;
    return [
      value,
      (next: T | ((prev: T) => T)) => {
        slots[i] = typeof next === "function" ? (next as (prev: T) => T)(slots[i] as T) : next;
      },
    ];
  },
  useRef: <T,>(value: T) => current.slot(() => ({ current: value }))[1],
  useMemo: <T,>(init: () => T, deps: readonly unknown[]) => current.memo(init, deps),
  useCallback: <T,>(cb: T, deps: readonly unknown[]) => current.memo(() => cb, deps),
  useEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
  useLayoutEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
  useId: () => "mock-id",
}));

const showToast = vi.fn();
const stableMediaTarget = { tmdbId: 42, mediaType: "tv" as const };
const stableRecentPlayback: never[] = [];
const stableClose = vi.fn();
const stableDismiss = vi.fn();
const stableRefresh = vi.fn();
const stablePublish = vi.fn();
const stableOverlay = {
  mediaTarget: stableMediaTarget,
  closeMediaSheet: stableClose,
  dismissMediaSheetForNavigation: stableDismiss,
  refreshActivity: stableRefresh,
  showToast,
  recentPlayback: stableRecentPlayback,
  publishPlayback: stablePublish,
  viewScope: "scope-A",
  viewGeneration: 1,
};
vi.mock("../cinema-overlay-context", () => ({
  useCinemaOverlay: () => stableOverlay,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../../app/actions", () => ({
  requestSeasonAction: vi.fn(),
  requestSeriesAction: vi.fn(),
  requestTrackingAction: vi.fn(),
  untrackTitleAction: vi.fn(),
}));

const capturedSubManagers: Array<{
  episodeNumber: number;
  onHeaderChange?: (h: SubtitleModalHeader) => void;
  onWatch?: (input: { seasonNumber: number; episodeNumber: number; subtitleId?: string; selectedTrack?: unknown }) => void;
  canPlayEpisode?: (s: number, e: number) => boolean;
}> = [];

vi.mock("./subtitle-manager", () => ({
  SubtitleManager: (props: (typeof capturedSubManagers)[number]) => {
    capturedSubManagers.push(props);
    return createElement("div", { "data-testid": "mock-sub-manager", "data-ep": props.episodeNumber });
  },
}));

let capturedEpisodeGuide: {
  onOpenSubtitles?: (ep: number, trigger: HTMLButtonElement) => void;
  onPlayEpisode: (x: unknown) => void;
} | null = null;

vi.mock("./episode-guide", () => ({
  EpisodeGuide: (props: NonNullable<typeof capturedEpisodeGuide>) => {
    capturedEpisodeGuide = props;
    return createElement("div", { "data-testid": "mock-episode-guide" });
  },
}));

vi.mock("./untrack-footer", () => ({
  UntrackFooter: () => null,
}));

vi.mock("./title-artwork", () => ({
  Synopsis: () => null,
  Credits: () => null,
}));

vi.mock("../cinema-web-player", () => ({
  CinemaWebPlayer: (props: { subtitleManager?: ReactNode }) => createElement("div", { "data-testid": "mock-player" }, props.subtitleManager),
}));

vi.mock("next/dynamic", () => ({
  default: () => (props: { subtitleManager?: ReactNode }) => createElement("div", { "data-testid": "mock-player" }, props.subtitleManager),
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    createElement("div", { "data-dialog-open": String(Boolean(open)) }, children),
  DialogContent: ({ children, ...rest }: { children?: ReactNode }) => createElement("div", rest, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));

import { MediaDetailSheet } from "../media-detail-sheet";

function walk(node: ReactNode, visitor: (el: ReactElement<Record<string, unknown>>) => void): void {
  if (!isValidElement<Record<string, unknown> & { children?: ReactNode }>(node)) return;
  if (typeof node.type === "function") {
    const out = (node.type as (p: Record<string, unknown>) => ReactNode)(node.props);
    walk(out, visitor);
    return;
  }
  visitor(node);
  for (const child of Children.toArray(node.props.children)) {
    walk(child, visitor);
  }
}

function find(node: ReactNode, match: (node: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  let hit: ReactElement<Record<string, unknown>> | undefined;
  walk(node, (el) => {
    if (!hit && match(el)) hit = el;
  });
  return hit;
}

function makeChooseEpisodePayload(): MediaSheetResponse {
  return {
    view: {
      kind: "tv",
      mediaType: "tv",
      tmdbId: 42,
      title: "测试剧集",
      originalTitle: "Test Show",
      year: 2026,
      overview: "",
      posterPath: null,
      backdropPath: null,
      genres: [],
      runtimeMinutes: 24,
      aggregate: "partial",
      airing: true,
      untrackedSeasonNumbers: [],
      acquiring: false,
      seasons: [
        {
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          tracked: true,
          status: "active",
          obtainedCount: 1,
          missingAiredCount: 1,
          trackedSeasonId: "s1",
          episodes: [
            {
              episodeCode: "S01E01",
              title: "S01E01",
              airDate: "2026-10-01",
              airStatus: "aired",
              obtained: false,
              metadataStatus: "confirmed",
              verifiedFileCount: 0,
              displayState: "missing_aired",
            },
            {
              episodeCode: "S01E02",
              title: "S01E02",
              airDate: "2026-10-08",
              airStatus: "aired",
              obtained: true,
              metadataStatus: "confirmed",
              verifiedFileCount: 1,
              displayState: "obtained",
              embyItemId: "ep_tv_42_1_2",
              driveBadges: [{ storageId: "cs_115", brandLabel: "115", label: "115", sizeBytes: 1024, quality: "1080p", mediaSourceId: "ms_2", playable: true }],
            },
          ],
        },
      ],
    },
    genres: [],
    runtimeMinutes: 24,
    playbackTokens: { ep_tv_42_1_2: "tok_2" },
    subtitleCount: 0,
    subtitles: [],
    progressByEpisode: {},
    isDemo: false,
    virtualEmbyEnabled: true,
    playbackIndex: { obtainedEpisodes: 1, indexedEpisodes: 1, unindexedEpisodes: 0, repairable: false },
  };
}

describe("MediaDetailSheet OCR regression guards", () => {
  let harness: ReturnType<typeof hookHarness>;

  beforeEach(() => {
    capturedSubManagers.length = 0;
    capturedEpisodeGuide = null;
    showToast.mockReset();
    vi.stubGlobal("document", { activeElement: null });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: { origin: "http://localhost" } });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeChooseEpisodePayload())));
    harness = hookHarness();
  });

  afterEach(() => {
    harness.unmount();
    vi.unstubAllGlobals();
  });

  it("opens subtitle dialog in choose_episode mode, refuses unplayable onWatch without closing, and scopes onHeaderChange to modal only", async () => {
    const payload = makeChooseEpisodePayload();
    const render = () => harness.render(() => MediaDetailSheet({ initialPayload: payload }));

    // Initial render & allow initial mount fetch to resolve.
    render();
    await vi.waitFor(() => {
      const t = render();
      expect(find(t, (n) => n.props["data-testid"] === "mock-episode-guide")).toBeDefined();
    });
    const tree0 = render();
    expect(find(tree0, (n) => n.props["data-testid"] === "mock-sub-manager")).toBeUndefined();
    expect(capturedEpisodeGuide).not.toBeNull();

    // Clicking E02's subtitle button must mount and open the standalone subtitle Dialog!
    capturedEpisodeGuide!.onOpenSubtitles?.(2, {} as HTMLButtonElement);
    capturedSubManagers.length = 0;
    const modalTree = render();
    expect(find(modalTree, (n) => n.props["data-testid"] === "mock-sub-manager")).toBeDefined();
    const modalSub = capturedSubManagers[0]!;
    expect(modalSub.episodeNumber).toBe(2);
    expect(typeof modalSub.onHeaderChange).toBe("function");
    expect(modalSub.canPlayEpisode?.(1, 1)).toBe(false);
    expect(modalSub.canPlayEpisode?.(1, 2)).toBe(true);

    // Calling onWatch for unplayable episode 1 must NOT close the dialog!
    modalSub.onWatch?.({ seasonNumber: 1, episodeNumber: 1, subtitleId: "lsub_bad" });
    expect(showToast).toHaveBeenCalledTimes(1);
    capturedSubManagers.length = 0;
    const stillOpenTree = render();
    expect(find(stillOpenTree, (n) => n.props["data-testid"] === "mock-sub-manager")).toBeDefined();

    // Playing E02 opens inline CinemaWebPlayer whose SubtitleManager must NOT receive onHeaderChange.
    capturedEpisodeGuide!.onPlayEpisode({
      embyItemId: "ep_tv_42_1_2",
      token: "tok_2",
      title: "剧集 S1E2",
      seasonNumber: 1,
      episodeNumber: 2,
      startSeconds: 0,
    });
    capturedSubManagers.length = 0;
    const playingTree = render();
    find(playingTree, (n) => n.props["data-testid"] === "mock-player");
    // [0] is inline player's subtitleManager, [1] is modal dialog's subtitleManager.
    expect(capturedSubManagers.length).toBeGreaterThanOrEqual(2);
    expect(capturedSubManagers[0]!.onHeaderChange).toBeUndefined();
    expect(typeof capturedSubManagers[1]!.onHeaderChange).toBe("function");
  });

  it("passes preferredSubtitleId to desktop playWithMpv only for explicit onWatch selection (B3)", async () => {
    const playWithMpv = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: { origin: "http://localhost" },
      mediaryDesktop: { isDesktop: true, playWithMpv },
    });
    const payload = { ...makeChooseEpisodePayload(), desktopPlayback: true };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
    const render = () => harness.render(() => MediaDetailSheet({ initialPayload: payload }));
    render();
    await vi.waitFor(() => {
      const t = render();
      expect(find(t, (n) => n.props["data-testid"] === "mock-episode-guide")).toBeDefined();
    });

    capturedEpisodeGuide!.onOpenSubtitles?.(2, {} as HTMLButtonElement);
    capturedSubManagers.length = 0;
    const modalTree = render();
    expect(find(modalTree, (n) => n.props["data-testid"] === "mock-sub-manager")).toBeDefined();
    const enId = "lsub_1111222233334444";
    capturedSubManagers[0]!.onWatch?.({
      seasonNumber: 1,
      episodeNumber: 2,
      subtitleId: enId,
      selectedTrack: {
        id: enId,
        tmdbId: 42,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "S01E02",
        fileName: "Show.S01E02.en.srt",
        ext: "srt",
        language: "eng",
        title: "English",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 128,
        source: "upload",
        origin: "local",
        syncPending: true,
        deletable: true,
        createdAt: "2026-12-26T00:00:00.000Z",
      },
    });
    expect(playWithMpv).toHaveBeenCalledTimes(1);
    const call = (playWithMpv.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(call.preferredSubtitleId).toBe(enId);
    expect((call.subtitles as Array<{ id: string }>)[0]?.id).toBe(enId);
  });

  it("omits preferredSubtitleId on ordinary desktop episode play (B3)", async () => {
    const playWithMpv = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: { origin: "http://localhost" },
      mediaryDesktop: { isDesktop: true, playWithMpv },
    });
    const payload = { ...makeChooseEpisodePayload(), desktopPlayback: true };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
    const render = () => harness.render(() => MediaDetailSheet({ initialPayload: payload }));
    render();
    await vi.waitFor(() => {
      const t = render();
      expect(find(t, (n) => n.props["data-testid"] === "mock-episode-guide")).toBeDefined();
    });

    capturedEpisodeGuide!.onPlayEpisode({
      embyItemId: "ep_tv_42_1_2",
      token: "tok_2",
      title: "剧集 S1E2",
      seasonNumber: 1,
      episodeNumber: 2,
      startSeconds: 0,
    });
    expect(playWithMpv).toHaveBeenCalledTimes(1);
    const normalCall = (playWithMpv.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(normalCall.preferredSubtitleId).toBeUndefined();
  });
});
