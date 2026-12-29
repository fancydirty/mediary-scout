import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { cinemaLabel, type CinemaCatalog, type CinemaSelection } from "./cinema-catalog.js";
import { subtitleText } from "./mpv-subtitles.js";
import type { MpvIpcClient, MpvIpcMessage } from "./mpv-player.js";

const controls = ["episode", "edition", "current", "restart", "cancel", "replay", "stills", "preview", "clear"] as const;
type IntentKind = typeof controls[number];
type Stamp = { v: 1; sessionId: string; generation: number; trackRev: number };
export type OscIntent = Stamp & { requestId: number; kind: IntentKind; choiceId: string };
type Result = {
  state: "pending" | "applied" | "needs_choice" | "failed" | "stale";
  code?: "unavailable" | "restored" | "duration" | "unknown" | "cancelled" | "busy";
  position?: number;
  duration?: number;
  artwork?: string[];
};
type Ready = { v: 1; script: string; capabilities: string[] };
type OscMessage = { type: "ready"; data: Ready } | { type: "intent"; data: OscIntent };

export function parseOscMessage(msg: MpvIpcMessage): OscMessage | undefined {
  if (msg.event !== "client-message" || !Array.isArray(msg.args) || msg.args.length !== 2) return;
  const [name, json] = msg.args;
  if ((name !== "mediary.osc.ready" && name !== "mediary.osc.intent") ||
      typeof json !== "string" || Buffer.byteLength(json) > 512) return;
  try {
    const d = JSON.parse(json);
    if (!d || d.v !== 1 || Array.isArray(d)) return;
    if (name === "mediary.osc.ready") {
      if (Object.keys(d).length !== 3 || typeof d.script !== "string" || !/^[\w-]{1,64}$/.test(d.script) ||
          !Array.isArray(d.capabilities) || !["ass-events", "input", "switch"].every(k => d.capabilities.includes(k))) return;
      return { type: "ready", data: d };
    }
    if (Object.keys(d).length !== 7 || typeof d.sessionId !== "string" || !/^[a-f0-9]{32}$/.test(d.sessionId) ||
        ![d.generation, d.trackRev, d.requestId].every(n => Number.isSafeInteger(n) && n > 0) ||
        !controls.includes(d.kind) || typeof d.choiceId !== "string" ||
        !/^[ev][1-9][0-9]{0,3}$/.test(d.choiceId)) return;
    return { type: "intent", data: d };
  } catch {
    return;
  }
}

export function cinemaArgs(dir: string, supported?: Set<string>): string[] {
  const args = [
    "--autofit=1248x702", "--autofit-smaller=960x540", "--keepaspect-window=no",
    "--auto-window-resize=no", "--hidpi-window-scale=yes", "--drag-and-drop=no",
    // Cocoa's Space transition can report fullscreen=true without resizing
    // a background player. mpv's own fullscreen keeps the current display.
    ...(process.platform === "darwin" ? ["--native-fs=no", "--macos-title-bar-appearance=darkAqua",
      "--macos-title-bar-material=titlebar", "--macos-title-bar-color=#00000000"] : []),
    "--osc=no", "--script=" + path.join(dir, "mediary-osc.lua"),
    "--osd-fonts-dir=" + path.join(dir, "fonts"), "--osd-font=Geist",
  ];
  return supported ? args.filter(arg => supported.has(arg.split("=")[0]!)) : args;
}

// System overrides can predate osd-fonts-dir or be built without script support.
// Never probe with a playback URL. The bundled version is pinned at build time.
export async function externalMpvOptions(binary: string): Promise<Set<string>> {
  const { stdout } = await promisify(execFile)(binary, ["--no-config", "--load-scripts=no", "--terminal=yes", "--list-options"],
    { timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 });
  return new Set(stdout.match(/--[a-z0-9-]+/g) ?? []);
}

export type SessionEpisodeProgress = { at: number; watched: boolean };

function codecLabel(codec: unknown): string {
  if (codec === "subrip") return "SRT";
  if (codec === "webvtt") return "VTT";
  return cinemaLabel(codec, 20);
}

function channelLabel(rawChannels: unknown, rawCount: unknown): string {
  const channels = cinemaLabel(rawChannels, 20);
  if (channels === "stereo") return "立体声";
  if (channels === "mono") return "单声道";
  if (channels.startsWith("unknown")) {
    if (typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount > 0) {
      return `${rawCount} 声道`;
    }
    return "";
  }
  return channels;
}

export type SubtitleTrackSource = "embedded" | "sidecar" | "shared" | "local" | "temp";
export type SubtitleSourceHint = {
  id?: string;
  origin?: "cinema" | "local" | "session";
  syncPending?: boolean;
  displayTitle: string;
  language: string;
  localPath?: string;
  ext?: string;
  versionLabel?: string;
};

function sourceFromHint(hint: SubtitleSourceHint | undefined): SubtitleTrackSource {
  if (!hint) return "sidecar";
  if (hint.id?.startsWith("dsub_")) return "sidecar";
  if (hint.origin === "session") return "temp";
  if (hint.origin === "local" || hint.syncPending === true) return "local";
  if (hint.origin === "cinema") return "shared";
  if (!hint.id) return "temp";
  // Never infer "shared" from the `lsub_` prefix alone; unclassified local files stay "local".
  if (hint.id.startsWith("lsub_")) return "local";
  return "sidecar";
}

function hintMatchesLanguage(hintLangRaw: string, trackLang: string): boolean {
  const hintLang = cinemaLabel(hintLangRaw, 24);
  if (!hintLang && !trackLang) return true;
  if (!hintLang || !trackLang) return false;
  return hintLang.toLowerCase() === trackLang.toLowerCase();
}

function subtitleInfo(
  external: boolean,
  title: string,
  lang: string,
  externalFilename: string,
  sourceHints?: readonly SubtitleSourceHint[],
) {
  const from = (hint: SubtitleSourceHint) => ({
    source: sourceFromHint(hint),
    ...(hint.versionLabel && subtitleText(hint.versionLabel) ? { versionLabel: hint.versionLabel } : {}),
    ...(hint.ext && /^(?:ass|ssa|vtt|srt|sup)$/i.test(hint.ext) ? { codec: hint.ext.toUpperCase() } : {}),
  });
  if (!external) return { source: "embedded" as const, ...embeddedCaption(title, lang) };
  if (sourceHints?.length) {
    if (externalFilename) {
      const normalizedExternal = path.normalize(externalFilename);
      const exactPathMatches = sourceHints.filter(h =>
        h.localPath && path.normalize(h.localPath) === normalizedExternal,
      );
      if (exactPathMatches.length === 1) return from(exactPathMatches[0]!);
      const baseName = path.basename(normalizedExternal);
      const baseMatches = sourceHints.filter(h =>
        h.localPath && path.basename(h.localPath) === baseName,
      );
      if (baseMatches.length === 1) return from(baseMatches[0]!);
    }
    if (title) {
      const normalizedTitle = cinemaLabel(title, 52);
      const titleAndLangMatches = sourceHints.filter(h =>
        cinemaLabel(h.displayTitle, 52) === normalizedTitle && hintMatchesLanguage(h.language, lang),
      );
      if (titleAndLangMatches.length === 1) return from(titleAndLangMatches[0]!);
      if (titleAndLangMatches.length > 1) {
        const distinctSources = new Set(titleAndLangMatches.map(sourceFromHint));
        if (distinctSources.size === 1) return { source: [...distinctSources][0]! };
      }
    }
  }
  return { source: "sidecar" as const };
}

function stripPlaceholderWords(raw: string): string {
  return raw
    .replace(/(?:^|[\s·._-])(?:不知道|未知|unknown)(?=$|[\s·._-])/gi, "")
    .replace(/\s+·\s+·\s+/g, " · ")
    .replace(/^(?:\s*·\s*)+|(?:\s*·\s*)+$/g, "")
    .trim();
}

// Extract only the tags actually present. The raw stream title can include
// a complete release name, and must not be copied into the HUD as a path.
function embeddedCaption(title: string, lang: string) {
  const cleaned = stripPlaceholderWords(title);
  const medium = /\bweb[._ -]?dl\b/i.test(cleaned) ? "WEB-DL" : /\bblu[._ -]?ray\b/i.test(cleaned) ? "BluRay" : "";
  const studio = /\b(AMZN|NF|DSNP|HMAX|ATVP)\b/i.exec(cleaned)?.[1]?.toUpperCase();
  const group = /\b(?:H\.?26[45]|x26[45]|HEVC|AVC|REMUX|WEB-DL)-(\w{2,22})\b/i.exec(cleaned)?.[1];
  const flags = [/\bsdh\b|听障/i.test(cleaned) && "SDH", /\bforced\b|强制/i.test(cleaned) && "强制"].filter(Boolean);
  const versionLabel = [[studio, medium].filter(Boolean).join(" "), group, ...flags, /特效/.test(cleaned) && "特效"].filter(Boolean).join(" · ");
  const hans = /简英|简体|简中|\bchs\b/i.test(cleaned), hant = /繁英|繁[体體]|繁中|\bcht\b/i.test(cleaned);
  const dual = /[简繁中]英|双语|雙語|\b(?:chs|cht|zh)[&+. -]eng?\b/i.test(cleaned);
  const isEn = /^eng?$/i.test(lang);
  const label = isEn
    ? (flags.length ? `English · ${flags.join(" · ")}` : "English")
    : dual ? (hans ? "简英双语" : hant ? "繁英双语" : "中英双语")
    : hans ? "简体中文" : hant ? "繁体中文" : undefined;
  return {
    ...(versionLabel ? { versionLabel } : {}),
    ...(label ? { title: label } : versionLabel || !cleaned || /^(?:字幕\s*\d+)$/i.test(cleaned) ? { title: "" } : { title: cinemaLabel(cleaned, 52) }),
  };
}

export function displayTracks(raw: unknown, sourceHints?: readonly SubtitleSourceHint[]) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(t => {
    if (!t || (t.type !== "sub" && t.type !== "audio") || !Number.isSafeInteger(t.id) || t.id <= 0) return [];
    const title = t.type === "sub" ? stripPlaceholderWords(subtitleText(t.title, 240)) : cinemaLabel(t.title, 52);
    const lang = t.type === "sub" ? subtitleText(t.lang, 24) : cinemaLabel(t.lang, 24);
    const external = t.external === true;
    const externalFilename = typeof t["external-filename"] === "string" ? t["external-filename"] : "";
    return [{
      choiceId: (t.type === "sub" ? "s" : "a") + t.id,
      title: cinemaLabel(title, 52),
      lang,
      codec: t.type === "sub" && t.codec === "hdmv_pgs_subtitle" ? "SUP" : codecLabel(t.codec),
      channels: channelLabel(t["demux-channels"], t["demux-channel-count"]),
      external,
      ...(t.type === "sub" ? subtitleInfo(external, title, lang, externalFilename, sourceHints) : {}),
    }];
  }).slice(0, 128);
}

function sizeLabel(bytes: number | null) {
  if (!bytes) return "";
  return bytes >= 1073741824 ? (bytes / 1073741824).toFixed(1) + " GB" :
    Math.max(1, Math.round(bytes / 1048576)) + " MB";
}

export function cinemaSnapshot(catalog: CinemaCatalog | undefined, selection: CinemaSelection | undefined,
  fallbackTitle: string, tracks: ReturnType<typeof displayTracks>, finished: boolean,
  sessionProgress?: ReadonlyMap<string, SessionEpisodeProgress>) {
  const current = selection?.episode;
  const episodes = (catalog?.episodes ?? []).map((ep, i) => {
    const saved = sessionProgress?.get(ep.itemId);
    const at = saved ? (saved.watched ? 0 : saved.at) : ep.startSeconds;
    return {
      choiceId: "e" + (i + 1), season: ep.seasonNumber, episode: ep.episodeNumber, title: ep.title,
      minutes: ep.runtimeMinutes, at, hasStill: !!ep.still,
      ...(saved?.watched ? { watched: true } : {}),
    };
  });
  const selectedEdition = current && selection ? selection.edition : undefined;
  const editions = (current?.editions ?? []).map((ed, i, all) => {
    const copies = all.filter(other => other.brandLabel === ed.brandLabel);
    const suffix = copies.length > 1 ? " #" + (copies.indexOf(ed) + 1) : "";
    let durationDiffSeconds: number | undefined;
    if (ed !== selectedEdition) {
      if (
        selectedEdition?.durationSeconds && selectedEdition.durationSeconds > 0 &&
        ed.durationSeconds && ed.durationSeconds > 0
      ) {
        const diff = Math.round(ed.durationSeconds - selectedEdition.durationSeconds);
        if (diff !== 0) durationDiffSeconds = diff;
      } else if (ed.durationDiffSeconds !== undefined && ed.durationDiffSeconds !== null) {
        const baseDiff = selectedEdition?.durationDiffSeconds ?? 0;
        const diff = Math.round(ed.durationDiffSeconds - baseDiff);
        if (diff !== 0) durationDiffSeconds = diff;
      }
    }
    return {
      choiceId: "v" + (i + 1),
      brand: ed.brandLabel,
      label: ed.brandLabel + suffix,
      quality: ed.quality ?? "",
      size: sizeLabel(ed.sizeBytes),
      ...(ed.codec ? { codec: ed.codec } : {}),
      ...(ed.hdr ? { hdr: ed.hdr } : {}),
      ...(ed.durationSeconds ? { durationSeconds: ed.durationSeconds } : {}),
      ...(durationDiffSeconds !== undefined ? { durationDiffSeconds } : {}),
      ...(ed.cutEvidence ? { cutEvidence: ed.cutEvidence } : {}),
      ...(ed.audioSummary ? { audioSummary: ed.audioSummary } : {}),
    };
  });
  const selected = current && catalog ? catalog.episodes.indexOf(current) : -1;
  const next = catalog?.episodes.findIndex(e => e.itemId === current?.nextItemId) ?? -1;
  return {
    selection: { title: catalog?.title ?? (cinemaLabel(fallbackTitle) || "巡影播放"), movie: catalog?.mediaType === "movie",
      episode: episodes[selected]?.choiceId, edition: editions[current && selection ? current.editions.indexOf(selection.edition) : -1]?.choiceId,
      next: episodes[next]?.choiceId, finished },
    episodes, editions, tracks,
  };
}

// --autofit-smaller constrains the initial size only. Enforce the same floor
// after a manual resize or DPI change, including on the built-in OSC fallback.
export function guardDesktopGeometry(ipc: MpvIpcClient) {
  let fullscreen = false, minimized = false, maximized = false, dpi = 1;
  let dims: { w: number; h: number } | undefined;
  let resize: ReturnType<typeof setTimeout> | undefined;
  const checkFloor = () => {
    clearTimeout(resize);
    if (!dims || !(dims.w > 0 && dims.h > 0)) return;
    const minW = Math.ceil(960 * dpi);
    const minH = Math.ceil(540 * dpi);
    if (dims.w >= minW && dims.h >= minH) return;
    const targetW = Math.max(dims.w, minW);
    const targetH = Math.max(dims.h, minH);
    resize = setTimeout(() => {
      if (!fullscreen && !maximized && !minimized && ipc.connected) {
        void ipc.sendCommand(["set_property", "geometry", `${targetW}x${targetH}`]).catch(() => {});
      }
    }, 80);
  };
  ipc.onClose(() => clearTimeout(resize));
  ipc.onEvent(msg => {
    if (msg.event !== "property-change") return;
    if (msg.name === "fullscreen") fullscreen = msg.data === true;
    if (msg.name === "window-minimized") minimized = msg.data === true;
    if (msg.name === "window-maximized") maximized = msg.data === true;
    if (msg.name === "display-hidpi-scale" && typeof msg.data === "number" && Number.isFinite(msg.data) && msg.data > 0) {
      if (msg.data === dpi) return;
      dpi = msg.data;
      checkFloor();
      return;
    }
    if (msg.name !== "osd-dimensions") return;
    const next = msg.data as { w?: number; h?: number } | null | undefined;
    if (next && typeof next.w === "number" && typeof next.h === "number") {
      dims = { w: next.w, h: next.h };
      checkFloor();
    }
  });
  return Promise.all(["fullscreen", "window-minimized", "window-maximized", "display-hidpi-scale", "osd-dimensions"]
    .map((name, i) => ipc.sendCommand(["observe_property", 20 + i, name], 1000).catch(() => {})));
}

/** A ready event sent before the socket was connected would be lost. Request
 * it again after connecting, and only activate Lua with a stamped snapshot. */
export class CinemaOsc {
  private script: string | undefined;
  private readonly sessionId = randomBytes(16).toString("hex");
  private lastRequest = 0;
  private revision = 1;

  constructor(private readonly ipc: MpvIpcClient, private readonly generation: number) {}

  get enabled() { return !!this.script; }
  get trackRev() { return this.revision; }
  advance() { this.revision++; }

  private stamp(): Stamp {
    return { v: 1, sessionId: this.sessionId, generation: this.generation, trackRev: this.revision };
  }

  async start(signal: AbortSignal, timeoutMs = 1500, supported = true) {
    const script = supported ? await new Promise<string | undefined>(resolve => {
      const finish = (name?: string) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        unsubscribe();
        resolve(name);
      };
      const cancel = () => finish();
      const unsubscribe = this.ipc.onEvent(msg => {
        const incoming = parseOscMessage(msg);
        if (incoming?.type === "ready") finish(incoming.data.script);
      });
      const timeout = setTimeout(cancel, timeoutMs);
      signal.addEventListener("abort", cancel, { once: true });
      void this.ipc.sendCommand(["script-message", "mediary.hello"], timeoutMs).catch(cancel);
    }) : undefined;
    if (signal.aborted) throw new Error("Player stopped");
    if (script) this.script = script;
    else await this.fallback(supported ? "handshake" : "unsupported");
  }

  private async fallback(reason: "handshake" | "unsupported" | "disconnected") {
    this.script = undefined;
    console.warn("[desktop] Mediary OSC unavailable (" + reason + "), enabling mpv controls");
    await this.ipc.sendCommand(["set_property", "osc", true], 1500);
    // A binary built without Lua may accept the option yet have no OSC
    // client. Confirm the built-in script is reachable before opening media.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await this.ipc.sendCommand(["script-message-to", "osc", "osc-show"], 500).then(() => true, () => false)) return;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw new Error("此播放器未提供可用的原生控制器");
  }

  intent(msg: MpvIpcMessage): OscIntent | undefined {
    if (!this.script) return;
    const incoming = parseOscMessage(msg);
    if (incoming?.type !== "intent") return;
    const d = incoming.data;
    if (d.sessionId !== this.sessionId || d.generation !== this.generation ||
        d.trackRev !== this.revision || d.requestId <= this.lastRequest) return;
    this.lastRequest = d.requestId;
    return d;
  }

  async snapshot(payload: ReturnType<typeof cinemaSnapshot> & { recovery?: import("./mpv-player.js").MpvSessionState["interruption"] }) {
    if (!this.script) return;
    await this.send("mediary.snapshot", payload);
  }

  result(requestId: number, result: Result) {
    if (!this.script) return;
    void this.send("mediary.result", { requestId, ...result }).catch(() => {});
  }

  async prepareSwitch(subDelay: number | "restore" | null) {
    if (!this.script) return;
    await this.send("mediary.prepareSwitch", { subDelay });
  }

  subtitlesReady() {
    if (!this.script) return;
    void this.send("mediary.subtitlesReady", {}).catch(() => {});
  }

  private async send(name: string, payload: object) {
    try {
      await this.ipc.sendCommand(["script-message-to", this.script, name, JSON.stringify({ ...this.stamp(), ...payload })], 1500);
    } catch {
      if (this.script && this.ipc.connected) await this.fallback("disconnected");
    }
  }
}
