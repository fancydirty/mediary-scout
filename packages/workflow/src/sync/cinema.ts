import { sha256Hex } from "./key.js";
import type { SyncEnvelope } from "./codec.js";
import type { RosterDevice } from "./routing.js";

/** One encrypted, revision-checked record in the existing lease collection.
 * A patrol grant expires. The cinema assignment and completed slots do not. */
export const CINEMA_KEY = "cinema:v1";

export interface CinemaPolicy {
  v: 1;
  hostId: string;
  standbyIds: readonly string[];
  times: readonly string[];
  completed: { date: string; slots: readonly string[] } | null;
}

const deviceId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128;
const slots = (value: unknown): value is string[] => Array.isArray(value) &&
  value.every(t => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t));

export function readCinemaPolicy(record?: Pick<SyncEnvelope, "logicalKey" | "deleted" | "payload"> | null): CinemaPolicy | null {
  if (!record || record.deleted || record.logicalKey !== CINEMA_KEY) return null;
  const p = record.payload as Partial<CinemaPolicy> | null;
  if (p?.v !== 1 || !deviceId(p.hostId) || !Array.isArray(p.standbyIds) ||
      !p.standbyIds.every(deviceId) || p.standbyIds.includes(p.hostId) || p.standbyIds.length > 4 ||
      !slots(p.times) || p.times.length === 0 || p.times.length > 6 ||
      (p.completed !== null && (!p.completed || typeof p.completed.date !== "string" ||
        !/^\d{4}-\d\d-\d\d$/.test(p.completed.date) || !slots(p.completed.slots)))) return null;
  return p as CinemaPolicy;
}

/** The server's current pointer alone assigns work. An offline host queues
 * requests until it returns or the holder completes an explicit handoff. */
export function cinemaExecutorsV2(roster: readonly RosterDevice[], ownerSlot: string | null): RosterDevice[] {
  return roster.map(d => d.slot === ownerSlot && d.platformKind !== "mobile" && d.evictedAt == null
    ? { ...d, role: "primary" } : { ...d, role: "follower", holdsPatrol: false, acquireTargets: [] });
}

/** @deprecated Legacy v1 roster only, until the existing callers switch. */
export function cinemaExecutors(roster: RosterDevice[], policy?: CinemaPolicy | null): RosterDevice[] {
  if (!policy) return roster;
  const hostOnline = roster.some(d => d.deviceId === policy.hostId && d.online && d.evictedAt == null);
  return roster.map(d => {
    const eligible = d.platformKind !== "mobile" && d.evictedAt == null &&
      (d.deviceId === policy.hostId || (!hostOnline && policy.standbyIds.includes(d.deviceId)));
    return eligible ? { ...d, role: "primary" } : { ...d, role: "follower", acquireTargets: [] };
  });
}

export const LINK_REQUEST_PREFIX = "cinema:link:v1:";
export const LINK_WINDOW_MS = 120_000;

export async function cinemaServiceId(serverUrl: string) {
  return (await sha256Hex(serverUrl.replace(/\/+$/, ""))).slice(0, 16);
}

/** Only a public key leaves the new computer. The phone displays the same
 * six digits before asking the host to approve a short-lived invitation. */
export async function parseCinemaLink(input: unknown, serverUrl: string, now = Date.now()) {
  if (typeof input !== "string" || input.length > 192) return null;
  const parts = /^mediary-sync:\/\/link\?v=1&p=([a-zA-Z0-9_-]{44})&t=(\d{13})&s=([a-f0-9]{16})$/.exec(input);
  if (!parts || parts[3] !== await cinemaServiceId(serverUrl)) return null;
  const expiresAt = Number(parts[2]);
  if (expiresAt <= now || expiresAt > now + LINK_WINDOW_MS + 5000) return null;
  const id = await sha256Hex(input);
  const digits = (parseInt(id.slice(0, 8), 16) % 1_000_000).toString().padStart(6, "0");
  return { id, expiresAt, publicKey: parts[1]!, code: digits.slice(0, 3) + " " + digits.slice(3) };
}
