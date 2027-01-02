import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { cinemaCatalog, resolveCinemaTrack } from "./cinema-catalog.js";
import { CinemaOsc } from "./mpv-osc.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MpvIpcClient,
  MpvPlayerManager,
  applyMpvIpcLine,
  buildHeaderAppendArgs,
  buildMpvArgs,
  buildMpvIpcPath,
  computePlayedFlag,
  createInitialSessionState,
  formatIpcHttpHeaderFields,
  getMpvInstallHint,
  postMpvProgress,
  redactSensitiveText,
  resolveMpvBinary,
  shouldResetResumeOnStartup,
  type MpvProgressEvent,
  type MpvUiEvent,
} from "./mpv-player.js";
import { createInterface } from "node:readline";

describe("mpv progress acknowledgements", () => {
  const sample = { clientSessionId: "movie", clientTimestampMs: 200, event: "pause", ended: false, played: false,
    positionSeconds: 320, durationSeconds: 7200, track: { title: "film", tmdbId: 550, mediaType: "movie",
      seasonNumber: 1, episodeNumber: 1 } } as const;
  const receipt = { ...sample.track, ok: true, clientSessionId: "movie", clientTimestampMs: 200, playCount: 0,
    lastPlayedAt: "2026-12-25T08:00:00Z", positionTicks: 3200000000, durationTicks: 72000000000,
    played: false, progressPercent: 4, remainingMinutes: 115 };
  it.each([401, 402, 403, 409, 500])("distinguishes HTTP %i from a saved position", async status => {
    expect(await postMpvProgress(sample, async () => Response.json(receipt, { status }))).toMatchObject({
      kind: status === 401 || status === 402 || status === 403 ? "denied" : "failed",
    });
  });
  it("requires a matching positive receipt, never a stale packet, failed transport or an uncommitted success", async () => {
    const send = (body: unknown) => postMpvProgress(sample, async () => Response.json(body));
    expect((await send({ ...receipt, ignored: "stale" })).kind).toBe("ignored");
    expect((await send({ ...receipt, ignored: "below_floor" })).kind).toBe("ignored");
    for (const changes of [{ ok: false }, { clientTimestampMs: 201 }, { clientSessionId: "late" },
      { tmdbId: 222 }, { episodeNumber: 2 }, { positionTicks: "300" }, { played: null },
      { lastPlayedAt: 0 }, { lastPlayedAt: "not-a-date" }, { lastPlayedAt: "2026-12-25" },
      { progressPercent: 150 }, { durationTicks: 0 }, { positionTicks: 72000000001 }]) {
      expect((await send({ ...receipt, ...changes })).kind).toBe("failed");
    }
    expect((await postMpvProgress(sample, async () => { throw Error("offline"); })).kind).toBe("failed");
    expect((await postMpvProgress(sample, async () => new Response("bad json"))).kind).toBe("failed");
    const result = await postMpvProgress(sample, async body => {
      const posted = JSON.parse(body);
      expect(posted).toMatchObject({ event: "pause", clientSessionId: "movie", positionSeconds: 320 });
      expect(posted).not.toHaveProperty("played");
      expect(posted).not.toHaveProperty("title");
      return Response.json(receipt);
    });
    expect(result).toMatchObject({ kind: "committed", receipt: { positionTicks: 3200000000 } });
  });
});

/** Fake ChildProcess backed by a real local Unix socket server emulating mpv JSON IPC! */
class FakeMpvChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stderr = new PassThrough();
  killedWith: Array<NodeJS.Signals | number | undefined> = [];
  ignoreTerm = false;

  reply(conn: net.Socket, msg: { command: unknown[]; request_id: number }, data?: unknown): void {
    if (conn.destroyed || conn.writableEnded) return;
    if (msg.command[0] === "get_property" && msg.command[1] === "options/sid" && data === undefined) data = "auto";
    const ack = JSON.stringify({ error: "success", request_id: msg.request_id, data }) + "\n";
    if (msg.command[0] !== "quit" || this.ignoreTerm) {
      conn.write(ack);
      return;
    }
    // This mock runs in the same event loop as its client. Emitting exit
    // synchronously destroys the client before it can read the last reply,
    // which resets the server socket on Linux. Let the IPC half-close finish.
    conn.once("close", () => this.simulateExit(0));
    conn.end(ack);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedWith.push(signal);
    if (signal === "SIGKILL") {
      this.simulateExit(0, "SIGKILL");
    } else if (signal === "SIGTERM" && !this.ignoreTerm) {
      this.simulateExit(0, "SIGTERM");
    }
    return true;
  }

  simulateExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

describe("resolveMpvBinary & install guidance", () => {
  it("NEVER returns iina-cli on macOS and resolves real macOS/Windows/Linux candidates", () => {
    const macOnlyIina = resolveMpvBinary({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "" },
      isExecutable: (p) => p.includes("iina-cli"),
    });
    expect(macOnlyIina).toBeNull();

    const macPorts = resolveMpvBinary({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "" },
      isExecutable: (p) => p === "/opt/local/bin/mpv",
    });
    expect(macPorts).toBe("/opt/local/bin/mpv");

    const winWinget = resolveMpvBinary({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", PATH: "" },
      isExecutable: (p) => p.includes("WinGet") && p.endsWith("mpv.exe"),
    });
    expect(winWinget).toContain("WinGet");

    const winScoop = resolveMpvBinary({
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\Alice", PATH: "" },
      isExecutable: (p) => p.includes("scoop") && p.endsWith("mpv.exe"),
    });
    expect(winScoop).toContain("scoop");

    expect(getMpvInstallHint("darwin")).toContain("brew install mpv");
    expect(getMpvInstallHint("win32")).toContain("winget install shinchiro.mpv");
  });

  it("prefers the app's complete player bundle and avoids incompatible binaries on older macOS", () => {
    const bin = path.join("Resources", "bin");
    const app = path.join(bin, "mpv.app", "Contents", "MacOS", "mpv");
    const deps = { resourcesPath: "Resources", env: {}, isExecutable: (file: string) =>
      [app, "/opt/homebrew/bin/mpv", path.join(bin, "mpv.exe")].includes(file) };
    expect(resolveMpvBinary({ ...deps, platform: "darwin", darwinMajor: 24 })).toBe(app);
    expect(resolveMpvBinary({ ...deps, platform: "darwin", darwinMajor: 23 })).toBe("/opt/homebrew/bin/mpv");
    expect(resolveMpvBinary({ ...deps, platform: "win32" })).toBe(path.join(bin, "mpv.exe"));
  });

  it("rejects directories as non-executable using real filesystem statSync.isFile()", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mpv-dir-check-"));
    try {
      const dirNamedMpv = path.join(tmpDir, "mpv");
      mkdirSync(dirNamedMpv);
      const found = resolveMpvBinary({
        platform: process.platform,
        env: { MEDIA_TRACK_MPV_PATH: dirNamedMpv, PATH: "" },
      });
      expect(found).not.toBe(dirNamedMpv);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Security invariants: IPC dir 0o700, symlink rejection, header stripping & redaction", () => {
  it("guards macOS 104-byte sun_path cap, tightens loose 0o755 dirs to 0o700, and refuses symlinks", () => {
    const longTmp = "/var/folders/xx/0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789/T";
    const macSock = buildMpvIpcPath("darwin", "abc123", { tmpDir: longTmp, createDir: false });
    expect(Buffer.byteLength(macSock, "utf8")).toBeLessThanOrEqual(96);
    expect(macSock.startsWith(path.join("/tmp", "mt-"))).toBe(true);

    const winPipe = buildMpvIpcPath("win32", "abc123", { createDir: false });
    expect(winPipe.startsWith("\\\\.\\pipe\\mediary-mpv-")).toBe(true);

    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const sandbox = mkdtempSync(path.join("/tmp", "mpv-sec-"));
      try {
        // 1. Existing loose 0o755 directory MUST be tightened to 0o700!
        const looseDir = path.join(sandbox, `mt-${uid}`);
        mkdirSync(looseDir, { mode: 0o755 });
        chmodSync(looseDir, 0o755);
        const sockPath = buildMpvIpcPath(process.platform, "perm1", { tmpDir: sandbox, createDir: true });
        expect(path.dirname(sockPath)).toBe(looseDir);
        expect(lstatSync(looseDir).mode & 0o077).toBe(0);

        // 2. Symlink at primaryDir MUST NOT be trusted (falls back to a real 0o700 dir)!
        const symSandbox = mkdtempSync(path.join("/tmp", "mpv-sym-"));
        const targetDir = path.join(symSandbox, "target");
        mkdirSync(targetDir, { mode: 0o700 });
        symlinkSync(targetDir, path.join(symSandbox, `mt-${uid}`));
        const safeFallback = buildMpvIpcPath(process.platform, "sym1", { tmpDir: symSandbox, createDir: true });
        expect(path.dirname(safeFallback)).not.toBe(path.join(symSandbox, `mt-${uid}`));
        expect(lstatSync(path.dirname(safeFallback)).isSymbolicLink()).toBe(false);
        expect(lstatSync(path.dirname(safeFallback)).mode & 0o077).toBe(0);
        rmSync(path.dirname(safeFallback), { recursive: true, force: true });
        rmSync(symSandbox, { recursive: true, force: true });
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    }
  });

  it("strips Authorization/Cookie/Host from IPC headers and redacts Basic/MediaBrowser/X-Emby-Token/query secrets", () => {
    const filtered = formatIpcHttpHeaderFields({
      Authorization: "Bearer super_secret_agent_token",
      Cookie: "mt_session=abc",
      Host: "evil.example",
      Referer: "https://cdn.example,with,comma/",
      "X-Custom": "ok",
    });
    expect(filtered).toEqual(["Referer: https://cdn.example,with,comma/", "X-Custom: ok"]);

    const hdrArgs = buildHeaderAppendArgs({
      Authorization: "Bearer leak",
      Accept: "video/mp4, video/x-matroska",
    });
    expect(hdrArgs).toEqual(["--http-header-fields-append=Accept: video/mp4, video/x-matroska"]);

    const redacted = redactSensitiveText(
      [
        "Authorization: Basic dXNlcjpwYXNz",
        'Authorization: MediaBrowser Client="Mediary", Token="emby_secret_99"',
        "X-Emby-Token: emby_hdr_secret",
        "http://127.0.0.1:3000/stream?api_key=k1&auth_key=k2&sig=k3&ticket=local-example",
      ].join("\n"),
    );
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("emby_secret_99");
    expect(redacted).not.toContain("emby_hdr_secret");
    expect(redacted).not.toContain("local-example");
    expect(redacted).not.toContain("k1");
    expect(redacted).not.toContain("k2");
    expect(redacted).not.toContain("k3");
  });

  it("puts ZERO media URLs/tokens in argv, resets <=5s tail resume, and parses EOF", () => {
    const args = buildMpvArgs({ ipcPath: "/tmp/mt-501/m-1234.sock", userAgent: "MediaryDesktop/2.0" });
    const joined = args.join(" ");
    expect(joined).toContain("--idle=once");
    expect(args).toContain("--no-config");
    expect(args).toContain("--resume-playback=no");
    expect(joined).toContain("--force-window=immediate");
    expect(joined).toContain("--hwdec=auto-safe");
    expect(joined).toContain("--cache=yes");
    expect(joined).not.toContain("--demuxer-mkv-subtitle-preroll-secs=0");
    expect(joined).not.toMatch(/--demuxer-lavf-(?:probesize|analyzeduration)=/);
    expect(joined).toContain("--tls-verify=yes");
    expect(joined).not.toContain("http://");
    expect(joined).not.toContain("api_key=");

    expect(shouldResetResumeOnStartup(0, 3600)).toBe(true);
    expect(shouldResetResumeOnStartup(120, 3600)).toBe(false);
    expect(shouldResetResumeOnStartup(3597, 3600)).toBe(true);

    const st = createInitialSessionState(0);
    expect(applyMpvIpcLine(st, '{"event":"file-loaded"}')).toBe(true);
    expect(applyMpvIpcLine(st, '{"event":"property-change","name":"duration","data":45}')).toBe(true);
    expect(applyMpvIpcLine(st, '{"event":"end-file","reason":"eof"}')).toBe(true);
    expect(computePlayedFlag(st)).toBe(true);
  });

  it.each([["sm", "--sub-scale=0.8"], ["md", undefined], ["lg", "--sub-scale=1.25"]] as const)(
    "applies subtitle size %s without changing the default ASS styling mode", (subtitleSize, scaleArg) => {
      const args = buildMpvArgs({ ipcPath: "/tmp/mpv.sock", playbackPreferences: { speed: 1, subtitles: "preferred", subtitleSize } });
      expect(args.filter(arg => arg.startsWith("--sub-scale="))).toEqual(scaleArg ? [scaleArg] : []);
      expect(args.some(arg => arg.startsWith("--sub-ass-override="))).toBe(false);
      expect(args).toContain("--sub-ass-force-margins=yes");
    },
  );
});

describe("MpvIpcClient & MpvPlayerManager real local Unix socket integration", () => {
  const serversToClose: net.Server[] = [];
  const pathsToClean: string[] = [];

  afterEach(async () => {
    for (const s of serversToClose.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const p of pathsToClean.splice(0)) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it("reports only a real clock, bypasses throttling at the floor, and serializes pause, seek and close", async () => {
    const manager = new MpvPlayerManager();
    const events: MpvUiEvent[] = [];
    const writes: MpvProgressEvent[] = [];
    const child = new FakeMpvChild();
    let socket!: net.Socket;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const property = (name: string, data: unknown) => socket.write(JSON.stringify({ event: "property-change", name, data }) + "\n");
    try {
      const launched = await manager.launch({ url: "http://localhost/stream", title: "movie", tmdbId: 550, mediaType: "movie" }, {
        binaryPath: "test-mpv",
        spawnImpl: ((_bin: string, args: readonly string[]) => {
          const server = net.createServer(conn => {
            socket = conn;
            createInterface({ input: conn }).on("line", line => child.reply(conn, JSON.parse(line)));
          });
          serversToClose.push(server);
          server.listen(args.find(a => a.startsWith("--input-ipc-server="))!.split("=")[1]!);
          return child;
        }) as unknown as typeof import("node:child_process").spawn,
        onProgress: async sample => { writes.push(sample); if (writes.length === 1) await barrier; },
        onEvent: event => { events.push(event); },
      });
      expect(launched.ok).toBe(true);
      socket.write('{"event":"file-loaded"}\n');
      property("duration", 7200);
      property("time-pos", 0);
      await vi.waitFor(() => expect(events[0]?.type).toBe("started"));
      expect(events).toHaveLength(1);
      expect(writes).toHaveLength(0);
      property("time-pos", 0.2);
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "progress", positionSeconds: 0.2 }), { timeout: 240 });
      property("time-pos", 30);
      property("pause", true);
      property("seeking", true);
      property("time-pos", 92);
      property("seeking", false);
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "progress", positionSeconds: 92 }));
      expect(writes).toHaveLength(1);
      release();
      await manager.stop();
      expect(writes.map(w => w.event)).toEqual(["timeupdate", "timeupdate", "pause", "seek", "close"]);
      expect(new Set(writes.map(w => w.clientSessionId)).size).toBe(1);
      expect(writes[0]?.clientSessionId).toBeTruthy();
      expect(writes.every((w, i) => i === 0 || w.clientTimestampMs > writes[i - 1]!.clientTimestampMs)).toBe(true);
    } finally {
      release();
      await manager.stop();
    }
  });

  it("reassembles 3-chunk JSON frames, survives malformed UTF-8/JSON, clears pending on disconnect, and fires onClose ONCE", async () => {
    const sockPath = buildMpvIpcPath(process.platform, `ipc_${Date.now().toString(36)}`);
    pathsToClean.push(sockPath);

    const connRef: { sock: net.Socket | null } = { sock: null };
    const server = net.createServer((conn) => {
      connRef.sock = conn;
      let buf = "";
      conn.on("data", (d) => {
        buf += d.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const raw = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const req = JSON.parse(raw) as { command: unknown[]; request_id: number };
          if (req.command[0] === "hang") {
            // Leave pending and drop socket to verify pending rejection!
            conn.destroy();
          } else {
            conn.write("NOT VALID JSON {broken\n");
            conn.write('{"event":"property-change","name":"time-pos","data":42.5}\n');
            const reply = JSON.stringify({ error: "success", data: req.command[0], request_id: req.request_id }) + "\n";
            conn.write(reply.slice(0, 10));
            setTimeout(() => conn.write(reply.slice(10, 25)), 10);
            setTimeout(() => conn.write(reply.slice(25)), 20);
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    serversToClose.push(server);
    setTimeout(() => server.listen(sockPath), 100);

    const client = new MpvIpcClient();
    let closeCalls = 0;
    client.onClose(() => {
      closeCalls += 1;
    });

    await client.connect(sockPath, { timeoutMs: 3_000 });
    expect(await client.sendCommand(["get_property", "time-pos"])).toBe("get_property");

    await expect(client.sendCommand(["hang"])).rejects.toThrow(/disconnected/);
    client.close();
    connRef.sock?.destroy();
    expect(closeCalls).toBe(1);
  });

  it.each([
    { label: "preferred selects only the explicit default", preference: "preferred", englishDefault: false,
      embedded: undefined, chineseUnavailable: false, expectedEnglish: "auto", expectedChinese: "select" },
    { label: "Chinese download outranks an English default", preference: "zh", englishDefault: true,
      embedded: undefined, chineseUnavailable: false, expectedEnglish: "auto", expectedChinese: "select" },
    { label: "Chinese embedded track outranks the downloaded default", preference: "zh", englishDefault: true,
      embedded: { type: "sub", id: 8, lang: "zho-Hans", selected: false }, chineseUnavailable: false,
      expectedEnglish: "auto", expectedChinese: "auto" },
    { label: "Chinese mode falls back when the download fails", preference: "zh", englishDefault: true,
      embedded: undefined, chineseUnavailable: true, expectedEnglish: "select", expectedChinese: null },
  ] as const)("$label and flushes progress before quitting", async ({
    preference, englishDefault, embedded, expectedEnglish, expectedChinese, chineseUnavailable
  }) => {
    const commandsSeen: unknown[][] = [];
    const timeline: string[] = [];
    let activeConn: net.Socket | null = null;
    let fakeChild: FakeMpvChild | null = null;
    const uiEvents: MpvUiEvent[] = [];
    let finalProgressCalls = 0;

    const tempSubDir = mkdtempSync(path.join(os.tmpdir(), "mpv-sub-test-"));
    const sub0 = path.join(tempSubDir, "00.srt");
    const sub1 = path.join(tempSubDir, "01.ass");
    writeFileSync(sub0, "1\n00:00:01,000 --> 00:00:02,000\nEN\n");
    writeFileSync(sub1, "[Script Info]\nTitle: CHS\n");
    pathsToClean.push(tempSubDir);

    const manager = new MpvPlayerManager();
    const res = await manager.launch(
      {
        url: "http://127.0.0.1:3000/emby/Videos/m1/stream?Static=true&api_key=TOP_SECRET_KEY",
        title: "银翼杀手 2049",
        startSeconds: 120,
        knownDurationSeconds: 7200,
        localSubtitles: [
          { localPath: sub0, displayTitle: "English", language: "eng", isDefault: englishDefault },
          {
            localPath: sub1, displayTitle: "中文字幕", language: "zh-Hant", isDefault: !englishDefault,
            ...(chineseUnavailable ? { ready: Promise.resolve(false) } : {}),
          },
        ],
        embyItemId: "m1",
      },
      {
        binaryPath: "/usr/local/bin/mpv",
        playbackPreferences: { speed: 1.25, subtitles: preference, subtitleSize: "md" },
        connectTimeoutMs: 3_000,
        onProgress: async (ev) => {
          if (ev.ended) {
            finalProgressCalls += 1;
            timeline.push("progress_start");
            await new Promise((r) => setTimeout(r, 50));
            timeline.push("progress_done");
          }
        },
        onEvent: (ev) => {
          uiEvents.push(ev);
          if (ev.type === "ended") timeline.push("ui_ended");
        },
        onCleanup: () => {
          rmSync(tempSubDir, { recursive: true, force: true });
        },
        spawnImpl: ((_bin: string, args: readonly string[]) => {
          expect(args).toContain("--speed=1.25");
          if (preference === "zh") expect(args).toContainEqual(expect.stringMatching(/^--slang=zh,chi,zho,/));
          const ipcArg = args.find((a) => a.startsWith("--input-ipc-server="))!;
          const sockPath = ipcArg.replace("--input-ipc-server=", "");
          pathsToClean.push(sockPath);
          fakeChild = new FakeMpvChild();
          const server = net.createServer((conn) => {
            activeConn = conn;
            let buf = "";
            conn.on("data", (d) => {
              buf += d.toString("utf8");
              let nl = buf.indexOf("\n");
              while (nl >= 0) {
                const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
                buf = buf.slice(nl + 1);
                commandsSeen.push(msg.command);
                fakeChild!.reply(conn, msg, msg.command[1] === "track-list" && embedded ? [embedded] : undefined);
                nl = buf.indexOf("\n");
              }
            });
          });
          serversToClose.push(server);
          server.listen(sockPath);
          return fakeChild as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn,
      },
    );

    expect(res.ok).toBe(true);
    activeConn!.write('{"event":"file-loaded"}\n');
    await vi.waitFor(() => {
      const expected = [["sub-add", sub0, expectedEnglish, "English", "eng"]];
      if (expectedChinese) expected.push(["sub-add", sub1, expectedChinese, "中文字幕", "zh-Hant"]);
      const ordered = expectedChinese ? expected.reverse() : expected;
      expect(commandsSeen.filter(c => c[0] === "sub-add")).toEqual(ordered);
    });

    // Must switch idle=yes so real mpv survives transient stream errors!
    expect(commandsSeen).toContainEqual(["set_property", "idle", "yes"]);
    if (embedded) expect(commandsSeen).toContainEqual(["set_property", "sid", embedded.id]);

    activeConn!.write('{"event":"property-change","name":"duration","data":7200}\n');
    activeConn!.write('{"event":"property-change","name":"time-pos","data":7195}\n');
    // Emit BOTH eof-reached AND end-file eof simultaneously, wait until async onProgress begins,
    // then invoke concurrent manager.stop() while onProgress (50ms) is STILL in-flight!
    activeConn!.write('{"event":"property-change","name":"eof-reached","data":true}\n');
    activeConn!.write('{"event":"end-file","reason":"eof"}\n');

    await vi.waitFor(() => expect(timeline).toContain("progress_start"));
    const stopFinished = manager.stop({ flushTimeoutMs: 2_000 }).then(() => {
      timeline.push("stop_resolved");
    });
    await Promise.all([stopFinished, vi.waitFor(() => expect(timeline).toContain("ui_ended"))]);

    // Final progress MUST resolve BEFORE BOTH `ended` UI event AND `stop()` completion, and fire ONLY ONCE!
    expect(finalProgressCalls).toBe(1);
    expect(uiEvents.filter((e) => e.type === "ended")).toHaveLength(1);
    expect(timeline.indexOf("progress_done")).toBeLessThan(timeline.indexOf("ui_ended"));
    expect(timeline.indexOf("progress_done")).toBeLessThan(timeline.indexOf("stop_resolved"));
    expect(commandsSeen.some((c) => c[0] === "quit")).toBe(true);
    expect(existsSync(tempSubDir)).toBe(false);
  });

  it("handles 3x end-file(error) retries (resetting start=none when pos<=5), emits error + quit on exhaustion, and escalates quit->SIGTERM->SIGKILL", async () => {
    const commandsSeen: unknown[][] = [];
    let activeConn: net.Socket | null = null;
    let fakeChild: FakeMpvChild | null = null;
    const uiEvents: MpvUiEvent[] = [];

    const manager = new MpvPlayerManager();
    const res = await manager.launch(
      {
        url: "http://127.0.0.1:3000/emby/Videos/m3/stream",
        title: "重试测试片",
        startSeconds: 120,
      },
      {
        binaryPath: "/usr/local/bin/mpv",
        maxUrlRefreshRetries: 2,
        quitWaitMs: 60,
        termWaitMs: 60,
        onEvent: (ev) => uiEvents.push(ev),
        spawnImpl: ((_bin: string, args: readonly string[]) => {
          const sockPath = args.find((a) => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
          pathsToClean.push(sockPath);
          fakeChild = new FakeMpvChild();
          fakeChild.ignoreTerm = true; // Force SIGTERM -> SIGKILL escalation!
          const server = net.createServer((conn) => {
            activeConn = conn;
            let buf = "";
            conn.on("data", (d) => {
              buf += d.toString("utf8");
              let nl = buf.indexOf("\n");
              while (nl >= 0) {
                const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
                buf = buf.slice(nl + 1);
                commandsSeen.push(msg.command);
                // Ignore quit command so stop() must escalate!
                fakeChild!.reply(conn, msg);
                nl = buf.indexOf("\n");
              }
            });
          });
          serversToClose.push(server);
          server.listen(sockPath);
          return fakeChild as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn,
      },
    );
    expect(res.ok).toBe(true);

    // Load file then scrub back to 3s -> error retry MUST reset start="none"!
    activeConn!.write('{"event":"file-loaded"}\n');
    activeConn!.write('{"event":"property-change","name":"time-pos","data":3}\n');
    await vi.waitFor(() => expect(commandsSeen).toContainEqual(["set_property", "idle", "yes"]));

    // Trigger 3 consecutive errors (2 retries + 3rd exhausts!)
    activeConn!.write('{"event":"end-file","reason":"error"}\n');
    await vi.waitFor(() => expect(commandsSeen.filter((c) => c[0] === "loadfile").length).toBe(2));
    expect(commandsSeen).toContainEqual(["set_property", "start", "none"]);

    activeConn!.write('{"event":"end-file","reason":"error"}\n');
    await vi.waitFor(() => expect(commandsSeen.filter((c) => c[0] === "loadfile").length).toBe(3));

    activeConn!.write('{"event":"end-file","reason":"error"}\n');
    await vi.waitFor(() => expect(uiEvents.some((e) => e.type === "error")).toBe(true));
    expect(commandsSeen.some((c) => c[0] === "quit")).toBe(true);

    // Escalation test: quit ignored, SIGTERM ignored -> SIGKILL delivered!
    await manager.stop();
    expect(fakeChild!.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("serializes concurrent double launch() with ZERO orphan processes and cleans up on !binary or ENOENT", async () => {
    // 1. !binary MUST still call onCleanup!
    let missingCleaned = false;
    const manager = new MpvPlayerManager();
    const noBin = await manager.launch(
      { url: "http://127.0.0.1:3000/emby/stream", title: "测试" },
      {
        binaryPath: "",
        resourcesPath: "/nonexistent-dir-xyz",
        onCleanup: () => {
          missingCleaned = true;
        },
      },
    );
    // When binaryPath is explicit "" -> empty check? Wait: resolveMpvBinary only runs if binaryPath undefined!
    expect(noBin.ok).toBe(false);
    expect(missingCleaned).toBe(true);

    // 2. Concurrent double launch(): second launch supersedes first, leaving AT MOST 1 live child!
    const spawnedChildren: FakeMpvChild[] = [];
    const spawnSlow = ((_bin: string, args: readonly string[]) => {
      const sockPath = args.find((a) => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
      pathsToClean.push(sockPath);
      const child = new FakeMpvChild();
      spawnedChildren.push(child);
      const server = net.createServer((conn) => {
        let buf = "";
        conn.on("data", (d) => {
          buf += d.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
            buf = buf.slice(nl + 1);
            child.reply(conn, msg);
            nl = buf.indexOf("\n");
          }
        });
      });
      serversToClose.push(server);
      setTimeout(() => server.listen(sockPath), 40);
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    const tSwitchStart = Date.now();
    const [rA, rB] = await Promise.all([
      manager.launch(
        { url: "http://127.0.0.1:3000/emby/Videos/a/stream", title: "片 A" },
        { binaryPath: "/usr/local/bin/mpv", spawnImpl: spawnSlow },
      ),
      manager.launch(
        { url: "http://127.0.0.1:3000/emby/Videos/b/stream", title: "片 B" },
        { binaryPath: "/usr/local/bin/mpv", spawnImpl: spawnSlow },
      ),
    ]);

    expect(rB.ok).toBe(true);
    expect(rA.ok).toBe(false);
    // Skipping `quitWaitMs` when IPC was not yet connected eliminates the 1.5s dead stall!
    expect(Date.now() - tSwitchStart).toBeLessThan(1_000);
    const aliveChildren = spawnedChildren.filter((c) => c.exitCode === null && c.signalCode === null);
    expect(aliveChildren).toHaveLength(1);
    await manager.stop();
    expect(spawnedChildren.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true);

    // 2b. Superseded launch(A) whose IPC connects right as launch(B) arrives MUST NOT cancel or kill launch(B)!
    let launchCount = 0;
    const spawned2: FakeMpvChild[] = [];
    let releaseFirstCommandReply: (() => void) | null = null;
    const spawnRace = ((_bin: string, args: readonly string[]) => {
      const idx = ++launchCount;
      const sockPath = args.find((a) => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
      pathsToClean.push(sockPath);
      const child = new FakeMpvChild();
      spawned2.push(child);
      const server = net.createServer((conn) => {
        let buf = "";
        conn.on("data", (d) => {
          buf += d.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
            buf = buf.slice(nl + 1);
            const reply = () => child.reply(conn, msg);
            if (idx === 1 && msg.command[0] === "observe_property" && !releaseFirstCommandReply) {
              releaseFirstCommandReply = reply;
            } else {
              reply();
            }
            nl = buf.indexOf("\n");
          }
        });
      });
      serversToClose.push(server);
      server.listen(sockPath);
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    const p1 = manager.launch(
      { url: "http://127.0.0.1:3000/emby/Videos/race1/stream", title: "旧片" },
      { binaryPath: "/usr/local/bin/mpv", spawnImpl: spawnRace },
    );
    await vi.waitFor(() => expect(releaseFirstCommandReply).not.toBeNull());
    // Launch B supersedes A mid-IPC setup!
    const p2 = manager.launch(
      { url: "http://127.0.0.1:3000/emby/Videos/race2/stream", title: "新片" },
      { binaryPath: "/usr/local/bin/mpv", spawnImpl: spawnRace },
    );
    releaseFirstCommandReply!();
    const [raceRes1, raceRes2] = await Promise.all([p1, p2]);
    expect(raceRes1.ok).toBe(false);
    expect(raceRes2.ok).toBe(true);
    expect(spawned2[0]!.exitCode !== null || spawned2[0]!.signalCode !== null).toBe(true);
    expect(spawned2[1]!.exitCode).toBeNull();
    await manager.stop();

    // 3. ENOENT spawn error never emits progress (prevents durationTicks->0)
    const progressEvents: MpvProgressEvent[] = [];
    const uiEvents: MpvUiEvent[] = [];
    const failRes = await manager.launch(
      { url: "http://127.0.0.1:3000/emby/Videos/m2/stream?api_key=secret123", title: "测试" },
      {
        binaryPath: "/nonexistent/mpv",
        connectTimeoutMs: 1_000,
        onProgress: (ev) => {
          progressEvents.push(ev);
        },
        onEvent: (ev) => uiEvents.push(ev),
        spawnImpl: (() => {
          const child = new FakeMpvChild();
          setTimeout(() => {
            child.emit("error", Object.assign(new Error("spawn /nonexistent/mpv ENOENT"), { code: "ENOENT" }));
          }, 15);
          return child as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn,
      },
    );
    expect(failRes.ok).toBe(false);
    expect(progressEvents).toHaveLength(0);
    expect(uiEvents.some((e) => e.type === "error")).toBe(true);
  });

  it.each(["preferred", "off"] as const)("seamless EOF advances with subtitles %s and flushes progress per episode", async (subtitles) => {
    const manager = new MpvPlayerManager();
    const progressFlushes: MpvProgressEvent[] = [];
    const uiEvents: MpvUiEvent[] = [];
    const loadedUrls: string[] = [];
    const commandsSeen: unknown[][] = [];
    const subAddCalls: string[] = [];
    let e1Cleaned = false;
    let resolveLate!: (ok: boolean) => void;
    const late = new Promise<boolean>(resolve => { resolveLate = resolve; });
    let e2Cleaned = false;
    let activeConn: net.Socket | null = null;
    let spawnedChild: FakeMpvChild | null = null;

    const spawnAuto = ((_bin: string, args: readonly string[]) => {
      expect(args.includes("--sid=no")).toBe(subtitles === "off");
      expect(args).toContain("--speed=2");
      expect(args).toContain("--sub-scale=1.25");
      const sockPath = args.find((a) => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
      pathsToClean.push(sockPath);
      const child = new FakeMpvChild();
      spawnedChild = child;
      const server = net.createServer((conn) => {
        activeConn = conn;
        let buf = "";
        conn.on("data", (d) => {
          buf += d.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
            buf = buf.slice(nl + 1);
            commandsSeen.push(msg.command);
            child.reply(conn, msg);
            if (msg.command[0] === "loadfile") {
              loadedUrls.push(String(msg.command[1]));
              setTimeout(() => {
                if (!conn.destroyed) {
                  conn.write(`${JSON.stringify({ event: "file-loaded" })}\n`);
                  conn.write(`${JSON.stringify({ event: "property-change", name: "duration", data: 1400 })}\n`);
                  conn.write(`${JSON.stringify({ event: "property-change", name: "time-pos", data: 1390 })}\n`);
                }
              }, 10);
            } else if (msg.command[0] === "sub-add") {
              subAddCalls.push(String(msg.command[1]));
            }
            nl = buf.indexOf("\n");
          }
        });
      });
      serversToClose.push(server);
      server.listen(sockPath);
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    let queuePopped = false;
    const res = await manager.launch(
      {
        url: "http://127.0.0.1:3000/emby/Videos/ep1/stream",
        title: "黑暗召唤师 S1E1",
        embyItemId: "ep1",
        tmdbId: 335790,
        mediaType: "anime",
        seasonNumber: 1,
        episodeNumber: 1,
        localSubtitles: [
          { localPath: "/tmp/sub_ep1.ass", displayTitle: "简中", language: "chi", isDefault: true },
          { localPath: "/tmp/late.ass", displayTitle: "English", language: "eng", ready: late },
        ],
      },
      {
        binaryPath: "/usr/local/bin/mpv",
        playbackPreferences: { speed: 2, subtitles, subtitleSize: "lg" },
        spawnImpl: spawnAuto,
        onCleanup: () => {
          e1Cleaned = true;
        },
        resolveNextTrack: async () => {
          if (queuePopped) return null;
          queuePopped = true;
          return {
            track: {
              url: "http://127.0.0.1:3000/emby/Videos/ep2/stream",
              title: "黑暗召唤师 S1E2",
              embyItemId: "ep2",
              tmdbId: 335790,
              mediaType: "anime",
              seasonNumber: 1,
              episodeNumber: 2,
              localSubtitles: [{ localPath: "/tmp/sub_ep2.ass", displayTitle: "简中", language: "chi", isDefault: true }],
            },
            onCleanup: () => {
              e2Cleaned = true;
            },
          };
        },
        onProgress: (ev) => {
          progressFlushes.push(ev);
        },
        onEvent: (ev) => {
          uiEvents.push(ev);
        },
      },
    );
    expect(res.ok).toBe(true);
    await vi.waitFor(() => expect(subAddCalls).toContain("/tmp/sub_ep1.ass"));

    // Simulate S1E1 EOF -> should flush E1 played:true, clean E1 subs, and hot-load E2 without exiting mpv!
    activeConn!.write(`${JSON.stringify({ event: "end-file", reason: "eof" })}\n`);
    await vi.waitFor(() => expect(loadedUrls).toContain("http://127.0.0.1:3000/emby/Videos/ep2/stream"));
    await vi.waitFor(() => expect(subAddCalls).toContain("/tmp/sub_ep2.ass"));

    resolveLate(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(subAddCalls).toEqual(["/tmp/sub_ep1.ass", "/tmp/sub_ep2.ass"]);
    const attachFlag = subtitles === "off" ? "auto" : "select";
    expect(commandsSeen.filter(c => c[0] === "sub-add")).toEqual(
      ["/tmp/sub_ep1.ass", "/tmp/sub_ep2.ass"].map(file => ["sub-add", file, attachFlag, "简中", "chi"]),
    );
    if (subtitles === "off") {
      const nextLoad = commandsSeen.findIndex(c => c[0] === "loadfile" && String(c[1]).includes("/ep2/"));
      expect(commandsSeen.slice(nextLoad - 2, nextLoad)).toEqual([
        ["set_property", "sid", "no"], ["set_property", "secondary-sid", "no"],
      ]);
    }
    expect(e1Cleaned).toBe(true);
    expect(e2Cleaned).toBe(false);
    expect(spawnedChild!.exitCode).toBeNull(); // Same mpv process stayed open!
    expect(
      progressFlushes.some((p) => p.ended && p.played && p.track?.episodeNumber === 1),
    ).toBe(true);

    // Simulate S1E2 EOF (end of queue) -> flushes E2 played:true, cleans E2 subs, and quits mpv!
    activeConn!.write(`${JSON.stringify({ event: "end-file", reason: "eof" })}\n`);
    await vi.waitFor(() => expect(spawnedChild!.exitCode).toBe(0));
    expect(e2Cleaned).toBe(true);
    expect(
      progressFlushes.some((p) => p.ended && p.played && p.track?.episodeNumber === 2),
    ).toBe(true);
    expect(uiEvents.some((e) => e.type === "ended" && e.reason === "eof_next" && e.episodeNumber === 1)).toBe(true);
    expect(uiEvents.some((e) => e.type === "ended" && e.reason === "eof" && e.episodeNumber === 2)).toBe(true);
    expect(subAddCalls).not.toContain("/tmp/late.ass");
  });

  it("ignores seeking transitions without a settled position change and suppresses progress for <=60s clips", async () => {
    const manager = new MpvPlayerManager();
    const events: MpvUiEvent[] = [];
    const writes: MpvProgressEvent[] = [];
    const child = new FakeMpvChild();
    let socket!: net.Socket;
    const property = (name: string, data: unknown) =>
      socket.write(JSON.stringify({ event: "property-change", name, data }) + "\n");
    const spawnImpl = ((_bin: string, args: readonly string[]) => {
      const server = net.createServer(conn => {
        socket = conn;
        createInterface({ input: conn }).on("line", line => child.reply(conn, JSON.parse(line)));
      });
      serversToClose.push(server);
      server.listen(args.find(a => a.startsWith("--input-ipc-server="))!.split("=")[1]!);
      return child;
    }) as unknown as typeof import("node:child_process").spawn;

    try {
      // 1. Short clip: time-pos arrives BEFORE duration (<=60s) -> zero progress UI events or writes.
      const shortRes = await manager.launch(
        { url: "http://localhost/short", title: "short", tmdbId: 77, mediaType: "movie" },
        { binaryPath: "test-mpv", spawnImpl, onProgress: (p) => { writes.push(p); }, onEvent: (e) => events.push(e) },
      );
      expect(shortRes.ok).toBe(true);
      socket.write('{"event":"file-loaded"}\n');
      property("time-pos", 5);
      property("duration", 45);
      await vi.waitFor(() => expect(events.some(e => e.type === "started")).toBe(true));
      await new Promise(r => setTimeout(r, 30));
      expect(events.filter(e => e.type === "progress")).toHaveLength(0);
      expect(writes).toHaveLength(0);
      await manager.stop();

      // 2. Long clip: seeking true -> false without a new time-pos emits timeupdate, NOT destructive seek.
      events.length = 0;
      writes.length = 0;
      const child2 = new FakeMpvChild();
      const spawnImpl2 = ((_bin: string, args: readonly string[]) => {
        const server = net.createServer(conn => {
          socket = conn;
          createInterface({ input: conn }).on("line", line => child2.reply(conn, JSON.parse(line)));
        });
        serversToClose.push(server);
        server.listen(args.find(a => a.startsWith("--input-ipc-server="))!.split("=")[1]!);
        return child2;
      }) as unknown as typeof import("node:child_process").spawn;
      const longRes = await manager.launch(
        { url: "http://localhost/long", title: "long", tmdbId: 78, mediaType: "movie" },
        { binaryPath: "test-mpv", spawnImpl: spawnImpl2, onProgress: (p) => { writes.push(p); }, onEvent: (e) => events.push(e) },
      );
      expect(longRes.ok).toBe(true);
      socket.write('{"event":"file-loaded"}\n');
      property("duration", 7200);
      property("time-pos", 5);
      await vi.waitFor(() => expect(writes.length).toBe(1));
      // Startup/internal seeking flip with no updated time-pos must not send "seek"
      property("seeking", true);
      property("seeking", false);
      await new Promise(r => setTimeout(r, 30));
      expect(writes.every(w => w.event !== "seek")).toBe(true);
      await manager.stop();
    } finally {
      await manager.stop();
    }
  });

  it("drops queued stale writes from a replaced session and serializes same-item writes across sessions", async () => {
    const manager = new MpvPlayerManager();
    const order: string[] = [];
    let releaseSlow!: () => void;
    const slowBarrier = new Promise<void>(resolve => { releaseSlow = resolve; });
    const makeSpawn = (holder: { socket?: net.Socket; child?: FakeMpvChild }) => ((_bin: string, args: readonly string[]) => {
      const child = new FakeMpvChild();
      holder.child = child;
      const server = net.createServer(conn => {
        holder.socket = conn;
        createInterface({ input: conn }).on("line", line => child.reply(conn, JSON.parse(line)));
      });
      serversToClose.push(server);
      server.listen(args.find(a => a.startsWith("--input-ipc-server="))!.split("=")[1]!);
      return child;
    }) as unknown as typeof import("node:child_process").spawn;

    const first: { socket?: net.Socket; child?: FakeMpvChild } = {};
    const second: { socket?: net.Socket; child?: FakeMpvChild } = {};
    try {
      await manager.launch(
        { url: "http://localhost/movie1", title: "m1", tmdbId: 901, mediaType: "movie" },
        {
          binaryPath: "test-mpv",
          spawnImpl: makeSpawn(first),
          onProgress: async (p) => {
            order.push(`A:${p.event}:start`);
            if (p.event === "timeupdate") await slowBarrier;
            order.push(`A:${p.event}:end`);
          },
        },
      );
      first.socket!.write('{"event":"file-loaded"}\n');
      first.socket!.write(JSON.stringify({ event: "property-change", name: "duration", data: 7200 }) + "\n");
      first.socket!.write(JSON.stringify({ event: "property-change", name: "time-pos", data: 40 }) + "\n");
      await vi.waitFor(() => expect(order).toContain("A:timeupdate:start"));

      // Replace with session B for the exact same movie while A's timeupdate is still stuck (2.5s flush times out)
      const launchB = manager.launch(
        { url: "http://localhost/movie1-new", title: "m1", tmdbId: 901, mediaType: "movie" },
        {
          binaryPath: "test-mpv",
          spawnImpl: makeSpawn(second),
          onProgress: async (p) => {
            order.push(`B:${p.event}:start`);
            order.push(`B:${p.event}:end`);
          },
        },
      );
      const resB = await launchB;
      expect(resB.ok).toBe(true);
      second.socket!.write('{"event":"file-loaded"}\n');
      second.socket!.write(JSON.stringify({ event: "property-change", name: "duration", data: 7200 }) + "\n");
      second.socket!.write(JSON.stringify({ event: "property-change", name: "time-pos", data: 120 }) + "\n");
      await new Promise(r => setTimeout(r, 30));
      // B must wait for A's in-flight request to settle before dispatching!
      expect(order).not.toContain("B:timeupdate:start");

      releaseSlow();
      await vi.waitFor(() => expect(order).toContain("B:timeupdate:end"));
      // A's queued close (behind the slow timeupdate) must have been dropped on supersede!
      expect(order).not.toContain("A:close:start");
      expect(order.indexOf("A:timeupdate:end")).toBeLessThan(order.indexOf("B:timeupdate:start"));
    } finally {
      releaseSlow();
      await manager.stop();
    }
  });
});

const desktopRoot = path.resolve(__dirname, "..");
const cinemaDir = path.join(desktopRoot, "resources", "cinema");
const playerResources = path.join(desktopRoot, ".player");
const bundled = path.join(playerResources, "bin", process.platform === "win32" ? "mpv.exe" : "mpv.app/Contents/MacOS/mpv");
const supportedPlatform = (process.platform === "darwin" && process.arch === "arm64" &&
  Number.parseInt(os.release()) >= 24) || (process.platform === "win32" && process.arch === "x64");

it("rejects stale, cross-session and replayed choices and restores mpv controls when Lua is absent", async () => {
  const ipc = new MpvIpcClient();
  const receive = new Set<(message: { event: string; args: string[] }) => void>();
  vi.spyOn(ipc, "onEvent").mockImplementation(fn => { receive.add(fn); return () => { receive.delete(fn); }; });
  const send = vi.spyOn(ipc, "sendCommand").mockResolvedValue(null);
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const dead = new CinemaOsc(ipc, 1);
    await dead.start(new AbortController().signal, 20);
    expect(dead.enabled).toBe(false);
    expect(send).toHaveBeenCalledWith(["set_property", "osc", true], expect.any(Number));
    expect(send).toHaveBeenCalledWith(["script-message-to", "osc", "osc-show"], expect.any(Number));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("handshake"));
    const osc = new CinemaOsc(ipc, 2);
    const started = osc.start(new AbortController().signal, 200);
    for (const fn of receive) fn({ event: "client-message", args: ["mediary.osc.ready",
      JSON.stringify({ v: 1, capabilities: ["ass-events", "input", "switch"], script: "reported_name_2" })] });
    await started;
    expect(osc.enabled).toBe(true);
    await osc.snapshot({ selection: { title: "Test", finished: false, movie: false, episode: "e1", edition: "v1", next: "e2" },
      tracks: [], episodes: [], editions: [] });
    const cmd = send.mock.calls.at(-1)![0];
    expect(cmd.slice(0,3)).toEqual(["script-message-to","reported_name_2","mediary.snapshot"]);
    const { v, sessionId, generation, trackRev } = JSON.parse(cmd[3] as string);
    const intent = (changes: object = {}) => osc.intent({ event: "client-message", args: ["mediary.osc.intent",
      JSON.stringify({ v, sessionId, generation, trackRev, requestId: 1, kind: "edition", choiceId: "v2", ...changes })] });
    expect(intent({ sessionId: "b".repeat(32) })).toBeUndefined();
    expect(intent({ generation: 1 })).toBeUndefined();
    expect(intent({ trackRev: 2 })).toBeUndefined();
    expect(intent()?.choiceId).toBe("v2");
    expect(intent()).toBeUndefined();
    osc.advance();
    expect(intent({ requestId: 2 })).toBeUndefined();
  } finally { log.mockRestore(); }
});

// No network, accounts, ffmpeg or external fixture files. YUV4MPEG2 is a
// seekable video with a deterministic clock, independently decoded by mpv.
function testVideo(seconds: number) {
  const header = Buffer.from("YUV4MPEG2 W16 H16 F5:1 Ip A1:1 C420jpeg\n");
  const frame = Buffer.concat([Buffer.from("FRAME\n"), Buffer.alloc(16*16*3/2, 128)]);
  return Buffer.concat([header, ...Array.from({ length: seconds * 5 }, () => frame)]);
}

describe.runIf(supportedPlatform)("bundled mpv 0.42.0 + Mediary Cinema (offline)", () => {
  const videos = [testVideo(125), testVideo(144)];
  const drives = ["115","夸克","123","UC","天翼","光鸭","PikPak"];
  function setupMedia(preview = false) {
    const requests: string[] = [];
    const editions = drives.map((brandLabel, i) => ({
      brandLabel, storageId: "cs_" + i, mediaSourceId: "ms_" + i, quality: "1080p", sizeBytes: preview && i === 0 ? 29 * 1024 ** 3 : 1234567,
    }));
    const episodes = [1,2,3].map(n => ({
      itemId: "ep_tv_42_1_" + n, title: "第 " + n + " 集", seasonNumber: 1, episodeNumber: n,
      editions, startSeconds: n === 2 ? 32 : 0, nextItemId: "ep_tv_42_1_" + (n+1), runtimeMinutes: 20, still: null,
    }));
    const held = { id: "", release: () => {} };
    let badFile = "", denied = "", longer = "", unknown = "";
    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      const id = url.searchParams.get("MediaSourceId") ?? "";
      const item = url.pathname.split("/").at(-1);
      requests.push(req.method + " " + item + " " + id);
      if (url.pathname === "/api/media/42") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          view: { kind: "tv", tmdbId: 42, seasons: [{ seasonNumber: 1, episodes: episodes.map(ep => ({
            embyItemId: ep.itemId, obtained: true, driveBadges: editions.map(ed => ({...ed, playable: true})),
          })) }] },
          playbackTokens: Object.fromEntries(episodes.map(ep => [ep.itemId, "pt_local.sig"])), desktopPlayback: true, subtitles: [],
        }));
        return;
      }
      if (held.id === id) await new Promise<void>(r => { held.release = r; });
      if (res.destroyed) return;
      if (id === denied) { res.writeHead(502).end(); return; }
      const bytes = id === badFile ? Buffer.from("invalid") : preview && id === "ms_0" ? testVideo(60) : videos[id === longer ? 1 : 0]!;
      if (id !== unknown) res.setHeader("Content-Duration", id === longer ? 144 : 125);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", "video/x-yuv4mpeg");
      const range = /^bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
      const start = Number(range?.[1] ?? 0);
      const end = Math.min(bytes.length-1, Number(range?.[2] || bytes.length-1));
      if (start > end) { res.writeHead(416).end(); return; }
      if (range) res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + bytes.length);
      res.setHeader("Content-Length",end-start+1);
      res.writeHead(range ? 206 : 200).end(req.method === "HEAD" ? undefined : bytes.subarray(start,end+1));
    });
    return { server, episodes, held, requests,
      bad: (source: string) => { badFile = source; }, refuse: (source: string) => { denied = source; },
      changeDuration: (source: string) => { longer = source; }, noDuration: (source: string) => { unknown = source; } };
  }
  async function player(scriptDir = cinemaDir, autoplayNext = true, windowed = false, preview = false, changedCut = false) {
    const version = execFileSync(bundled,["--no-config","--load-scripts=no","--version"],{encoding:"utf8"});
    expect(version).toMatch(/mpv v?0\.42\.0/);
    const media = setupMedia(preview);
    await new Promise<void>(resolve => { media.server.listen(0,"127.0.0.1",resolve); });
    const base = "http://127.0.0.1:" + (media.server.address() as net.AddressInfo).port + "/";
    const manager = new MpvPlayerManager(), monitor = new MpvIpcClient();
    let child!: ChildProcess, socket = "", args: string[] = [];
    const writes: MpvProgressEvent[] = [], ui: MpvUiEvent[] = [], intents: string[] = [];
    const ipc = vi.spyOn(MpvIpcClient.prototype, "sendCommand");
    const cleanup = vi.fn(), resolvedCleanup = vi.fn();
    const input = {
      title: "测试{\\fs500}剧集\\N\u202e", mediaType: "tv" as const, tmdbId: 42, seasonNumber: 1, episodeNumber: 1,
      embyItemId:"ep_tv_42_1_1",url:base+"api/playback/local/ep_tv_42_1_1?ticket=pt_local.sig&MediaSourceId=ms_0&strictSource=1",
      startSeconds: 38,
    };
    const catalog = cinemaCatalog({ title: input.title, autoplayNext, episodes: media.episodes,
      ...(changedCut && { fallback: { from: "天翼", duration: 360 } }) }, input, base)!;
    const close = async () => {
      media.held.release();
      monitor.close();
      await manager.stop({ cutoff: true });
      media.server.closeAllConnections();
      await new Promise<void>(done => media.server.close(() => done()));
      ipc.mockRestore();
    };
    const send = (...cmd: unknown[]) => monitor.sendCommand(cmd);
    const prop = (key: string) => send("get_property", key);
    const key = (v: string) => send("keypress",v);
    const published = (type: string) => ipc.mock.calls.map(([cmd]) => cmd).filter(cmd => cmd[2] === type)
      .map(cmd => JSON.parse(cmd[3] as string));
    const until = async (f: () => boolean | Promise<boolean>) => {
      await vi.waitFor(async () => expect(await f()).toBe(true), { timeout: 4500, interval: 25 });
    };
    const choose = async (menu: string, steps: number) => {
      await key(menu);
      for (let i=0; i<Math.abs(steps); i++) await key(steps<0 ? "UP" : "DOWN");
      await key("ENTER");
    };
    try {
      const launched = await manager.launch(input, {
        binaryPath: bundled, resourcesPath: playerResources, cinemaDir: scriptDir, catalog,
        oscTimeoutMs: scriptDir === cinemaDir ? 1600 : 180,
        spawnImpl: ((bin: string, flags: string[], options: import("node:child_process").SpawnOptions) => {
          args = flags;
          socket = flags.find(a => a.startsWith("--input-ipc-server="))!.slice("--input-ipc-server=".length);
          child = spawn(bin,[...flags,"--ao=null","--pause",...(windowed ? [] : ["--vo=null","--force-window=no"])],options);
          return child;
        }) as typeof spawn,
        resolveCinemaTrack: async (target, signal) => {
          const track = await resolveCinemaTrack(catalog,target,{base,signal,userAgent:"MediaryDesktop/2.0",
            fetch, denied: () => { void manager.stop({ cutoff: true }); }});
          return track && { track, onCleanup: resolvedCleanup };
        },
        onEvent: event => { ui.push(event); }, onProgress: sample => { writes.push(sample); }, onCleanup: cleanup,
      });
      expect(launched).toMatchObject({ ok: true });
      await monitor.connect(socket);
      monitor.onEvent(m => {
        if (m.event==="client-message" && m.args?.[0]==="mediary.osc.intent") intents.push(m.args[1]!);
      });
      await until(() => ui.some(ev => ev.type === "started"));
      await until(async () => await prop("seeking") === false);
      return { ...media, manager, child, writes, ui, ipc, cleanup, resolvedCleanup, close, prop, key, send, choose,
        published, intents, until, args, socket };
    } catch (e) { await close(); throw e; }
  }

  it("waits for a decision before writing progress for a different automatic cut", async () => {
    const p = await player(cinemaDir, true, false, false, true);
    try {
      await p.until(() => p.published("mediary.snapshot").at(-1)?.recovery?.kind === "cut");
      expect(p.writes).toEqual([]);
      await p.key("ENTER");
      await p.until(() => !p.published("mediary.snapshot").at(-1)?.recovery);
      await p.until(async () => Math.abs(Number(await p.prop("time-pos")) - 38 * 125 / 360) < 2);
    } finally { await p.close(); }
  }, 16000);

  it("stops an actual 60-second provider preview before any progress and opens a healthy edition from the HUD", async () => {
    const p = await player(cinemaDir, true, false, true);
    try {
      await p.until(() => p.published("mediary.snapshot").at(-1)?.recovery?.kind === "promo");
      expect(p.writes).toEqual([]);
      expect(await p.prop("pause")).toBe(true);
      await p.key("ENTER"); // 切换其他版本
      await p.key("DOWN");
      await p.key("ENTER");
      await p.until(() => p.published("mediary.snapshot").at(-1)?.selection.edition === "v2");
      expect(p.published("mediary.snapshot").at(-1)?.recovery).toBeUndefined();
      expect(p.writes.every(w => w.durationSeconds !== 60)).toBe(true);
      expect(await p.prop("path")).toContain("MediaSourceId=ms_1");
    } finally { await p.close(); }
    expect(p.writes.every(w => w.durationSeconds !== 60)).toBe(true);
  }, 16000);

  it("handshakes, uses all seven short references in one real window and preserves fractional seconds, pause, speed and writer", async () => {
    const p = await player();
    try {
      expect(p.args).toEqual(expect.arrayContaining(["--no-config","--load-scripts=no","--osc=no",
        "--autofit-smaller=960x540","--script=" + path.join(cinemaDir,"mediary-osc.lua")]));
      expect(p.args.join(" ")).not.toMatch(/pt_local|http:|测试/);
      expect(await p.prop("osc")).toBe(false);
      const first = p.published("mediary.snapshot")[0];
      expect(first).toMatchObject({ trackRev: 1, selection: { episode: "e1", edition: "v1", title: "测试｛＼fs500｝剧集＼N" } });
      expect(JSON.stringify(first)).not.toMatch(/pt_local|ms_|cs_|http:|ep_tv/);
      await p.key("]");
      await p.until(async () => await p.prop("speed") === 1.25);
      await p.send("seek",42.6,"absolute+exact");
      await p.until(async () => (await p.prop("time-pos") as number) >= 42.5 && await p.prop("seeking") === false);
      await p.until(() => p.writes.some(w => w.event === "seek" && Math.abs(w.positionSeconds - 42.6) < .2));
      const initialPid = p.child.pid;
      expect(first?.editions).toContainEqual(expect.objectContaining({ brand: "PikPak 网盘" }));
      for (let i=1; i<drives.length; i++) {
        await p.choose("v",1);
        await p.until(() => p.published("mediary.result").some(r => r.trackRev===i+1 && r.state==="applied"));
        const msg = JSON.parse(p.intents.at(-1)!);
        expect(msg).toMatchObject({ kind:"edition", choiceId:"v"+(i+1),trackRev:i });
        expect(p.published("mediary.snapshot").at(-1)?.selection.edition).toEqual("v"+(i+1));
        expect((await p.prop("path") as string)).toContain("MediaSourceId=ms_"+i);
        expect(await p.prop("pause")).toBe(true);
        expect(await p.prop("speed")).toBe(1.25);
        expect(await p.prop("time-pos")).toBeCloseTo(42.6,0);
        expect(p.child.pid).toBe(initialPid);
      }
      expect(p.ui.some(ev => ev.type==="ended" || ev.type==="error")).toBe(false);
      expect(p.writes.some(ev => ev.event==="ended" || ev.track?.episodeNumber!==1)).toBe(false);
      expect(new Set(p.writes.map(w=>w.clientSessionId)).size).toBe(1);
      expect(p.ipc.mock.calls.filter(([cmd]) => cmd[0]==="loadfile")).toHaveLength(drives.length);
      expect(p.requests.some(r => r.includes("ep_tv_42_1_2"))).toBe(false);
      await p.choose("e",1);
      await p.until(() => p.published("mediary.result").some(r => r.trackRev===drives.length+1 && r.state==="applied"));
      expect(await p.prop("time-pos")).toBeCloseTo(32,0);
      await p.until(() => p.writes.some(ev => ev.track?.episodeNumber===2 && ev.positionSeconds>=32));
      expect(p.writes.filter(ev=>ev.event==="close").map(ev=>ev.track?.episodeNumber)).toEqual([1]);
      expect(p.writes.at(-1)?.clientSessionId).not.toBe(p.writes[0]?.clientSessionId);
      await p.send("seek",124,"absolute+exact");
      await p.key("SPACE");
      await p.until(() => p.ui.some(ev => ev.type==="started" && ev.episodeNumber===3));
      expect(p.ui.filter(ev => ev.type==="ended").map(ev => [ev.reason,ev.episodeNumber])).toEqual([["eof_next",2]]);
      expect(p.writes.filter(ev=>ev.event==="ended").map(ev=>ev.track?.episodeNumber)).toEqual([2]);
      expect(p.requests.some(r => r.includes("ep_tv_42_1_3 ms_" + (drives.length - 1)))).toBe(true);
    } finally { await p.close(); }
  }, 25000);

  it("keeps the old file until a cut is confirmed and supports cancel, same-second and from-start", async () => {
    const p = await player();
    try {
      p.changeDuration("ms_1");
      await p.choose("v",1);
      await p.until(() => p.published("mediary.result").at(-1)?.state === "needs_choice");
      expect(p.published("mediary.result").at(-1)).toMatchObject({ duration: 144, code: "duration", position: 38 });
      expect(p.requests.some(r=>r.startsWith("GET ep_") && r.endsWith("ms_1"))).toBe(false);
      await p.key("ESC");
      await p.until(() => p.published("mediary.result").at(-1)?.code === "cancelled");
      expect(await p.prop("path")).toContain("MediaSourceId=ms_0");
      await p.choose("v",1);
      await p.until(() => p.published("mediary.result").at(-1)?.state === "needs_choice");
      await p.key("DOWN"); await p.key("ENTER");
      await p.until(() => p.published("mediary.result").at(-1)?.state === "applied");
      expect(await p.prop("time-pos")).toBeCloseTo(38,0);
      expect(await p.prop("duration")).toBe(144);
      p.noDuration("ms_2");
      await p.choose("v",1);
      await p.until(() => p.published("mediary.result").at(-1)?.code === "unknown");
      await p.key("DOWN"); await p.key("DOWN"); await p.key("ENTER");
      await p.until(() => p.published("mediary.result").at(-1)?.state === "applied");
      expect(await p.prop("time-pos")).toBeCloseTo(0,0);
      expect(p.ui.some(e => e.type==="ended" || e.type==="error")).toBe(false);
      expect(p.writes.some(e => e.event==="ended")).toBe(false);
    } finally { await p.close(); }
  }, 20000);

  it("retains the original stream on link failure and reopens the original on a decoder failure", async () => {
    const p = await player();
    try {
      p.refuse("ms_1");
      await p.choose("v",1);
      await p.until(() => p.published("mediary.result").at(-1)?.state==="failed");
      expect(p.published("mediary.result").at(-1)?.code).toBe("unavailable");
      expect(p.ipc.mock.calls.filter(([cmd])=>cmd[0]==="loadfile")).toHaveLength(1);
      expect(await p.prop("path")).toContain("MediaSourceId=ms_0");
      expect(p.cleanup).not.toHaveBeenCalled();
      p.bad("ms_2");
      await p.key("DOWN"); await p.key("ENTER");
      await p.until(() => p.published("mediary.result").at(-1)?.code==="restored");
      expect(p.ipc.mock.calls.filter(([cmd])=>cmd[0]==="loadfile")).toHaveLength(3);
      expect(p.published("mediary.snapshot").at(-1)).toMatchObject({ trackRev:2,selection:{edition:"v1"} });
      expect(await p.prop("path")).toContain("MediaSourceId=ms_0");
      expect(await p.prop("time-pos")).toBeCloseTo(38,0);
      expect(await p.prop("pause")).toBe(true);
      expect(p.ui.some(e=>e.type==="ended" || e.type==="error")).toBe(false);
      expect(p.writes.some(e=>e.event==="ended")).toBe(false);
      expect(p.resolvedCleanup).toHaveBeenCalledTimes(1);
    } finally { await p.close(); }
  }, 16000);

  it("supersedes a pending link and rejects late choices for the old revision", async () => {
    const p = await player();
    try {
      p.held.id="ms_1";
      await p.choose("v",1);
      await p.until(() => p.requests.includes("HEAD ep_tv_42_1_1 ms_1"));
      await p.key("DOWN"); await p.key("ENTER");
      await p.until(() => p.published("mediary.result").at(-1)?.state==="applied");
      p.held.release();
      const previous=JSON.parse(p.intents[0]!);
      await p.send("script-message","mediary.osc.intent",JSON.stringify({...previous,requestId:100}));
      await p.send("script-message","mediary.osc.intent",JSON.stringify({...previous,trackRev:2,requestId:2}));
      await p.send("script-message","mediary.osc.intent",JSON.stringify({...previous,trackRev:2,kind:"loadfile",requestId:101}));
      await p.key("m");
      await p.until(async () => await p.prop("mute") === true);
      expect(p.requests.filter(r=>r.includes("ms_1"))).toEqual(["HEAD ep_tv_42_1_1 ms_1"]);
      expect(await p.prop("path")).toContain("MediaSourceId=ms_2");
      expect(p.ipc.mock.calls.filter(([cmd])=>cmd[0]==="loadfile")).toHaveLength(2);
    } finally { await p.close(); }
  }, 16000);

  it.each(["resolution", "rollback"])("kills the actual process during pending %s on cutoff", async phase => {
    const p = await player();
    try {
      if (phase === "rollback") p.bad("ms_1");
      p.held.id=phase === "rollback" ? "ms_0" : "ms_1";
      await p.choose("v",1);
      await p.until(() => p.requests.includes("HEAD ep_tv_42_1_1 " + p.held.id));
      const stopping = p.manager.stop({cutoff:true});
      expect(p.child.killed).toBe(true);
      await stopping;
      if (process.platform !== "win32") expect(p.child.signalCode).toBe("SIGKILL");
      expect(() => process.kill(p.child.pid!,0)).toThrow();
      p.held.release();
      expect(p.cleanup).toHaveBeenCalledOnce();
      expect(p.ipc.mock.calls.filter(([cmd]) => cmd[0]==="loadfile")).toHaveLength(phase === "rollback" ? 2 : 1);
      expect(p.writes.every(w=>!w.ended)).toBe(true);
      expect(p.ui.some(e=>e.type==="ended")).toBe(false);
    } finally { await p.close(); }
  }, 12000);

  it("restores a live built-in OSC before loadfile on a missing Lua script", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await player(path.join(cinemaDir,"absent"));
    try {
      expect(await p.prop("osc")).toBe(true);
      await expect(p.send("script-message-to","osc","osc-show")).resolves.toBeNull();
      const commands=p.ipc.mock.calls.map(([cmd])=>cmd);
      const fallback=commands.findIndex(c=>c[0]==="set_property" && c[1]==="osc" && c[2]===true);
      expect(fallback).toBeGreaterThan(-1);
      expect(fallback).toBeLessThan(commands.findIndex(c=>c[0]==="loadfile"));
      expect(log.mock.calls.flat().join(" ")).not.toMatch(/pt_local|http:|ms_0|测试/);
      expect(p.published("mediary.snapshot")).toHaveLength(0);
    } finally { await p.close(); log.mockRestore(); }
  }, 12000);

  it("keeps manual episodes and replay available with autoplay off, without duplicating the EOF receipt", async () => {
    const p = await player(cinemaDir, false);
    try {
      await p.choose("E", 1);
      await p.until(() => p.ui.some(ev => ev.type === "started" && ev.episodeNumber === 2));
      await p.send("seek",124,"absolute+exact");
      await p.key("SPACE");
      await p.until(() => p.published("mediary.snapshot").at(-1)?.selection.finished);
      expect(p.writes.filter(w => w.event === "ended").map(w => w.track?.episodeNumber)).toEqual([2]);
      expect(p.requests.some(r => r.includes("ep_tv_42_1_3"))).toBe(false);
      expect(p.child.exitCode).toBeNull();
      await p.key("SPACE");
      await p.until(() => p.ui.filter(ev => ev.type === "started" && ev.episodeNumber === 2).length === 2);
      expect(await p.prop("time-pos")).toBeLessThan(3);
      expect(await p.prop("pause")).toBe(false);
      expect(p.ui.filter(ev => ev.type === "ended")).toHaveLength(1);
    } finally { await p.close(); }
  }, 16000);

  it.runIf(process.env.MEDIARY_MPV_WINDOW_TEST === "1")("enforces the native window floor, captures slider drags and releases the subtitle lane", async () => {
    const p = await player(cinemaDir, true, true);
    try {
      // Read back the effective settings from bundled mpv, including the byte
      // ceiling that used to cap a 96 Mbps REMUX at about 13 seconds.
      expect(await p.prop("options/cache-secs")).toBe(60);
      expect(await p.prop("options/demuxer-readahead-secs")).toBe(60);
      expect(await p.prop("options/demuxer-max-bytes")).toBe(512 * 1024 * 1024);
      expect(await p.prop("options/demuxer-max-back-bytes")).toBe(100 * 1024 * 1024);
      await p.send("set_property","geometry","680x384");
      await new Promise(r => setTimeout(r, 350));
      const { w, h } = await p.prop("osd-dimensions") as { w: number; h: number };
      expect(w).toBeGreaterThanOrEqual(960);
      expect(h).toBeGreaterThanOrEqual(540);
      expect(await p.prop("sub-pos")).toBeLessThan(90);
      const scale = Math.min(w / 1188, h / 622);
      const y = Math.round(h - 90 * scale);
      const move = async (ratio: number) => {
        await p.send("mouse", Math.round(w * ratio), y);
        await new Promise(r => setTimeout(r, 80));
      };
      const seeks = () => p.writes.filter(write => write.event === "seek");
      const before = seeks().length;
      await move(.33);
      await p.until(async () => await p.prop("window-dragging") === false);
      await p.send("keydown","MBTN_LEFT");
      await move(.51);
      await move(.72);
      expect(seeks()).toHaveLength(before);
      expect(await p.prop("time-pos")).toBeCloseTo(38,0);
      await p.send("keyup","MBTN_LEFT");
      await p.until(() => seeks().length === before + 1);
      expect(seeks().at(-1)!.positionSeconds).toBeGreaterThan(90);
      expect(seeks().at(-1)!.positionSeconds).toBeLessThan(101);
      await p.send("mouse",Math.round(w/2),Math.round(h/2));
      await p.until(async () => await p.prop("window-dragging") === true);
      await p.key("SPACE");
      await p.until(async () => await p.prop("pause") === false && await p.prop("seeking") === false);
      // A native focus or cursor event can re-arm the 3.2 s OSC fade timer once.
      await vi.waitFor(async () => expect(await p.prop("sub-pos")).toBe(100), { timeout: 7500, interval: 25 });
      expect(await p.prop("osc")).toBe(false);
      await p.key("SPACE");
      await p.until(async () => Number(await p.prop("sub-pos")) < 90);
      expect(seeks()).toHaveLength(before + 1);
      const display = { w: await p.prop("display-width"), h: await p.prop("display-height") };
      await p.key("f");
      await p.until(async () => {
        const d = await p.prop("osd-dimensions") as { w: number; h: number };
        return await p.prop("fullscreen") === true && d.w === display.w && d.h === display.h;
      });
      await p.key("ESC");
      await p.until(async () => {
        const d = await p.prop("osd-dimensions") as { w: number; h: number };
        return await p.prop("fullscreen") === false && d.w === w && d.h === h;
      });
    } finally { await p.close(); }
  }, 20000);

  it("handles 4096 episodes, wheel and touchpad input, scrollbar capture and keyboard focus in the actual OSC", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mediary-lua-test-"));
    try {
      const luaScript = path.join(cinemaDir, "mediary-osc.lua");
      const harness = path.join(tmpDir, "harness.lua");
      const resultsFile = path.join(tmpDir, "results.txt");
      const harnessCode = `
local script_msgs = {}
local props = {
  platform = "darwin",
  ["osd-dimensions"] = { w = 1248, h = 702 },
  duration = 1200,
  ["time-pos"] = 38,
  speed = 1,
  volume = 100,
  mute = false,
  fullscreen = false,
  seeking = false,
  pause = true,
  sid = "no",
  aid = 1,
  ["sub-delay"] = 0,
  focused = true,
  osc = false,
}
local observers = {}
local prop_observers = {}
local key_bindings = {}
local intents = {}
local timers = {}
local overlays = {}
local mx, my = 0, 0
local fallback_called = false
local now = 10

local mp = {
  get_script_name = function() return "mediary_osc" end,
  create_osd_overlay = function()
    local ov = { res_x = 0, res_y = 0, data = "", z = 0 }
    function ov:update() self.updated = (self.updated or 0) + 1 end
    function ov:remove() self.removed = true end
    overlays[#overlays + 1] = ov
    return ov
  end,
  get_property = function(k) return props[k] end,
  get_property_number = function(k, def) return type(props[k]) == "number" and props[k] or def end,
  get_property_bool = function(k, def)
    if type(props[k]) == "boolean" then return props[k] end
    return def
  end,
  set_property = function(k, v)
    if k == "sid" then
      local nv = v == "no" and false or (tonumber(v) or v)
      props[k] = nv
      for _, fn in ipairs(prop_observers[k] or {}) do fn(k, nv) end
      return
    end
    props[k] = v
  end,
  set_property_number = function(k, v) props[k] = v end,
  set_property_bool = function(k, v)
    props[k] = v
    if k == "osc" and v == true then fallback_called = true end
  end,
  observe_property = function(name, typ, fn)
    if type(name) == "function" then return end
    prop_observers[name] = prop_observers[name] or {}
    prop_observers[name][#prop_observers[name] + 1] = fn
  end,
  unobserve_property = function() end,
  register_event = function() end,
  add_hook = function(name, priority, fn) observers[name] = fn end,
  register_script_message = function(name, fn) script_msgs[name] = fn end,
  commandv = function(cmd, name, json)
    if cmd == "script-message" and name == "mediary.osc.intent" then
      intents[#intents + 1] = json
    end
  end,
  add_forced_key_binding = function(key, name, fn, opts)
    key_bindings[key] = fn
  end,
  remove_key_binding = function() end,
  add_timeout = function(sec, fn)
    local t = { fn = fn, killed = false }
    function t:kill() self.killed = true end
    timers[#timers + 1] = t
    return t
  end,
  add_periodic_timer = function()
    local t = {}
    function t:kill() end
    return t
  end,
  get_time = function() now = now + 0.1; return now end,
  get_mouse_pos = function() return mx, my end,
  msg = { warn = function(m) fallback_called = true end },
}
local function flush_timers()
  local list = timers
  timers = {}
  for _, t in ipairs(list) do
    if not t.killed then t.fn() end
  end
end

local utils = require("mp.utils")
local assdraw = require("mp.assdraw")
local real_command = require("mp").command
package.loaded["mp"] = mp
package.loaded["mp.utils"] = utils
package.loaded["mp.assdraw"] = assdraw

_G.exit = function() fallback_called = true end
dofile(${JSON.stringify(luaScript)})

local sid = string.rep("a", 32)
local episodes = {}
for i = 1, 4096 do
  episodes[i] = { choiceId = "e" .. i, season = math.ceil(i / 512), episode = ((i - 1) % 512) + 1, title = "Ep " .. i, minutes = 24, at = 0, hasStill = false }
end
local snap = {
  v = 1, sessionId = sid, generation = 1, trackRev = 1,
  selection = { title = "Big Show", movie = false, episode = "e1", edition = "v1", next = "e2", finished = false },
  episodes = episodes,
  editions = {
    { choiceId = "v1", brand = "115 网盘", label = "115 网盘", quality = "4K", size = "2.0 GB" },
    { choiceId = "v2", brand = "夸克网盘", label = "夸克网盘", quality = "4K", size = "2.1 GB" },
  },
  tracks = {},
}
script_msgs["mediary.snapshot"](utils.format_json(snap))
local deferred, continued = 0, 0
local hook = {
    defer = function() deferred = deferred + 1 end,
    cont = function() continued = continued + 1 end,
}
observers.on_preloaded(hook)
script_msgs["mediary.preselected"]("2","3")
observers.on_preloaded(hook)
flush_timers()
assert(deferred == 1 and continued == 1)
assert(props["file-local-options/aid"] == "2" and props["file-local-options/sid"] == "3")
for _, fn in ipairs(prop_observers["osd-dimensions"] or {}) do fn("osd-dimensions", { w = 1248, h = 702 }) end
for _, fn in ipairs(prop_observers["duration"] or {}) do fn("duration", 1200) end
for _, fn in ipairs(prop_observers["pause"] or {}) do fn("pause", true) end
flush_timers()

-- Finding 3: open cut confirmation dialog, then click Next button at (211, H - 46)
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local first_intent = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({
  v = 1, sessionId = sid, generation = 1, trackRev = 1,
  requestId = first_intent.requestId, state = "needs_choice", code = "duration", position = 38, duration = 1400,
}))
flush_timers()
local scale = math.min(1248 / 1188, 702 / 622)
local H = math.floor(702 / scale + 0.5)
mx, my = 211 * scale, (H - 46) * scale
key_bindings["MOUSE_MOVE"]()
key_bindings["MBTN_LEFT"]({ event = "press" })
flush_timers()
local next_intent = utils.parse_json(intents[#intents])

-- Finding 14: while next_intent is loading, fire a second switch and reject it as busy.
-- Then send restored for next_intent and verify notice appears.
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local busy_intent = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({
  v = 1, sessionId = sid, generation = 1, trackRev = 1,
  requestId = busy_intent.requestId, state = "failed", code = "busy",
}))
flush_timers()
local snap2 = {
  v = 1, sessionId = sid, generation = 1, trackRev = 2,
  selection = snap.selection, episodes = episodes, editions = snap.editions, tracks = {},
}
script_msgs["mediary.snapshot"](utils.format_json(snap2))
script_msgs["mediary.result"](utils.format_json({
  v = 1, sessionId = sid, generation = 1, trackRev = 2,
  requestId = next_intent.requestId, state = "failed", code = "restored",
}))
flush_timers()
local saw_restored = overlays[1].data:find("已恢复原版", 1, true) ~= nil

-- Finding 9: open 4096-episode menu and verify redraw completes cleanly and stays bounded
key_bindings["e"]()
flush_timers()
local before_count = #overlays[1].data
local function shows(label)
    return overlays[1].data:find(label,1,true) ~= nil
end
local function scroll(key,n,delta)
    for i=1,n do key_bindings[key]({event="press",scale=delta or 1}) end
    flush_timers()
end
local function point(x,y)
    mx,my=x*scale,y*scale
    key_bindings["MOUSE_MOVE"]()
    flush_timers()
end
local function click(event)
    key_bindings["MBTN_LEFT"]({event=event})
    flush_timers()
end
local function focus() return shows("&HE0F4C9&") end
local checks = {}
checks.initialKeyboardRing = focus()
scroll("WHEEL_DOWN",1)
checks.wheelMovesViewport = shows("08    Ep 8") and not shows("01    Ep 1") and not focus()
scroll("WHEEL_DOWN",4,.25)
checks.touchpad = shows("09    Ep 9") and not shows("02    Ep 2") and not focus()
key_bindings["DOWN"]()
flush_timers()
checks.keyboard = focus()
local top = H-83-14-7*58
point(1153,top+8)
checks.pointerHidesRing = not focus()
scroll("WHEEL_UP",20)
point(1148,top+8)
click("down")
point(450,top+386)
checks.dragOutside = shows("512    Ep 512") and not focus()
click("up")
point(1153,top+40)
checks.released = shows("512    Ep 512")
click("press")
checks.railPages = shows("505    Ep 505") and not shows("512    Ep 512") and not focus()
scroll("WHEEL_DOWN",60)
checks.bottom = shows("512    Ep 512") and not shows("01    Ep 1") and not focus()
key_bindings["ESC"]()
flush_timers()
local tracks = {}
for i=1,12 do
    tracks[i]={choiceId="s"..i,title="Track "..i,lang="zh",codec="ASS",source="shared",versionLabel="AMZN WEB-DL"}
end
snap2.trackRev=3
snap2.tracks=tracks
script_msgs["mediary.snapshot"](utils.format_json(snap2))
mp.set_property("sid","1")
flush_timers()
point(910,H-46)
click("press")
checks.versions = shows("影院共享 · ASS · AMZN WEB-DL")
scroll("WHEEL_DOWN",1)
checks.subWheel = shows("Track 7") and not shows("}Track 1") and not focus()
scroll("WHEEL_DOWN",32)
checks.subBottom = shows("关闭字幕") and shows("Track 12") and not focus() and props["sub-delay"]==0 and props.sid==1
scroll("WHEEL_UP",1)
checks.subReverse = not shows("关闭字幕") and shows("Track 12") and not focus()
local out = io.open(${JSON.stringify(resultsFile)}, "w")
out:write(utils.format_json({
  fallback = fallback_called,
  nextKind = next_intent.kind,
  nextChoice = next_intent.choiceId,
  sawRestored = saw_restored,
  hudBytes = before_count,
  checks = checks,
  osc = props.osc,
}))
out:close()
real_command("quit")
`;
      writeFileSync(harness, harnessCode, "utf8");
      execFileSync(bundled, ["--no-config", "--load-scripts=no", "--vo=null", "--ao=null", "--mute=yes", "--idle=yes", `--script=${harness}`], {
        timeout: 8000,
      });
      const out = JSON.parse(readFileSync(resultsFile, "utf8")) as {
        fallback: boolean; nextKind: string; nextChoice: string; sawRestored: boolean; hudBytes: number; osc: boolean; checks: Record<string, boolean>;
      };
      expect(out.fallback).toBe(false);
      expect(out.osc).toBe(false);
      expect(out.nextKind).toBe("episode");
      expect(out.nextChoice).toBe("e2");
      expect(out.sawRestored).toBe(true);
      expect(out.hudBytes).toBeGreaterThan(0);
      expect(out.checks).toEqual({
        initialKeyboardRing: true, wheelMovesViewport: true, touchpad: true, keyboard: true, pointerHidesRing: true,
        dragOutside: true, released: true, railPages: true, bottom: true, versions: true, subWheel: true,
        subBottom: true, subReverse: true,
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);
});

it.each(["zh", "off", "preferred"] as const)("preselects remembered audio and %s subtitles before the first seek", async subtitles => {
  const child = new FakeMpvChild();
  const manager = new MpvPlayerManager();
  const commands: string[][] = [];
  const auto = subtitles === "preferred";
  const requests: string[] = [];
  let cut = false;
  const loopback = createHttpServer((req, res) => {
    requests.push(req.headers["x-mediary-prepare"] === "1" ? "prepare" : "unexpected");
    if (subtitles === "zh") res.once("close", () => { cut = true; });
    else res.writeHead(302, { Location: "/redirect-target" }).end();
  });
  await new Promise<void>(resolve => loopback.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (loopback.address() as net.AddressInfo).port;
  let loaded = false;
  const server = net.createServer(socket => {
    const send = (event: object) => socket.write(JSON.stringify(event) + "\n");
    createInterface({ input: socket }).on("line", line => {
      const msg = JSON.parse(line);
      const [op, arg] = msg.command;
      commands.push(msg.command);
      if (arg === "mediary.hello") send({ event: "client-message", args: ["mediary.osc.ready",
        JSON.stringify({ v: 1, script: "test", capabilities: ["ass-events", "input", "switch"] })] });
      const tracks = [
        { type: "audio", id: 1, lang: "zh", default: !auto },
        { type: "audio", id: 2, lang: "en", selected: loaded },
        { type: "sub", id: 3, lang: auto ? "fr" : "zh", selected: loaded && subtitles === "zh" },
        ...(auto ? [{ type: "sub", id: 4, lang: "en", selected: loaded }] : []),
      ];
      child.reply(socket, msg, arg === "track-list" ? tracks : undefined);
      if (op === "loadfile") send({ event: "client-message", args: ["mediary.osc.preload"] });
      if (arg === "mediary.preselected") {
        loaded = true;
        send({ event: "file-loaded" });
      }
    });
  });
  try {
    const result = await manager.launch({ url: origin + "/api/playback/local/movie?ticket=pt_test", title: "Movie", startSeconds: 90 }, {
      binaryPath: bundled, cinemaDir, resourcesPath: playerResources, localServer: auto ? "http://127.0.0.1:1" : origin,
      playbackPreferences: { speed: 1, subtitles, subtitleSize: "md" },
      audioPreferences: { get: () => ({ lang: auto ? "de" : "en", title: "", dub: false, commentary: false, updatedAt: 1 }), set: vi.fn() },
      spawnImpl: ((_bin: string, args: string[]) => {
        server.listen(args.find(a => a.startsWith("--input-ipc-server="))!.split("=")[1]!);
        return child;
      }) as unknown as typeof spawn,
    });
    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(commands.filter(c => c[1] === "track-list")).toHaveLength(2));
    expect(commands).toContainEqual(["script-message", "mediary.preselected", auto ? "" : "2", subtitles === "zh" ? "3" : ""]);
    expect(requests).toEqual(auto ? [] : ["prepare"]);
    await manager.stop({ cutoff: true });
    if (subtitles === "zh") await vi.waitFor(() => expect(cut).toBe(true));
    expect(commands.filter(c => c[0] === "seek" || (c[0] === "set_property" && ["aid", "sid"].includes(c[1]!)))).toEqual([]);
  } finally {
    await manager.stop({ cutoff: true });
    server.close();
    loopback.close();
    loopback.closeAllConnections();
  }
});

describe("Stage 3 desktop regression checks", () => {
  class MiniFakeChild extends EventEmitter {
    pid = 99999;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    stderr = new PassThrough();
    killed = false;
    kill(sig?: NodeJS.Signals) {
      this.killed = true;
      this.signalCode = sig ?? "SIGTERM";
      this.exitCode = 0;
      this.emit("exit", 0);
      return true;
    }
  }

  it("preserves episode A's close checkpoint across a fast A -> B -> A switch", async () => {
    const localPaths: string[] = [];
    const localServers: net.Server[] = [];
    const manager = new MpvPlayerManager();
    const sentProgress: Array<{ ep: number; event: string; pos: number }> = [];
    const resolveCalls: Array<{ ep: number; at: number }> = [];
    let releaseFirstWrite!: () => void;
    let firstWriteBlocked = true;
    const firstWriteGate = new Promise<void>(r => { releaseFirstWrite = r; });

    let nextEntry = 10;
    let currentPos = 120;
    const base = "http://127.0.0.1:3333/";
    const ep = (n: number) => ({
      itemId: "ep_tv_55_1_" + n, seasonNumber: 1, episodeNumber: n, title: "E" + n, runtimeMinutes: 24,
      still: null, startSeconds: 0, editions: [{ mediaSourceId: "ms_" + n, storageId: "A", brandLabel: "115", quality: "4K", sizeBytes: 100 }],
    });
    const launch = {
      url: base + "api/playback/local/ep_tv_55_1_1?ticket=pt_a.b&MediaSourceId=ms_1",
      title: "Show S1E1", embyItemId: "ep_tv_55_1_1", tmdbId: 55, mediaType: "tv" as const, seasonNumber: 1, episodeNumber: 1, startSeconds: 30,
    };
    const catalog = cinemaCatalog({ title: "Show", autoplayNext: false, episodes: [ep(1), ep(2)] }, launch, base)!;
    const saved = new Map<number, number>([[1, 30], [2, 0]]);
    const child = new MiniFakeChild();
    let activeConn: net.Socket | null = null;
    const snapshots: Array<{ sessionId: string; generation: number; trackRev: number; selection: { episode: string } }> = [];
    const results: Array<{ requestId: number; state: string; code?: string }> = [];
    const sock2 = buildMpvIpcPath(process.platform, "aba2-" + process.pid, { createDir: true });
    localPaths.push(sock2);
    try {
      const server2 = net.createServer(conn => {
      activeConn = conn;
      let buf = "";
      conn.on("data", d => {
        buf += d.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
          buf = buf.slice(nl + 1);
          if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.snapshot") {
            snapshots.push(JSON.parse(String(msg.command[3])));
          }
          if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.result") {
            results.push(JSON.parse(String(msg.command[3])));
          }
          if (msg.command[0] === "script-message" && msg.command[1] === "mediary.hello") {
            conn.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.ready",
              JSON.stringify({ v: 1, script: "osc_test", capabilities: ["ass-events", "input", "switch"] })] }) + "\n");
            conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
          } else if (msg.command[0] === "loadfile") {
            const opts = (msg.command[4] ?? msg.command[3]) as { start?: string } | undefined;
            if (opts?.start !== undefined) currentPos = Number(opts.start);
            const id = nextEntry++;
            conn.write(JSON.stringify({ request_id: msg.request_id, data: { playlist_entry_id: id }, error: "success" }) + "\n");
            setTimeout(() => {
              if (!conn.destroyed) {
                conn.write(JSON.stringify({ event: "start-file", playlist_entry_id: id }) + "\n");
                conn.write(JSON.stringify({ event: "file-loaded" }) + "\n");
                conn.write(JSON.stringify({ event: "playback-restart" }) + "\n");
              }
            }, 5);
          } else if (msg.command[0] === "get_property" && msg.command[1] === "time-pos") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: currentPos, error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "duration") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: 1400, error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "track-list") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: [], error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "pause") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: false, error: "success" }) + "\n");
          } else {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    localServers.push(server2);
    server2.listen(sock2);
    const spawnImpl = ((_bin: string, args: readonly string[]) => {
      const targetSock = args.find(a => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
      localPaths.push(targetSock);
      const proxy = net.createServer(c => {
        const up = net.connect(sock2);
        c.pipe(up).pipe(c);
      });
      localServers.push(proxy);
      proxy.listen(targetSock);
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    const started: string[] = [];
    const launched = await manager.launch(launch, {
      binaryPath: bundled,
      resourcesPath: playerResources,
      cinemaDir,
      catalog,
      spawnImpl,
      onEvent: (ev) => {
        if (ev.type === "started" && ev.embyItemId) started.push(ev.embyItemId);
      },
      onProgress: async (ev) => {
        const epNum = ev.track?.episodeNumber ?? 0;
        if (firstWriteBlocked && epNum === 1 && ev.event === "timeupdate") {
          firstWriteBlocked = false;
          await firstWriteGate;
        }
        sentProgress.push({ ep: epNum, event: ev.event, pos: ev.positionSeconds });
        if (ev.event === "close" || ev.event === "timeupdate") saved.set(epNum, ev.positionSeconds);
      },
      resolveCinemaTrack: async (target) => {
        const epNum = target.episode.episodeNumber;
        const at = saved.get(epNum) ?? 0;
        resolveCalls.push({ ep: epNum, at });
        return {
          track: {
            url: `${base}api/playback/local/${target.episode.itemId}?ticket=pt_a.b&MediaSourceId=${target.edition.mediaSourceId}&strictSource=1`,
            title: `Show S1E${epNum}`,
            embyItemId: target.episode.itemId,
            tmdbId: 55,
            mediaType: "tv",
            seasonNumber: 1,
            episodeNumber: epNum,
            startSeconds: at,
          },
        };
      },
    });
    expect(launched.ok).toBe(true);
    await vi.waitFor(() => expect(started).toContain("ep_tv_55_1_1"));
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1));
    currentPos = 120;
    activeConn!.write(JSON.stringify({ event: "property-change", name: "duration", data: 1400 }) + "\n");
    activeConn!.write(JSON.stringify({ event: "property-change", name: "time-pos", data: 120 }) + "\n");
    await vi.waitFor(() => expect(firstWriteBlocked).toBe(false));

    const s1 = snapshots.at(-1)!;
    activeConn!.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.intent", JSON.stringify({
      v: 1, sessionId: s1.sessionId, generation: s1.generation, trackRev: s1.trackRev, requestId: 1, kind: "episode", choiceId: "e2",
    })] }) + "\n");
    await vi.waitFor(() => expect(snapshots.at(-1)?.trackRev).toBe(2));

    const s2 = snapshots.at(-1)!;
    activeConn!.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.intent", JSON.stringify({
      v: 1, sessionId: s2.sessionId, generation: s2.generation, trackRev: s2.trackRev, requestId: 2, kind: "episode", choiceId: "e1",
    })] }) + "\n");
    await new Promise(r => setTimeout(r, 30));
    expect(resolveCalls.some(c => c.ep === 1)).toBe(false);

    releaseFirstWrite();
    await vi.waitFor(() => expect(results.some(r => r.requestId === 2 && r.state === "applied")).toBe(true));
    expect(sentProgress.some(p => p.ep === 1 && p.event === "close" && p.pos === 120)).toBe(true);
    expect(resolveCalls.find(c => c.ep === 1)?.at).toBe(120);
    await manager.stop({ cutoff: true });
    } finally {
      for (const s of localServers) s.close();
      for (const p of localPaths) { try { rmSync(p, { force: true }); } catch {} }
    }
  }, 15000);

  it("restores a manually selected subtitle across a hot edition switch when preference is off", async () => {
    const localPaths: string[] = [];
    const localServers: net.Server[] = [];
    const manager = new MpvPlayerManager();
    const subCommands: unknown[][] = [];
    const loadCommands: unknown[][] = [];
    let activeConn: net.Socket | null = null;
    const snapshots: Array<{ sessionId: string; generation: number; trackRev: number }> = [];
    const results: Array<{ requestId: number; state: string }> = [];
    const sock = buildMpvIpcPath(process.platform, "suboff-" + process.pid, { createDir: true });
    localPaths.push(sock);
    let nextEntry = 1;
    let currentSid: number | false = false;
    const tracks = [
      { type: "sub", id: 2, lang: "chi", title: "简中", codec: "ass", selected: false, external: false, forced: false, "hearing-impaired": false },
    ];
    const child = new MiniFakeChild();
    try {
    const server = net.createServer(conn => {
      activeConn = conn;
      let buf = "";
      conn.on("data", d => {
        buf += d.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
          buf = buf.slice(nl + 1);
          if (msg.command[0] === "set_property" && msg.command[1] === "sid") {
            subCommands.push(msg.command);
            currentSid = msg.command[2] === "no" ? false : Number(msg.command[2]);
          }
          if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.snapshot") {
            snapshots.push(JSON.parse(String(msg.command[3])));
          }
          if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.result") {
            results.push(JSON.parse(String(msg.command[3])));
          }
          if (msg.command[0] === "script-message" && msg.command[1] === "mediary.hello") {
            conn.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.ready",
              JSON.stringify({ v: 1, script: "osc_test", capabilities: ["ass-events", "input", "switch"] })] }) + "\n");
            conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
          } else if (msg.command[0] === "loadfile") {
            loadCommands.push(msg.command);
            const opts = (msg.command[4] ?? msg.command[3]) as { sid?: string } | undefined;
            currentSid = opts?.sid === "no" ? false : false;
            const id = nextEntry++;
            conn.write(JSON.stringify({ request_id: msg.request_id, data: { playlist_entry_id: id }, error: "success" }) + "\n");
            setTimeout(() => {
              if (!conn.destroyed) {
                conn.write(JSON.stringify({ event: "start-file", playlist_entry_id: id }) + "\n");
                conn.write(JSON.stringify({ event: "file-loaded" }) + "\n");
                conn.write(JSON.stringify({ event: "playback-restart" }) + "\n");
              }
            }, 5);
          } else if (msg.command[0] === "get_property" && msg.command[1] === "options/sid") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: currentSid === false ? false : "auto", error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "track-list") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: tracks, error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "time-pos") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: 10, error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "duration") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: 1400, error: "success" }) + "\n");
          } else if (msg.command[0] === "get_property" && msg.command[1] === "pause") {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: true, error: "success" }) + "\n");
          } else {
            conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    localServers.push(server);
    server.listen(sock);
    const spawnImpl = ((_bin: string, args: readonly string[]) => {
      const targetSock = args.find(a => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
      localPaths.push(targetSock);
      const proxy = net.createServer(c => {
        const up = net.connect(sock);
        c.pipe(up).pipe(c);
      });
      localServers.push(proxy);
      proxy.listen(targetSock);
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    const base = "http://127.0.0.1:3333/";
    const launch = {
      url: base + "api/playback/local/mov_1?ticket=pt_a.b&MediaSourceId=ms_0",
      title: "Movie", embyItemId: "mov_1", tmdbId: 1, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1, startSeconds: 10,
    };
    const catalog = cinemaCatalog({
      title: "Movie", autoplayNext: false,
      episodes: [{
        itemId: "mov_1", seasonNumber: 1, episodeNumber: 1, title: "Movie", runtimeMinutes: 90, still: null, startSeconds: 0,
        editions: [
          { mediaSourceId: "ms_0", storageId: "A", brandLabel: "115", quality: "4K", sizeBytes: 100 },
          { mediaSourceId: "ms_1", storageId: "B", brandLabel: "夸克", quality: "4K", sizeBytes: 100 },
        ],
      }],
    }, launch, base)!;

    const started: string[] = [];
    await manager.launch(launch, {
      binaryPath: bundled,
      resourcesPath: playerResources,
      cinemaDir,
      catalog,
      playbackPreferences: { speed: 1, subtitles: "off", subtitleSize: "md" },
      spawnImpl,
      onEvent: (ev) => {
        if (ev.type === "started" && ev.embyItemId) started.push(ev.embyItemId);
      },
      resolveCinemaTrack: async (target) => ({
        track: {
          url: `${base}api/playback/local/mov_1?ticket=pt_a.b&MediaSourceId=${target.edition.mediaSourceId}&strictSource=1`,
          title: "Movie", embyItemId: "mov_1", tmdbId: 1, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
          knownDurationSeconds: 1400,
        },
      }),
    });
    await vi.waitFor(() => expect(started).toContain("mov_1"));
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1));
    activeConn!.write(JSON.stringify({ event: "property-change", name: "duration", data: 1400 }) + "\n");
    activeConn!.write(JSON.stringify({ event: "property-change", name: "time-pos", data: 10 }) + "\n");
    // User manually picks embedded subtitle id=2 while preference is "off".
    activeConn!.write(JSON.stringify({ event: "property-change", name: "track-list", data: [{ ...tracks[0], selected: true }] }) + "\n");
    await new Promise(r => setTimeout(r, 20));
    const s1 = snapshots.at(-1)!;
    activeConn!.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.intent", JSON.stringify({
      v: 1, sessionId: s1.sessionId, generation: s1.generation, trackRev: s1.trackRev, requestId: 1, kind: "edition", choiceId: "v2",
    })] }) + "\n");
    await vi.waitFor(() => expect(results.some(r => r.requestId === 1 && r.state === "applied")).toBe(true));
    await vi.waitFor(() => expect(subCommands).toContainEqual(["set_property", "sid", 2]));
    const secondLoad = loadCommands.at(-1) as unknown[];
    expect((secondLoad[4] as { sid: string }).sid).toBe("no");
    await manager.stop({ cutoff: true });
    } finally {
      for (const s of localServers) s.close();
      for (const p of localPaths) { try { rmSync(p, { force: true }); } catch {} }
    }
  }, 15000);

  it("uses consistent bundled mpv path rules across platforms", () => {
    const winRes = resolveMpvBinary({
      platform: "win32",
      env: {},
      resourcesPath: "C:\\app\\resources",
      isExecutable: (p) => p.endsWith("bin\\mpv.exe") || p.endsWith("bin/mpv.exe"),
    });
    expect(winRes).toBe(path.join("C:\\app\\resources", "bin", "mpv.exe"));

    const mac24 = resolveMpvBinary({
      platform: "darwin",
      darwinMajor: 24,
      env: {},
      resourcesPath: "/App/Contents/Resources",
      isExecutable: (p) => p === path.join("/App/Contents/Resources", "bin", "mpv.app", "Contents", "MacOS", "mpv"),
    });
    expect(mac24).toBe(path.join("/App/Contents/Resources", "bin", "mpv.app", "Contents", "MacOS", "mpv"));

    const mac23 = resolveMpvBinary({
      platform: "darwin",
      darwinMajor: 23,
      env: {},
      resourcesPath: "/App/Contents/Resources",
      isExecutable: (p) => p === path.join("/App/Contents/Resources", "bin", "mpv.app", "Contents", "MacOS", "mpv"),
    });
    expect(mac23).toBeNull();
  });

  it.runIf(supportedPlatform)("renders real cache-speed / demuxer-cache-state rate and paused-for-cache status in mediary-osc.lua", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mediary-lua-rate-"));
    try {
      const luaScript = path.join(cinemaDir, "mediary-osc.lua");
      const harness = path.join(tmpDir, "harness.lua");
      const resultsFile = path.join(tmpDir, "results.txt");
      const harnessCode = `
local script_msgs = {}
local props = {
  platform = "windows",
  ["osd-dimensions"] = { w = 1280, h = 720 },
  duration = 3600,
  ["time-pos"] = 120,
  speed = 1,
  volume = 100,
  mute = false,
  fullscreen = false,
  seeking = false,
  pause = false,
  sid = 1,
  aid = 1,
  ["sub-delay"] = 0,
  focused = true,
  osc = false,
  ["cache-speed"] = 11283000,
  ["demuxer-cache-state/raw-input-rate"] = nil,
  ["demuxer-cache-state"] = { ["raw-input-rate"] = 11283000 },
  ["demuxer-cache-idle"] = false,
  ["demuxer-cache-duration"] = 7,
  ["paused-for-cache"] = false,
}
local prop_observers, timers, overlays, key_bindings, events = {}, {}, {}, {}, {}
local now = 10
local mp = {
  get_script_name = function() return "mediary_osc" end,
  create_osd_overlay = function()
    local ov = { res_x = 0, res_y = 0, data = "", z = 0 }
    function ov:update() end
    function ov:remove() self.removed = true end
    overlays[#overlays + 1] = ov
    return ov
  end,
  get_property = function(k) return props[k] end,
  get_property_number = function(k, def) return type(props[k]) == "number" and props[k] or def end,
  get_property_bool = function(k, def)
    if type(props[k]) == "boolean" then return props[k] end
    return def
  end,
  get_property_native = function(k, def) return props[k] ~= nil and props[k] or def end,
  set_property = function(k, v)
    if k == "sid" then
      local nv = v == "no" and false or (tonumber(v) or v)
      props[k] = nv
      for _, fn in ipairs(prop_observers[k] or {}) do fn(k, nv) end
      return
    end
    props[k] = v
  end,
  set_property_number = function(k, v) props[k] = v end,
  set_property_bool = function(k, v) props[k] = v end,
  observe_property = function(name, typ, fn)
    if type(name) == "function" then return end
    prop_observers[name] = prop_observers[name] or {}
    prop_observers[name][#prop_observers[name] + 1] = fn
  end,
  unobserve_property = function() end,
  register_event = function(name, fn) events[name] = fn end,
  add_hook = function() end,
  register_script_message = function(name, fn) script_msgs[name] = fn end,
  commandv = function() end,
  add_forced_key_binding = function(key, name, fn) key_bindings[key] = fn end,
  remove_key_binding = function() end,
  add_timeout = function(sec, fn)
    local t = { fn = fn, killed = false, sec = sec }
    function t:kill() self.killed = true end
    timers[#timers + 1] = t
    return t
  end,
  add_periodic_timer = function(sec, fn)
    local t = { fn = fn, killed = false, sec = sec }
    function t:kill() self.killed = true end
    timers[#timers + 1] = t
    return t
  end,
  get_time = function() now = now + 0.1; return now end,
  get_mouse_pos = function() return 0, 0 end,
  msg = { warn = function() end },
}
local function flush()
  local list = timers
  timers = {}
  for _, t in ipairs(list) do
    if not t.killed and (not t.sec or t.sec < 1) then
      t.fn()
    elseif not t.killed then
      timers[#timers + 1] = t
    end
  end
end
local function fire(k, v)
  props[k] = v
  for _, fn in ipairs(prop_observers[k] or {}) do fn(k, v) end
end
local utils = require("mp.utils")
local assdraw = require("mp.assdraw")
local real_command = require("mp").command
package.loaded["mp"] = mp
package.loaded["mp.utils"] = utils
package.loaded["mp.assdraw"] = assdraw
dofile(${JSON.stringify(luaScript)})

local snap = {
  v = 1, sessionId = string.rep("b", 32), generation = 1, trackRev = 1,
  selection = { title = "Guangya 4K", movie = true, episode = "e1", edition = "v1", finished = false },
  episodes = { { choiceId = "e1", season = 1, episode = 1, title = "Guangya 4K", minutes = 60, at = 0, hasStill = false } },
  editions = { { choiceId = "v1", brand = "光鸭云盘", label = "光鸭云盘", quality = "4K", size = "37.4 GB" } },
  tracks = { { choiceId = "s1", title = "中字", lang = "zh", codec = "SRT", channels = "", external = false, source = "embedded" } },
}
script_msgs["mediary.snapshot"](utils.format_json(snap))
fire("osd-dimensions", { w = 1280, h = 720 })
fire("duration", 3600)
flush()
local hud_mb = overlays[1].data

-- Fallback to demuxer-cache-state["raw-input-rate"] when cache-speed is nil, KB/s formatting
props["cache-speed"] = nil
props["demuxer-cache-state"] = { ["raw-input-rate"] = 389519 }
props["demuxer-cache-duration"] = 2
-- Simulate paused-for-cache waking HUD while pause=true (must not hide rate as "—")
props.pause = true
fire("paused-for-cache", true)
flush()
local hud_buf = overlays[1].data
local hide_while_buffering = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then hide_while_buffering = true end
end

-- Recover from buffering via periodic telemetry BEFORE observer fires -> must still arm auto-hide timer
props.pause = false
props["paused-for-cache"] = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 1 then t.fn() end
end
flush()
local hud_recovered = overlays[1].data
local hide_after_recover = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then hide_after_recover = true end
end
-- Subsequent observer event must be idempotent
fire("paused-for-cache", false)

-- Let the HUD auto-hide completely, then emit paused-for-cache=true while hidden -> must wake & pin!
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then
    t.killed = true
    t.fn()
  end
end
for _ = 1, 10 do
  now = now + 0.05
  flush()
end
local removed_when_hidden = overlays[1].removed == true
overlays[1].removed = false
fire("paused-for-cache", true)
flush()
local woke_from_hidden = overlays[1].removed == false and overlays[1].data:find("缓冲中", 1, true) ~= nil
local hide_while_woken_buf = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then hide_while_woken_buf = true end
end
-- Clear buffering while manually paused -> must remain pinned (no 3.2s hide timer)
fire("pause", true)
fire("paused-for-cache", false)
local hide_while_manual_paused = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then hide_while_manual_paused = true end
end
-- Clear buffering while playing -> resumes auto-hide
fire("pause", false)
fire("paused-for-cache", true)
fire("paused-for-cache", false)
local hide_after_woken_recover = false
for _, t in ipairs(timers) do
  if not t.killed and t.sec == 3.2 then hide_after_woken_recover = true end
end

local out = io.open(${JSON.stringify(resultsFile)}, "w")
out:write(utils.format_json({
  hasMbRate = hud_mb:find("11.3 MB/s", 1, true) ~= nil,
  hasBuf7 = hud_mb:find("缓冲 7 s", 1, true) ~= nil,
  hasKbRate = hud_buf:find("390 KB/s", 1, true) ~= nil,
  hasBufferingBanner = hud_buf:find("缓冲中", 1, true) ~= nil,
  hideWhileBuffering = hide_while_buffering,
  clearedAfterRecover = hud_recovered:find("缓冲中", 1, true) == nil,
  hideAfterRecover = hide_after_recover,
  removedWhenHidden = removed_when_hidden,
  wokeFromHidden = woke_from_hidden,
  hideWhileWokenBuf = hide_while_woken_buf,
  hideWhileManualPaused = hide_while_manual_paused,
  hideAfterWokenRecover = hide_after_woken_recover,
}))
out:close()
real_command("quit")
`;
      writeFileSync(harness, harnessCode, "utf8");
      execFileSync(bundled, ["--no-config", "--load-scripts=no", "--vo=null", "--ao=null", "--mute=yes", "--idle=yes", `--script=${harness}`], {
        timeout: 8000,
      });
      const out = JSON.parse(readFileSync(resultsFile, "utf8")) as Record<string, boolean>;
      expect(out).toEqual({
        hasMbRate: true,
        hasBuf7: true,
        hasKbRate: true,
        hasBufferingBanner: true,
        hideWhileBuffering: false,
        clearedAfterRecover: true,
        hideAfterRecover: true,
        removedWhenHidden: true,
        wokeFromHidden: true,
        hideWhileWokenBuf: false,
        hideWhileManualPaused: false,
        hideAfterWokenRecover: true,
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it.runIf(supportedPlatform)("preserves positive/negative sub-delay across same-episode edition switches and resets on episode/movie change in mediary-osc.lua", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mediary-lua-subdelay-"));
    try {
      const luaScript = path.join(cinemaDir, "mediary-osc.lua");
      const harness = path.join(tmpDir, "harness.lua");
      const resultsFile = path.join(tmpDir, "results.txt");
      const harnessCode = `
local script_msgs = {}
local props = {
  platform = "darwin",
  ["osd-dimensions"] = { w = 1280, h = 720 },
  duration = 3600,
  ["time-pos"] = 120,
  speed = 1.25,
  volume = 100,
  mute = false,
  fullscreen = false,
  seeking = false,
  pause = false,
  sid = 2,
  aid = 1,
  ["sub-delay"] = 0,
  focused = true,
  osc = false,
}
local prop_observers, key_bindings, events, intents = {}, {}, {}, {}
local mp = {
  get_script_name = function() return "mediary_osc" end,
  create_osd_overlay = function()
    return { res_x = 0, res_y = 0, data = "", z = 0, update = function() end, remove = function() end }
  end,
  get_property = function(k) return props[k] end,
  get_property_number = function(k, def) return type(props[k]) == "number" and props[k] or def end,
  get_property_bool = function(k, def)
    if type(props[k]) == "boolean" then return props[k] end
    return def
  end,
  get_property_native = function(k, def) return props[k] ~= nil and props[k] or def end,
  set_property = function(k, v)
    if k == "sid" then
      local nv = v == "no" and false or (tonumber(v) or v)
      props[k] = nv
      for _, fn in ipairs(prop_observers[k] or {}) do fn(k, nv) end
      return
    end
    props[k] = v
  end,
  set_property_number = function(k, v) props[k] = v end,
  set_property_bool = function(k, v) props[k] = v end,
  observe_property = function(name, typ, fn)
    if type(name) == "function" then return end
    prop_observers[name] = prop_observers[name] or {}
    prop_observers[name][#prop_observers[name] + 1] = fn
  end,
  unobserve_property = function() end,
  register_event = function(name, fn) events[name] = fn end,
  add_hook = function() end,
  register_script_message = function(name, fn) script_msgs[name] = fn end,
  commandv = function(cmd, name, json)
    if cmd == "script-message" and name == "mediary.osc.intent" then intents[#intents + 1] = json end
  end,
  add_forced_key_binding = function(key, name, fn) key_bindings[key] = fn end,
  remove_key_binding = function() end,
  add_timeout = function() return { kill = function() end } end,
  add_periodic_timer = function() return { kill = function() end } end,
  get_time = function() return 10 end,
  get_mouse_pos = function() return 0, 0 end,
  msg = { warn = function() end },
}
local function fire(k, v)
  props[k] = v
  for _, fn in ipairs(prop_observers[k] or {}) do fn(k, v) end
end
local utils = require("mp.utils")
local assdraw = require("mp.assdraw")
local real_command = require("mp").command
package.loaded["mp"] = mp
package.loaded["mp.utils"] = utils
package.loaded["mp.assdraw"] = assdraw
dofile(${JSON.stringify(luaScript)})

local sid = string.rep("c", 32)
local function snap(rev, ep, ed, title, movie)
  return utils.format_json({
    v = 1, sessionId = sid, generation = 1, trackRev = rev,
    selection = { title = title or "Show", movie = movie or false, episode = ep, edition = ed, next = "e2", finished = false },
    episodes = {
      { choiceId = "e1", season = 1, episode = 1, title = "Ep 1", minutes = 45, at = 0, hasStill = false },
      { choiceId = "e2", season = 1, episode = 2, title = "Ep 2", minutes = 45, at = 0, hasStill = false },
    },
    editions = {
      { choiceId = "v1", brand = "123 云盘", label = "123 云盘", quality = "4K", size = "10 GB" },
      { choiceId = "v2", brand = "光鸭云盘", label = "光鸭云盘", quality = "4K", size = "12 GB" },
    },
    tracks = {
      { choiceId = "s1", title = "内嵌临选", lang = "zh", codec = "ASS", channels = "", external = false, source = "embedded" },
      { choiceId = "s2", title = "简中", lang = "zh", codec = "ASS", channels = "", external = false, source = "embedded" },
      { choiceId = "s3", title = "英字", lang = "en", codec = "SRT", channels = "", external = false, source = "embedded" },
    },
  })
end
script_msgs["mediary.snapshot"](snap(1, "e1", "v1"))
fire("sid", 2)
-- 1. Press x (+0.5s), then hot-switch edition v1 -> v2 (same episode), start-file + temp sid=1 -> final sid=3 + snapshot
key_bindings["x"]()
local before_pos = props["sub-delay"]
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req1 = utils.parse_json(intents[#intents])
events["start-file"]()
local after_start_pos = props["sub-delay"]
fire("sid", false)
fire("sid", 1) -- temp auto subtitle must NOT permanently inherit +0.5
fire("sid", 3) -- attachSubtitlesViaIpc picks final subtitle
local after_sid_pos = props["sub-delay"]
script_msgs["mediary.snapshot"](snap(2, "e1", "v2"))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 2, requestId = req1.requestId, state = "applied" }))
key_bindings["j"]() -- commits +0.5 only to final sid=3, clears pendingSubDelay, moves to "no"
key_bindings["j"]() -- cycles to temp sid=1 -> must be 0, NOT +0.5!
local temp_sid1_delay = props["sub-delay"]
key_bindings["j"]() -- sid=2
key_bindings["j"]() -- back to sid=3 -> must still be +0.5
local final_sid3_after_cycle = props["sub-delay"]

-- 1b. Switch edition WITHOUT any intervening sid change event; file-loaded keeps delay provisional until cycle commits offsets[sid]!
-- Simulate edition switch request before start-file
key_bindings["x"]() -- +1.0 on sid 3
key_bindings["v"]()
key_bindings["UP"]()
key_bindings["ENTER"]()
local req1b = utils.parse_json(intents[#intents])
events["start-file"]()
-- No sid observer event fired; both editions keep numeric sid=3!
events["file-loaded"]()
script_msgs["mediary.snapshot"](snap(3, "e1", "v1"))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 3, requestId = req1b.requestId, state = "applied" }))
key_bindings["j"]() -- cycle away to "no" (commits +1.0 to sid 3, clears pendingSubDelay)
key_bindings["j"]() -- s1
key_bindings["j"]() -- s2
key_bindings["j"]() -- back to s3
local after_cycle_same_sid = props["sub-delay"]

-- 1c. Adjust delay during confirmation (needs_choice), then confirm current -> late sid change gets updated delay!
fire("sid", 2)
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req1c = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({
  v = 1, sessionId = sid, generation = 1, trackRev = 3,
  requestId = req1c.requestId, state = "needs_choice", code = "duration", position = 120, duration = 4000,
}))
key_bindings["x"]() -- adjust delay to +0.5 while confirming
key_bindings["DOWN"]() -- select "current"
key_bindings["ENTER"]()
local req1c_confirm = utils.parse_json(intents[#intents])
events["start-file"]()
fire("sid", false)
fire("sid", 3) -- late subtitle attachment must receive +0.5, not stale 0!
local after_confirm_adjust = props["sub-delay"]
script_msgs["mediary.snapshot"](snap(4, "e1", "v2"))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 4, requestId = req1c_confirm.requestId, state = "applied" }))

-- 2. Set negative delay (-0.5s -> 0.0 -> -0.5s), verify preserved across rollback (2 start-files!)
key_bindings["z"]()
key_bindings["z"]()
key_bindings["v"]()
key_bindings["UP"]()
key_bindings["ENTER"]()
local req2 = utils.parse_json(intents[#intents])
events["start-file"]()
events["start-file"]()
fire("sid", 2)
local after_rollback_neg = props["sub-delay"]
script_msgs["mediary.snapshot"](snap(5, "e1", "v2"))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 5, requestId = req2.requestId, state = "failed", code = "restored" }))

-- 2b. Rejected episode request while pendingSubDelay is provisional must NOT wipe the delay before start-file
fire("sid", 3)
key_bindings["x"]() -- -0.5 (provisional from rollback) + 0.5 = 0.0
key_bindings["x"]() -- +0.5 on sid 3
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_ed_keep = utils.parse_json(intents[#intents])
events["start-file"]()
fire("sid", 3)
script_msgs["mediary.snapshot"](snap(6, "e1", "v1"))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 6, requestId = req_ed_keep.requestId, state = "applied" }))
key_bindings["e"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_ep_busy = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 6, requestId = req_ep_busy.requestId, state = "failed", code = "busy" }))
key_bindings["j"]() -- commits +0.5 to sid=3, moves to "no"
key_bindings["j"]() -- s1
key_bindings["j"]() -- s2
key_bindings["j"]() -- back to s3 -> must still be +0.5!
local after_rejected_ep_cycle = props["sub-delay"]

-- 2c. Failed episode switch: prepareSwitch restores 0.8 before rollback start-file,
-- subtitlesReady finalizes it onto sid=3 so a subsequent external IPC sid=1 change gets 0 (not 0.8)!
key_bindings["e"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_ep_fail = utils.parse_json(intents[#intents])
script_msgs["mediary.prepareSwitch"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 6, subDelay = 0.8 }))
events["start-file"]()
fire("sid", 1) -- temp auto subtitle
fire("sid", 3) -- attachSubtitlesViaIpc picks final subtitle
local rollback_final_sid_before_cycle = props["sub-delay"]
script_msgs["mediary.snapshot"](snap(7, "e1", "v2"))
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 7 }))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 7, requestId = req_ep_fail.requestId, state = "failed", code = "restored" }))
-- External mpv/IPC sid switch outside the OSC must NOT inherit sid=3's delay onto temp sid=1
fire("sid", 1)
local rollback_temp_sid1_delay = props["sub-delay"]
fire("sid", 3) -- back to final sid=3 -> must still be 0.8!
local after_failed_ep_cycle = props["sub-delay"]

-- 2d. Rejected edition request (busy while seeking, no earlier switch) must clear switchSubDelay
-- so a subsequent automatic next-episode start-file resets sub-delay to 0!
key_bindings["v"]()
key_bindings["UP"]()
key_bindings["ENTER"]()
local req_ed_busy = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 7, requestId = req_ed_busy.requestId, state = "failed", code = "busy" }))
events["start-file"]()
local after_busy_ed_auto_next = props["sub-delay"]

-- 2e. Switching through an edition with NO subtitles clears pending nonzero delay and resets sub-delay to 0
key_bindings["x"]() -- +0.5 on sid=3 before switching to no-sub edition
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_no_sub = utils.parse_json(intents[#intents])
events["start-file"]()
props.sid = false -- mpv reports no selected subtitle, observer hasn't run yet
script_msgs["mediary.snapshot"](snap(8, "e1", "v1"))
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 8 }))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 8, requestId = req_no_sub.requestId, state = "applied" }))
local after_no_sub_edition = props["sub-delay"]
fire("sid", 3) -- later enabling a subtitle must NOT resurrect the stale delay
local after_later_enable_sid3 = props["sub-delay"]

-- 2f. If subtitlesReady observes a new native SID before its property observer runs,
-- reconcile the delay for the new track so it does not keep the previous track's offset.
fire("sid", 1)
key_bindings["x"]() -- +0.5 on embedded sid=1 (clears pendingSubDelay)
props.sid = 3 -- native sid switched to external sid=3 before observer fired
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 8 }))
local native_sid_before_observer_delay = props["sub-delay"]

-- 2f2. Same-SID edition switch with transient sub-delay=0 DURING file replacement (before file-loaded):
-- subtitlesReady must reapply the preserved delay even when props.sid already equals native sid.
key_bindings["x"]() -- +0.5 on sid=3
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_late_zero = utils.parse_json(intents[#intents])
events["start-file"]()
fire("sub-delay", 0) -- transient 0 reset during file replacement must be ignored
events["file-loaded"]()
script_msgs["mediary.snapshot"](snap(9, "e1", "v2"))
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 9 }))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 9, requestId = req_late_zero.requestId, state = "applied" }))
local same_sid_after_late_zero = props["sub-delay"]

-- 2f3. Explicit sub-delay=0 via mpv/IPC AFTER file-loaded while downloads are pending must be honored!
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_explicit_zero = utils.parse_json(intents[#intents])
events["start-file"]()
events["file-loaded"]()
fire("sub-delay", 0) -- explicit reset to 0 after file-loaded
script_msgs["mediary.snapshot"](snap(10, "e1", "v1"))
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10 }))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10, requestId = req_explicit_zero.requestId, state = "applied" }))
local explicit_zero_after_load = props["sub-delay"]

-- 2f4. Adjusting delay with OSC X between file-loaded and automatic SID switch (while awaitingSubCommit)
-- must stay pending and follow the auto-selected final track instead of resetting to 0!
events["start-file"]()
fire("sid", 1) -- temp embedded track
events["file-loaded"]()
key_bindings["x"]() -- user sets +0.5 while external subtitle is still downloading
fire("sid", 3) -- attachSubtitlesViaIpc selects downloaded external track
local osc_adjust_before_auto_sid = props["sub-delay"]
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10 }))

-- 2f5. prepareSwitch(null) -> prepareSwitch("restore") preserves original offset when sub-delay read failed and episode switch rolled back
key_bindings["x"]() -- +1.0 on sid=3
script_msgs["mediary.prepareSwitch"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10, subDelay = utils.null }))
events["start-file"]() -- failed episode attempt
script_msgs["mediary.prepareSwitch"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10, subDelay = "restore" }))
events["start-file"]() -- rollback to original episode
fire("sid", 3)
local rollback_restore_sentinel = props["sub-delay"]
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10 }))

-- 2f6. An episode click rejected as busy while an edition switch is already pending
-- must NOT wipe the pending edition switch's captured switchSubDelay!
key_bindings["v"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_ed_inflight = utils.parse_json(intents[#intents])
key_bindings["e"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
local req_ep_colliding = utils.parse_json(intents[#intents])
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10, requestId = req_ep_colliding.requestId, state = "failed", code = "busy" }))
events["start-file"]()
fire("sid", 3)
local busy_ep_kept_ed_delay = props["sub-delay"]
script_msgs["mediary.subtitlesReady"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10 }))
script_msgs["mediary.result"](utils.format_json({ v = 1, sessionId = sid, generation = 1, trackRev = 10, requestId = req_ed_inflight.requestId, state = "applied" }))

-- 2g. After subtitlesReady has finished, setting sub-delay=0.9 via IPC while subtitles are off
-- must NOT create a sticky pendingSubDelay: both sid=1 and sid=2 stay 0.
fire("sid", false)
fire("sub-delay", 0.9)
fire("sid", 1)
local post_ready_ipc_sid1_delay = props["sub-delay"]
fire("sid", 2)
local post_ready_ipc_sid2_delay = props["sub-delay"]

-- 3. Switch episode e1 -> e2 must reset sub-delay to 0 at start-file, AND if the user adjusts
-- delay between file-loaded and the delayed episode snapshot, that new adjustment must survive!
key_bindings["e"]()
key_bindings["DOWN"]()
key_bindings["ENTER"]()
events["start-file"]()
fire("sid", 2)
local after_ep_switch = props["sub-delay"]
events["file-loaded"]()
key_bindings["x"]() -- user adjusts new episode delay to +0.5 before snapshot arrives
script_msgs["mediary.snapshot"](snap(11, "e2", "v1"))
local after_ep_delayed_snap_adjust = props["sub-delay"]

-- 4. Set +0.5s again, then switch to a different movie with NO start-file (same episode id "e1", different title) -> resets to 0
script_msgs["mediary.snapshot"](snap(12, "e1", "v1", "Another Movie", true))
local after_movie_switch = props["sub-delay"]

local out = io.open(${JSON.stringify(resultsFile)}, "w")
out:write(utils.format_json({
  beforePos = before_pos,
  afterStartPos = after_start_pos,
  afterSidPos = after_sid_pos,
  tempSid1Delay = temp_sid1_delay,
  finalSid3AfterCycle = final_sid3_after_cycle,
  afterCycleSameSid = after_cycle_same_sid,
  afterConfirmAdjust = after_confirm_adjust,
  afterRollbackNeg = after_rollback_neg,
  afterRejectedEpCycle = after_rejected_ep_cycle,
  rollbackFinalSidBeforeCycle = rollback_final_sid_before_cycle,
  rollbackTempSid1Delay = rollback_temp_sid1_delay,
  afterFailedEpCycle = after_failed_ep_cycle,
  afterBusyEdAutoNext = after_busy_ed_auto_next,
  afterNoSubEdition = after_no_sub_edition,
  afterLaterEnableSid3 = after_later_enable_sid3,
  nativeSidBeforeObserverDelay = native_sid_before_observer_delay,
  sameSidAfterLateZero = same_sid_after_late_zero,
  explicitZeroAfterLoad = explicit_zero_after_load,
  oscAdjustBeforeAutoSid = osc_adjust_before_auto_sid,
  rollbackRestoreSentinel = rollback_restore_sentinel,
  busyEpKeptEdDelay = busy_ep_kept_ed_delay,
  postReadyIpcSid1Delay = post_ready_ipc_sid1_delay,
  postReadyIpcSid2Delay = post_ready_ipc_sid2_delay,
  afterEpSwitch = after_ep_switch,
  afterEpDelayedSnapAdjust = after_ep_delayed_snap_adjust,
  afterMovieSwitch = after_movie_switch,
}))
out:close()
real_command("quit")
`;
      writeFileSync(harness, harnessCode, "utf8");
      execFileSync(bundled, ["--no-config", "--load-scripts=no", "--vo=null", "--ao=null", "--mute=yes", "--idle=yes", `--script=${harness}`], {
        timeout: 8000,
      });
      const out = JSON.parse(readFileSync(resultsFile, "utf8")) as Record<string, number>;
      expect(out).toEqual({
        beforePos: 0.5,
        afterStartPos: 0.5,
        afterSidPos: 0.5,
        tempSid1Delay: 0,
        finalSid3AfterCycle: 0.5,
        afterCycleSameSid: 1,
        afterConfirmAdjust: 0.5,
        afterRollbackNeg: -0.5,
        afterRejectedEpCycle: 0.5,
        rollbackFinalSidBeforeCycle: 0.8,
        rollbackTempSid1Delay: 0,
        afterFailedEpCycle: 0.8,
        afterBusyEdAutoNext: 0,
        afterNoSubEdition: 0,
        afterLaterEnableSid3: 0,
        nativeSidBeforeObserverDelay: 0,
        sameSidAfterLateZero: 0.5,
        explicitZeroAfterLoad: 0,
        oscAdjustBeforeAutoSid: 0.5,
        rollbackRestoreSentinel: 1,
        busyEpKeptEdDelay: 1,
        postReadyIpcSid1Delay: 0,
        postReadyIpcSid2Delay: 0,
        afterEpSwitch: 0,
        afterEpDelayedSnapAdjust: 0.5,
        afterMovieSwitch: 0,
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it("sends mediary.subtitlesReady once after deferred/failed/empty subtitle attachment and never from a superseded load", async () => {
    const runSubtitlesReadyCase = async (mode: "deferred" | "failed" | "empty" | "superseded") => {
      const localPaths: string[] = [];
      const localServers: net.Server[] = [];
      const manager = new MpvPlayerManager();
      const eventsSent: Array<{ name: string; trackRev: number }> = [];
      const subAdded: string[] = [];
      let snapshots: Array<{ sessionId: string; generation: number; trackRev: number }> = [];
      let activeConn: net.Socket | null = null;
      const sock = buildMpvIpcPath(process.platform, `subready-${mode}`, { createDir: true });
      localPaths.push(sock);
      let nextEntry = 1;
      const child = new MiniFakeChild();
      let resolveFirstSub!: (ok: boolean) => void;
      const firstSubGate = new Promise<boolean>(r => { resolveFirstSub = r; });
      try {
        const server = net.createServer(conn => {
          conn.on("error", () => {});
          activeConn = conn;
          let buf = "";
          conn.on("data", d => {
            buf += d.toString("utf8");
            let nl = buf.indexOf("\n");
            while (nl >= 0) {
              const msg = JSON.parse(buf.slice(0, nl)) as { command: unknown[]; request_id: number };
              buf = buf.slice(nl + 1);
              if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.snapshot") {
                snapshots.push(JSON.parse(String(msg.command[3])));
              }
              if (msg.command[0] === "script-message-to" && msg.command[2] === "mediary.subtitlesReady") {
                const payload = JSON.parse(String(msg.command[3])) as { trackRev: number };
                eventsSent.push({ name: "mediary.subtitlesReady", trackRev: payload.trackRev });
              }
              if (msg.command[0] === "sub-add") {
                subAdded.push(String(msg.command[1]));
              }
              if (msg.command[0] === "script-message" && msg.command[1] === "mediary.hello") {
                conn.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.ready",
                  JSON.stringify({ v: 1, script: "osc_test", capabilities: ["ass-events", "input", "switch"] })] }) + "\n");
                conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
              } else if (msg.command[0] === "loadfile") {
                const id = nextEntry++;
                conn.write(JSON.stringify({ request_id: msg.request_id, data: { playlist_entry_id: id }, error: "success" }) + "\n");
                setTimeout(() => {
                  if (!conn.destroyed) {
                    conn.write(JSON.stringify({ event: "start-file", playlist_entry_id: id }) + "\n");
                    conn.write(JSON.stringify({ event: "file-loaded" }) + "\n");
                    conn.write(JSON.stringify({ event: "playback-restart" }) + "\n");
                  }
                }, 5);
              } else if (msg.command[0] === "get_property" && msg.command[1] === "options/sid") {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: "auto", error: "success" }) + "\n");
              } else if (msg.command[0] === "get_property" && msg.command[1] === "track-list") {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: [], error: "success" }) + "\n");
              } else if (msg.command[0] === "get_property" && msg.command[1] === "time-pos") {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: 10, error: "success" }) + "\n");
              } else if (msg.command[0] === "get_property" && msg.command[1] === "duration") {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: 1400, error: "success" }) + "\n");
              } else if (msg.command[0] === "get_property" && msg.command[1] === "pause") {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: true, error: "success" }) + "\n");
              } else {
                conn.write(JSON.stringify({ request_id: msg.request_id, data: null, error: "success" }) + "\n");
              }
              nl = buf.indexOf("\n");
            }
          });
        });
        localServers.push(server);
        server.listen(sock);
        const spawnImpl = ((_bin: string, args: readonly string[]) => {
          const targetSock = args.find(a => a.startsWith("--input-ipc-server="))!.replace("--input-ipc-server=", "");
          localPaths.push(targetSock);
          const proxy = net.createServer(c => {
            const up = net.connect(sock);
            c.on("error", () => {});
            up.on("error", () => {});
            c.pipe(up).pipe(c);
          });
          localServers.push(proxy);
          proxy.listen(targetSock);
          return child as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn;

        const base = "http://127.0.0.1:3333/";
        const localSubtitles = mode === "empty" ? [] : [{
          id: "lsub_1", displayTitle: "简中", language: "chi", localPath: "/tmp/sub1.srt", ready: firstSubGate,
        }];
        const launch = {
          url: base + "api/playback/local/mov_1?ticket=pt_a.b&MediaSourceId=ms_0",
          title: "Movie", embyItemId: "mov_1", tmdbId: 1, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1,
          startSeconds: 10, localSubtitles,
        };
        const catalog = cinemaCatalog({
          title: "Movie", autoplayNext: false,
          episodes: [{
            itemId: "mov_1", seasonNumber: 1, episodeNumber: 1, title: "Movie", runtimeMinutes: 90, still: null, startSeconds: 0,
            editions: [
              { mediaSourceId: "ms_0", storageId: "A", brandLabel: "115", quality: "4K", sizeBytes: 100 },
              { mediaSourceId: "ms_1", storageId: "B", brandLabel: "夸克", quality: "4K", sizeBytes: 100 },
            ],
          }],
        }, launch, base)!;

        const started: string[] = [];
        await manager.launch(launch, {
          binaryPath: bundled,
          resourcesPath: playerResources,
          cinemaDir,
          catalog,
          playbackPreferences: { speed: 1, subtitles: "zh", subtitleSize: "md" },
          spawnImpl,
          onEvent: (ev) => {
            if (ev.type === "started" && ev.embyItemId) started.push(ev.embyItemId);
          },
          resolveCinemaTrack: async (target) => ({
            track: {
              url: `${base}api/playback/local/mov_1?ticket=pt_a.b&MediaSourceId=${target.edition.mediaSourceId}&strictSource=1`,
              title: "Movie", embyItemId: "mov_1", tmdbId: 1, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
              knownDurationSeconds: 1400, localSubtitles: [],
            },
          }),
        });
        await vi.waitFor(() => expect(started).toContain("mov_1"));
        await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1));
        activeConn!.write(JSON.stringify({ event: "property-change", name: "duration", data: 1400 }) + "\n");
        activeConn!.write(JSON.stringify({ event: "property-change", name: "time-pos", data: 10 }) + "\n");
        if (mode === "empty") {
          await vi.waitFor(() => expect(eventsSent).toHaveLength(1));
          expect(eventsSent[0]).toEqual({ name: "mediary.subtitlesReady", trackRev: 1 });
        } else if (mode === "deferred") {
          await new Promise(r => setTimeout(r, 40));
          expect(eventsSent).toHaveLength(0);
          resolveFirstSub(true);
          await vi.waitFor(() => expect(eventsSent).toHaveLength(1));
          expect(subAdded).toEqual(["/tmp/sub1.srt"]);
          expect(eventsSent[0]).toEqual({ name: "mediary.subtitlesReady", trackRev: 1 });
        } else if (mode === "failed") {
          await new Promise(r => setTimeout(r, 40));
          expect(eventsSent).toHaveLength(0);
          resolveFirstSub(false);
          await vi.waitFor(() => expect(eventsSent).toHaveLength(1));
          expect(subAdded).toEqual([]);
          expect(eventsSent[0]).toEqual({ name: "mediary.subtitlesReady", trackRev: 1 });
        } else {
          // Superseded load: switch edition while rev 1 subtitle is still deferred.
          await new Promise(r => setTimeout(r, 20));
          expect(eventsSent).toHaveLength(0);
          const s1 = snapshots.at(-1)!;
          activeConn!.write(JSON.stringify({ event: "client-message", args: ["mediary.osc.intent", JSON.stringify({
            v: 1, sessionId: s1.sessionId, generation: s1.generation, trackRev: s1.trackRev, requestId: 1, kind: "edition", choiceId: "v2",
          })] }) + "\n");
          await vi.waitFor(() => expect(eventsSent).toHaveLength(1));
          expect(eventsSent[0]!.trackRev).toBe(2);
          // Now resolve superseded rev 1's subtitle download: must NOT emit a stale readiness event!
          resolveFirstSub(true);
          await new Promise(r => setTimeout(r, 40));
          expect(eventsSent).toHaveLength(1);
          expect(subAdded).toEqual([]);
        }
        await manager.stop({ cutoff: true });
        snapshots = [];
      } finally {
        for (const s of localServers) s.close();
        for (const p of localPaths) { try { rmSync(p, { force: true }); } catch {} }
      }
    };

    for (const mode of ["deferred", "failed", "empty", "superseded"] as const) {
      await runSubtitlesReadyCase(mode);
    }
  }, 20000);
});
