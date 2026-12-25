import { uptime } from "node:os";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

export type PlaybackPermit = { partition: string; version: number } & (
  | { view: "cinema"; role: "viewer" | "standby"; deadline: number }
  | { view: "cinema"; role: "host" }
  | { view: "solo" | "locked" | "account" }
);
const monotonic = () => Number(process.hrtime.bigint() / 1_000_000n);

/** Receives only the server's verified decision over the private child IPC
 * pipe. The renderer cannot grant access or extend this timer. */
export class PlaybackCutoff {
  private frame: PlaybackPermit | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private last = -1;
  private controller = new AbortController();
  private version = 0;
  private bootDeadline = Infinity;

  constructor(private readonly clock: () => number, private readonly stop: () => void,
    private readonly bootClock: () => number = () => uptime() * 1000,
    private readonly bootClockResolutionMs: number = process.platform === "win32" ? 1000 : 0) {}

  get signal() { return this.controller.signal; }
  get partition() { return this.frame?.partition; }
  get viewer() {
    return this.frame?.view === "cinema" && this.frame.role !== "host";
  }

  update(next: PlaybackPermit) {
    if (!Number.isSafeInteger(next.version) || next.version <= this.version) return;
    this.version = next.version;
    const now = this.clock();
    if (!next.partition || !Number.isSafeInteger(now) || now < this.last ||
        (next.view !== "solo" && next.view !== "cinema") ||
        (next.view === "cinema" && next.role !== "host" &&
          (!["viewer", "standby"].includes(next.role) || !Number.isSafeInteger(next.deadline) ||
          next.deadline <= now || next.deadline > now + 86400000))) {
      this.invalidate();
      return;
    }
    const prevRole = this.frame ? (this.frame.view === "cinema" ? this.frame.role : "solo") : null;
    const nextRole = next.view === "cinema" ? next.role : "solo";
    const isHostFallback = (prevRole === "host" && nextRole === "solo") || (prevRole === "solo" && nextRole === "host");
    if (this.frame && (next.partition !== this.frame.partition || (!isHostFallback && prevRole !== nextRole))) this.invalidate();
    this.last = now;
    this.frame = next;
    this.bootDeadline = "deadline" in next ? this.bootClock() + (next.deadline - now) + this.bootClockResolutionMs : Infinity;
    this.arm();
  }

  allowed() {
    if (!this.frame) return false;
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < this.last ||
        ("deadline" in this.frame && (now >= this.frame.deadline || this.bootClock() >= this.bootDeadline))) {
      this.invalidate();
      return false;
    }
    this.last = now;
    return true;
  }

  /** An OS wake can precede the event loop's first overdue timer. */
  wake() {
    if (this.frame && "deadline" in this.frame) {
      const remaining = this.bootDeadline - this.bootClock();
      if (remaining <= 0) return this.invalidate();
      this.frame.deadline = Math.min(this.frame.deadline, this.clock() + remaining);
    }
    this.arm();
  }
  private arm() {
    clearTimeout(this.timer);
    if (!this.allowed() || !this.frame || !("deadline" in this.frame)) return;
    this.timer = setTimeout(() => this.arm(), this.frame.deadline - this.last);
    this.timer.unref?.();
  }
  invalidate() {
    clearTimeout(this.timer);
    if (!this.frame) return;
    this.frame = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    this.stop();
  }
  dispose() { this.invalidate(); }
}

export function attachPlaybackAuthority(child: ChildProcess, stop: () => void) {
  const cutoff = new PlaybackCutoff(monotonic, stop);
  const requests = new Map<string, (allowed: boolean) => void>();
  child.on("message", (msg: { type?: string; requestId?: string; frame?: PlaybackPermit } | null) => {
    if (msg?.type !== "sync:permit" || !msg.frame) return;
    cutoff.update(msg.frame);
    if (msg.requestId) requests.get(msg.requestId)?.(cutoff.allowed());
  });
  const closed = () => {
    cutoff.dispose();
    for (const done of requests.values()) done(false);
  };
  child.once("exit", closed);
  child.once("disconnect", closed);
  function authorize(online = true) {
    return new Promise<boolean>(resolve => {
      if (!child.connected) return resolve(false);
      const requestId = randomUUID();
      const timer = setTimeout(() => done(false), 8_000);
      function done(granted: boolean) {
        clearTimeout(timer);
        requests.delete(requestId);
        resolve(granted && cutoff.allowed());
      }
      requests.set(requestId, done);
      child.send({ type: "sync:authorize", online, requestId }, err => { if (err) done(false); });
    });
  }
  return { cutoff, authorize };
}

export function isLocalPlaybackUrl(raw: string, server: string | null) {
  if (!server) return false;
  try {
    const u = new URL(raw);
    return u.origin === new URL(server).origin && !u.username && !u.password &&
      /^\/api\/playback\/local\/[\w-]+$/.test(u.pathname) && !!u.searchParams.get("ticket")?.startsWith("pt_");
  } catch { return false; }
}
