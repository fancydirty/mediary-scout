import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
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
    expect(macSock.startsWith("/tmp/mt-")).toBe(true);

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
