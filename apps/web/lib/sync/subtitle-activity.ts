import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { fetchDiscoveryJson } from "@media-track/workflow";
import {
  SUBTITLE_ACTIVE_MS, SUBTITLE_TICK_MS, subtitlePokeProof, type CinemaKeys, type SubtitleHost,
} from "@media-track/workflow/sync";
import { normalizeEmbyOrigin } from "../emby-endpoints";

export function subtitlePokeOrigin(raw: unknown) {
  const origin = typeof raw === "string" && normalizeEmbyOrigin(raw);
  if (!origin || raw !== origin) return null;
  const host = new URL(origin).hostname;
  if (/^(?:127\.|169\.254\.|\[::1\]|\[::ffff:|localhost$)/i.test(host)) return null;
  // A private hint must be an actual address, never a DNS name pointing at
  // a service on the viewer. Public HTTPS and MagicDNS are resolved and pinned.
  if (normalizeEmbyOrigin(origin, "lan") && !isIP(host.replace(/^\[|\]$/g, ""))) return null;
  return origin;
}

export async function subtitlePokeOrigins() {
  try {
    let remote = null;
    if (process.env.MEDIA_TRACK_REMOTE_ACCESS === "1") {
      try {
        remote = (await import("../remote-access")).remoteAccess()?.status() ?? null;
      } catch {
        remote = null;
      }
    }
    let tailnet = null;
    if (process.env.MEDIA_TRACK_TAILNET === "1") {
      try {
        tailnet = (await import("../tailnet-access")).tailnetAccess()?.status() ?? null;
      } catch {
        tailnet = null;
      }
    }
    const raw = [process.env.MEDIA_TRACK_LAN_ORIGIN, remote?.lan, tailnet?.lan,
      tailnet?.phase === "online" ? tailnet.address : null,
      remote?.phase === "online" ? remote.address : null, process.env.MEDIA_TRACK_PROXY_ORIGIN];
    return [...new Set(raw.map(v => subtitlePokeOrigin(normalizeEmbyOrigin(v))).filter((v): v is string => !!v))].slice(0, 4);
  } catch {
    return [];
  }
}

export async function sendSubtitlePoke(keys: CinemaKeys, host: SubtitleHost, slot: string, id: string,
  now: number, origins: readonly string[], signal: AbortSignal) {
  if (!origins.length || signal.aborted) return;
  const body = await subtitlePokeProof(keys, host, slot, id, now);
  const sent = new AbortController();
  await Promise.any(origins.slice(0, 4).map(async raw => {
    const origin = subtitlePokeOrigin(raw);
    if (!origin) throw new Error("invalid_origin");
    await fetchDiscoveryJson(origin + "/api/subtitles/poke", {
      expectedOrigin: origin, requireSecureTransport: true, body, maxRequestBytes: 128, maxBytes: 128, timeoutMs: 1250,
      expectedNetworkClass: normalizeEmbyOrigin(origin, "public") ? "public" : "private",
      signal: AbortSignal.any([signal, sent.signal]),
    });
    sent.abort();
  })).catch(() => undefined);
}

export async function verifySubtitlePoke(keys: CinemaKeys, host: SubtitleHost, viewers: readonly string[], input: unknown, now: number) {
  if (!Array.isArray(input) || input.length !== 3) return null;
  const [id, seconds, tag] = input;
  if (typeof id !== "string" || !/^[\w-]{43}$/.test(id) || typeof tag !== "string" || !/^[\w-]{43}$/.test(tag) ||
      !Number.isSafeInteger(seconds) || Math.abs(now - seconds * 1000) > 30_000) return null;
  for (const slot of viewers) {
    const proof = await subtitlePokeProof(keys, host, slot, id, seconds * 1000);
    if (timingSafeEqual(Buffer.from(proof[2]), Buffer.from(tag))) return id;
  }
  return null;
}

// A poke can schedule one immediate pull. Only a confirmed and still-current
// encrypted command can arm the two-minute cadence. Re-reading it never extends it.
export class SubtitleActivity {
  private until = 0;
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private trailing = false;
  private readonly seen = new Map<string, number>();

  constructor(private readonly now: () => number, private readonly pull: (direct: boolean) => Promise<void>) {}

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.until = 0;
    this.trailing = false;
    this.seen.clear();
  }

  arm(openedAt: number) {
    const now = this.now();
    this.until = Math.max(this.until, Math.min(openedAt, now) + SUBTITLE_ACTIVE_MS);
    if (this.timer || now + SUBTITLE_TICK_MS >= this.until) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.now() >= this.until) return;
      this.run(false);
      this.arm(this.until - SUBTITLE_ACTIVE_MS);
    }, SUBTITLE_TICK_MS);
    this.timer.unref?.();
  }

  poke(id: string) {
    const now = this.now();
    for (const [key, at] of this.seen) if (now - at > 60_000) this.seen.delete(key);
    if (this.seen.has(id) || this.seen.size >= 96) return;
    this.seen.set(id, now);
    this.run(true);
  }

  private run(direct: boolean) {
    if (this.running) {
      if (direct) this.trailing = true;
      return;
    }
    this.running = true;
    void this.pull(direct).catch(() => { /* The normal host cycle still runs. */ }).finally(() => {
      this.running = false;
      if (this.trailing) {
        this.trailing = false;
        this.run(true);
      }
    });
  }
}
