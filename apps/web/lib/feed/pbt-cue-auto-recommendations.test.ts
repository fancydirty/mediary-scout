import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, type TrackedSeasonState } from "@media-track/workflow";

vi.mock("server-only", () => ({}));
vi.mock("../use-router", () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { CinemaOverlayProvider } from "../../components/cinema-overlay-context";
import { CurationStream, afterServerSwitch, showsCuePicks } from "../../components/feed/curation-stream";
import { AutoRecommendationsRow } from "../../components/settings/companion-settings";
import { CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, readCueAutoRecommendations } from "./cue-auto-recommendations";
import { clearUpdateHold, inFlightCount, setUpdateHold } from "../update-hold";
import { CUE_FEED_EDITION_SETTING_KEY, loadOrGenerateCueEdition, regenerateCueEditionIfDirty, type CueEditionView } from "./edition";

const state: TrackedSeasonState = {
  accountId: "acct_1", connectedStorageId: null,
  title: { id: "tmdb_tv_95396", tmdbId: 95396, type: "tv", title: "人生切割术", originalTitle: "Severance", year: 2022,
    aliases: [], posterPath: "/sev.jpg" },
  season: { id: "tmdb_tv_95396_s1", mediaTitleId: "tmdb_tv_95396", seasonNumber: 1, status: "active", qualityPreference: "high",
    storageDirectoryId: "dir_1", totalEpisodes: 2, latestAiredEpisode: 2, latestAiredSource: "metadata" },
  episodes: [1, 2].map(n => ({ trackedSeasonId: "tmdb_tv_95396_s1", episodeCode: `S01E0${n}`, airDate: "2026-12-01", title: `E${n}`,
    airStatus: "aired" as const, obtained: true, metadataStatus: "confirmed" as const, verifiedFileIds: ["f" + n] })),
};

function spies() {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ results: [
    { id: 66732, name: "黑镜", first_air_date: "2019-06-05", poster_path: "/bm.jpg", vote_average: 8.3, genre_ids: [10765, 9648] },
  ] }), { status: 200 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  const doGenerate = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "{}" }], finishReason: { unified: "stop" as const, raw: "stop" as const },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
    warnings: [],
  }));
  return { fetchImpl, doGenerate, model: new MockLanguageModelV3({ doGenerate }) };
}

/** A two-step model (angles, then picks) whose edition is grounded (`source: "llm"`) and would be stored. */
function llmSpies() {
  const base = spies();
  const steps = [
    JSON.stringify({ angles: [{ angleLabel: "高概念职场悬疑", mediaKind: "tv", seedTmdbId: 95396, withGenres: [9648, 18], withoutGenres: [],
      originalLanguage: "en", minYear: 2018, maxYear: 2026, sortBy: "vote_average.desc" }] }),
    JSON.stringify({ picks: [{ key: "tv:66732", anchorLabel: "高概念职场悬疑", reason: "封闭空间感与冷冽悬念层层递进，群像博弈节奏利落，非常适合深夜连看两集。" }] }),
  ];
  let step = 0;
  const doGenerate = vi.fn(async () => ({
    content: [{ type: "text" as const, text: steps[Math.min(step++, steps.length - 1)]! }],
    finishReason: { unified: "stop" as const, raw: "stop" as const },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
    warnings: [],
  }));
  return { fetchImpl: base.fetchImpl, doGenerate, model: new MockLanguageModelV3({ doGenerate }) };
}
const options = (s: ReturnType<typeof spies>) => ({ trackedStates: [state], accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
  fetchImpl: s.fetchImpl, model: s.model, nowIso: "2026-12-03T01:00:00Z" });

describe("自动选片推荐 off: zero background picks and zero model calls", () => {
  it("reads absent as on and only 0 as off", async () => {
    const repo = new InMemoryWorkflowRepository();
    expect(await readCueAutoRecommendations(repo, "acct_1")).toBe(true);
    await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
    expect(await readCueAutoRecommendations(repo, "acct_1")).toBe(false);
    await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "1");
    expect(await readCueAutoRecommendations(repo, "acct_1")).toBe(true);
  });

  it("the background refresher and the lazy loader never touch TMDB or the model, and never write an edition", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
    const off = spies();
    await regenerateCueEditionIfDirty(repo, "acct_1", options(off));
    const lazy = await loadOrGenerateCueEdition({ repo, accountId: "acct_1", ...options(off) });
    expect(lazy.units).toEqual([]);
    expect(off.fetchImpl).not.toHaveBeenCalled();
    expect(off.doGenerate).not.toHaveBeenCalled();
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();

    // Positive control: the same inputs do reach TMDB once the switch is back on.
    await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "1");
    const on = spies();
    await regenerateCueEditionIfDirty(repo, "acct_1", options(on));
    expect(on.fetchImpl.mock.calls.length + on.doGenerate.mock.calls.length).toBeGreaterThan(0);
  });

  it("neither stores nor returns a pick generated while the switch was turned off mid-flight", async () => {
    const control = new InMemoryWorkflowRepository();
    const shown = await loadOrGenerateCueEdition({ repo: control, accountId: "acct_1", ...options(llmSpies()) });
    expect(shown.units.length).toBeGreaterThan(0);
    expect(shown.source).toBe("llm");
    expect(await control.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).not.toBeNull();
    const background = new InMemoryWorkflowRepository();
    await regenerateCueEditionIfDirty(background, "acct_1", options(llmSpies()));
    expect(await background.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).not.toBeNull();

    const repo = new InMemoryWorkflowRepository();
    const s = llmSpies();
    const flipping = vi.fn(async (...args: Parameters<typeof fetch>) => {
      await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
      return s.fetchImpl(...args);
    }) as unknown as typeof fetch;
    const lazy = await loadOrGenerateCueEdition({ repo, accountId: "acct_1", ...options(s), fetchImpl: flipping });
    expect(vi.mocked(flipping)).toHaveBeenCalled();
    expect(lazy.units).toEqual([]);
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();

    await repo.setAccountSetting("acct_1", CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "1");
    await regenerateCueEditionIfDirty(repo, "acct_1", { ...options(llmSpies()), fetchImpl: flipping });
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();
  });

  it("a hold cancels even a late successful generation, including after a quick release", async () => {
    const repo = new InMemoryWorkflowRepository();
    const reloadFreshSnapshot = vi.fn(async () => {
      setUpdateHold(Date.now());
      clearUpdateHold();
      return { trackedStates: [state], progressRows: [] };
    });
    await regenerateCueEditionIfDirty(repo, "acct_1", { ...options(llmSpies()), reloadFreshSnapshot });
    expect(reloadFreshSnapshot).toHaveBeenCalled();
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();
    await loadOrGenerateCueEdition({ repo, accountId: "acct_1", ...options(llmSpies()), reloadFreshSnapshot });
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();
    const write = repo.setAccountSetting.bind(repo);
    let writing = 0;
    vi.spyOn(repo, "setAccountSetting").mockImplementation(async (id, key, value) => {
      if (key === CUE_FEED_EDITION_SETTING_KEY) writing = inFlightCount();
      return write(id, key, value);
    });
    await regenerateCueEditionIfDirty(repo, "acct_1", options(llmSpies()));
    expect(writing).toBe(1);
    expect(inFlightCount()).toBe(0);
  });

  it("leaves Cue chat, reminders and patrol pushes free of the switch", () => {
    const root = join(__dirname, "../..");
    for (const file of ["app/api/cue/chat/route.ts", "lib/cue/ready-notice.ts", "lib/cue/run-channel-turn.ts"]) {
      expect(readFileSync(join(root, file), "utf8")).not.toMatch(/cue_auto_recommendations|readCueAutoRecommendations/);
    }
  });
});

const edition: CueEditionView = {
  generatedAt: "2026-12-03T12:00:00Z", stateFingerprint: "fp", source: "llm",
  units: [{ tmdbId: 66732, mediaType: "tv", title: "黑镜", year: 2011, posterPath: "/bm.jpg", anchorLabel: "高概念",
    reason: "冷冽悬念。", voteAverage: 8.3, liveStatus: "unowned" }],
} as CueEditionView;
const collection = { slug: "nolan", title: "诺兰", description: null, totalCount: 1,
  items: [{ tmdbId: 27205, mediaType: "movie" as const, title: "盗梦空间", year: 2010, posterPath: "/inc.jpg", liveStatus: "unowned" as const }] };

function stream(enabled: boolean, collections: unknown[] = []) {
  return renderToStaticMarkup(createElement(CinemaOverlayProvider, null, createElement(CurationStream, {
    initialEdition: edition, editionNeedsLazyLoad: true, autoRecommendationsEnabled: enabled,
    collections: collections as never, proactiveDoc: { content: "", isCustomized: false } as never, isDemo: false,
    busyAcquireKeys: new Set<string>(), queuedAcquireKeys: new Set<string>(),
    onAcquireSingle: async () => {}, onAcquireBatch: async () => {}, onOpenCreateCollection: () => {},
    onOpenEditCollection: () => {}, onDeleteCollection: async () => {}, onProactiveDocSaved: () => {}, onOpenSideChat: () => {},
  })));
}

describe("动态 hides Cue's picks cleanly when switched off", () => {
  it("renders the picks only while on, keeps the user's own collections and create entry, and leaves no placeholder", () => {
    expect(stream(true)).toContain("本期为你挑的");
    expect(stream(true)).toContain("黑镜");
    const emptyOff = stream(false);
    expect(emptyOff).toContain("活体片单");
    expect(emptyOff).toContain("新片单");
    const kept = stream(false, [collection]);
    expect(kept).toContain("活体片单");
    expect(kept).toContain("盗梦空间");
    for (const html of [emptyOff, kept]) {
      expect(html).not.toMatch(/本期为你挑的|黑镜|换一期|编辑策展偏好|自动选片推荐|去设置|已关闭/);
    }
  });
});

describe("switching back on is never masked by an earlier off (no remount)", () => {
  it("drops an off learned from the API once the server value changes, keeps other local state", () => {
    // This page still said on; 「换一期」 learned that another device turned it off.
    const learned = { revision: "r1", edition: null, off: true };
    expect(showsCuePicks(learned, "r1", true)).toBe(false);
    // The refreshed page confirms off, then a later refresh confirms on, same revision.
    let local: typeof learned | null = afterServerSwitch(learned, true, false);
    expect(showsCuePicks(local, "r1", false)).toBe(false);
    local = afterServerSwitch(local, false, true);
    expect(local).toBeNull();
    expect(showsCuePicks(local, "r1", true)).toBe(true);
    // Without that hand-off the leftover would keep hiding the picks.
    expect(showsCuePicks(learned, "r1", true)).toBe(false);
    // A swapped-in edition is not an off and survives an unrelated re-render.
    const swapped = { revision: "r1", edition, off: false };
    expect(afterServerSwitch(swapped, false, true)).toBe(swapped);
    expect(afterServerSwitch(learned, true, true)).toBe(learned);
  });

  it("wires the hand-off into the component state and keeps the create entry while off", () => {
    const source = readFileSync(join(__dirname, "../../components/feed/curation-stream.tsx"), "utf8");
    expect(source).toContain("setLocal(current => afterServerSwitch(current, seenEnabled, autoRecommendationsEnabled))");
    expect(source).toContain("showsCuePicks(local, editionRevision, autoRecommendationsEnabled)");
    expect(source).not.toMatch(/if \(!showPicks && collections\.length === 0\) return null;/);
    expect(stream(false)).toContain("新片单");
    expect(stream(true)).toContain("本期为你挑的");
  });
});

describe("设置 → 自动选片推荐", () => {
  it("is an accessible emerald switch with the approved copy, and a plain hint when the host must upgrade", () => {
    const on = renderToStaticMarkup(createElement(AutoRecommendationsRow, { initial: { enabled: true, canToggle: true } }));
    expect(on).toContain("自动选片推荐");
    expect(on).toContain("在「动态」中自动生成 Cue 的每日选片推荐。关闭后仍可随时找 Cue 对话。");
    expect(on).toMatch(/role="switch"[^>]*aria-checked="true"/);
    const off = renderToStaticMarkup(createElement(AutoRecommendationsRow, { initial: { enabled: false, canToggle: true } }));
    expect(off).toMatch(/role="switch"[^>]*aria-checked="false"/);
    const blocked = renderToStaticMarkup(createElement(AutoRecommendationsRow, {
      initial: { enabled: true, canToggle: false, blockedHint: "请先更新影院主机，再在这台设备上切换。" } }));
    expect(blocked).toContain("请先更新影院主机，再在这台设备上切换。");
    expect(blocked).toMatch(/role="switch"[^>]*disabled=""/);
    for (const html of [on, off, blocked]) expect(html).not.toMatch(/仅供参考|兜底|持久化|Token|额度/);
  });
});
