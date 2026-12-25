import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { resolveLocalSubtitlesRootDir } from "@media-track/workflow";
import {
  checkDeviceLease, evaluateSyncAccess, verifyDeviceLease, type Authority, type Decision,
  type DeviceGrant, type LeaseAnchor, type LeaseBinding, type LeaseClock, type LeasePublicKeys,
  type SignedDeviceLease, type SyncAccessInput, type VerifiedDeviceLease,
} from "@media-track/workflow/sync";
import type { ManagedCinema } from "./v2";

export const managedSession = Symbol.for("mediary.sync.v2.service");
export function managedFor(repo: unknown): ManagedCinema | undefined {
  return repo && typeof repo === "object" && managedSession in repo
    ? (repo as { [managedSession]: ManagedCinema })[managedSession] : undefined;
}

export function wakeProgressSync(repo: unknown, accountId: string) {
  const service = managedFor(repo);
  if (service?.attached) service.wakeProgressSync(accountId);
}

export function subtitleRoot(repo: unknown) {
  const directory = managedFor(repo)?.activeDirectory;
  return directory ? { rootDir: resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: directory }) } : {};
}
export function mediaSignal(repo: unknown, signal: AbortSignal) {
  const managed = managedFor(repo);
  return managed ? AbortSignal.any([signal, managed.signal]) : signal;
}

export class CinemaError extends Error {
  override name = "CinemaError";
  constructor(readonly code: string, readonly status = 409) { super(code); }
}

export function machineClock(): () => LeaseClock {
  let boot = randomUUID() as string;
  try {
    if (process.platform === "linux") boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (process.platform === "darwin") boot = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"],
      { encoding: "utf8", timeout: 1000 }).trim();
  } catch { /* A process boot id forces a fresh online proof on restart. */ }
  const clock = "uptime/" + process.platform;
  const mono = () => Number(process.hrtime.bigint() / 1_000_000n);
  const start = mono(), coarse = uptime() * 1000;
  let prior = coarse;
  return () => {
    // The boot clock also advances during suspend. hrtime fills in the
    // subsecond part on Node versions which round os.uptime to seconds.
    let ticks: number;
    let procReadable = true;
    if (process.platform === "linux") {
      try {
        ticks = Math.floor(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000);
        if (!Number.isFinite(ticks) || ticks < 0) throw new Error("invalid uptime");
      } catch {
        procReadable = false;
        ticks = uptime() * 1000;
      }
    } else {
      ticks = uptime() * 1000;
    }
    const elapsed = Math.floor(Math.max(ticks, coarse + mono() - start));
    const trusted = procReadable && ticks >= prior;
    prior = ticks;
    return { boot, clock, elapsed, trusted, wall: Date.now(),
      includesSleep: ["darwin", "win32", "linux"].includes(process.platform) };
  };
}

export type Evidence = {
  signed: SignedDeviceLease; expected: LeaseBinding; challenge: string; anchor: LeaseAnchor | null; wall?: number;
};
export function evidenceOf(grant: DeviceGrant, clock: LeaseClock): Evidence {
  const { aud, account, device, role, generation, epoch, session, challenge } = grant.verifiedLease;
  return { signed: grant.lease, expected: { aud, account, device, role, generation, epoch, session }, challenge,
    anchor: grant.anchor, ...(clock.wall === undefined ? {} : { wall: clock.wall }) };
}

export async function verifyEvidence(input: Evidence, keys: LeasePublicKeys, audience: string) {
  if (input.expected.aud !== audience) return null;
  return verifyDeviceLease(input.signed, keys, input.expected, input.challenge);
}

export type AccessState = {
  surface: "desktop" | "nas"; authority: Authority; account: boolean;
  status: SyncAccessInput["status"]; role: SyncAccessInput["role"]; online: boolean;
  epoch: number; currentEpoch: number; writeTicket?: boolean;
};

export function decide(input: AccessState, lease: VerifiedDeviceLease | null, evidence: Evidence | undefined, reading: LeaseClock) {
  const check = checkDeviceLease(lease, evidence?.anchor ?? null, reading);
  const now = check.anchor?.floor ?? 0;
  // A pass ending at this exact bound is known expired. Reaching an earlier
  // session/24h bound is only a request to reconnect.
  const passEnded = check.status === "lock" && lease !== null && now >= lease.passEnd;
  const rollback = !input.online && reading.wall !== undefined && evidence?.wall !== undefined && reading.wall < evidence.wall;
  const status = input.status === "active" && passEnded ? "expired" : input.status;
  const decision = evaluateSyncAccess({ ...input, status, now,
    lease: rollback && check.status === "allow" ? "recheck" : check.status, ...(lease ? { until: lease.exp } : {}) });
  const hostExpired = decision.access.view === "solo" && decision.access.scope === "current-host" &&
    (status === "expired" || passEnded);
  return { decision, now, anchor: check.anchor, hostExpired };
}

export function permits(decision: Decision, operation: "media" | "emby" | "job" | "write" | "dispatch" = "media") {
  const access = decision.access;
  if (operation === "job") return access.view === "solo" || decision.mayRunCinemaJobs;
  if (operation === "write") return decision.mayWriteLocalDrive;
  if (operation === "dispatch") return decision.mayDispatch;
  if (access.view === "solo") return true;
  if (access.view !== "cinema") return false;
  return operation !== "emby" || access.role === "host";
}

/** Guard before any cache or upstream resolver, including bearer-authenticated
 * subtitle/progress requests and the public virtual Emby handler. */
export async function mediaDenial(repo: unknown, operation: "media" | "emby" = "media") {
  const managed = managedFor(repo);
  if (!managed) return null;
  const decision = await managed.decision();
  if (permits(decision, operation)) return null;
  const reason = decision.access.view === "locked" ? decision.access.cause : "host_required";
  return Response.json({ error: reason }, { status: reason === "expired" ? 402 : 403,
    headers: { "Cache-Control": "private, no-store" } });
}
