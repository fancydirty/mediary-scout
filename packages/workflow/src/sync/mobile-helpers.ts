import { isFreeLlmPreset as isSharedFreePreset } from "../model-gate-shared.js";
import type { DevicePresence } from "./client.js";
import { cinemaExecutorsV2 } from "./cinema.js";
import type { SyncEnvelope } from "./codec.js";
import { isSyncDriveProvider } from "./drive.js";
import { acquireTicketLogicalKey, leaseLogicalKey, MAX_GROUP_DEVICES, titleLogicalKey, toMediaNamespace } from "./identity.js";
import type { DevicePayload, LeasePayload, SyncPlatformKind } from "./merge.js";
import { classifyDevicePresence, type PresenceTier, type RosterDevice } from "./routing.js";
import type { AcquireOp, AcquireTicketTarget } from "./ticket.js";

export * from "./mobile-snapshots.js";

export function isFreeLlmPreset(input: { baseUrl?: string | null; model?: string | null }): boolean {
  return isSharedFreePreset({ baseURL: input.baseUrl ?? "", modelId: input.model ?? "" });
}

function boundedText(value: string, maxLength: number): string | undefined {
  // Keep the wire cap in UTF-16 units, but do not cut an emoji in half.
  return value.trim().slice(0, Math.max(0, maxLength)).replace(/[\ud800-\udbff]$/, "").trimEnd() || undefined;
}

export function normalizeOrderNote(raw: string | null | undefined, maxLength = 200): string | undefined {
  const clean = (raw ?? "").replace(/[\t\n\r]/g, " ").replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/<\/?[a-z][^<>]*(?:>|(?=<|$))/gi, " ").replace(/\s+/g, " ");
  return boundedText(clean, maxLength);
}

export function normalizeReplaceMessageBody(raw: string | null | undefined, maxLength = 500): string | undefined {
  return boundedText((raw ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ""), maxLength);
}

export function normalizeEpisodeTags(tags: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  for (const raw of tags ?? []) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().toUpperCase();
    if (/^(?:S\d{2}E\d{2,4}|MOVIE)$/.test(tag)) seen.add(tag);
    if (seen.size === 200) break;
  }
  return [...seen];
}

export type AcquireTargetMode = "auto" | "explicit";

/** The live patrol ticket, when it was signed by `ownerSlot` for the current host epoch. */
function currentHostTicket(patrolPayload: unknown, ownerSlot: string | null, hostEpoch: number): Record<string, unknown> | null {
  if (!patrolPayload || typeof patrolPayload !== "object" || Array.isArray(patrolPayload)) return null;
  if (!ownerSlot || !Number.isSafeInteger(hostEpoch) || hostEpoch <= 0) return null;
  const ticket = patrolPayload as Record<string, unknown>;
  return ticket.holderDeviceId === ownerSlot && ticket.hostEpoch === hostEpoch ? ticket : null;
}

/** Verify that both the Sync Worker and the current host epoch advertised `orderScopeVersion: 1`
 * on the replicated `lease/patrol` ticket before sending `targetMode` on `/v2/requests`. */
export function supportsOrderScopeV1(patrolPayload: unknown, ownerSlot: string | null, hostEpoch: number): boolean {
  return currentHostTicket(patrolPayload, ownerSlot, hostEpoch)?.orderScopeVersion === 1;
}

/** An older Worker rejects a viewer's `cue_auto_recommendations` record with 403.
 * Viewers write it only after the current host advertised `cuePreferenceVersion: 1`. */
export function supportsCuePreferenceV1(patrolPayload: unknown, ownerSlot: string | null, hostEpoch: number): boolean {
  return currentHostTicket(patrolPayload, ownerSlot, hostEpoch)?.cuePreferenceVersion === 1;
}

/** True when an active acquisition ticket already covers the full op and season/episode scope of `order`. */
export function ticketCoversOrder(
  existing: {
    op: AcquireOp;
    target: Pick<AcquireTicketTarget, "seasonNumber" | "seasonNumbers" | "episodeTags">;
  },
  order: {
    op: AcquireOp;
    target: Pick<AcquireTicketTarget, "seasonNumber" | "seasonNumbers" | "episodeTags">;
  },
): boolean {
  if (existing.op === "replace" || existing.op === "patrol" || order.op === "replace" || order.op === "patrol") return false;
  if (order.op === "repair" || existing.op === "repair") {
    return existing.op === order.op && (existing.target.seasonNumber === undefined || existing.target.seasonNumber === order.target.seasonNumber);
  }
  if (order.op === "track_movie") return existing.op === "track_movie";
  if (existing.op === "track_series") return true;
  if (order.op === "track_series") return false;
  if (existing.target.episodeTags?.length) {
    if (!order.target.episodeTags?.length) return false;
    const covered = new Set(normalizeEpisodeTags(existing.target.episodeTags));
    if (!normalizeEpisodeTags(order.target.episodeTags).every(tag => covered.has(tag))) return false;
  }
  const coversSeason = (season: number) =>
    (existing.op === "track_season" && existing.target.seasonNumber === season) ||
    (existing.op === "track_remaining" && Boolean(existing.target.seasonNumbers?.includes(season)));
  if (order.op === "track_season") {
    return order.target.seasonNumber !== undefined && coversSeason(order.target.seasonNumber);
  }
  if (order.op === "track_remaining") {
    if (order.target.seasonNumbers?.length) {
      return order.target.seasonNumbers.every(coversSeason);
    }
    return existing.op === "track_remaining" && !existing.target.seasonNumbers?.length;
  }
  return false;
}

type MobileAcquireOp = Exclude<AcquireOp, "patrol">;
export interface MobileAcquireOrderInput {
  op: MobileAcquireOp;
  driveKey: string;
  targetMode?: AcquireTargetMode | undefined;
  mediaType: AcquireTicketTarget["mediaType"];
  tmdbId: number;
  title: string;
  seasonNumber?: number | null | undefined;
  anchorSeasonNumber?: number | null | undefined;
  seasonNumbers?: readonly number[] | null | undefined;
  existingTitleId?: string | null | undefined;
  replaceMessageId?: string | null | undefined;
  episodeTags?: readonly string[] | null | undefined;
  note?: string | null | undefined;
}

export interface MobileAcquireOrder {
  logicalKey: string;
  driveKey: string;
  targetMode?: AcquireTargetMode;
  titleKey: string;
  op: MobileAcquireOp;
  target: AcquireTicketTarget;
  note?: string;
}

export const ACQUIRE_ORDER_LIMITS = {
  driveKey: 256,
  title: 512,
  seasonNumbers: 200,
  episodeTags: 200,
  episodeTagLength: 32,
  existingTitleId: 128,
  replaceMessageId: 128,
  note: 500,
} as const;

const hasControlChars = (value: string) => /[\x00-\x1f\x7f]/.test(value);

function checkedSeason(value: number | null | undefined): number {
  if (value === undefined || value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Invalid acquisition season number");
  }
  return value;
}

/** Build the portable key and target together so a ticket routes to the same title it describes. */
export function buildMobileAcquireOrder(input: MobileAcquireOrderInput): MobileAcquireOrder {
  const { op, driveKey, mediaType, tmdbId, targetMode } = input;
  if (targetMode !== undefined && targetMode !== "auto" && targetMode !== "explicit") {
    throw new TypeError("Invalid acquisition target mode");
  }
  if (op === "replace" && targetMode === "auto") {
    throw new TypeError("Replacement requires explicit drive scope");
  }
  const colon = driveKey.indexOf(":");
  if (colon < 0 || colon === driveKey.length - 1 || driveKey.length > ACQUIRE_ORDER_LIMITS.driveKey ||
      hasControlChars(driveKey) || !isSyncDriveProvider(driveKey.slice(0, colon))) {
    throw new TypeError("Invalid acquisition drive key");
  }
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) throw new TypeError("Invalid acquisition TMDB ID");
  if (mediaType !== "movie" && mediaType !== "tv" && mediaType !== "anime") throw new TypeError("Invalid acquisition media type");
  const title = input.title.trim();
  if (!title || title.length > ACQUIRE_ORDER_LIMITS.title || hasControlChars(title)) {
    throw new TypeError("Missing acquisition title");
  }
  const namespace = toMediaNamespace(mediaType);
  if (op !== "replace" && op !== "repair" && (op === "track_movie") !== (namespace === "movie")) throw new TypeError("Acquisition operation does not match media type");
  const titleKey = titleLogicalKey(namespace, tmdbId);
  // The canonical ticket key also rejects whitespace and NUL in the drive UID.
  const logicalKey = acquireTicketLogicalKey(driveKey, titleKey);
  const base = { mediaType, tmdbId, title };
  const movieCandidate = `tmdb_movie_${tmdbId}`;
  const tvCandidate = (season: number) => `tmdb_tv_${tmdbId}_s${season}`;
  let target: AcquireTicketTarget;
  switch (op) {
    case "repair": {
      if (targetMode !== "auto" || input.seasonNumbers != null || input.episodeTags != null || input.note != null ||
          input.existingTitleId != null || input.replaceMessageId != null || input.anchorSeasonNumber != null ||
          (namespace === "movie" && input.seasonNumber != null)) throw new TypeError("Invalid repair scope");
      const seasonNumber = input.seasonNumber == null ? undefined : checkedSeason(input.seasonNumber);
      target = { ...base, candidateId: namespace === "movie" ? movieCandidate : tvCandidate(seasonNumber ?? 1),
        ...(seasonNumber === undefined ? {} : { seasonNumber }) };
      break;
    }
    case "track_movie": target = { ...base, candidateId: movieCandidate }; break;
    case "track_season": {
      const seasonNumber = checkedSeason(input.seasonNumber);
      target = { ...base, seasonNumber, candidateId: tvCandidate(seasonNumber) };
      break;
    }
    case "track_series": {
      // Older hosts require a suffix even though this is a whole-series request.
      target = { ...base, candidateId: tvCandidate(checkedSeason(input.anchorSeasonNumber ?? 1)) };
      break;
    }
    case "track_remaining": {
      if (input.seasonNumbers !== undefined && input.seasonNumbers !== null &&
          input.seasonNumbers.length > ACQUIRE_ORDER_LIMITS.seasonNumbers) {
        throw new TypeError("Too many acquisition seasons");
      }
      const seasonNumbers = input.seasonNumbers === undefined || input.seasonNumbers === null
        ? undefined : Array.from(input.seasonNumbers, checkedSeason);
      target = { ...base, candidateId: tvCandidate(1), ...(seasonNumbers ? { seasonNumbers: [...new Set(seasonNumbers)] } : {}) };
      break;
    }
    case "replace": {
      const { seasonNumber: season } = input;
      if (season !== undefined && season !== null) checkedSeason(season);
      const replaceMessageId = input.replaceMessageId?.trim();
      if (replaceMessageId && (replaceMessageId.length > ACQUIRE_ORDER_LIMITS.replaceMessageId || hasControlChars(replaceMessageId))) {
        throw new TypeError("Invalid replace message ID");
      }
      const existingTitleId = input.existingTitleId?.trim();
      if (existingTitleId && (existingTitleId.length > ACQUIRE_ORDER_LIMITS.existingTitleId || hasControlChars(existingTitleId))) {
        throw new TypeError("Invalid existing title ID");
      }
      const episodeTags = normalizeEpisodeTags(input.episodeTags);
      target = { ...base, candidateId: existingTitleId || (namespace === "movie" ? movieCandidate : tvCandidate(season ?? 1)),
        ...(season !== undefined && season !== null ? { seasonNumber: season } : {}), ...(replaceMessageId ? { replaceMessageId } : {}),
        ...(episodeTags.length ? { episodeTags } : {}) };
      break;
    }
    default: throw new TypeError("Unsupported mobile acquisition operation");
  }
  const note = op === "replace" ? normalizeReplaceMessageBody(input.note) : normalizeOrderNote(input.note);
  return {
    logicalKey,
    driveKey,
    ...(targetMode !== undefined ? { targetMode } : {}),
    titleKey,
    op,
    target,
    ...(note ? { note } : {}),
  };
}

export interface PortableRosterItem {
  id: string;
  slot: string;
  label: string;
  platformKind: SyncPlatformKind | "unknown";
  role: DevicePayload["role"];
  self: boolean;
  unprofiled: boolean;
  online: boolean;
  presenceTier: PresenceTier;
  lastSeenAt: number | null;
  holdsPatrol: boolean;
  acquireTargets: DevicePayload["acquireTargets"];
}

function profileOf(envelope: SyncEnvelope): DevicePayload | null {
  const p = envelope.payload as Partial<DevicePayload> | null;
  return envelope.deleted === false && p?.v === 1 && p.deviceId === envelope.logicalKey && !!p.deviceId &&
    typeof p.label === "string" && (p.role === "primary" || p.role === "follower") &&
    (p.platformKind === "server" || p.platformKind === "desktop" || p.platformKind === "mobile") &&
    Number.isSafeInteger(p.joinedAt) && p.routingProtocol === 1 && (p.evictedAt == null || Number.isSafeInteger(p.evictedAt)) &&
    Array.isArray(p.acquireTargets) && Array.from(p.acquireTargets).every(t => typeof t?.driveKey === "string" && Array.isArray(t.channels) &&
      Array.from(t.channels).every((c: unknown) => typeof c === "string" && c.trim() !== "")) ? p as DevicePayload : null;
}

export async function buildPortableRoster(input: {
  selfDeviceId: string;
  deviceEnvelopes: readonly SyncEnvelope[];
  presence?: { supported: boolean; serverTime: number; devices: readonly DevicePresence[] } | null | undefined;
  patrolLease?: SyncEnvelope | null | undefined;
  fallbackNowMs?: number | undefined;
  /** Managed device IDs are the server-assigned slots. Only the current
   * server pointer can designate an executor, regardless of profile claims. */
  cinema: { ownerSlot: string | null; hostEpoch: number };
}): Promise<{ items: PortableRosterItem[]; executors: RosterDevice[]; usedSlots: number; maxSlots: typeof MAX_GROUP_DEVICES; presenceSupported: boolean }> {
  const { selfDeviceId, deviceEnvelopes, presence, patrolLease } = input;
  const serverNow = presence?.serverTime ?? input.fallbackNowMs ?? Date.now();
  const lease = patrolLease?.deleted === false && patrolLease.logicalKey === leaseLogicalKey("patrol")
    ? patrolLease.payload as Partial<LeasePayload> | null : null;
  const patrolHolder = typeof lease?.expiresAt === "number" && Number.isSafeInteger(lease.expiresAt) && lease.expiresAt > serverNow
    ? lease.holderDeviceId : undefined;
  const profiles = new Map<string, { profile: DevicePayload; hlc: string }>();
  for (const envelope of deviceEnvelopes) {
    const profile = profileOf(envelope);
    if (!profile) continue;
    const prior = profiles.get(profile.deviceId);
    // The codec forbids device tombstones; evictedAt is the monotonic witness.
    // A later live profile must not resurrect a previously observed eviction.
    if (!prior || (prior.profile.evictedAt == null && (profile.evictedAt != null || envelope.hlc > prior.hlc))) {
      profiles.set(profile.deviceId, { profile, hlc: envelope.hlc });
    }
  }
  const presenceBySlot = new Map(presence?.devices.map(device => [device.slot, device]));
  const items: PortableRosterItem[] = [];
  const executors: RosterDevice[] = [];
  const matched = new Set<string>();
  for (const { profile } of profiles.values()) {
    const slot = profile.deviceId;
    const observed = presenceBySlot.get(slot);
    if (!presence?.supported || !observed) continue;
    matched.add(slot);
    if (profile.evictedAt != null || observed?.evictedAt != null) continue;
    const lastSeenAt = observed?.lastSeenAt ?? null;
    const tier = classifyDevicePresence(lastSeenAt, serverNow);
    const online = tier === "online", holdsPatrol = profile.deviceId === patrolHolder;
    const { deviceId: id, label, platformKind, role, acquireTargets } = profile;
    items.push({ id, slot, label, platformKind, role, acquireTargets, self: id === selfDeviceId, unprofiled: false,
      presenceTier: tier, lastSeenAt, online, holdsPatrol });
    executors.push({ ...profile, slot, presence: tier, lastSeenAt, online, holdsPatrol });
  }
  for (const device of presence?.supported ? presenceBySlot.values() : []) {
    const { slot, lastSeenAt } = device;
    if (matched.has(slot) || device.evictedAt != null) continue;
    const tier = classifyDevicePresence(lastSeenAt, serverNow);
    items.push({ id: slot, slot, label: "同步组设备", platformKind: "unknown", role: "follower",
      unprofiled: true, self: slot === selfDeviceId, holdsPatrol: false, acquireTargets: [], presenceTier: tier, lastSeenAt, online: tier === "online" });
  }
  const presenceSupported = presence?.supported ?? false;
  // D1 owns capacity even if an encrypted profile is missing, stale, or evicted.
  const usedSlots = presenceSupported ? [...presenceBySlot.values()].filter(d => d.evictedAt == null).length : items.length;
  const { hostEpoch, ownerSlot } = input.cinema;
  const assigned = cinemaExecutorsV2(executors, Number.isSafeInteger(hostEpoch) && hostEpoch > 0 ? ownerSlot : null);
  for (const item of items) {
    const current = assigned.find(d => d.slot === item.slot);
    item.role = current?.role ?? "follower";
    item.acquireTargets = current?.acquireTargets ?? [];
    item.holdsPatrol = item.role === "primary" && item.holdsPatrol;
  }
  return { items, executors: assigned, usedSlots, maxSlots: MAX_GROUP_DEVICES, presenceSupported };
}
