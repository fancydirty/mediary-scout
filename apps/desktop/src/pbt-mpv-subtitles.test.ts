import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { MpvPlayerManager, type MpvLaunchOptions } from "./mpv-player.js";
import {
  embeddedSubtitles,
  mpvSubtitleFetchSignal,
  orderMpvSubtitles,
  sanitizePreferredSubtitleId,
  sanitizeSubtitleRefs,
  selectedMpvSubtitle,
  type MpvLocalSubtitleFile,
} from "./mpv-subtitles.js";

const local = (metadata: Partial<MpvLocalSubtitleFile> = {}): MpvLocalSubtitleFile => ({
  language: "und", localPath: "00.srt", displayTitle: "简体中文 · 双语", ...metadata,
});

it("gives the subtitle proxy time to resolve the link and download, but stops on close or lost permission", () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const session = new AbortController();
    const permit = new AbortController();
    const closed = mpvSubtitleFetchSignal(session.signal, permit.signal);
    const revoked = mpvSubtitleFetchSignal(new AbortController().signal, permit.signal);
    const slow = mpvSubtitleFetchSignal(new AbortController().signal, new AbortController().signal);
    expect(timeout).toHaveBeenCalledWith(20_000);
    session.abort();
    expect(closed.aborted).toBe(true);
    expect(revoked.aborted).toBe(false);
    permit.abort();
    expect(revoked.aborted).toBe(true);
    expect(slow.aborted).toBe(false);
    deadline.abort();
    expect(slow.aborted).toBe(true);
  } finally {
    timeout.mockRestore();
  }
});

it("the IPC boundary keeps known metadata, drops duplicate downloads and rejects untrusted fields", () => {
  const valid = {
    id: "lsub_0123456789abcdef", ext: "ass", language: "zh", variant: "bilingual",
    displayTitle: "中英双语", origin: "cinema", syncPending: true, isDefault: true, isForced: false, isHearingImpaired: true,
  };
  const id = "dsub_0123456789abcdef";
  expect(sanitizeSubtitleRefs([
    { ...valid, ext: "../bad" }, { ...valid, id: "../bad" }, null, [], false,
    { ...valid, ext: ".ASS", localPath: "/ignore", sid: 1, ready: false }, valid,
    { id, variant: "zh-hant", origin: "drive", syncPending: "yes", isDefault: 1, isForced: "no", isHearingImpaired: {}, language: [] },
    { id: "lsub_fedcba9876543210", origin: "session", syncPending: false },
    { id: "lsub_1111222233334444", origin: "local" },
  ])).toEqual([
    valid,
    { id, ext: "srt", language: "und", displayTitle: "" },
    { id: "lsub_fedcba9876543210", ext: "srt", language: "und", displayTitle: "", origin: "session", syncPending: false },
    { id: "lsub_1111222233334444", ext: "srt", language: "und", displayTitle: "", origin: "local" },
  ]);
  expect(sanitizeSubtitleRefs(Array.from({ length: 20 }, (_, i) => ({ id: id + i })))).toHaveLength(16);
});

it("an exact embedded match survives arbitrary ordering of downloaded backups, audio and forced tracks", () => {
  fc.assert(fc.property(
    fc.constantFrom("hans", "hant"),
    fc.integer({ min: 1, max: 64 }),
    fc.boolean(),
    fc.array(fc.constantFrom("chi", "und", "eng", "zh-Hans", "zh-Hant", "yue"), { maxLength: 12 }),
    (script, id, reverse, languages) => {
      const lang = script === "hans" ? "zho-Hans" : "zh_Hant";
      const embedded = embeddedSubtitles([
        { type: "audio", id, lang, selected: true },
        { type: "sub", id: id + 1, lang, default: true, forced: true },
        { type: "sub", id: id + 2, lang, default: true, "hearing-impaired": true },
        { type: "sub", id, lang },
        { type: "sub", id: id + 3, lang, external: true, selected: true },
      ]);
      const pool = [...embedded, ...languages.map(language => local({ language }))];
      if (reverse) pool.reverse();
      const sorted = orderMpvSubtitles(pool, script);
      expect(sorted[0]).toMatchObject({ sid: id });
      expect(sorted).toHaveLength(3 + languages.length);
    },
  ), { seed: 1214 });
});

it("a container's vague language and title never trump a known variant, regardless of the filename", () => {
  fc.assert(fc.property(
    fc.constantFrom("hans", "hant", "bilingual"),
    fc.constantFrom("zh", "zho", "yue", "chi", "und"),
    fc.string(), fc.boolean(),
    (variant, lang, title, isDefault) => {
      const embedded = embeddedSubtitles([{ type: "sub", id: 1, lang, title, selected: true }]);
      const correct = local({ variant, language: "zh", localPath: title });
      const pool = [...embedded, local({ displayTitle: title, language: "eng", isDefault }), correct];
      expect(orderMpvSubtitles(pool, variant)[0]).toBe(correct);
    },
  ), { seed: 1214 });
});

it("a manual default wins a tie except in embedded mode, and an ordinary embedded track beats a backup", () => {
  const [embedded] = embeddedSubtitles([{ type: "sub", id: 7, lang: "zho-Hant", default: true }]);
  const backup = local({ language: "zh-Hant" });
  const picked = local({ language: "zh", variant: "hant", isDefault: true });
  for (const pref of ["preferred", "zh", "hant"] as const) {
    expect(orderMpvSubtitles([backup, embedded!], pref)[0]).toBe(embedded);
    expect(orderMpvSubtitles([backup, embedded!, picked], pref)[0]).toBe(picked);
  }
  expect(orderMpvSubtitles([picked, embedded!], "embedded")[0]).toBe(embedded);
  const explicit = { ...picked, isForced: true };
  expect(orderMpvSubtitles([embedded!, explicit], "preferred")[0]).toBe(explicit);
});

it("unloading, disabling, selecting an embedded track and selecting a local file are distinct", () => {
  const sub = { type: "sub", lang: "chi", codec: "ass", title: "中文", selected: true };
  expect(selectedMpvSubtitle([])).toBeUndefined();
  expect(selectedMpvSubtitle([{ ...sub, selected: false }])).toBeNull();
  expect(selectedMpvSubtitle([{ ...sub, external: true, "external-filename": "00.ass" }])).toBe("00.ass");
  expect(selectedMpvSubtitle([{ ...sub, id: 1 }])).toBe(selectedMpvSubtitle([{ ...sub, id: 3 }]));
  expect(selectedMpvSubtitle([{ ...sub, id: 1 }])).not.toBe(selectedMpvSubtitle([{ ...sub, id: 1, lang: "eng" }]));
});

// Real IPC request/reply framing with a controlled stream error and track
// order. The binary itself is exercised separately with a temporary MKV.
type Track = Record<string, unknown>;
type Player = {
  tracks: Track[];
  sid: number | false | "auto";
  commands: unknown[][];
  event: (msg: unknown) => void;
};

async function play(
  subtitles: MpvLocalSubtitleFile[],
  tracks: Track[],
  check: (player: Player) => Promise<void>,
  opts?: { preference?: "hans" | "zh" | "preferred" | "off"; preferredSubtitleId?: string;
    updates?: MpvLaunchOptions["subtitleUpdates"] },
) {
  const manager = new MpvPlayerManager();
  const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null });
  let conn!: Socket;
  const pref = opts?.preference ?? "hans";
  const p: Player = {
    tracks, sid: pref === "off" ? false : "auto", commands: [],
    event: msg => { if (!conn.writableEnded && !conn.destroyed) conn.write(JSON.stringify(msg) + "\n"); },
  };
  const server = createServer(socket => {
    conn = socket;
    socket.once("close", () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });
    createInterface({ input: socket }).on("line", line => {
      const { command, request_id } = JSON.parse(line) as { command: unknown[]; request_id: number };
      p.commands.push(command);
      const [op, name, value] = command;
      if (op === "set_property" && name === "sid") p.sid = value === "no" ? false : value as Player["sid"];
      if (op === "sub-add" && value === "select" && name !== "broken.srt") {
        p.tracks = [...p.tracks.map(t => ({ ...t, selected: false })), {
          type: "sub", id: 99, external: true, "external-filename": name, selected: true,
        }];
      }
      const data = op === "get_property" ? name === "track-list" ? p.tracks : p.sid : undefined;
      const error = op === "sub-add" && name === "broken.srt" ? "error running command" : "success";
      p.event({ request_id, error, data });
      if (op === "loadfile") p.event({ event: "file-loaded" });
      if (op === "quit") socket.end();
    });
  });
  try {
    const result = await manager.launch({
      url: "http://127.0.0.1/movie", title: "测试片", localSubtitles: subtitles,
      ...(opts?.preferredSubtitleId ? { preferredSubtitleId: opts.preferredSubtitleId } : {}),
    }, {
      binaryPath: "test-mpv",
      ...(opts?.updates ? { subtitleUpdates: opts.updates } : {}),
      playbackPreferences: { speed: 1, subtitles: pref, subtitleSize: "md" },
      spawnImpl: ((_binary: string, args: readonly string[]) => {
        const prefix = "--input-ipc-server=";
        server.listen(args.find(arg => arg.startsWith(prefix))!.slice(prefix.length));
        return child;
      }) as unknown as typeof spawn,
    });
    expect(result.ok).toBe(true);
    await check(p);
  } finally {
    await manager.stop();
    server.close();
  }
}

const added = (p: Player) => p.commands.filter(c => c[0] === "sub-add").map(c => [c[1], c[2]]);
const selections = (p: Player) => p.commands.filter(c => c[0] === "set_property" && c[1] === "sid").map(c => c[2]);
const queries = (p: Player) => p.commands.filter(c => c[0] === "get_property" && c[1] === "track-list").length;
const waitFor = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { interval: 5 });

it("a late download cannot override an explicit selection or an explicit off, even with the same visible sid", async () => {
  await fc.assert(fc.asyncProperty(fc.oneof(fc.constant(false), fc.integer({ min: 1, max: 8 })), async (sid) => {
    let finish!: (ok: boolean) => void;
    const ready = new Promise<boolean>(resolve => { finish = resolve; });
    await play([local({ ready, variant: "hans" })], [{ type: "sub", id: sid || 1, selected: true, lang: "eng" }], async p => {
      await waitFor(() => queries(p) === 1);
      p.sid = sid;
      finish(true);
      await waitFor(() => added(p).length === 1);
      expect(added(p)).toEqual([["00.srt", "auto"]]);
      expect(selections(p)).toEqual([]);
    });
  }), { seed: 1214, numRuns: 12 });
});

it("a failed download or a file rejected by mpv falls through to the next usable track", async () => {
  await play([
    local({ variant: "hans", localPath: "missing.srt", isDefault: true, ready: Promise.resolve(false) }),
    local({ variant: "hans", localPath: "broken.srt" }),
    local({ language: "zh-Hant" }),
    local({ language: "eng", localPath: "01.ass" }),
  ], [], async p => {
    await waitFor(() => added(p).length === 3);
    expect(added(p)).toEqual([["broken.srt", "select"], ["00.srt", "select"], ["01.ass", "auto"]]);
  });
});

it("a pending backup survives an address refresh exactly once and cannot preempt a newly available match", async () => {
  let finish!: (ok: boolean) => void;
  const ready = new Promise<boolean>(resolve => { finish = resolve; });
  await play([local({ ready, variant: "hans" })], [{ type: "sub", id: 1, selected: true, lang: "eng" }], async p => {
    await waitFor(() => queries(p) === 1);
    p.tracks = [{ type: "sub", id: 1, selected: true, lang: "zh-Hans" }];
    p.event({ event: "end-file", reason: "error" });
    await waitFor(() => queries(p) === 2);
    finish(true);
    await waitFor(() => added(p).length > 0);
    expect(added(p)).toEqual([["00.srt", "auto"]]);
    expect(selections(p)).toEqual(["auto"]);
  });
});

it("a URL refresh rematches manual intent by track metadata and never recycles an old sid", async () => {
  const original = { type: "sub", id: 1, lang: "zh-Hans", selected: true };
  const manual = { type: "sub", id: 2, lang: "jpn", title: "日语" };
  await play([], [original, manual], async p => {
    await waitFor(() => queries(p) === 1);
    p.event({ event: "property-change", name: "track-list", data: [{ ...original, selected: false }, { ...manual, selected: true }] });
    p.event({ event: "property-change", name: "track-list", data: [] });
    p.tracks = [{ ...original, id: 2 }, { ...manual, id: 8 }];
    p.event({ event: "property-change", name: "eof-reached", data: true });
    p.event({ event: "end-file", reason: "error" });
    await waitFor(() => selections(p).includes(8));
    p.tracks = [{ ...original, id: 9, selected: false }, { ...manual, id: 10 }, { ...manual, id: 11 }];
    p.event({ event: "end-file", reason: "error" });
    await waitFor(() => selections(p).includes(9));
    expect(queries(p)).toBe(3);
    expect(selections(p)).toEqual(["auto", 8, "auto", 9]);
    expect(p.commands.filter(c => c[1] === "secondary-sid").map(c => c[2])).toEqual(["no", "no"]);
  });
});

it("honors one-shot preferredSubtitleId over Chinese-first and off preferences without mutating preference (B3)", async () => {
  const enId = "lsub_1111222233334444";
  const zhId = "lsub_aaaabbbbccccdddd";
  const enTrack = local({ id: enId, language: "eng", variant: "en", localPath: "en.srt", displayTitle: "English" });
  const zhTrack = local({ id: zhId, language: "zh-Hans", variant: "hans", localPath: "zh.srt", displayTitle: "简体中文" });

  expect(sanitizePreferredSubtitleId(enId, [{ id: enId, ext: "srt", language: "eng", displayTitle: "English" }])).toBe(enId);
  expect(sanitizePreferredSubtitleId(zhId, [{ id: enId, ext: "srt", language: "eng", displayTitle: "English" }])).toBeUndefined();
  expect(sanitizePreferredSubtitleId("../bad", [{ id: enId, ext: "srt", language: "eng", displayTitle: "English" }])).toBeUndefined();

  for (const preference of ["hans", "zh", "bilingual", "embedded", "off"] as const) {
    expect(orderMpvSubtitles([zhTrack, enTrack], preference, enId)[0]).toBe(enTrack);
  }

  for (const preference of ["hans", "off"] as const) {
    await play(
      [zhTrack, enTrack],
      [{ type: "sub", id: 1, lang: "zh-Hans", selected: preference !== "off" }],
      async p => {
        await waitFor(() => added(p).length === 2);
        expect(added(p)).toEqual([["en.srt", "select"], ["zh.srt", "auto"]]);
      },
      { preference, preferredSubtitleId: enId },
    );
  }

  // Without preferredSubtitleId, off preference still keeps subtitles unselected.
  await play(
    [zhTrack, enTrack],
    [],
    async p => {
      await waitFor(() => added(p).length === 2);
      expect(added(p).every(([, flag]) => flag === "auto")).toBe(true);
    },
    { preference: "off" },
  );
});

it("carries the verified version through the IPC allowlist, ranks a shared choice after manual and before language", async () => {
  const { displayTracks } = await import("./mpv-osc.js");
  const input = { id: "lsub_0123456789abcdef", ext: "ass", language: "zh", displayTitle: "中英双语",
    origin: "cinema", versionLabel: "AMZN WEB-DL · KyoGo", cinemaPreferred: true };
  const chosen = sanitizeSubtitleRefs([input])![0]!;
  expect(chosen).toMatchObject(input);
  const other = local({ id: "other", language: "zh-Hans" });
  expect(orderMpvSubtitles([other, chosen], "hans")[0]).toBe(chosen);
  expect(orderMpvSubtitles([chosen, other], "hans", "other")[0]).toBe(other);
  const external = { id: 1, type: "sub", title: "中英双语", lang: "zh", codec: "subrip", external: true,
    "external-filename": "/tmp/one.ass" };
  const tracks = displayTracks([external, { id: 2, type: "sub", title: "AMZN.WEB-DL.H264-KyoGo.chs&eng", lang: "zh", codec: "ass" }],
    [{...chosen, localPath: "/tmp/one.ass"}]);
  expect(tracks[0]).toMatchObject({ source: "shared", versionLabel: "AMZN WEB-DL · KyoGo", codec: "ASS" });
  expect(tracks[1]).toMatchObject({ source: "embedded", versionLabel: "AMZN WEB-DL · KyoGo", title: "简英双语" });
  for (const versionLabel of ["https://secret", "10.0.0.3", "../no", "a".repeat(48), "token=secret"]) {
    expect(sanitizeSubtitleRefs([{ ...input, versionLabel }])![0]).not.toHaveProperty("versionLabel");
  }
});

it("P1 switches a live automatic mpv to a newly shared subtitle, while Off wins a download race", async () => {
  for (const off of [false,true]) {
    let notify: (() => void) | undefined, release!: () => void;
    const ready = new Promise<boolean>(resolve => { release = () => resolve(true); });
    const cleanup = vi.fn();
    const track = {type:"sub", id:1, lang:"zh-Hans", selected:true};
    const resolve = vi.fn(async () => ({ file: local({ id:"lsub_1111222233334444", cinemaPreferred:true, origin:"cinema", ready,
      localPath:"new.srt", displayTitle:"简英双语", language:"zh" }), cleanup }));
    await play([], [track], async p => {
      await waitFor(() => queries(p) === 1);
      expect(notify).toBeTypeOf("function");
      notify!();
      await waitFor(() => resolve.mock.calls.length === 1);
      if (off) {
        p.tracks = [{...track,selected:false}];
        p.event({ event:"property-change", name:"track-list", data:p.tracks });
        await new Promise(r => setTimeout(r,20));
      }
      release();
      await waitFor(() => off ? cleanup.mock.calls.length>0 : added(p).length===1);
      expect(added(p)).toEqual(off ? [] : [["new.srt","select"]]);
    }, { updates: { subscribe(callback) { notify = callback; return () => { notify=undefined; }; }, resolve } });
    expect(notify).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(1);
  }
});

it("falls back to global preference (including off) when shared cinemaPreferred is cleared", async () => {
  let notify: (() => void) | undefined;
  let cleared = false;
  const preferred = local({
    id: "lsub_1111222233334444",
    cinemaPreferred: true,
    origin: "cinema",
    localPath: "shared.srt",
    displayTitle: "简英双语",
    language: "zh",
  });
  const resolve = vi.fn(async () => cleared ? { file: null } : { file: preferred });
  await play(
    [preferred],
    [{ type: "sub", id: 1, lang: "eng", selected: false }],
    async p => {
      await waitFor(() => added(p).length === 1);
      expect(added(p)).toEqual([["shared.srt", "select"]]);
      cleared = true;
      notify!();
      await waitFor(() => selections(p).includes("no"));
    },
    { preference: "off", updates: { subscribe(cb) { notify = cb; return () => { notify = undefined; }; }, resolve } },
  );
});

it("allows segmented long English release labels while rejecting opaque tokens and guards OSC enter outside keyMode", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { subtitleText } = await import("./mpv-subtitles.js");
  expect(subtitleText("Thunderbolts-IMAX-WEB-DL-English-Release-Group")).toBe("Thunderbolts-IMAX-WEB-DL-English-Release-Group");
  expect(subtitleText("a".repeat(48))).toBe("");
  const lua = readFileSync(join(__dirname, "../resources/cinema/mediary-osc.lua"), "utf8");
  expect(lua).toContain('t.external and "外挂字幕" or "内嵌字幕"');
  expect(lua).toContain("setMenu=function(name,keyboard)");
  expect(lua).toContain("keyMode=keyboard==true");
  expect(lua).toContain("if not menu.keyMode then");
});
