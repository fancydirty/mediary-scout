import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  choosePreferredAudioTrack,
  extractAudioPreference,
  FileAudioPreferenceStore,
  normalizeAudioLanguage,
} from "./audio-preferences.js";
import { cinemaCatalog, cinemaLabel, resolveCinemaTrack, selectEpisode, sheetResumeSeconds } from "./cinema-catalog.js";
import { loadCinemaFile, loadfileSignature, matchAudioTrack, needsCutChoice } from "./cinema-load.js";
import { CinemaSession } from "./cinema-session.js";
import { CinemaOsc, cinemaSnapshot, displayTracks, guardDesktopGeometry, parseOscMessage } from "./mpv-osc.js";
import { createInitialSessionState, MpvIpcClient, type MpvIpcMessage } from "./mpv-player.js";

const base = "http://127.0.0.1:3333/";
const editions = ["115","夸克","123","UC","天翼","光鸭"].map((brandLabel, i) => ({
  mediaSourceId: "ms_private" + i, storageId: "account-private" + i, brandLabel, quality: "4K", sizeBytes: 2000000000,
}));
const episode = (n: number) => ({ itemId: "ep_tv_42_1_" + n, seasonNumber: 1, episodeNumber: n, editions,
  title: "Episode " + n, startSeconds: n === 2 ? 73 : 0, runtimeMinutes: 50, still: "/abc.jpg", nextItemId: "ep_tv_42_1_" + (n+1) });
const launch = { title: "Title S1E1", tmdbId: 42, mediaType: "tv", seasonNumber: 1, episodeNumber: 1,
  embyItemId: "ep_tv_42_1_1", url: base + "api/playback/local/ep_tv_42_1_1?ticket=pt_secret.sig&MediaSourceId=ms_private0" } as const;
const catalog = cinemaCatalog({ title: "Title", autoplayNext: false, episodes: [episode(1), episode(2), episode(4)] }, launch, base)!;
const message = (data: unknown) => ({ event: "client-message", args: ["mediary.osc.intent", JSON.stringify(data)] });

describe("cinema protocol", () => {
  it("bounds and validates every upstream field, forbids replay payload extensions and arbitrary commands", () => {
    const good = { v: 1, sessionId: "a".repeat(32), generation: 3, trackRev: 4, requestId: 1, kind: "episode", choiceId: "e2" };
    expect(parseOscMessage(message(good))).toEqual({ type: "intent", data: good });
    fc.assert(fc.property(fc.constantFrom("sessionId","v","generation","trackRev","requestId","kind","choiceId"),
      fc.oneof(fc.constant(null),fc.constant(false),fc.constant(-1),fc.constant([]),fc.constant({}),fc.string().map(s => "file:///" + s)),
      (key, bad) => { expect(parseOscMessage(message({ ...good, [key]: bad }))).toBeUndefined(); }), { seed: 3001 });
    for (const extra of [{ path: "/tmp/file" }, { command: ["quit"] }, { url: "https://example.org" }]) {
      expect(parseOscMessage(message({ ...good, ...extra }))).toBeUndefined();
    }
    expect(parseOscMessage({ event: "client-message", args: ["mediary.osc.intent", " ".repeat(513) + JSON.stringify(good)] })).toBeUndefined();
    expect(parseOscMessage({ event: "client-message", args: ["mediary.osc.intent","{"] })).toBeUndefined();
  });

  it("keeps ASS overrides and bidi controls out of all labels, including embedded track titles", () => {
    fc.assert(fc.property(fc.string(), fc.string(), (before, after) => {
      const bad = before + "{\\fs999\\p1}\n\\N\r\u202e\u2069\u061c\u200f" + after;
      const label = cinemaLabel(bad);
      expect(label).not.toMatch(/[{}\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/);
      expect(Array.from(label).length).toBeLessThanOrEqual(80);
      expect(displayTracks([{ id: 77, title: bad, type: "sub" }])[0]?.title).toBe(cinemaLabel(bad, 52));
    }), { seed: 3002 });
    expect(cinemaLabel("一{\\b1}集\\N片尾")).toBe("一｛＼b1｝集＼N片尾");
  });

  it("sends only short references and metadata for the current inventory, never URLs, storage IDs or filenames", () => {
    const tracks = displayTracks([
      { type: "sub", id: 1, title: "/home/private/a.srt", external: true, "external-filename": "/tmp/secret" },
      { type: "audio", id: 2, lang: "en", title: "https://private/path?ticket=pt_secret" },
    ]);
    const snap = cinemaSnapshot(catalog, catalog.initial, launch.title, tracks, false);
    expect(snap.selection).toMatchObject({ title: "Title", episode: "e1", edition: "v1", next: "e2" });
    expect(snap.editions.map(e => e.brand)).toEqual(["115 网盘","夸克网盘","123 云盘","UC 网盘","天翼云盘","光鸭云盘"]);
    expect(snap.tracks.map(t => t.choiceId)).toEqual(["s1","a2"]);
    expect(JSON.stringify(snap)).not.toMatch(/private|ticket|pt_|https?:|secret|file:|ep_tv_|\.srt|\.jpg/);
    expect(catalog.episodes[1]?.nextItemId).toBeUndefined();
    expect(catalog.autoplayNext).toBe(false);
    const other = selectEpisode(catalog.episodes[2]!, { ...catalog.initial, edition: catalog.initial.episode.editions[3]! });
    expect(other.edition.storageId).toBe("account-private3");
    expect(cinemaCatalog(catalog, { ...launch, url: launch.url.replace("3333","3334") }, base)).toBeUndefined();
    expect(cinemaCatalog(catalog, { ...launch, tmdbId: 123 }, base)).toBeUndefined();
  });

  it("compares verified copy durations at the larger of 3 seconds or 0.5%, with no invented TMDB duration", () => {
    fc.assert(fc.property(fc.integer({ min: 61, max: 28800 }), fc.boolean(), (old, plus) => {
      const direction = plus ? 1 : -1;
      const margin = Math.max(3, old * .005);
      expect(needsCutChoice(old, old + (margin - .001) * direction)).toBe(false);
      expect(needsCutChoice(old, old + (margin + .001) * direction)).toBe(true);
      expect(needsCutChoice(old, undefined)).toBe(true);
    }), { seed: 3003 });
    expect(needsCutChoice(1200,1206)).toBe(false);
    expect(needsCutChoice(400,403)).toBe(false);
  });

  it("restores a uniquely identified audio track after mpv refines its channel layout, never a recycled aid", () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 40 }), fc.integer({ min: 1, max: 8 }), (id, count) => {
      const selected = { type: "audio", id: 1, lang: "cmn", title: "普通话配音", codec: "aac",
        "demux-channel-count": count, "demux-channels": "stereo", selected: true };
      const moved = { ...selected, id, selected: false, "demux-channels": "unknown" + count };
      const recycled = { ...selected, lang: "eng", title: "English" };
      expect(matchAudioTrack([selected], [recycled, moved])).toBe(id);
      expect(matchAudioTrack([selected], [recycled, moved, { ...moved, id: id + 1 }])).toBeUndefined();
      expect(matchAudioTrack([selected], [recycled])).toBeUndefined();
    }), { seed: 3004 });
  });

  it("rechecks the exact local ticket, item, drive and subtitle scope after the sheet has closed", async () => {
    const target = selectEpisode(catalog.episodes[1]!, catalog.initial);
    const ep = target.episode;
    const subtitle = { source: "drive", language: "zh", seasonNumber: 1, episodeCode: "S01E02", ext: "srt", displayTitle: "简体" };
    const mediaSourceId = ep.editions[0]!.mediaSourceId;
    const sheet = { desktopPlayback: true, view: { kind: "tv", tmdbId: 42, seasons: [{ seasonNumber: 1, episodes: [
      { embyItemId: ep.itemId, obtained: true, driveBadges: editions.map(e => ({ ...e, playable: true })) },
    ] }] }, playbackTokens: { [ep.itemId]: "pt_ep2.fresh" },
    subtitles: [
      { ...subtitle, source: "local", id: "lsub_" + "a".repeat(16) },
      { ...subtitle, id: "dsub_" + "b".repeat(16), mediaSourceId },
      { ...subtitle, id: "dsub_" + "c".repeat(16), mediaSourceId: "ms_private3" },
      { ...subtitle, id: "dsub_" + "d".repeat(16), mediaSourceId, episodeCode: "S01E01" },
    ] };
    const get = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(sheet))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://signed.example/path" } }));
    const deps = { base, userAgent: "MediaryDesktop/test", signal: new AbortController().signal, denied: vi.fn(), fetch: get };
    const resolved = await resolveCinemaTrack(catalog, target, deps);
    expect(resolved?.url).toBe(base + "api/playback/local/ep_tv_42_1_2?ticket=pt_ep2.fresh&MediaSourceId=ms_private0&strictSource=1");
    expect(resolved?.knownDurationSeconds).toBeUndefined();
    expect(resolved?.subtitles?.map(s => s.id)).toEqual(sheet.subtitles.slice(0,2).map(s => s.id));
    expect(get).toHaveBeenCalledWith(resolved!.url,expect.objectContaining({ method: "HEAD", redirect: "manual", credentials: "omit",
      headers: { "User-Agent": "MediaryDesktop/test" } }));
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce(Response.json({ ...sheet, progressByEpisode: {
      "1:2": { played: false, positionTicks: 1045000000, progressPercent: 21 },
    } })).mockResolvedValueOnce(new Response(null));
    expect((await resolveCinemaTrack(catalog, target, deps))?.startSeconds).toBe(104.5);
    get.mockResolvedValueOnce(Response.json({ ...sheet, playbackTokens: {} }));
    expect(await resolveCinemaTrack(catalog, target, deps)).toBeNull();
    get.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await resolveCinemaTrack(catalog, target, deps)).toBeNull();
    expect(deps.denied).toHaveBeenCalledOnce();
  });

  it("formats codec/channel labels and sheet resume seconds cleanly without losing fallback rules", () => {
    const tracks = displayTracks([
      { type: "sub", id: 1, codec: "subrip", title: "Sub 1" },
      { type: "sub", id: 2, codec: "webvtt", title: "Sub 2" },
      { type: "audio", id: 3, codec: "aac", "demux-channels": "stereo" },
      { type: "audio", id: 4, codec: "ac3", "demux-channels": "mono" },
      { type: "audio", id: 5, codec: "eac3", "demux-channels": "unknown6", "demux-channel-count": 6 },
      { type: "audio", id: 6, codec: "eac3", "demux-channels": "unknown" },
    ]);
    expect(tracks.map(t => t.codec)).toEqual(["SRT", "VTT", "aac", "ac3", "eac3", "eac3"]);
    expect(tracks.map(t => t.channels)).toEqual(["", "", "立体声", "单声道", "6 声道", ""]);
    expect(sheetResumeSeconds(undefined)).toBe(0);
    expect(sheetResumeSeconds({ played: true, progressPercent: 50, positionTicks: 500_000_000 })).toBe(0);
    expect(sheetResumeSeconds({ played: false, progressPercent: 0, positionTicks: 500_000_000 })).toBe(0);
    expect(sheetResumeSeconds({ played: false, progressPercent: 20, positionTicks: 1_045_000_000 })).toBe(104.5);
  });

  it("returns to preferredStorageId after a fallback episode", () => {
    const ep1 = { itemId: "ep_tv_99_1_1", seasonNumber: 1, episodeNumber: 1, title: "E1", runtimeMinutes: 24, still: null,
      startSeconds: 0, nextItemId: "ep_tv_99_1_2", editions: [
        { mediaSourceId: "ms_a1", storageId: "A", brandLabel: "115", quality: "4K", sizeBytes: 100 },
        { mediaSourceId: "ms_b1", storageId: "B", brandLabel: "夸克", quality: "4K", sizeBytes: 100 },
      ] };
    const ep2 = { itemId: "ep_tv_99_1_2", seasonNumber: 1, episodeNumber: 2, title: "E2", runtimeMinutes: 24, still: null,
      startSeconds: 0, nextItemId: "ep_tv_99_1_3", editions: [
        { mediaSourceId: "ms_b2", storageId: "B", brandLabel: "夸克", quality: "4K", sizeBytes: 100 },
      ] };
    const ep3 = { itemId: "ep_tv_99_1_3", seasonNumber: 1, episodeNumber: 3, title: "E3", runtimeMinutes: 24, still: null,
      startSeconds: 0, editions: [
        { mediaSourceId: "ms_a3", storageId: "A", brandLabel: "115", quality: "4K", sizeBytes: 100 },
        { mediaSourceId: "ms_b3", storageId: "B", brandLabel: "夸克", quality: "4K", sizeBytes: 100 },
      ] };
    const cat = cinemaCatalog({ title: "Pref", autoplayNext: true, preferredStorageId: "A", episodes: [ep1, ep2, ep3] }, {
      title: "Pref", tmdbId: 99, mediaType: "tv", seasonNumber: 1, episodeNumber: 1, embyItemId: "ep_tv_99_1_1",
      url: base + "api/playback/local/ep_tv_99_1_1?ticket=pt_a.b&MediaSourceId=ms_a1",
    }, base)!;
    const onEp2 = selectEpisode(cat.episodes[1]!, cat.initial, cat.preferredStorageId);
    expect(onEp2.edition.storageId).toBe("B");
    const onEp3 = selectEpisode(cat.episodes[2]!, onEp2, cat.preferredStorageId);
    expect(onEp3.edition.storageId).toBe("A");
  });

  it("reflects session-local episode progress in snapshots after handoff/completion", () => {
    const progress = new Map([["ep_tv_42_1_1", { at: 91.5, watched: false }], ["ep_tv_42_1_2", { at: 0, watched: true }]]);
    const snap = cinemaSnapshot(catalog, { episode: catalog.episodes[2]!, edition: catalog.episodes[2]!.editions[0]! },
      "Title", [], false, progress);
    expect(snap.episodes[0]).toMatchObject({ choiceId: "e1", at: 91.5 });
    expect(snap.episodes[1]).toMatchObject({ choiceId: "e2", at: 0, watched: true });
  });

  it("reevaluates the 960x540 floor when display-hidpi-scale changes after dimensions arrive", async () => {
    vi.useFakeTimers();
    try {
      const ipc = new MpvIpcClient();
      Object.defineProperty(ipc, "connected", { value: true });
      let listener: ((msg: MpvIpcMessage) => void) | undefined;
      vi.spyOn(ipc, "onEvent").mockImplementation(fn => { listener = fn; return () => {}; });
      vi.spyOn(ipc, "onClose").mockImplementation(() => () => {});
      const send = vi.spyOn(ipc, "sendCommand").mockResolvedValue(null);
      await guardDesktopGeometry(ipc);
      listener!({ event: "property-change", name: "osd-dimensions", data: { w: 1248, h: 702 } });
      await vi.advanceTimersByTimeAsync(100);
      expect(send).not.toHaveBeenCalledWith(["set_property", "geometry", expect.anything()]);
      listener!({ event: "property-change", name: "display-hidpi-scale", data: 2 });
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledWith(["set_property", "geometry", "1920x1080"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects loadfile signature and requires the new attempt's start-file / entry correlation", async () => {
    expect(loadfileSignature([{ name: "loadfile", args: [{ name: "url" }, { name: "flags" }, { name: "index" }, { name: "options" }] }]))
      .toEqual({ supported: true, hasIndex: true });
    expect(loadfileSignature([{ name: "loadfile", args: [{ name: "url" }, { name: "flags" }, { name: "options" }] }]))
      .toEqual({ supported: true, hasIndex: false });
    expect(loadfileSignature([{ name: "loadfile", args: [{ name: "url" }] }]))
      .toEqual({ supported: false, hasIndex: false });

    const ipc = new MpvIpcClient();
    const listeners = new Set<(msg: MpvIpcMessage) => void>();
    vi.spyOn(ipc, "onEvent").mockImplementation(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; });
    vi.spyOn(ipc, "onClose").mockImplementation(() => () => {});
    const emit = (msg: MpvIpcMessage) => { for (const fn of listeners) fn(msg); };
    const sent: unknown[][] = [];
    vi.spyOn(ipc, "sendCommand").mockImplementation(async cmd => {
      sent.push(cmd);
      if (cmd[0] === "loadfile") {
        emit({ event: "start-file", playlist_entry_id: 10 });
        emit({ event: "file-loaded" });
        emit({ event: "playback-restart" });
        emit({ event: "end-file", playlist_entry_id: 10, reason: "error" });
        return { playlist_entry_id: 11 };
      }
      if (cmd[0] === "get_property" && cmd[1] === "time-pos") return 12;
      if (cmd[0] === "get_property" && cmd[1] === "duration") return 120;
      if (cmd[0] === "get_property" && cmd[1] === "track-list") return [];
      return null;
    });
    const loading = loadCinemaFile(ipc, new AbortController().signal, { url: "http://127.0.0.1/v", title: "T" }, 12, true, 9, { useIndex: false });
    await Promise.resolve();
    expect(sent[0]?.slice(0, 3)).toEqual(["loadfile", "http://127.0.0.1/v", "replace"]);
    expect(sent[0]).toHaveLength(4);
    let resolved = false;
    void loading.then(() => { resolved = true; });
    await new Promise(r => setTimeout(r, 10));
    expect(resolved).toBe(false);
    emit({ event: "start-file", playlist_entry_id: 11 });
    emit({ event: "file-loaded" });
    emit({ event: "playback-restart" });
    const loaded = await loading;
    expect(loaded.entry).toBe(11);
    expect(loaded.subtitlesOff).toBe(true);
    emit({ event: "end-file", playlist_entry_id: 11, reason: "error" });
    expect(() => loaded.assertLive()).toThrow();
    loaded.release();
  });

  it("captures live pause-boundary position and rolls back on terminal before commit", async () => {
    const ipc = new MpvIpcClient();
    const listeners = new Set<(msg: MpvIpcMessage) => void>();
    vi.spyOn(ipc, "onEvent").mockImplementation(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; });
    vi.spyOn(ipc, "onClose").mockImplementation(() => () => {});
    const emit = (msg: MpvIpcMessage) => { for (const fn of listeners) fn(msg); };
    const osc = new CinemaOsc(ipc, 1);
    vi.spyOn(osc, "snapshot").mockResolvedValue();
    const results: unknown[] = [];
    vi.spyOn(osc, "result").mockImplementation((_id, r) => { results.push(r); });
    Object.defineProperty(osc, "enabled", { value: true });

    let liveTime = 38;
    let loadCount = 0;
    let nextEntry = 20;
    const starts: number[] = [];
    vi.spyOn(ipc, "sendCommand").mockImplementation(async cmd => {
      if (cmd[0] === "get_property" && cmd[1] === "pause") return false;
      if (cmd[0] === "get_property" && cmd[1] === "time-pos") return liveTime;
      if (cmd[0] === "get_property" && cmd[1] === "duration") return 1200;
      if (cmd[0] === "get_property" && cmd[1] === "track-list") return [];
      if (cmd[0] === "set_property" && cmd[1] === "speed" && loadCount === 1) {
        emit({ event: "end-file", playlist_entry_id: 20, reason: "error" });
      }
      if (cmd[0] === "loadfile") {
        loadCount += 1;
        const opts = (cmd[4] ?? cmd[3]) as { start: string };
        starts.push(Number(opts.start));
        const id = nextEntry++;
        setTimeout(() => {
          emit({ event: "start-file", playlist_entry_id: id });
          emit({ event: "file-loaded" });
          emit({ event: "playback-restart" });
        }, 0);
        return { playlist_entry_id: id };
      }
      return null;
    });

    const state = { ...createInitialSessionState(38), fileLoaded: true, durationSeconds: 1200, paused: false };
    const committed: string[] = [];
    const session = new CinemaSession({
      ipc, osc, catalog, signal: new AbortController().signal, state,
      title: () => "Title", live: () => true,
      controls: () => ({ speed: 1, off: false, entry: 1 }),
      beforeReplace: () => {},
      commit: (resolved) => { committed.push(resolved.track.url); },
      fail: (r) => { throw new Error(r); },
      resolve: async (target) => {
        if (loadCount === 0) liveTime = 43.2;
        return { track: { url: "http://127.0.0.1/" + target.edition.mediaSourceId, title: "Title", knownDurationSeconds: 1200 } };
      },
    });
    await session.choose({ v: 1, sessionId: "a".repeat(32), generation: 1, trackRev: 1, requestId: 1, kind: "edition", choiceId: "v2" });
    expect(starts).toEqual([43.2, 43.2]);
    expect(committed).toEqual(["http://127.0.0.1/ms_private0"]);
    expect(results.at(-1)).toEqual({ state: "failed", code: "restored" });

    state.seeking = true;
    session.finish();
    expect(state.seeking).toBe(false);
    await session.choose({ v: 1, sessionId: "a".repeat(32), generation: 1, trackRev: osc.trackRev, requestId: 2, kind: "replay", choiceId: "e1" });
    expect(starts.at(-1)).toBe(0);
    expect(results.at(-1)).toEqual({ state: "applied" });
  });

  it("gently prefers original audio over explicit Mandarin dub Track #1, and persists manual audio choices across restarts & partitions", () => {
    // 1. Language alias equivalence across ISO-639-1 / ISO-639-2 / BCP-47
    for (const alias of ["en", "eng", "EN-US", "English"]) {
      expect(normalizeAudioLanguage(alias)).toBe("en");
    }
    for (const alias of ["zh", "chi", "zho", "cmn", "yue", "zh-Hans"]) {
      expect(normalizeAudioLanguage(alias)).toBe("zh");
    }
    expect(normalizeAudioLanguage("jpn")).toBe("ja");
    expect(normalizeAudioLanguage("kor")).toBe("ko");

    // 2.《雷霆特攻队*》3Audios shape: Track #1 Mandarin dub default, Track #2 Cantonese dub, Track #3 English 7.1 Atmos
    const threeAudios = [
      { type: "audio", id: 1, lang: "chi", title: "国语配音", codec: "eac3", "demux-channel-count": 6, default: true, selected: true },
      { type: "audio", id: 2, lang: "yue", title: "粤配", codec: "ac3", "demux-channel-count": 6, default: false, selected: false },
      { type: "audio", id: 3, lang: "eng", title: "English DDP 7.1 Atmos", codec: "eac3", "demux-channel-count": 8, default: false, selected: false },
      { type: "audio", id: 4, lang: "eng", title: "Director's Commentary", codec: "aac", "demux-channel-count": 2, default: false, selected: false },
    ];
    expect(choosePreferredAudioTrack(threeAudios)).toEqual({ aid: 3, selectedAid: 1 });

    // 3. Durable FileAudioPreferenceStore across instances, cross-drive codecs (en vs eng), and explicit dub override
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mediary-audio-pref-"));
    try {
      let partition = "205cd109a54dbf1545084239d800a211";
      const store1 = new FileAudioPreferenceStore(tmpDir, () => partition);
      const movie = { tmdbId: 986056, mediaType: "movie" as const };
      expect(store1.get(movie)).toBeUndefined();

      // User manually picks English on 115 Remux (`lang: "eng"`, `TrueHD 7.1`)
      const englishPref = extractAudioPreference(threeAudios[2])!;
      store1.set(movie, englishPref);

      // Reopen store (simulating Electron restart) and open Quark Web-DL (`lang: "en"`, `AAC 2.0`, Track #1 unlabeled `chi`)
      const store2 = new FileAudioPreferenceStore(tmpDir, () => partition);
      const quarkTracks = [
        { type: "audio", id: 1, lang: "zho", title: "Chinese", codec: "aac", "demux-channel-count": 6, default: true, selected: true },
        { type: "audio", id: 2, lang: "en", title: "AAC Stereo", codec: "aac", "demux-channel-count": 2, default: false, selected: false },
      ];
      expect(choosePreferredAudioTrack(quarkTracks, store2.get(movie))).toEqual({ aid: 2, selectedAid: 1 });

      // User explicitly switches back to Mandarin dub Track #1 -> saved dub preference overrides gentle anti-dub rule!
      store2.set(movie, extractAudioPreference(threeAudios[0])!);
      const store3 = new FileAudioPreferenceStore(tmpDir, () => partition);
      expect(choosePreferredAudioTrack(threeAudios, store3.get(movie))).toEqual({ aid: 1, selectedAid: 1 });

      // Partition isolation + destroyPartition cleanup
      partition = "solo";
      expect(store3.get(movie)).toBeUndefined();
      store3.destroyPartition("205cd109a54dbf1545084239d800a211");
      partition = "205cd109a54dbf1545084239d800a211";
      const store4 = new FileAudioPreferenceStore(tmpDir, () => partition);
      expect(store4.get(movie)).toBeUndefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
