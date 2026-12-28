import type { MpvIpcClient, MpvIpcMessage, MpvQueueTrack } from "./mpv-player.js";
import { cinemaLabel } from "./cinema-catalog.js";

export const SUB_DELAY_MAX_SECONDS = 180;
export const SUB_DELAY_PRECISION = 10;

export function normalizeSubDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const rounded = Math.max(
    -SUB_DELAY_MAX_SECONDS,
    Math.min(SUB_DELAY_MAX_SECONDS, Math.round(value * SUB_DELAY_PRECISION) / SUB_DELAY_PRECISION),
  );
  return rounded === 0 ? 0 : rounded;
}

export function needsCutChoice(oldDuration: number, newDuration: number | undefined) {
  return !Number.isFinite(oldDuration) || oldDuration <= 0 || !newDuration || !Number.isFinite(newDuration) ||
    newDuration <= 0 || Math.abs(oldDuration - newDuration) > Math.max(3, oldDuration * .005);
}

/** Detect whether an external mpv build supports loadfile's per-file options
 * dictionary and the mpv 0.38+ insertion-index argument. */
export function loadfileSignature(commandList: unknown): { supported: boolean; hasIndex: boolean } {
  if (!Array.isArray(commandList)) return { supported: true, hasIndex: true };
  const cmd = commandList.find(
    (entry) => entry && typeof entry === "object" && (entry as { name?: unknown }).name === "loadfile",
  ) as { args?: unknown } | undefined;
  if (!cmd || !Array.isArray(cmd.args)) return { supported: false, hasIndex: false };
  const args = cmd.args as Array<{ name?: unknown }>;
  return {
    supported: args.some(arg => arg?.name === "options"),
    hasIndex: args.some(arg => arg?.name === "index"),
  };
}

export interface LoadCinemaOptions {
  /** Pass mpv 0.38+ insertion-index argument (`-1`) before options. Defaults to true. */
  useIndex?: boolean;
  /** Subtitle delay in seconds to preserve across same-episode edition switches. Omit to keep mpv/OSC state. */
  subDelay?: number | undefined;
  /** Invoked synchronously if the replacement hits a terminal event before release(). */
  onTerminal?: () => void;
}

export interface LoadedCinemaFile {
  entry: number | undefined;
  position: number;
  duration: number;
  tracks: unknown[];
  subtitlesOff: boolean;
  /** Throws if the replacement terminated after playback-restart. */
  assertLive: () => void;
  /** Detach the post-load terminal watcher once committed or aborted. */
  release: () => void;
}

function extractEntryId(data: unknown): number | undefined {
  if (!data || typeof data !== "object") return undefined;
  const raw = (data as { playlist_entry_id?: unknown }).playlist_entry_id;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

/** mpv acknowledges loadfile before unloading the old file. Only the new
 * attempt's start-file followed by file-loaded and playback-restart proves that
 * the demuxer, seek and decoder opened. The terminal watcher stays attached
 * until release() so errors/EOF before commit trigger rollback. */
export async function loadCinemaFile(
  ipc: MpvIpcClient, signal: AbortSignal, track: MpvQueueTrack,
  start: number, subtitlesOff: boolean, previousEntry: number | undefined,
  opts: LoadCinemaOptions = {},
): Promise<LoadedCinemaFile> {
  const useIndex = opts.useIndex !== false;
  let targetEntry: number | undefined;
  let commandSettled = false;
  let entry: number | undefined;
  let currentEntry: number | undefined;
  let started = false;
  let loaded = false;
  let settled = false;
  let terminalError: Error | undefined;
  const buffered: MpvIpcMessage[] = [];

  let resolveLoad!: () => void;
  let rejectLoad!: (error: Error) => void;
  const loadPromise = new Promise<void>((resolve, reject) => {
    resolveLoad = resolve;
    rejectLoad = reject;
  });

  const recordTerminal = (error: Error) => {
    if (!terminalError) terminalError = error;
    if (!settled) {
      settled = true;
      rejectLoad(error);
    }
    opts.onTerminal?.();
  };

  const processEvent = (msg: MpvIpcMessage) => {
    if (msg.event === "start-file") {
      currentEntry = msg.playlist_entry_id;
      if (targetEntry !== undefined) {
        if (msg.playlist_entry_id === targetEntry) {
          entry = msg.playlist_entry_id;
          started = true;
          loaded = false;
        } else if (started) {
          recordTerminal(new Error("Replacement stream superseded"));
        }
        return;
      }
      if (previousEntry !== undefined && msg.playlist_entry_id === previousEntry) return;
      if (!started) {
        entry = msg.playlist_entry_id;
        started = true;
        loaded = false;
      } else if (msg.playlist_entry_id !== entry) {
        recordTerminal(new Error("Replacement stream superseded"));
      }
      return;
    }

    if (msg.event === "file-loaded") {
      if (!started) return;
      if (entry !== undefined && currentEntry !== entry) return;
      loaded = true;
      return;
    }

    if (msg.event === "playback-restart") {
      if (!started || !loaded || settled) return;
      if (entry !== undefined && currentEntry !== entry) return;
      settled = true;
      resolveLoad();
      return;
    }

    if (msg.event !== "end-file") return;
    if (previousEntry !== undefined && msg.playlist_entry_id === previousEntry) return;
    if (targetEntry !== undefined && msg.playlist_entry_id !== undefined && msg.playlist_entry_id !== targetEntry) return;
    if (!started) {
      if (targetEntry !== undefined && msg.playlist_entry_id === targetEntry) {
        recordTerminal(new Error("Replacement stream ended before start"));
      }
      return;
    }
    if (msg.playlist_entry_id !== undefined && entry !== undefined && msg.playlist_entry_id !== entry) return;
    if (msg.reason === "stop" && !loaded && (entry === undefined || msg.playlist_entry_id !== entry)) return;
    if (msg.reason === "error" || msg.reason === "eof" || msg.reason === "stop" || msg.reason === "quit") {
      recordTerminal(new Error("Playback interrupted"));
    }
  };

  const unsubscribe = ipc.onEvent(msg => {
    if (msg.event !== "start-file" && msg.event !== "file-loaded" &&
        msg.event !== "playback-restart" && msg.event !== "end-file") return;
    if (!commandSettled) {
      if (buffered.length < 128) buffered.push(msg);
      return;
    }
    processEvent(msg);
  });

  const onAbort = () => recordTerminal(new Error("Playback interrupted"));
  const disconnect = ipc.onClose(onAbort);
  const timeout = setTimeout(onAbort, 30_000);
  signal.addEventListener("abort", onAbort, { once: true });

  const release = () => {
    clearTimeout(timeout);
    unsubscribe();
    disconnect();
    signal.removeEventListener("abort", onAbort);
  };

  const assertLive = () => {
    if (terminalError) throw terminalError;
    signal.throwIfAborted();
  };

  if (signal.aborted) {
    release();
    throw new Error("Playback interrupted");
  }

  // Per-file options do not reconfigure the old file before the command
  // succeeds. In particular, sid/aid are numbers scoped to just one file.
  const options: Record<string, string> = {
    start: String(start), "force-media-title": cinemaLabel(track.title, 200) || "巡影播放",
    sid: subtitlesOff ? "no" : "auto", "secondary-sid": "no", aid: "auto",
    ...(opts.subDelay !== undefined ? { "sub-delay": String(normalizeSubDelay(opts.subDelay)) } : {}),
  };
  const command = useIndex
    ? ["loadfile", track.url, "replace", -1, options]
    : ["loadfile", track.url, "replace", options];

  void ipc.sendCommand(command).then(
    reply => {
      if (commandSettled) return;
      commandSettled = true;
      targetEntry = extractEntryId(reply);
      const pending = buffered.splice(0);
      for (const msg of pending) processEvent(msg);
    },
    () => onAbort(),
  );

  try {
    await loadPromise;
    clearTimeout(timeout);
    assertLive();
    const [position, duration, tracks] = await Promise.all([
      ipc.sendCommand(["get_property", "time-pos"]),
      ipc.sendCommand(["get_property", "duration"]).catch(() => 0),
      ipc.sendCommand(["get_property", "track-list"]),
    ]);
    assertLive();
    if (!Array.isArray(tracks) || typeof position !== "number" || !Number.isFinite(position) ||
        position < 0 || (start > 0 && Math.abs(position - start) > 1)) {
      throw new Error("Unconfirmed playback position");
    }
    return {
      entry,
      position,
      duration: typeof duration === "number" && Number.isFinite(duration) ? duration : 0,
      tracks,
      subtitlesOff,
      assertLive,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export function matchAudioTrack(previous: unknown, next: unknown): number | undefined {
  if (!Array.isArray(previous) || !Array.isArray(next)) return;
  const selected = previous.find(t => t?.type === "audio" && t.selected);
  if (!selected || (!selected.lang && !selected.title)) return;
  // Decoding the selected AAC track can refine "unknown2" to "stereo".
  // Never use that transient layout name, or recycle a per-file numeric aid.
  const matches = next.filter(t => t?.type === "audio" && t.lang === selected.lang && t.title === selected.title &&
    t.codec === selected.codec && t["demux-channel-count"] === selected["demux-channel-count"]);
  if (matches.length === 1 && Number.isSafeInteger(matches[0].id) && matches[0].id > 0) return matches[0].id;
}
