import { CINEMA_KEY } from "./cinema.js";
import { randomUuid } from "../portable-bytes.js";
import { SyncHttpError, type MediarySyncHttpClient } from "./client.js";
import { openSyncRecord, sealSyncRecord, type SyncEnvelope } from "./codec.js";
import { mapSyncHttpError, SyncVaultResetError } from "./engine.js";
import { advanceHlcLocal, deriveEntityKey, type Hlc } from "./identity.js";
import type { CinemaKeys } from "./key.js";
import type { CinemaDataClient } from "./v2-client.js";

export const ACQUIRE_TICKET_TTL_MS = 600_000;
export const ACQUIRE_TICKET_RENEW_AT_MS = 300_000;
export const DISPATCH_GRACE_MS = 180_000;
export const QUEUED_TICKET_MAX_AGE_MS = 7 * 86_400_000;
export const TERMINAL_TICKET_GC_MS = 86_400_000;

export type AcquireOp = "track_movie" | "track_season" | "track_series" | "track_remaining" | "replace" | "patrol";
export type TicketState = "queued" | "claimed" | "done" | "failed" | "cancelled";
export type TicketOutcomeCode = "queued_locally" | "already_tracked" | "completed" | "no_coverage" | "drive_frozen" | "failed" | "unsupported" | "abandoned";

export interface AcquireTicketTarget {
  mediaType: "movie" | "tv" | "anime";
  tmdbId: number;
  seasonNumber?: number;
  seasonNumbers?: readonly number[];
  candidateId: string;
  title: string;
  replaceMessageId?: string;
  episodeTags?: readonly string[];
}

export interface AcquireTicketPayload {
  kind: "acquire";
  v: 1;
  requestId: string;
  op: AcquireOp;
  driveKey: string;
  titleKey: string;
  target: AcquireTicketTarget;
  note?: string;
  requestedBy: string;
  requestedAt: number;
  targetDeviceId: string | null;
  state: TicketState;
  holderDeviceId: string | null;
  /** Random per-claim nonce preventing same-device ABA across restarts or concurrent local callers. */
  claimNonce: string | null;
  expiresAt: number | null;
  attempt: number;
  outcome?: {
    code: TicketOutcomeCode;
    message: string;
    at: number;
    workflowRunId?: string | null;
  };
}

const OPS: readonly AcquireOp[] = ["track_movie", "track_season", "track_series", "track_remaining", "replace", "patrol"];
const OUTCOMES: readonly TicketOutcomeCode[] = ["queued_locally", "already_tracked", "completed", "no_coverage", "drive_frozen",
  "failed", "unsupported", "abandoned"];
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const nonNegativeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isTarget(value: unknown): value is AcquireTicketTarget {
  if (!isObject(value)) return false;
  const { mediaType, tmdbId, seasonNumber, seasonNumbers, candidateId, title, replaceMessageId, episodeTags } = value;
  return (mediaType === "movie" || mediaType === "tv" || mediaType === "anime") && nonNegativeInt(tmdbId) && tmdbId > 0 &&
    typeof candidateId === "string" && nonEmptyString(title) &&
    (seasonNumber === undefined || nonNegativeInt(seasonNumber)) &&
    (seasonNumbers === undefined || (Array.isArray(seasonNumbers) && Array.from(seasonNumbers).every(nonNegativeInt))) &&
    (replaceMessageId === undefined || typeof replaceMessageId === "string") &&
    (episodeTags === undefined || (Array.isArray(episodeTags) && Array.from(episodeTags).every(tag => typeof tag === "string")));
}

function isOutcome(value: unknown): value is NonNullable<AcquireTicketPayload["outcome"]> {
  if (!isObject(value)) return false;
  const { code, message, at, workflowRunId } = value;
  return (OUTCOMES as readonly unknown[]).includes(code) && typeof message === "string" && Number.isSafeInteger(at) &&
    (workflowRunId === undefined || workflowRunId === null || typeof workflowRunId === "string");
}

export function parseAcquireTicket(envelope: SyncEnvelope): AcquireTicketPayload | null {
  if (!isObject(envelope) || envelope.deleted !== false || !isObject(envelope.payload)) return null;
  const ticket = envelope.payload as Partial<AcquireTicketPayload>;
  if (ticket.kind !== "acquire" || ticket.v !== 1 || !nonEmptyString(ticket.requestId) ||
      !(OPS as readonly unknown[]).includes(ticket.op) || !nonEmptyString(ticket.driveKey) || !nonEmptyString(ticket.titleKey) ||
      !nonEmptyString(ticket.requestedBy) || !Number.isSafeInteger(ticket.requestedAt) ||
      (ticket.targetDeviceId !== null && !nonEmptyString(ticket.targetDeviceId)) || !nonNegativeInt(ticket.attempt) ||
      (ticket.note !== undefined && typeof ticket.note !== "string") || !isTarget(ticket.target) ||
      (ticket.outcome !== undefined && !isOutcome(ticket.outcome))) return null;
  const { state, holderDeviceId, claimNonce, expiresAt } = ticket;
  switch (state) {
    case "claimed":
      if (typeof holderDeviceId !== "string" || holderDeviceId.length === 0 || holderDeviceId !== envelope.deviceId ||
          typeof claimNonce !== "string" || claimNonce.length === 0 || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return null;
      break;
    case "queued":
    case "done":
    case "failed":
    case "cancelled":
      if (holderDeviceId !== null || claimNonce !== null || expiresAt !== null) return null;
      break;
    default: return null;
  }
  return ticket as AcquireTicketPayload;
}

export function isTicketClaimLive(ticket: AcquireTicketPayload, serverNowMs: number): boolean {
  return ticket.state === "claimed" && ticket.expiresAt !== null && ticket.expiresAt > serverNowMs;
}

export function generateClaimNonce(): string {
  return randomUuid();
}

export type CasLeaseOutcome =
  | { ok: true; rev: number; seq: number; hlc: Hlc; serverTime: number; requestStartedAt: number; incarnation: string | null }
  | { ok: false; current: { rev: number; envelope: SyncEnvelope } | null; serverTime: number; incarnation: string | null };

export async function casLeaseRecord(options: {
  client: MediarySyncHttpClient | CinemaDataClient;
  keys: CinemaKeys;
  deviceId: string;
  logicalKey: string;
  expectedRev: number;
  handoff?: { previousSlot: string; nextSlot: string; incarnation: string };
  next: { payload: unknown } | { deleted: true };
  prevHlc?: Hlc | null;
  serverTimeHint?: number;
  expectedIncarnation?: string | null;
  now?: () => number;
}): Promise<CasLeaseOutcome> {
  const { client, keys, deviceId, logicalKey, expectedRev, next, prevHlc, now } = options;
  if (client.vaultId !== keys.vaultId) throw new TypeError("Sync client and encryption keys address different vaults");
  const reset = () => new SyncVaultResetError("Remote sync vault was wiped or recreated");
  const fail = (error: unknown): never => {
    if (error instanceof SyncHttpError && (error.code === "vault_reset" ||
        (error.status === 409 && (error.code === null || error.code === "conflict")))) throw reset();
    throw mapSyncHttpError(error);
  };
  let { serverTimeHint: serverTime, expectedIncarnation: incarnation = null } = options;
  if (serverTime === undefined) {
    const status = await client.status().catch(fail);
    if (incarnation !== null && (!status.exists || status.incarnation !== incarnation)) throw reset();
    serverTime = status.serverTime;
    incarnation = status.incarnation ?? incarnation;
  }

  const ek = await deriveEntityKey(keys.kId, "lease", logicalKey);
  const hlc = advanceHlcLocal(prevHlc, serverTime, deviceId);
  const deleted = "deleted" in next;
  const ct = await sealSyncRecord(keys, { coll: "lease", ek, logicalKey, targetRev: expectedRev + 1,
    hlc, deviceId, deleted, payload: deleted ? null : next.payload });
  const requestStartedAt = now?.() ?? Date.now();
  const write = { expectedRev, deleted, hlc, device: deviceId, ct,
    ...(logicalKey === CINEMA_KEY && expectedRev === 0 && !deleted ? { initializeCinema: true } : {}) };
  const { handoff } = options;
  if (handoff && "managedDevice" in client) throw new TypeError("Use the verified host switch operation");
  const result = await (handoff && "handoff" in client
    ? client.handoff({ ...write, coll: "lease", ek }, handoff.previousSlot, handoff.nextSlot, handoff.incarnation)
    : client.putRecord("lease", ek, write, incarnation)).catch(fail);
  if (incarnation !== null && (result.incarnation !== undefined ? result.incarnation !== incarnation : !result.ok && result.conflict === null)) {
    // Older Workers signal a lease incarnation mismatch as an empty conflict without an incarnation.
    throw reset();
  }
  const metadata = { serverTime: result.serverTime, incarnation: result.incarnation ?? incarnation };
  if (result.ok) return { ok: true, rev: result.rev, seq: result.seq, hlc, requestStartedAt, ...metadata };
  if (!result.conflict) return { ok: false, current: null, ...metadata };
  const { v: _version, coll: _collection, ...envelope } = await openSyncRecord(keys, { ...result.conflict, coll: "lease", ek });
  return { ok: false, current: { rev: result.conflict.rev, envelope }, ...metadata };
}
