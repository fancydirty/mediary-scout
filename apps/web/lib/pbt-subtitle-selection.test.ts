import fc from "fast-check";
import { expect, it } from "vitest";
import { showSingleTrack } from "../components/media-sheet/browser-captions";
import {
  desktopSubtitle, desktopSubtitles,
  playbackSubtitles,
  rankPlaybackSubtitles,
  subtitleLabel,
  subtitleMenu,
  subtitleVariant,
  type PlayerSubtitle,
} from "./subtitle-selection";

const base: PlayerSubtitle = {
  id: "local",
  displayTitle: "中文",
  language: "chi",
  seasonNumber: 1,
  episodeCode: "E01",
  ext: "srt",
  source: "local",
  isDefault: true,
  userDefault: false,
  deletable: true,
  variant: "hans",
};
it.each([
  ["ita", "Italiano"], ["dut", "Nederlands"], ["pol", "Polski"], ["por", "Português"],
])("keeps %s sidecars identifiable in both the web and desktop menus", (language, label) => {
  const track = { ...base, language, variant: subtitleVariant(language) };
  expect(subtitleLabel(track)).toBe(label);
  expect(desktopSubtitle(track).displayTitle).toBe(label);
});

it("limits a sidecar to its exact video version and episode, including drive switches", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 300 }), fc.uuid(), (s, n, id) => {
      const local = { ...base, seasonNumber: s, episodeCode: `E${n}` };
      const sidecar = { ...local, id: "a", source: "drive" as const, mediaSourceId: id };
      const other = { ...sidecar, id: "b", mediaSourceId: "other" };
      const wrongSeason = { ...sidecar, id: "wrong", episodeCode: `S${s + 1}E${n}` };
      const list = [local, sidecar, other, wrongSeason];
      expect(playbackSubtitles(list, "tv", s, n, id)).toEqual([local, sidecar]);
      expect(playbackSubtitles(list, "tv", s, n, "other")).toEqual([local, other]);
      expect(playbackSubtitles(list, "tv", s, n + 1, id)).toEqual([]);
      expect(playbackSubtitles([local, sidecar, other], "movie", 1, 1, id)).toEqual([local, sidecar]);
    }),
  );
});

it("presents one choice per language, keeps manual variants reachable and never treats a server hint as an explicit default", () => {
  const embedded = { ...base, id: "builtin", embedded: {} as TextTrack, isDefault: false };
  const traditional = { ...base, id: "trad", variant: "hant" as const };
  const dual = { ...base, id: "dual", variant: "bilingual" as const };
  const en = { ...base, id: "en", variant: "en" as const };
  const bitmap = { ...base, id: "bitmap", ext: "sup" as const, userDefault: true };
  const bad = { ...base, id: "forced", isForced: true };
  const tracks = [base, traditional, dual, embedded, bad, en, bitmap, { ...dual, id: "dual2" }];
  fc.assert(
    fc.property(fc.shuffledSubarray(tracks, { minLength: tracks.length }), (ordered) => {
      expect(rankPlaybackSubtitles(ordered, "preferred")[0]).toEqual(embedded);
      expect(rankPlaybackSubtitles(ordered, "hant")[0]).toEqual(traditional);
      expect(rankPlaybackSubtitles(ordered, "bilingual")[0]?.variant).toBe("bilingual");
      const list = subtitleMenu(rankPlaybackSubtitles(ordered, "hans"), base);
      expect(new Set(list.map(subtitleLabel))).toEqual(new Set(["中英双语", "简体中文", "繁体中文", "English"]));
      expect(list.length).toBe(4);
      expect(list).toContain(base);
    }),
  );
  expect(desktopSubtitle(base).isDefault).toBe(false);
  expect(desktopSubtitle({ ...base, userDefault: true }).isDefault).toBe(true);
  expect(subtitleVariant("en", "中英双语")).toBe("en");
  expect(subtitleVariant("und", "中文字幕")).toBe("unknown");
  expect(subtitleVariant("chi", "繁英双语")).toBe("bilingual");
  expect(subtitleVariant("zh-Hant")).toBe("hant");
});

it("keeps exactly the selected native track showing and leaves chapter data alone", () => {
  const tracks = [
    { kind: "subtitles", mode: "showing" },
    { kind: "captions", mode: "showing" },
    { kind: "chapters", mode: "hidden" },
  ] as unknown as TextTrackList;
  showSingleTrack(tracks, tracks[1]!);
  expect(Array.from(tracks, (t) => t.mode)).toEqual(["disabled", "showing", "hidden"]);
  showSingleTrack(tracks, null);
  expect(Array.from(tracks, (t) => t.mode)).toEqual(["disabled", "disabled", "hidden"]);
});

it("controls leave room for subtitles without displacing hand-positioned signs", async () => {
  const { positionDialogue } = await import("../components/media-sheet/browser-captions");
  const dialogue = { line: "auto", snapToLines: true, vertical: "" };
  const signs = [
    { ...dialogue, line: 0 },
    { ...dialogue, line: -2 },
    { ...dialogue, vertical: "rl" },
  ];
  const track = { activeCues: [dialogue, ...signs] } as unknown as TextTrack;
  const before = structuredClone(signs);
  for (const size of ["sm", "md", "lg"] as const) {
    positionDialogue(track, true, size);
    expect(dialogue.line).toBeLessThanOrEqual(-4);
    positionDialogue(track, false, size);
    expect(dialogue.line).toBe("auto");
    expect(signs).toEqual(before);
  }
});


it("keeps a just-selected session track or saved local default inside the native player's 12-track input", () => {
  fc.assert(fc.property(fc.integer({ min: 12, max: 40 }), n => {
    const tracks = Array.from({ length: n }, (_, i) => ({ ...base, id: "lsub_" + i.toString(16).padStart(24,"0"),
      userDefault: i === n - 2, origin: i === n - 1 ? "session" as const : "cinema" as const }));
    const chosen = tracks.at(-1)!;
    const list = desktopSubtitles(tracks, chosen.id);
    expect(list[0]).toMatchObject({ id: chosen.id, isDefault: true });
    expect(list.filter(t => t.isDefault)).toHaveLength(1);
    expect(desktopSubtitles(tracks, "other-episode")[0]?.id).toBe(tracks[n - 2]!.id);
    expect(chosen.userDefault).toBe(false);
  }));
});
