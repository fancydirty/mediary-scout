import { assertDeviceNotTombstoned, canonicalJsonStringify, type SyncEnvelope, type SyncVersion } from "./codec.js";
import { withTitleGenres } from "./genres.js";
import { isSyncDriveProvider, type DrivePayload } from "./drive.js";
export { sanitizeCredentialForSync, type DrivePayload, type SyncDriveProvider } from "./drive.js";
import { compareHlc, deviceShortId, isJoinedSyncCollection, type Hlc, type SyncCollection } from "./identity.js";

export interface TitlePayload {
  title?: string | null;
  originalTitle?: string | null;
  poster?: string | null;
  posterPath?: string | null;
  aliases?: readonly string[];
  genres?: number[];
  [field: string]: unknown;
}
export interface SeasonPayload {
  latestAiredEpisode?: number | null;
  totalEpisodes?: number | null;
  broadcastStatus?: "ongoing" | "ended";
  status?: string | null;
  qualityPreference?: string | null;
  latestAiredSource?: string | null;
  storageDirectoryId?: string | null;
  directoryEpoch?: string;
  [field: string]: unknown;
}
export interface EpisodeStatePayload {
  status: "obtained" | "missing" | "pending" | "failed";
  verifiedFileIds?: readonly string[];
  copyEpoch?: number | string;
  /** Explicit reset clock; a per-episode tombstone without a clock uses its envelope HLC. */
  resetAt?: Hlc;
  deleted?: boolean;
  [field: string]: unknown;
}
export interface EpisodePayload { episodes: Readonly<Record<string, EpisodeStatePayload>>; }
export interface CopyPayload {
  fileIds: readonly string[];
  fileStatus?: string | null;
  verifiedAt?: string | null;
  recordedAt?: string | null;
  [field: string]: unknown;
}
export interface ProgressPayload {
  durationTicks: string;
  positionTicks: string;
  playCount: number;
  played: boolean;
  /** A reset timestamp in HLC order (not a wall-clock ISO date). */
  resetAt?: Hlc | null;
  [field: string]: unknown;
}
export interface SubtitlePayload {
  sha256: string;
  [field: string]: unknown;
}
export interface WorkspacePayload {
  path: string;
  locked?: boolean;
  content: string;
  contentHash: string;
  baseHash?: string | null;
  /** Most recent distinct ancestor content hashes, capped at 64. */
  ancestors?: readonly string[];
}
export interface MessagePayload { status: "pending" | "processed"; [field: string]: unknown; }
export interface LeasePayload { holderDeviceId: string; expiresAt: number; }

export type SyncPlatformKind = "server" | "desktop" | "mobile";
export interface DeviceAcquireTarget {
  driveKey: string;
  channels: readonly string[];
}
export interface DevicePayload {
  v: 1;
  deviceId: string;
  label: string;
  platformKind: SyncPlatformKind;
  role: "primary" | "follower";
  /** Empty iff cannot execute acquisition orders locally (mobile is always []). */
  acquireTargets: readonly DeviceAcquireTarget[];
  /** Understands explicit cinema assignments and can be a handoff target. */
  cinemaProtocol?: 1;
  homeConnectorIds?: readonly string[];
  routingProtocol: 1;
  joinedAt: number;
  evictedAt?: number | null;
  evictedBy?: string | null;
}

interface SpecializedPayloads {
  title: TitlePayload;
  season: SeasonPayload;
  episode: EpisodePayload;
  copy: CopyPayload;
  progress: ProgressPayload;
  subtitle: SubtitlePayload;
  workspace: WorkspacePayload;
  drive: DrivePayload;
  msg: MessagePayload;
  lease: LeasePayload;
  device: DevicePayload;
}
export type SyncPayloads = SpecializedPayloads & Record<Exclude<SyncCollection, keyof SpecializedPayloads>, unknown>;

type Live<T> = SyncVersion<T> & { payload: T };

function score(a: string | number, b: string | number): number { return a < b ? -1 : a > b ? 1 : 0; }
function versionOrder(a: SyncVersion<unknown>, b: SyncVersion<unknown>): number {
  return compareHlc(a.hlc, b.hlc) || score(a.deviceId, b.deviceId);
}
function totalOrder(a: SyncVersion<unknown>, b: SyncVersion<unknown>): number {
  // Live wins exactly tied HLC/device, then canonical JSON breaks duplicate-writer ties.
  return versionOrder(a, b) || Number(b.deleted) - Number(a.deleted) ||
    score(canonicalJsonStringify(a.payload), canonicalJsonStringify(b.payload));
}
function greatest<T>(values: readonly T[], compare: (a: T, b: T) => number): T {
  return values.reduce((a, b) => compare(a, b) >= 0 ? a : b);
}
const union = (arrays: readonly (readonly string[])[]) => [...new Set(arrays.flat())].sort();
const coversSorted = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  (a === undefined ? b === undefined : a.every((value, i) => i === 0 || a[i - 1]! < value) &&
    (b ?? []).every(value => a.includes(value)));
const present = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isLive = <T>(value: SyncVersion<T>): value is Live<T> => !value.deleted && value.payload !== null;

function addPreferredStrings<T extends object>(latest: T, history: readonly Live<T>[], fields: Iterable<string>): T {
  const additions: [string, string][] = [];
  for (const field of fields) {
    for (const version of history) {
      const value: unknown = version.payload[field as keyof T];
      if (present(value)) { additions.push([field, value]); break; }
    }
  }
  return { ...latest, ...Object.fromEntries(additions) };
}

function titleTextFields(history: readonly Live<TitlePayload>[]): Set<string> {
  const latest = history[0]!.payload;
  return new Set(history.flatMap(({ payload }) => Object.keys(payload).filter(key =>
    typeof payload[key] === "string" && (latest[key] == null || typeof latest[key] === "string"),
  )));
}
function mergeTitle(history: readonly Live<TitlePayload>[]): TitlePayload {
  const latest = history[0]!.payload;
  // Like a register, not a set: the newest verified array (even []) replaces the entire list.
  const genres = history.find(v => v.payload.genres !== undefined)?.payload.genres;
  return {
    ...addPreferredStrings(latest, history, titleTextFields(history)),
    ...(genres ? { genres } : {}),
    ...(history.some(v => v.payload.aliases !== undefined) ? { aliases: union(history.map(v => v.payload.aliases ?? [])) } : {}),
  };
}
function mergeSeason(history: readonly Live<SeasonPayload>[]): SeasonPayload {
  // An ordinary empty ID means unknown. A calibration can also explicitly
  // disown a borrowed ID, even when a peer edits unrelated metadata offline.
  const epoch = greatest(history.map(v => v.payload.directoryEpoch ?? ""), score);
  const current = history.filter(v => (v.payload.directoryEpoch ?? "") === epoch);
  const result = { ...history[0]!.payload };
  const directory = current.find(v => present(v.payload.storageDirectoryId)) ?? current[0]!;
  if (directory.payload.storageDirectoryId === undefined) delete result.storageDirectoryId;
  else result.storageDirectoryId = directory.payload.storageDirectoryId;
  if (epoch) result.directoryEpoch = epoch;
  const totals = history.flatMap(v => typeof v.payload.totalEpisodes === "number" ? [v.payload.totalEpisodes] : []);
  if (totals.length) result.totalEpisodes = Math.max(...totals);
  const latestAired = history.map(v => v.payload.latestAiredEpisode).find(value => typeof value === "number");
  if (latestAired !== undefined) result.latestAiredEpisode = latestAired;
  // A legacy peer can update its drive and re-grade a caught-up season by
  // count alone. Keep the newest broadcast evidence across such edits.
  const broadcast = history.find(v => v.payload.broadcastStatus !== undefined)?.payload.broadcastStatus;
  if (broadcast !== undefined) result.broadcastStatus = broadcast;
  if (broadcast === "ongoing" && result.status === "completed") result.status = "active";
  return result;
}

function epochOrder(a: EpisodeStatePayload, b: EpisodeStatePayload): number {
  const left = a.copyEpoch ?? 0;
  const right = b.copyEpoch ?? 0;
  return typeof left === "number" && typeof right === "number" ? score(left, right)
    : typeof left !== typeof right ? score(typeof left, typeof right) : score(left, right);
}
const episodeReset = (payload: EpisodeStatePayload, hlc: Hlc) => payload.resetAt ?? (payload.deleted ? hlc : "");
function mergeEpisodes(history: readonly Live<EpisodePayload>[]): EpisodePayload {
  const byCode = new Map<string, Live<EpisodeStatePayload>[]>();
  for (const version of history) {
    for (const [code, payload] of Object.entries(version.payload.episodes)) {
      const entry = { ...version, payload };
      const states = byCode.get(code);
      if (states) states.push(entry);
      else byCode.set(code, [entry]);
    }
  }
  return { episodes: Object.fromEntries(Array.from(byCode, ([code, entries]) => {
    const resetAt = greatest(entries.map(v => episodeReset(v.payload, v.hlc)), score);
    const current = entries.filter(v => !v.payload.deleted && v.hlc >= resetAt);
    if (!current.length) {
      const latest = entries[0]!.payload;
      return [code, { ...latest, deleted: true, status: "missing", verifiedFileIds: [], resetAt } satisfies EpisodeStatePayload];
    }
    const latestEpoch = (current.find(v => v.payload.copyEpoch !== undefined) ?? current[0]!).payload;
    const era = current.filter(v => epochOrder(v.payload, latestEpoch) === 0);
    const winner = era[0]!.payload;
    return [code, { ...winner,
      status: era.some(v => v.payload.status === "obtained") ? "obtained" : winner.status,
      ...(resetAt ? { resetAt } : {}),
      ...(era.some(v => v.payload.verifiedFileIds !== undefined) ?
        { verifiedFileIds: union(era.map(v => v.payload.verifiedFileIds ?? [])) } : {}),
    } satisfies EpisodeStatePayload];
  })) };
}

function copyOrder(a: Live<CopyPayload>, b: Live<CopyPayload>): number {
  return Number(a.payload.fileIds.length > 0) - Number(b.payload.fileIds.length > 0) ||
    score(a.payload.verifiedAt ?? a.payload.recordedAt ?? "", b.payload.verifiedAt ?? b.payload.recordedAt ?? "") ||
    versionOrder(a, b) || score(canonicalJsonStringify(a.payload.fileIds), canonicalJsonStringify(b.payload.fileIds)) || totalOrder(a, b);
}
function mergeCopy(history: readonly Live<CopyPayload>[]): CopyPayload {
  const winner = greatest(history, copyOrder).payload;
  const identity = canonicalJsonStringify(winner.fileIds);
  const matching = history.filter(v => canonicalJsonStringify(v.payload.fileIds) === identity);
  const missing = matching.filter(v => v.payload.fileStatus === "missing_on_drive");
  if (!missing.length) return winner;
  const lastMissing = greatest(missing.map(v => v.payload.verifiedAt ?? ""), score);
  const verifiedPresent = matching.some(v => v.payload.fileStatus === "present" && (v.payload.verifiedAt ?? "") > lastMissing);
  return { ...winner, fileStatus: verifiedPresent ? "present" : "missing_on_drive" };
}

export function maxDecimalIntStrings(a: string, b: string): string {
  if (!/^[0-9]+$/.test(a) || !/^[0-9]+$/.test(b)) throw new TypeError("Expected unsigned decimal ticks");
  const left = a.replace(/^0+(?=\d)/, "");
  const right = b.replace(/^0+(?=\d)/, "");
  return left.length > right.length || (left.length === right.length && left >= right) ? left : right;
}
function progressCutoff(version: Live<ProgressPayload>): string {
  return greatest([version.payload.resetAt ?? "", version.hlc], score);
}
function mergeProgress(history: readonly Live<ProgressPayload>[]): ProgressPayload {
  const latest = history[0]!.payload;
  const resetAt = greatest(history.map(v => v.payload.resetAt ?? ""), score);
  const eligible = history.filter(v => progressCutoff(v) >= resetAt);
  return {
    ...latest,
    durationTicks: history.reduce((max, v) => maxDecimalIntStrings(max, v.payload.durationTicks), "0"),
    playCount: Math.max(...history.map(v => v.payload.playCount)),
    played: eligible.some(v => v.payload.played),
    positionTicks: eligible.reduce((max, v) => maxDecimalIntStrings(max, v.payload.positionTicks), "0"),
    ...(resetAt ? { resetAt } : {}),
  };
}

export interface WorkspaceConflict {
  conflictCopyPath: string;
  losingContent: string;
  losingHlc: Hlc;
  losingDeviceId: string;
}
const workspaceDescendsFrom = (next: WorkspacePayload, prev: WorkspacePayload): boolean =>
  next.baseHash === prev.contentHash || next.ancestors?.includes(prev.contentHash) === true;

/** An adapter creating a new document supplies its path on the returned payload. */
export function appendWorkspaceAncestor(
  prevPayload: WorkspacePayload | null | undefined, nextContent: string, nextContentHash: string,
): WorkspacePayload {
  if (prevPayload?.contentHash === nextContentHash) return prevPayload;
  return {
    path: prevPayload?.path ?? "", content: nextContent, contentHash: nextContentHash,
    baseHash: prevPayload?.contentHash ?? null,
    ancestors: prevPayload ? [...new Set([prevPayload.contentHash, ...(prevPayload.ancestors ?? [])])].slice(0, 64) : [],
  };
}

export function detectWorkspaceConflict(a: SyncEnvelope<WorkspacePayload>, b: SyncEnvelope<WorkspacePayload>): WorkspaceConflict | null {
  if (!isLive(a) || !isLive(b) || a.payload.contentHash === b.payload.contentHash ||
      workspaceDescendsFrom(a.payload, b.payload) || workspaceDescendsFrom(b.payload, a.payload)) return null;
  const losing = totalOrder(a, b) >= 0 ? b : a;
  const stem = (losing.payload.path.split("/").pop() ?? "").replace(/\.md$/i, "");
  const slug = stem.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "workspace";
  return { conflictCopyPath: `memories/${slug}-conflict-${deviceShortId(losing.deviceId)}.md`,
    losingContent: losing.payload.content, losingHlc: losing.hlc, losingDeviceId: losing.deviceId };
}

function workspaceHead(history: readonly Live<WorkspacePayload>[]): Live<WorkspacePayload> {
  // Honor causal edges even for legacy snapshots whose clocks are out of order.
  const superseded = new Set(history.flatMap(({ payload }) =>
    [payload.baseHash, ...(payload.ancestors ?? [])].filter(hash => hash && hash !== payload.contentHash),
  ));
  return history.find(entry => !superseded.has(entry.payload.contentHash)) ?? history[0]!;
}
export const mergeWorkspacePayload = (a: SyncEnvelope<WorkspacePayload>, b: SyncEnvelope<WorkspacePayload>) =>
  mergeSyncEnvelope("workspace", a, b).payload;

const CIDS = ["rootCid", "moviesCid", "tvCid", "animeCid"] as const;

function mergeDrive(history: readonly Live<DrivePayload>[]): DrivePayload {
  const cidWinner = addPreferredStrings(history[0]!.payload, history, CIDS);
  const credentials = greatest(history, (a, b) => score(a.payload.credentialEpoch, b.payload.credentialEpoch) || totalOrder(a, b)).payload;
  const { credential: _discard, ...rest } = cidWinner;
  return { ...rest, credentialEpoch: credentials.credentialEpoch,
    ...(credentials.credential === undefined ? {} : { credential: credentials.credential }) };
}

type DeviceEviction = DevicePayload & { evictedAt: number };
const hasDeviceEviction = (payload: DevicePayload): payload is DeviceEviction =>
  typeof payload.evictedAt === "number" && Number.isSafeInteger(payload.evictedAt);
const evictionOrder = (a: DeviceEviction, b: DeviceEviction) =>
  score(a.evictedAt, b.evictedAt) || score(a.evictedBy ?? "", b.evictedBy ?? "");

function mergeDevice(history: readonly Live<DevicePayload>[]): DevicePayload {
  const latest = history[0]!.payload;
  let first: DeviceEviction | undefined;
  for (const { payload } of history) {
    if (hasDeviceEviction(payload) && (!first || evictionOrder(payload, first) < 0)) first = payload;
  }
  return first ? { ...latest, evictedAt: first.evictedAt, evictedBy: first.evictedBy ?? null } : latest;
}

function snapshot<T>({ hlc, deviceId, deleted, payload }: SyncVersion<T>): SyncVersion<T> {
  return { hlc, deviceId, deleted, payload };
}

/**
 * Only prune a witness when a newer witness subsumes all its contributions.
 * Monotone dominance makes compaction safe before or after any future merge.
 * Incomparable evidence (e.g. an older high position vs. a newer low position)
 * must survive a seal/open so a subsequent reset can distinguish the two.
 */
function dominates(coll: SyncCollection, newest: SyncVersion<unknown>, older: SyncVersion<unknown>): boolean {
  if (!isLive(newest) || !isLive(older) || versionOrder(newest, older) <= 0) return false;
  const a = newest.payload;
  const b = older.payload;
  const stringsCover = (left: object, right: object, fields: Iterable<string>) => [...fields].every(field =>
    !present((right as Record<string, unknown>)[field]) || present((left as Record<string, unknown>)[field]));
  switch (coll) {
    case "title": {
      const left = a as TitlePayload, right = b as TitlePayload;
      return (right.genres === undefined || left.genres !== undefined) &&
        stringsCover(left, right, Object.keys(right)) && coversSorted(left.aliases, right.aliases);
    }
    case "season": {
      const left = a as SeasonPayload, right = b as SeasonPayload;
      return (left.totalEpisodes ?? -Infinity) >= (right.totalEpisodes ?? -Infinity) &&
        (right.broadcastStatus === undefined || left.broadcastStatus !== undefined) &&
        (right.latestAiredEpisode === undefined || typeof left.latestAiredEpisode === "number") &&
        ((left.directoryEpoch ?? "") > (right.directoryEpoch ?? "") ||
          ((left.directoryEpoch ?? "") === (right.directoryEpoch ?? "") &&
            stringsCover(left, right, ["storageDirectoryId"])));
    }
    case "episode": {
      const left = (a as EpisodePayload).episodes, right = (b as EpisodePayload).episodes;
      return Object.entries(right).every(([code, prev]) => {
        const next = Object.prototype.hasOwnProperty.call(left, code) ? left[code] : undefined;
        if (!next) return false;
        const nextReset = episodeReset(next, newest.hlc);
        if (nextReset < episodeReset(prev, older.hlc)) return false;
        if (prev.deleted || older.hlc < nextReset) return !next.deleted;
        // Keep explicit epoch announcements even when an unversioned snapshot supplies newer fields.
        return !next.deleted && epochOrder(next, prev) === 0 &&
          (prev.copyEpoch === undefined || next.copyEpoch !== undefined) &&
          (next.status === "obtained" || prev.status !== "obtained") && coversSorted(next.verifiedFileIds, prev.verifiedFileIds);
      });
    }
    case "progress": {
      const left = a as ProgressPayload, right = b as ProgressPayload;
      return (left.resetAt ?? "") >= (right.resetAt ?? "") && left.playCount >= right.playCount &&
        maxDecimalIntStrings(left.durationTicks, right.durationTicks) === left.durationTicks &&
        (progressCutoff({ ...older, payload: right }) < (left.resetAt ?? "") ||
          ((!right.played || left.played) && maxDecimalIntStrings(left.positionTicks, right.positionTicks) === left.positionTicks));
    }
    case "copy": {
      const left = a as CopyPayload, right = b as CopyPayload;
      return canonicalJsonStringify(left.fileIds) === canonicalJsonStringify(right.fileIds) &&
        left.fileStatus === right.fileStatus && (left.verifiedAt ?? "") >= (right.verifiedAt ?? "") &&
        copyOrder({ ...newest, payload: left }, { ...older, payload: right }) > 0;
    }
    case "drive": {
      const left = a as DrivePayload, right = b as DrivePayload;
      if (!isSyncDriveProvider(left.provider) || !isSyncDriveProvider(right.provider)) return false;
      return left.credentialEpoch >= right.credentialEpoch && stringsCover(left, right, CIDS);
    }
    case "workspace": {
      const left = a as WorkspacePayload, right = b as WorkspacePayload;
      return (left.contentHash === right.contentHash && (left.baseHash ?? null) === (right.baseHash ?? null)) ||
        workspaceDescendsFrom(left, right);
    }
    case "msg": return (b as MessagePayload).status !== "processed" || (a as MessagePayload).status === "processed";
    case "device": {
      const left = a as DevicePayload, right = b as DevicePayload;
      // Equal eviction times still have an independently ordered attribution.
      return !hasDeviceEviction(right) || (hasDeviceEviction(left) && evictionOrder(left, right) <= 0);
    }
    default: return false;
  }
}

export type NormalizedTitlePayload<T> = T extends object ? Omit<T, "genres"> & { genres?: number[] } : T;

// Normalize the witnesses as well as the head so bad old fields cannot survive compaction
// (including the single-winner and exactly-tied paths) or be treated as preferred strings.
export function normalizeTitleEnvelope<T>(envelope: SyncEnvelope<T>): SyncEnvelope<NormalizedTitlePayload<T>> {
  const clean = (v: SyncVersion<T>): SyncVersion<NormalizedTitlePayload<T>> => {
    if (!v.payload || typeof v.payload !== "object" || !("genres" in v.payload)) {
      return v as SyncVersion<NormalizedTitlePayload<T>>;
    }
    return { ...v, payload: withTitleGenres(v.payload) as NormalizedTitlePayload<T> };
  };
  const head = clean(envelope);
  return {
    ...head,
    logicalKey: envelope.logicalKey,
    ...(envelope.mergeState ? { mergeState: envelope.mergeState.map(clean) } : {}),
  };
}

export function mergeSyncEnvelope<C extends SyncCollection>(coll: C, a: SyncEnvelope<SyncPayloads[C]>, b: SyncEnvelope<SyncPayloads[C]>): SyncEnvelope<SyncPayloads[C]> {
  if (coll === "device") {
    assertDeviceNotTombstoned(a);
    assertDeviceNotTombstoned(b);
  }
  if (a.logicalKey !== b.logicalKey) throw new TypeError("Cannot merge different sync entities");
  if (!isJoinedSyncCollection(coll)) return totalOrder(a, b) >= 0 ? a : b;
  if (coll === "title") {
    a = normalizeTitleEnvelope(a) as SyncEnvelope<SyncPayloads[C]>;
    b = normalizeTitleEnvelope(b) as SyncEnvelope<SyncPayloads[C]>;
  }
  if (canonicalJsonStringify(a) === canonicalJsonStringify(b) && !(coll === "title" && a.mergeState)) return a;

  const values = [...(a.mergeState ?? [snapshot(a)]), ...(b.mergeState ?? [snapshot(b)])];
  const distinct = new Map(values.map(value => [canonicalJsonStringify(value), value]));
  const history = [...distinct.values()].sort((left, right) => totalOrder(right, left));
  const tombstone = history.find(value => value.deleted);
  const relevant = history.filter(value => value === tombstone ||
    (!value.deleted && (!tombstone || versionOrder(value, tombstone) >= 0)));
  const state = relevant.filter((older, i) => !relevant.slice(0, i).some(newer => dominates(coll, newer, older)));
  const winner = state[0]!;
  const live = state.filter(isLive);
  let selected: SyncVersion<unknown> = winner;
  let payload: unknown = winner.payload;
  if (!winner.deleted && live.length > 1) {
    switch (coll) {
      case "title": payload = mergeTitle(live as Live<TitlePayload>[]); break;
      case "season": payload = mergeSeason(live as Live<SeasonPayload>[]); break;
      case "episode": payload = mergeEpisodes(live as Live<EpisodePayload>[]); break;
      case "copy": payload = mergeCopy(live as Live<CopyPayload>[]); break;
      case "progress": payload = mergeProgress(live as Live<ProgressPayload>[]); break;
      case "workspace": selected = workspaceHead(live as Live<WorkspacePayload>[]); payload = selected.payload; break;
      case "drive": payload = mergeDrive(live as Live<DrivePayload>[]); break;
      case "device": payload = mergeDevice(live as Live<DevicePayload>[]); break;
      case "msg": if (live.some(v => (v.payload as MessagePayload).status === "processed")) {
        payload = { ...(payload as MessagePayload), status: "processed" };
      } break;
    }
  }
  return { logicalKey: a.logicalKey, ...snapshot(selected), payload: payload as SyncPayloads[C] | null,
    ...(state.length > 1 ? { mergeState: state } : {}) };
}
