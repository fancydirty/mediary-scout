import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  applyMpvIpcMessage, computePlayedFlag, createInitialSessionState,
  MpvPlayerManager, type MpvProgressEvent, type MpvUiEvent,
} from "./mpv-player.js";

const episode = (n: number) => ({
  url: `http://127.0.0.1:3000/emby/Videos/ep${n}/stream`,
  title: `E${n}`,
  episodeNumber: n,
});

const advanceCommands = ["force-media-title", "start", "loadfile"] as const;
type Failure = "early-exit" | typeof advanceCommands[number];

// Exercise the real IPC request/reply loop. A successful loadfile reply only
// acknowledges the command. Playback begins later, when mpv sends file-loaded.
async function playUntilExit(failure: Failure, duration = 1200, signalEofFirst = false) {
  const manager = new MpvPlayerManager();
  const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null });
  const events: MpvUiEvent[] = [];
  const progress: MpvProgressEvent[] = [];
  let advancing = false;
  let rejected = false;
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => { finish = resolve; });
  const server = createServer((socket) => {
    const lines = createInterface({ input: socket });
    socket.once("close", () => {
      child.exitCode = failure === "early-exit" ? 2 : 0;
      child.emit("exit", child.exitCode, null);
    });
    lines.on("line", (line) => {
      const { command, request_id } = JSON.parse(line) as { command: string[]; request_id: number };
      const op = command[0] === "set_property" ? command[1] : command[0];
      const reject = advancing && op === failure;
      if (reject) rejected = true;
      const reply = JSON.stringify({ request_id, error: reject ? "command failed" : "success" }) + "\n";
      if (op === "quit" || (op === "loadfile" && failure === "early-exit")) {
        socket.end(reply);
        return;
      }
      socket.write(reply);
      if (op === "loadfile" && !advancing) {
        socket.write([
          { event: "file-loaded" },
          { event: "property-change", name: "duration", data: duration },
          { event: "property-change", name: "time-pos", data: duration - 1 },
          ...(signalEofFirst ? [{ event: "property-change", name: "eof-reached", data: true }] : []),
          { event: "end-file", reason: "eof" },
        ].map((msg) => JSON.stringify(msg) + "\n").join(""));
      }
    });
  });
  try {
    const result = await manager.launch(episode(1), {
      binaryPath: "test-mpv",
      spawnImpl: ((_binary: string, args: readonly string[]) => {
        const prefix = "--input-ipc-server=";
        server.listen(args.find((arg) => arg.startsWith(prefix))!.slice(prefix.length));
        return child;
      }) as unknown as typeof spawn,
      resolveNextTrack: async () => {
        advancing = true;
        return { track: episode(2) };
      },
      onProgress: (ev) => { progress.push(ev); },
      onEvent: (ev) => { events.push(ev); },
      onExit: finish,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("mpv did not exit")), 1500);
      })]);
    } finally {
      clearTimeout(timer);
    }
    return { result, events, progress, rejected };
  } finally {
    await manager.stop();
    server.close();
  }
}

it("reports a nonzero mpv exit after loadfile acknowledgement and before file-loaded", async () => {
  const { result, events, progress } = await playUntilExit("early-exit");
  expect(progress).toEqual([]);
  expect(events.filter((event) => event.type !== "error")).toEqual([]);
  if (result.ok) expect(events).toContainEqual(expect.objectContaining({ type: "error", message: expect.any(String) }));
});

it.each(advanceCommands)("rejecting %s during auto-advance cannot mark the unstarted episode as watched", async (failure) => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 61, max: 7200 }),
    fc.boolean(),
    async (duration, signalEofFirst) => {
      const { rejected, events, progress } = await playUntilExit(failure, duration, signalEofFirst);
      expect(rejected).toBe(true);
      expect(progress.filter((p) => p.ended).map((p) => [p.track?.episodeNumber, p.played])).toEqual([[1, true]]);
      expect(events.filter((ev) => ev.type === "ended" && ev.played).map((ev) => ev.episodeNumber)).toEqual([1]);
      expect(events.some((ev) => ev.type === "error" && ev.message)).toBe(true);
    },
  ), { numRuns: 8, seed: 1213 });
});

it("a decoder reaching EOF before a stream error is not completion or permission to advance", () => {
  fc.assert(fc.property(
    fc.integer({ min: 61, max: 7200 }),
    fc.array(fc.boolean(), { maxLength: 12 }),
    (duration, seen) => {
      const state = createInitialSessionState(Math.floor(duration / 3));
      applyMpvIpcMessage(state, { event: "file-loaded" });
      applyMpvIpcMessage(state, { event: "property-change", name: "duration", data: duration });
      for (const data of [...seen, true]) {
        expect(applyMpvIpcMessage(state, { event: "property-change", name: "eof-reached", data })).not.toBe("eof");
        expect(computePlayedFlag(state)).toBe(false);
      }
      expect(applyMpvIpcMessage(state, { event: "end-file", reason: "error" })).toBe("end_error");
      expect(computePlayedFlag(state)).toBe(false);
      applyMpvIpcMessage(state, { event: "file-loaded" });
      expect(applyMpvIpcMessage(state, { event: "end-file", reason: "eof" })).toBe("eof");
      expect(computePlayedFlag(state)).toBe(true);
    },
  ), { seed: 1214 });
});
