import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import {
  normalizePlaybackWriterKey, playbackWriterKeyString, readLocalSubtitleFile, resolveLocalSubtitleFilePath, resolveLocalSubtitlesRootDir, writeSyncedLocalSubtitleFile,
  type SyncProjectionCommit, type SyncProjectionRow, type SyncStateRow, type SyncStateWrite, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, appendWorkspaceAncestor, canonicalJsonStringify, compareHlc, isHlc, isPrimaryMobileSettingKey, isSyncCollection, mergeSyncEnvelope,
  CUE_AUTO_RECOMMENDATIONS_PREFERENCE, cinemaPreferenceKey, isCueAutoRecommendationsKey, leaseLogicalKey, supportsCuePreferenceV1,
  HOST_REMOTE_ENDPOINTS_SETTING_KEY, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY, cueQueryKey, normalizeGenreIds, parseCueQuery,
  type DevicePayload, type DrivePayload, type EpisodePayload, type LeaseGrant, type LeasePayload, type LocalSyncRecord, type PlaybackProgressPayload, type ProgressPayload,
  type SyncApplyBatch, type SyncCheckpoint, type SyncCollection, type SyncEnvelope, type SyncPushReceipt,
  type SyncStorageAdapter, type SyncVersion, type WorkspacePayload, type SeasonPayload,
} from "@media-track/workflow/sync";
import { CONFIG_KEY, Projection, entity, isShareablePublicConnector, projectEpisodeChanges, wireHash } from "./projection";
import { objectValue } from "./drive-policy";
import { applyWorkspaceProjection } from "./workspace";
import { householdKey, referencesOf, sourceWrites, withoutDriveCredentials } from "./partition";

const payloadHash = (payload: unknown) => wireHash(canonicalJsonStringify(payload));
const envelopeHash = (envelope: SyncEnvelope) => payloadHash(envelope);
const writerKey = (accountId: string, payload: unknown) =>
  playbackWriterKeyString(normalizePlaybackWriterKey({ ...payload as PlaybackProgressPayload, accountId }));

// Normalize SQL scalars only for merge/projection. Rewriting the stored
// envelope would change its CAS hash and mark an acknowledged echo dirty.
function progressVersion<T extends SyncVersion<unknown>>(version: T): T {
  if (version.deleted) return version;
  const payload = objectValue(version.payload);
  const { positionTicks, durationTicks, played } = payload;
  if (typeof positionTicks === "string" && typeof durationTicks === "string" && typeof played === "boolean") return version;
  if (typeof played !== "boolean" && played !== 0 && played !== 1) throw new Error("Invalid synced playback flag");
  return { ...version, payload: { ...payload, played: Boolean(played),
    positionTicks: Number.isSafeInteger(positionTicks) ? String(positionTicks) : positionTicks,
    durationTicks: Number.isSafeInteger(durationTicks) ? String(durationTicks) : durationTicks,
  } };
}

function progressForMerge(envelope: SyncEnvelope): SyncEnvelope<ProgressPayload> {
  const head = progressVersion(envelope);
  return (head.mergeState ? { ...head, mergeState: head.mergeState.map(progressVersion) } : head) as SyncEnvelope<ProgressPayload>;
}

// Reserve headroom below the sync mailbox record and serialized-state quotas so
// optional title genre backfills defer before displacing user-authored edits.
const SYNC_QUOTA_DEFER_RECORD_COUNT = 45_000;
const SYNC_QUOTA_DEFER_ENVELOPE_BYTES = 56 * 1024 * 1024;

function withoutGenresObject(payload: unknown): Record<string, unknown> {
  const { genres: _genres, ...rest } = objectValue(payload);
  return rest;
}
const withoutGenres = (payload: unknown): string => canonicalJsonStringify(withoutGenresObject(payload));

function isOptionalGenreFill(previousPayload: unknown, nextPayload: unknown): boolean {
  return normalizeGenreIds(objectValue(previousPayload).genres) === undefined &&
    normalizeGenreIds(objectValue(nextPayload).genres) !== undefined;
}

function nearSyncQuota(states: ReadonlyMap<string, SyncStateRow>): boolean {
  if (states.size >= SYNC_QUOTA_DEFER_RECORD_COUNT) return true;
  let bytes = 0;
  for (const row of states.values()) {
    bytes += Buffer.byteLength(row.envelopeJson, "utf8");
    if (bytes >= SYNC_QUOTA_DEFER_ENVELOPE_BYTES) return true;
  }
  return false;
}
const decoded = new WeakMap<SyncStateRow, SyncEnvelope>();
function decode(row: SyncStateRow): SyncEnvelope {
  let value = decoded.get(row);
  if (!value) {
    value = JSON.parse(row.envelopeJson) as SyncEnvelope;
    decoded.set(row, value);
  }
  return value;
}
const updatedAt = (hlc: string) => new Date(Number(hlc.slice(0, 15))).toISOString();
const rank: Partial<Record<SyncCollection, number>> = { drive: 0, title: 1, season: 2, connector: 3, connector_secret: 4, setting: 6 };
const UNPROJECTED = null;
// The 2027.01.01 phone chooses the first published target for automatic
// dispatch. This order is independent of the host's local drive preferences.
const LEGACY_ACQUIRE_PROVIDERS = new Set(["115", "123", "guangya", "quark", "tianyi", "uc"]);
const retiredPreferences = new Set(["daily_sweep_times", "patrol_concurrency", "subtitle_preference", "virtual_emby_enabled"]);
const primaryMobileRecord = (coll: string, key: string) => coll === "setting" && isPrimaryMobileSettingKey(key);
// Each seat writes these under its own `personal:<slot>:` key. The household
// value is the newest one by HLC, so a phone, a desktop and the host converge.
const personalSettings = new Set(["quality_preference", "preferred_language", "cue_auto_recommendations"]);
const personal = (coll: string, key: string) => coll === "progress" || (coll === "setting" && personalSettings.has(householdKey(key)));
const ownerMergeCollections = new Set<SyncCollection>(["title", "season", "episode", "copy", "subtitle", "workspace", "drive"]);
const hostPublished = (coll: string, key: string) =>
  coll === "drive" || coll === "connector" || coll === "connector_secret" || coll === "memory" ||
  (coll === "setting" && (key === "agent_memory_enabled" || key === "drive_order" || isPrimaryMobileSettingKey(key)));

export class SyncLocalRaceError extends Error {
  constructor() { super("Local data changed during sync; retry the cycle"); }
}

/** Commit a runtime-authored record without advancing the feed cursor. A CAS
 * receipt and its local execution metadata must become visible together. */
export async function commitRuntimeRecord(input: {
  repo: WorkflowRepository; accountId: string; expectedConfig: string;
  nextConfig?: string; coll: "device" | "lease" | "setting"; envelope: SyncEnvelope;
  prior?: SyncStateRow | undefined; remoteRev: number; acknowledged: boolean;
}): Promise<void> {
  const { repo, accountId, expectedConfig, nextConfig, coll, envelope, prior, remoteRev, acknowledged } = input;
  const expected = await repo.readSyncProjection?.(accountId);
  const configRow = expected?.account_settings.find(row => row.key === CONFIG_KEY);
  if (!expected || !configRow || configRow.value !== expectedConfig) throw new SyncLocalRaceError();
  const localHash = envelopeHash(envelope);
  const changes: SyncProjectionCommit["changes"] = nextConfig === undefined ? [] : [{
    table: "account_settings", before: configRow, after: { ...configRow, value: nextConfig },
  }];
  if (!await repo.commitSyncProjection?.({ accountId, expected, changes, states: [{
    accountId, coll, logicalKey: envelope.logicalKey, remoteRev, localHash, projectionHash: null,
    pushedHash: acknowledged ? localHash : prior?.pushedHash ?? null, envelopeJson: canonicalJsonStringify(envelope),
    updatedAt: updatedAt(envelope.hlc), expectedLocalHash: prior?.localHash ?? null,
  }] })) throw new SyncLocalRaceError();
}

/** The SQL backends implement the same guarded transaction over the live tables,
 * full envelopes, and the page cursor. Subtitle bytes are written before that
 * transaction except on viewers, which hydrate verified files on first read. */
export class RepositorySyncAdapter implements SyncStorageAdapter {
  private projection!: Projection;
  private states = new Map<string, SyncStateRow>();
  private readonly waiting = new Map<string, Set<string>>();
  private readonly personalIds = new Set<string>();
  private checkpoint!: SyncCheckpoint;
  private readonly rootDir: string;
  private origins: ReturnType<typeof referencesOf> = [];

  constructor(private readonly repo: WorkflowRepository, private readonly accountId: string,
    private readonly deviceId: string, private readonly options?: { rootDir?: string; configGeneration?: number; vaultId?: string;
      managed?: { role: "host" | "viewer" | "standby"; now: () => number; pullOnly?: boolean; ownerVerified?: boolean; surface?: "desktop" | "nas" };
      onAccountChange?: () => void;
      onSubtitleChange?: () => void;
      onHostEndpointChange?: () => void;
      primaryMobileSettings?: (previousRuns: unknown, previousFeed?: unknown) => Promise<ReadonlyMap<string, string>> }) {
    if (!repo.readSyncProjection || !repo.commitSyncProjection || !repo.listSyncStateRecords || !repo.markSyncStatePushed) {
      throw new Error("Repository does not support Mediary Sync");
    }
    this.rootDir = options?.rootDir ?? resolveLocalSubtitlesRootDir();
  }

  async loadCheckpoint(): Promise<SyncCheckpoint> {
    const [rows, states] = await Promise.all([this.repo.readSyncProjection!(this.accountId), this.repo.listSyncStateRecords!(this.accountId)]);
    this.projection = new Projection(this.accountId, rows);
    if (this.options?.managed) this.origins = referencesOf(states).filter(r => r.coll === "drive" || personal(r.coll, r.key));
    this.states = new Map(states.flatMap(row => isSyncCollection(row.coll) ? [[entity(row.coll, row.logicalKey), row]] : []));
    this.waiting.clear();
    this.personalIds.clear();
    for (const [id, row] of this.states) this.indexState(id, row);
    const config = this.config();
    let hlc = isHlc(config.hlc) ? config.hlc : null;
    for (const row of this.states.values()) {
      const envelope = decode(row);
      for (const clock of [envelope.hlc, ...(envelope.mergeState ?? []).map(v => v.hlc)]) if (isHlc(clock) && (!hlc || clock > hlc)) hlc = clock;
    }
    // A rejected upload may be the only copy of a pending local removal.
    // The current host has no reason to re-publish an unchanged drive.
    // Re-read the mailbox as a viewer to recover those mirrors while
    // preserving unacknowledged playback and preference edits.
    const restoreMirrors = config.enabled && this.options?.managed?.role !== "host" &&
      [...this.states.values()].some(row => row.remoteRev > 0 && row.localHash !== row.pushedHash &&
        hostPublished(row.coll, row.logicalKey) &&
        !(row.coll === "drive" && this.projection.driveMode(row.logicalKey) === "local_override"));
    const cursor = restoreMirrors ? 0 : Number(config.cursor ?? 0);
    const incarnation = typeof config.incarnation === "string" ? config.incarnation : null;
    this.checkpoint = { cursor, hlc, incarnation };
    const writes: SyncStateWrite[] = [];
    const current = this.projection.collect();
    const nextClock = () => (hlc = advanceHlcLocal(hlc, this.options?.managed?.now() ?? Date.now(), this.deviceId));
    const mobileSettings = this.canAuthorMobileSettings() ? this.options!.primaryMobileSettings! : undefined;
    if (mobileSettings) {
      // Managed hosts previously kept the executor only in hostOrders(). Publish
      // the same usable targets, narrowed to drives shared with this cinema.
      // The signed owner pointer, never this profile, assigns the host role.
      const surface = this.options?.managed?.surface;
      if (surface && this.canAuthor("device", this.deviceId)) {
        const prior = this.states.get(entity("device", this.deviceId));
        const prev = prior && decode(prior);
        const previous = prev?.payload as DevicePayload | undefined;
        const acquireTargets = [...current.values()].flatMap(item => {
          if (item.coll !== "drive" || item.row?.status !== "active") return [];
          const drive = item.payload as DrivePayload;
          return drive.credential && !drive.frozen ? [{ driveKey: item.key, channels: [drive.provider] }] : [];
        }).sort((a, b) => Number(LEGACY_ACQUIRE_PROVIDERS.has(b.channels[0]!)) -
          Number(LEGACY_ACQUIRE_PROVIDERS.has(a.channels[0]!)) || a.driveKey.localeCompare(b.driveKey));
        const payload: DevicePayload = { v: 1, deviceId: this.deviceId, role: "primary", routingProtocol: 1,
          platformKind: surface === "nas" ? "server" : "desktop", label: previous?.label ?? "",
          joinedAt: previous?.joinedAt ?? this.options!.managed!.now(), acquireTargets };
        if (previous?.evictedAt == null && (!prev || prev.deviceId !== this.deviceId ||
            payloadHash(prev.payload) !== payloadHash(payload))) {
          const envelope = { logicalKey: this.deviceId, hlc: nextClock(), deviceId: this.deviceId, deleted: false, payload };
          writes.push(this.state("device", envelope, UNPROJECTED, prior, prior?.remoteRev ?? 0, prior?.pushedHash ?? null));
        }
      }
      const activeRow = this.states.get(entity("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY));
      const lastActive = activeRow && decode(activeRow);
      const previousRuns = lastActive?.deviceId === this.deviceId && !lastActive.deleted ? lastActive.payload : null;
      const feedRow = this.states.get(entity("setting", MOBILE_FEED_DIGEST_SETTING_KEY));
      const lastFeed = feedRow && decode(feedRow);
      const previousFeed = lastFeed?.deviceId === this.deviceId && !lastFeed.deleted ? lastFeed.payload : null;
      for (const [key, value] of await mobileSettings(previousRuns, previousFeed)) {
        if (!isPrimaryMobileSettingKey(key)) continue;
        const prior = this.states.get(entity("setting", key));
        const prev = prior && decode(prior);
        const payload = { value };
        const baseline = payloadHash(payload);
        // Unlike editable preferences, snapshots never materialize in the
        // account_settings projection or feed Web's own settings readers.
        if (prev?.deviceId === this.deviceId && !prev.deleted && baseline === prior?.projectionHash) continue;
        if (prior && prev?.deviceId === this.deviceId && !prev.deleted && baseline === payloadHash(prev.payload)) {
          writes.push({ ...prior, projectionHash: baseline, expectedLocalHash: prior.localHash });
        } else {
          const envelope = { logicalKey: key, hlc: nextClock(), deviceId: this.deviceId, deleted: false, payload };
          writes.push(this.state("setting", envelope, baseline, prior, prior?.remoteRev ?? 0, prior?.pushedHash ?? null));
        }
      }
    }
    const changedEpisodes = new Map<SyncStateWrite, string>();
    const preservePlaybackWriterKeys: string[] = [];
    const household = this.household();
    const imports = new Map(this.origins.filter(r => r.origin === "local" && personal(r.coll, r.key))
      .map(r => [r.coll + "\0" + r.key, r.sourceRevision]));
    let nearQuota: boolean | undefined;
    for (const [id, data] of current) {
      const scoped = this.options?.managed && personal(data.coll, data.key);
      const key = scoped ? `personal:${this.deviceId}:${data.key}` : data.key;
      const prior = this.states.get(entity(data.coll, key));
      if (!this.canAuthor(data.coll, key) && !this.canAuthorMergeInsert(data.coll, key, prior)) continue;
      let projectionHash = payloadHash(data.payload);
      if (scoped && !prior && (household.get(id)?.baseline === projectionHash ||
          (this.options?.managed?.role !== "host" && imports.get(id) === projectionHash))) continue;
      const previous = prior && decode(prior);
      const override = data.coll === "drive" && this.projection.driveMode(data.key) === "local_override";
      let prev = previous && override ? scrubOwnDriveCredentials(previous, this.deviceId) : previous;
      if (prior && prev && (projectionHash === prior.projectionHash ||
          (override && !prev.deleted && driveMetadataHash(prev.payload) === driveMetadataHash(data.payload)))) {
        if (prev !== previous || projectionHash !== prior.projectionHash) {
          // An opt-out changes the local projection baseline, not peer credentials.
          writes.push(this.state(data.coll, prev, projectionHash, prior, prior.remoteRev, prior.pushedHash));
        }
        continue;
      }
      // Leave the baseline untouched so a deferred optional fill can retry after quota frees up.
      // Explicit clears ([16] -> []) and edits to verified genres are never deferred.
      if (data.coll === "title" && prior && prev && !prev.deleted &&
          withoutGenres(data.payload) === withoutGenres(prev.payload) &&
          isOptionalGenreFill(prev.payload, data.payload) &&
          (nearQuota ??= nearSyncQuota(this.states))) continue;
      const clock = nextClock();
      let payload = data.payload;
      if (data.coll === "workspace") {
        const next = payload as WorkspacePayload;
        payload = { ...appendWorkspaceAncestor(prev?.payload as WorkspacePayload | null | undefined, next.content, next.contentHash), path: data.key, ...(next.locked !== undefined ? { locked: next.locked } : {}) };
      } else if (data.coll === "progress") {
        if (prev) prev = progressForMerge(prev);
        const current = payload as ProgressPayload;
        const previous = (household.get(id)?.envelope.payload ?? prev?.payload) as ProgressPayload | null | undefined;
        // A new epoch cuts off both watched and high-water position witnesses.
        const reset = previous && (current.played !== previous.played || BigInt(current.positionTicks) < BigInt(previous.positionTicks));
        const resetAt = reset ? clock : current.resetAt ?? previous?.resetAt ?? (!previous && current.played ? clock : null);
        if (resetAt !== current.resetAt) {
          payload = { ...current, resetAt };
          projectionHash = payloadHash(payload);
          this.projection.apply("progress", { logicalKey: data.key, hlc: clock, deviceId: this.deviceId, deleted: false, payload }, data);
          preservePlaybackWriterKeys.push(writerKey(this.accountId, payload));
        }
      } else if (data.coll === "season" && prev?.payload) {
        // A later acquisition can replace the whole season record. Its folder
        // belongs to the last epoch this device actually observed.
        const epoch = (prev.payload as SeasonPayload).directoryEpoch;
        const season = payload as SeasonPayload;
        if (epoch && !season.directoryEpoch) payload = { ...season, directoryEpoch: epoch };
      } else if (data.coll === "episode") {
        payload = projectEpisodeChanges(payload as EpisodePayload, prev?.payload as EpisodePayload | null, clock);
      }
      const authored: SyncEnvelope = { logicalKey: key, hlc: clock, deviceId: this.deviceId, deleted: false, payload };
      // Managed personal progress slots are single-author snapshots. Avoid
      // merging against an older local slot so switching to a shorter edition
      // publishes the exact resolved duration instead of carrying mergeState.
      let envelope: SyncEnvelope;
      if (scoped && data.coll === "progress") {
        envelope = authored;
      } else if (prev) {
        envelope = mergeSyncEnvelope(data.coll, prev, authored);
      } else {
        envelope = authored;
      }
      const write = this.state(data.coll, envelope, projectionHash, prior, prior?.remoteRev ?? 0, prior?.pushedHash ?? null);
      writes.push(write);
      if (data.coll === "episode" && payloadHash(payload) !== projectionHash) {
        this.projection.apply("episode", authored, data);
        changedEpisodes.set(write, id);
      }
    }
    if (changedEpisodes.size) {
      const projected = this.projection.collect();
      for (const [write, id] of changedEpisodes) write.projectionHash = payloadHash(projected.get(id)!.payload);
    }
    for (const [id, prior] of this.states) {
      if (!isSyncCollection(prior.coll) || prior.coll === "lease" || prior.coll === "device" || current.has(id) || prior.projectionHash == null ||
          !this.canAuthor(prior.coll, prior.logicalKey) || primaryMobileRecord(prior.coll, prior.logicalKey)) continue;
      if (this.options?.managed && current.has(entity(prior.coll, householdKey(prior.logicalKey)))) continue;
      const prev = decode(prior);
      if (prev.deleted) continue;
      writes.push(this.state(prior.coll, { logicalKey: prior.logicalKey, hlc: nextClock(), deviceId: this.deviceId, deleted: true, payload: null }, null,
        prior, prior.remoteRev, prior.pushedHash));
    }
    if (writes.length || this.projection.changes().length) {
      await this.commit(writes, { cursor, hlc, incarnation }, undefined, preservePlaybackWriterKeys);
    }
    return this.checkpoint;
  }

  private config(): Record<string, unknown> {
    const config = JSON.parse(this.projection.settings.get(CONFIG_KEY) ?? "{}") as Record<string, unknown>;
    if (this.options?.configGeneration !== undefined && (!config.enabled ||
        (config.configGeneration ?? 0) !== this.options.configGeneration || config.vaultId !== this.options.vaultId)) {
      throw new SyncLocalRaceError();
    }
    return config;
  }

  private canAuthorMobileSettings(): boolean {
    const config = this.config();
    return config.enabled === true && this.options?.managed?.role === "host" &&
      this.options?.primaryMobileSettings !== undefined;
  }

  // Pulling a mirrored setting must not make this device an author. Apply
  // this rule to local edits, tombstones, pre-upgrade dirty rows AND merges.
  private canAuthor(coll: string, key: string): boolean {
    const managed = this.options?.managed;
    if (managed) {
      if (managed.pullOnly || coll === "muse_msg" || coll === "muse_thread") return false;
      // Short-lived subtitle commands have direct CAS receipts. Never merge
      // or replay an expired query during a later sync or after a handoff.
      if (coll === "setting" && key.startsWith("subtitle:")) return false;
      if (coll === "setting" && key === cueQueryKey(this.deviceId)) return true;
      if (personal(coll, key)) return key.startsWith(`personal:${this.deviceId}:`);
      if (managed.role !== "host") return false;
    }
    if (coll === "setting") {
      if (retiredPreferences.has(key)) return false;
      if (isPrimaryMobileSettingKey(key)) return this.canAuthorMobileSettings();
    }
    if (!hostPublished(coll, key)) return true;
    const config = this.config();
    return !config.enabled || this.options?.managed?.role === "host";
  }

  private canAuthorMergeInsert(coll: string, key: string, prior?: SyncStateRow): boolean {
    const managed = this.options?.managed;
    if (!managed || managed.pullOnly || managed.role === "host" || managed.ownerVerified !== true || managed.surface !== "desktop") return false;
    if (!ownerMergeCollections.has(coll as SyncCollection) || personal(coll, key)) return false;
    if (prior && (prior.remoteRev !== 0 || decode(prior).deleted)) return false;
    return true;
  }

  // Each slot owns only its own progress CAS. The SQL view joins all slots
  // using the portable resetAt rules without echoing another slot's edit.
  private household(batch?: SyncApplyBatch) {
    const view = new Map<string, { envelope: SyncEnvelope; baseline: string | null | undefined }>();
    if (!this.options?.managed) return view;
    const incoming = new Set(batch?.records.map(r => entity(r.coll, r.envelope.logicalKey)));
    const add = (coll: string, value: SyncEnvelope, baseline?: string | null) => {
      if (coll !== "progress" && coll !== "setting" || !personal(coll, value.logicalKey)) return;
      const logicalKey = householdKey(value.logicalKey);
      // Same rule as the portable `resolveCueAutoRecommendations`: only a live
      // seat record counts; a left seat's tombstone or a bare key never wins.
      if (coll === "setting" && logicalKey === CUE_AUTO_RECOMMENDATIONS_PREFERENCE &&
          (value.deleted || !isCueAutoRecommendationsKey(value.logicalKey))) return;
      const id = entity(coll, logicalKey);
      const prior = view.get(id)?.envelope;
      const next = { ...(coll === "progress" ? progressForMerge(value) : value), logicalKey };
      const envelope = prior ? mergeSyncEnvelope(coll, prior, next) : next;
      view.set(id, { envelope, baseline });
    };
    for (const id of this.personalIds) if (!incoming.has(id)) {
      const r = this.states.get(id)!;
      add(r.coll, decode(r), r.projectionHash);
    }
    for (const r of batch?.records ?? []) add(r.coll, r.envelope);
    return view;
  }

  private state(coll: SyncCollection, envelope: SyncEnvelope, projectionHash: string | null,
    prior: SyncStateRow | undefined, remoteRev: number, pushedHash: string | null): SyncStateWrite {
    const envelopeJson = canonicalJsonStringify(envelope);
    const row = { accountId: this.accountId, coll, logicalKey: envelope.logicalKey, remoteRev, localHash: wireHash(envelopeJson),
      pushedHash, envelopeJson, updatedAt: updatedAt(envelope.hlc), projectionHash, expectedLocalHash: prior?.localHash ?? null };
    decoded.set(row, envelope);
    return row;
  }

  async getLocalRecord(coll: SyncCollection, logicalKey: string): Promise<LocalSyncRecord | null> {
    const row = this.mergeCandidate(coll, logicalKey);
    if (!row) return null;
    const record = localRecord(coll, row);
    return coll === "progress" ? { ...record, envelope: progressForMerge(record.envelope) } : record;
  }

  private mergeCandidate(coll: SyncCollection, logicalKey: string): SyncStateRow | undefined {
    if (!this.canAuthor(coll, logicalKey)) return undefined;
    const row = this.states.get(entity(coll, logicalKey));
    // A clean local override is a metadata mirror, not a second credential
    // author. Joining its scrubbed history into every new remote credential
    // would generate a spurious push (and a credential echo on the Primary).
    if (row && coll === "drive" && row.pushedHash === row.localHash && this.projection.driveMode(logicalKey) === "local_override") return undefined;
    return row;
  }

  async listDirtyRecords(): Promise<LocalSyncRecord[]> {
    const dirty: LocalSyncRecord[] = [];
    const projected = this.projection.collect();
    for (const [id, row] of this.states) if (isSyncCollection(row.coll) && row.localHash !== row.pushedHash) {
      const mergeInsert = this.canAuthorMergeInsert(row.coll, row.logicalKey, row);
      if (!this.canAuthor(row.coll, row.logicalKey) && !mergeInsert) continue;
      const record = localRecord(row.coll, row);
      if (mergeInsert && (record.remoteRev !== 0 || record.envelope.deleted || record.envelope.deviceId !== this.deviceId || record.envelope.mergeState)) continue;
      if (this.options?.managed && row.coll === "setting" && row.logicalKey === cueQueryKey(this.deviceId) && !record.envelope.deleted) {
        const hostId = objectValue(this.config().cinema).hostId;
        const value = objectValue(record.envelope.payload).value;
        if (typeof hostId !== "string" || !hostId || hostId === this.deviceId ||
            !parseCueQuery(value, hostId, this.options.managed.now())) continue;
      }
      // An older Worker answers 403 for a viewer's seat switch and would fail
      // the whole batch (progress included). Hold it until the current host's
      // live ticket advertises the rule again, e.g. after a handoff or downgrade.
      if (this.options?.managed && this.options.managed.role !== "host" && row.coll === "setting" &&
          row.logicalKey === cinemaPreferenceKey(this.deviceId, CUE_AUTO_RECOMMENDATIONS_PREFERENCE) && !this.hostSupportsCuePreference()) continue;
      // A pre-upgrade dirty row must not leak credentials even if it no longer
      // has a projection baseline from which to author a tombstone.
      if (!record.envelope.deleted && (row.coll === "connector" || row.coll === "connector_secret")) {
        if (!projected.has(id)) continue;
        if (row.coll === "connector" && !isShareablePublicConnector(objectValue(record.envelope.payload))) continue;
        if (row.coll === "connector_secret" && objectValue(projected.get(id)?.payload).origin !== objectValue(record.envelope.payload).origin) continue;
      }
      dirty.push(record);
    }
    return dirty;
  }

  private hostSupportsCuePreference(): boolean {
    const config = this.config();
    const hostId = objectValue(config.cinema).hostId;
    const epoch = this.options?.configGeneration ?? config.configGeneration;
    const lease = this.states.get(entity("lease", leaseLogicalKey("patrol")));
    if (typeof hostId !== "string" || !hostId || typeof epoch !== "number" || !lease) return false;
    const ticket = decode(lease);
    return !ticket.deleted && supportsCuePreferenceV1(ticket.payload, hostId, epoch);
  }

  async markPushed(receipt: SyncPushReceipt): Promise<void> {
    const expectedConfig = this.projection.settings.get(CONFIG_KEY);
    if (!expectedConfig || !await this.repo.markSyncStatePushed!({ accountId: this.accountId, ...receipt, expectedConfig })) {
      throw new SyncLocalRaceError();
    }
    const row = this.states.get(entity(receipt.coll, receipt.logicalKey));
    if (row) Object.assign(row, { remoteRev: receipt.remoteRev, pushedHash: receipt.pushedHash });
    if (receipt.coll === "subtitle" && receipt.remoteRev > 0) {
      try { this.options?.onSubtitleChange?.(); } catch { /* Best-effort notification only. */ }
    }
  }

  private storedTitle(id: string) {
    const row = this.states.get(id);
    return row?.coll === "title" && !decode(row).deleted;
  }

  private waitFor(parent: string, id: string) {
    let children = this.waiting.get(parent);
    if (!children) this.waiting.set(parent, children = new Set());
    children.add(id);
  }

  private indexState(id: string, row: SyncStateRow) {
    if (this.options?.managed && personal(row.coll, row.logicalKey)) this.personalIds.add(id);
    if (row.projectionHash !== UNPROJECTED || !isSyncCollection(row.coll) || !deferredCollections.has(row.coll) ||
        primaryMobileRecord(row.coll, row.logicalKey) || decode(row).deleted) return;
    const parent = this.projection.missingParent(row.coll, decode(row), key => this.storedTitle(key));
    // A title without seasons is materialized lazily by Projection.apply("season").
    if (parent || row.coll !== "title" && row.coll !== "setting") this.waitFor(parent ?? "", id);
  }

  // Either author can win the envelope's clock. Join all local witnesses
  // with prior history once to isolate the new peer contribution.
  private localProgress(envelope: SyncEnvelope) {
    const { logicalKey, mergeState } = progressForMerge(envelope);
    if (!mergeState) return envelope.deviceId === this.deviceId ? envelope : undefined;
    const own = mergeState.filter(v => v.deviceId === this.deviceId);
    if (!own.length) return undefined;
    const head = { ...own[0]!, logicalKey };
    const prior = this.states.get(entity("progress", logicalKey));
    const update = own.length === 1 ? head : { ...head, mergeState: own };
    return mergeSyncEnvelope("progress", prior ? progressForMerge(decode(prior)) : head, update);
  }

  async applyRemoteBatch(batch: SyncApplyBatch): Promise<void> {
    const incoming = new Map(batch.records.map(record => [entity(record.coll, record.envelope.logicalKey), record]));
    for (const record of incoming.values()) if (record.expectedLocalHash !==
      (this.mergeCandidate(record.coll, record.envelope.logicalKey)?.localHash ?? null)) throw new SyncLocalRaceError();
    const current = this.projection.collect();
    const pending = new Map<string, { coll: SyncCollection; envelope: SyncEnvelope }>();
    // Wake only children of this page's parents. Set iteration visits newly
    // added seasons too, so their copies and episodes land in this same CAS.
    const parents = new Set(["", ...incoming.keys()]);
    const available = (id: string) => parents.has(id) || this.storedTitle(id);
    for (const parent of parents) {
      const children = this.waiting.get(parent);
      if (!children) continue;
      this.waiting.delete(parent);
      for (const id of children) {
        const row = this.states.get(id);
        if (incoming.has(id) || !row || row.projectionHash !== UNPROJECTED || !isSyncCollection(row.coll)) continue;
        const envelope = decode(row);
        if (envelope.deleted) continue;
        const missing = this.projection.missingParent(row.coll, envelope, available);
        if (missing) this.waitFor(missing, id);
        else {
          pending.set(id, { coll: row.coll, envelope });
          parents.add(id);
        }
      }
    }
    const work = [...new Map([...pending, ...incoming]).entries()].sort(([, a], [, b]) => (rank[a.coll] ?? 5) - (rank[b.coll] ?? 5));
    const workspace: Parameters<typeof applyWorkspaceProjection>[1][number][] = [];
    let leaseUpdate: { observedLease: { holderDeviceId: string | null; expiresAtMs: number | null }; leaseGrant?: null; leaseValidUntilLocalMs?: null } | undefined;
    const config = this.config();
    const storedGrant = config.leaseGrant as LeaseGrant | null;
    for (const [id, { coll, envelope }] of work) {
      if (this.options?.managed && personal(coll, envelope.logicalKey)) continue;
      if (coll === "progress") {
        this.projection.apply(coll, progressForMerge(envelope), current.get(id));
      } else if (coll === "workspace") {
        workspace.push({ path: envelope.logicalKey, payload: envelope.deleted ? null : envelope.payload as WorkspacePayload,
          updatedAt: updatedAt(envelope.hlc) });
      } else if (coll === "lease" && envelope.logicalKey === "patrol") {
        const lease = !envelope.deleted ? envelope.payload as LeasePayload : null;
        const rev = incoming.get(id)?.remoteRev ?? 0;
        if (!storedGrant || rev >= storedGrant.rev) leaseUpdate = {
          observedLease: { holderDeviceId: lease?.holderDeviceId ?? null, expiresAtMs: lease?.expiresAt ?? null },
          ...(storedGrant && lease?.holderDeviceId !== this.deviceId ? { leaseGrant: null, leaseValidUntilLocalMs: null } : {}),
        };
      } else if (coll !== "setting") {
        const titleKey = coll === "season" && !envelope.deleted ? (envelope.payload as { titleKey?: string })?.titleKey : undefined;
        const titleId = titleKey && entity("title", titleKey);
        const stored = titleId ? this.states.get(titleId) : undefined;
        const title = titleId ? incoming.get(titleId)?.envelope ?? (stored && decode(stored)) : undefined;
        const previous = this.states.get(id);
        const adoptGroupLogin = coll === "drive" &&
          (!previous || previous.pushedHash !== previous.localHash || previous.projectionHash === null) &&
          !this.canAuthor(coll, envelope.logicalKey);
        let preserveTitleGenres: boolean | undefined;
        if (coll === "title" && !envelope.deleted) {
          const priorEnv = previous && decode(previous);
          let newestTombstoneHlc: string | undefined;
          for (const version of envelope.mergeState ?? []) {
            if (version.deleted && (!newestTombstoneHlc || compareHlc(version.hlc, newestTombstoneHlc) > 0)) {
              newestTombstoneHlc = version.hlc;
            }
          }
          preserveTitleGenres = !(
            priorEnv?.deleted ||
            (newestTombstoneHlc !== undefined && (!priorEnv || compareHlc(priorEnv.hlc, newestTombstoneHlc) < 0))
          );
        }
        this.projection.apply(coll, envelope, current.get(id), title, adoptGroupLogin, preserveTitleGenres);
      }
    }
    applyWorkspaceProjection(this.projection.settings, workspace, batch.workspaceConflicts);
    // A direct preference on this page takes precedence over the derived MEMORY defaults.
    for (const [id, { coll, envelope }] of work) if (coll === "setting" && !(this.options?.managed && personal(coll, envelope.logicalKey))) {
      this.projection.apply(coll, envelope, current.get(id));
    }
    const household = batch.records.some(r => personal(r.coll, r.envelope.logicalKey)) ? this.household(batch) : null;
    for (const { coll, envelope } of incoming.values()) if (this.options?.managed && personal(coll, envelope.logicalKey)) {
      const id = entity(coll, householdKey(envelope.logicalKey));
      // With no live seat left (e.g. only tombstones), clear the projection.
      const merged = household!.get(id)?.envelope ?? { ...envelope, logicalKey: householdKey(envelope.logicalKey), deleted: true, payload: null };
      this.projection.apply(coll, merged, current.get(id));
    }
    const projected = this.projection.collect();
    // Several slots can land on one episode in either order. Only a peer
    // that changes the final household projection supersedes a local writer.
    const progressPeers = new Map<string, boolean>();
    for (const { coll, envelope } of batch.records) if (coll === "progress") {
      const id = entity(coll, this.options?.managed ? householdKey(envelope.logicalKey) : envelope.logicalKey);
      const versions = envelope.mergeState ?? [envelope];
      progressPeers.set(id, progressPeers.get(id) === true || versions.some(v => v.deviceId !== this.deviceId));
    }
    const preservePlaybackWriterKeys: string[] = [];
    let selfOnly: ReturnType<RepositorySyncAdapter["household"]> | undefined;
    for (const [id, peer] of progressPeers) {
      const before = current.get(id)?.payload, after = projected.get(id)?.payload;
      if (!after && !before) continue;
      if (peer && payloadHash(before ?? null) !== payloadHash(after ?? null)) {
        // Compare the same SQL view without the new peer contributions.
        // A local reset can coexist with an older peer duration or position.
        let local: SyncEnvelope | undefined;
        if (this.options?.managed) {
          selfOnly ??= this.household({ ...batch, records: batch.records.flatMap(record => {
            const envelope = record.coll === "progress" && this.localProgress(record.envelope);
            return envelope ? [{ ...record, envelope }] : [];
          }) });
          local = selfOnly.get(id)?.envelope;
        } else {
          const prior = this.states.get(id);
          local = this.localProgress(incoming.get(id)!.envelope) ?? (prior && progressForMerge(decode(prior)));
        }
        if (!local || payloadHash(this.projection.projectProgress(local, current.get(id))?.payload ?? null) !== payloadHash(after ?? null)) continue;
      }
      preservePlaybackWriterKeys.push(writerKey(this.accountId, after ?? before));
    }
    const writes: SyncStateWrite[] = [];
    for (const [id, record] of incoming) {
      const coll = record.coll;
      let { envelope } = record;
      if (coll === "drive" && this.projection.driveMode(envelope.logicalKey) === "local_override") {
        envelope = this.options?.managed ? withoutDriveCredentials(envelope) : scrubOwnDriveCredentials(envelope, this.deviceId);
        // The core reuses this object for an immediate CAS retry. Keep the remote
        // hash so scrubbing a previously published self credential remains dirty.
        record.envelope = envelope;
        record.localHash = envelopeHash(envelope);
        if (this.options?.managed && envelope.deviceId !== this.deviceId) {
          record.pushedHash = record.localHash;
        }
      }
      const data = projected.get(this.options?.managed ? entity(coll, householdKey(envelope.logicalKey)) : id);
      const prior = this.states.get(id);
      // An ack/peer observation must not reset a locally computed baseline:
      // otherwise every self-echo or second Primary generates another upload.
      // When a remote title echo omits genres while the local SQL row kept an
      // unconfirmed optional fill, hash without those local genres so it stays
      // pending until quota frees up.
      const titleData = coll === "title" && !envelope.deleted && data && isOptionalGenreFill(envelope.payload, data.payload)
        ? withoutGenresObject(data.payload) : data?.payload;
      const baseline = primaryMobileRecord(coll, envelope.logicalKey) ? (this.canAuthorMobileSettings() ? prior?.projectionHash ?? UNPROJECTED : UNPROJECTED)
        : titleData ? payloadHash(titleData) : UNPROJECTED;
      writes.push(this.state(coll, envelope, baseline, prior, record.remoteRev, record.pushedHash));
    }
    // A parent tombstone, connector change, or the derived topic index can also
    // change materialized data for an entity that was not on this page. Update
    // its projection baseline without inventing a local author or erasing evidence.
    const affected = new Set([...current.keys(), ...projected.keys(), ...this.personalIds]);
    for (const id of affected) {
      if (incoming.has(id)) continue;
      const row = this.states.get(id);
      if (!row) continue;
      const visible = this.options?.managed && isSyncCollection(row.coll) ? entity(row.coll, householdKey(row.logicalKey)) : id;
      const old = current.get(visible), next = projected.get(visible);
      if (!old && !next) continue;
      if (old?.row && old.row === next?.row && row.projectionHash !== null &&
          (row.coll === "copy" || row.coll === "title" || row.coll === "season" || row.coll === "subtitle")) continue;
      const baseline = next ? payloadHash(next.payload) : UNPROJECTED;
      if (row.projectionHash === baseline) continue;
      // An unrelated pull must not acknowledge a quota-deferred local title edit.
      if (row.coll === "title" && old && payloadHash(old.payload) === baseline) continue;
      writes.push({ ...row, projectionHash: baseline, expectedLocalHash: row.localHash });
    }
    // New conflict files have no sync_state record yet. Author them on the next
    // cycle so an identical replay will not produce duplicate copies.
    const candidates = new Map(batch.blobs.map(blob => [blob.sha256, blob.bytes]));
    const changes = this.projection.changes(["local_subtitles"]);
    const staged: string[] = [];
    try {
      for (const change of changes) if (change.table === "local_subtitles" && change.after) {
        await this.ensureSubtitle(change, candidates, staged);
      }
      // A remote record may repair a missing file without changing its DB row.
      for (const r of this.projection.tables.local_subtitles.values()) {
        const bytes = candidates.get(String(r.sha256));
        if (!bytes) continue;
        const storageKey = String(r.storage_key), sha256 = String(r.sha256);
        const local = await readLocalSubtitleFile({ rootDir: this.rootDir, storageKey });
        if ((!local || wireHashBytes(local) !== sha256) && bytes.byteLength === Number(r.size_bytes)) {
          await writeSyncedLocalSubtitleFile({ rootDir: this.rootDir, storageKey, sha256, bytes });
        }
      }
      await this.commit(writes, batch.checkpoint, leaseUpdate, preservePlaybackWriterKeys);
      for (const id of pending.keys()) {
        const row = this.states.get(id)!;
        if (row.projectionHash === UNPROJECTED) this.indexState(id, row);
      }
    } catch (error) {
      await Promise.all(staged.map(key => this.unlinkSubtitle(key)));
      throw error;
    }
    await Promise.all(changes.flatMap(change => change.table === "local_subtitles" && change.before && !change.after
      ? [this.unlinkSubtitle(String(change.before.storage_key))] : []));
  }

  private async commit(
    states: readonly SyncStateWrite[],
    checkpoint: SyncCheckpoint,
    configUpdate?: object,
    preservePlaybackWriterKeys?: readonly string[],
  ) {
    const config = this.config();
    // `before.account_settings` includes the config row, so the repository also
    // checks it in the same transaction as projections and the checkpoint.
    this.projection.settings.set(CONFIG_KEY, JSON.stringify({ ...config, ...checkpoint, incarnation: checkpoint.incarnation ?? null, ...configUpdate }));
    const refs = this.options?.managed ? sourceWrites(this.accountId, this.deviceId, states, this.projection, this.origins) : [];
    const next = await this.repo.commitSyncProjection!({
      accountId: this.accountId,
      expected: this.projection.before,
      changes: this.projection.changes(),
      states: [...states, ...refs],
      ...(preservePlaybackWriterKeys?.length ? { preservePlaybackWriterKeys } : {}),
    });
    if (!next) {
      throw new SyncLocalRaceError();
    }
    const changedEndpoints = states.some(row => row.coll === "setting" && row.logicalKey === HOST_REMOTE_ENDPOINTS_SETTING_KEY &&
      row.localHash !== this.states.get(entity("setting", row.logicalKey))?.localHash);
    for (const row of states) this.states.set(entity(row.coll as SyncCollection, row.logicalKey), row);
    if (refs.length) this.origins.push(...referencesOf(refs).filter(r => r.coll === "drive"));
    this.checkpoint = checkpoint;
    this.projection = new Projection(this.accountId, next);
    for (const row of states) this.indexState(entity(row.coll as SyncCollection, row.logicalKey), row);
    if (changedEndpoints) {
      try { this.options?.onHostEndpointChange?.(); } catch { /* Best-effort notification only. */ }
    }
    if (states.some(row => row.coll === "subtitle" && row.remoteRev > 0 && row.localHash === row.pushedHash)) {
      try { this.options?.onSubtitleChange?.(); } catch { /* Best-effort notification only. */ }
    }
    if (states.some(row => row.coll === "drive" || (row.coll === "lease" && row.logicalKey.startsWith("acquire:")))) {
      try { this.options?.onAccountChange?.(); } catch { /* Best-effort notification only. */ }
    }
  }

  async isBlobReferenced(sha256: string): Promise<boolean> {
    for (const row of this.projection.tables.local_subtitles.values()) if (row.sha256 === sha256) return true;
    for (const row of this.states.values()) if (row.coll === "subtitle") {
      const envelope = decode(row);
      if (!envelope.deleted && (envelope.payload as { sha256?: string } | null)?.sha256 === sha256) return true;
    }
    return false;
  }

  async deferBlob(_sha256: string): Promise<boolean> { return this.options?.managed?.role === "viewer"; }

  async hasBlob(sha256: string): Promise<boolean> { return !!await this.readBlob(sha256); }

  async readBlob(sha256: string): Promise<Uint8Array | null> {
    for (const row of this.projection.before.local_subtitles) if (row.sha256 === sha256) {
      const bytes = await this.readSubtitle(row);
      if (bytes) return bytes;
    }
    return null;
  }

  private async readSubtitle(row: SyncProjectionRow, change?: { staged?: string[] | undefined }) {
    const storageKey = String(row.storage_key), sha256 = String(row.sha256);
    const local = await readLocalSubtitleFile({ rootDir: this.rootDir, storageKey });
    if (local && wireHashBytes(local) === sha256) {
      if (local.byteLength === Number(row.size_bytes)) return local;
      if (change) throw new Error("Invalid synced subtitle size");
      return null;
    }
    const recovered = await recoverLegacySubtitleFile({
      rootDir: this.rootDir, storageKey, sha256, sizeBytes: Number(row.size_bytes),
    });
    if (recovered) {
      change?.staged?.push(storageKey);
      return recovered;
    }
    return null;
  }

  private async ensureSubtitle(change: SyncProjectionCommit["changes"][number], candidates: Map<string, Uint8Array>, staged: string[]) {
    const row = change.after!;
    const storageKey = String(row.storage_key), sha256 = String(row.sha256);
    if (await this.readSubtitle(row, { staged: change.before ? undefined : staged })) return;
    if (!candidates.has(sha256) && await this.deferBlob(sha256)) return;
    const bytes = candidates.get(sha256) ?? await this.readBlob(sha256);
    if (!bytes || bytes.byteLength !== Number(row.size_bytes)) throw new Error("Missing or invalid synced subtitle bytes");
    await writeSyncedLocalSubtitleFile({ rootDir: this.rootDir, storageKey, sha256, bytes });
    if (!change.before) staged.push(storageKey);
  }

  private async unlinkSubtitle(storageKey: string) {
    const path = resolveLocalSubtitleFilePath(this.rootDir, storageKey);
    await unlink(path).catch(() => undefined);
  }
}

const wireHashBytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Only a partition of this installation may import its old root file.
 * Never search sibling cinemas or move the standalone library's copy. */
export async function recoverLegacySubtitleFile(input: {
  rootDir: string;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  write?: (bytes: Uint8Array) => Promise<void>;
  isCurrent?: () => boolean;
}): Promise<Uint8Array | null> {
  const legacyRoot = resolveLocalSubtitlesRootDir();
  const parts = relative(dirname(legacyRoot), input.rootDir).split(sep);
  if (parts.length !== 3 || parts[0] !== "cinemas" || !/^cinema_[\w-]+$/.test(parts[1]!) || parts[2] !== "subtitles") {
    return null;
  }
  const bytes = await readLocalSubtitleFile({ rootDir: legacyRoot, storageKey: input.storageKey });
  if (!bytes || bytes.byteLength !== input.sizeBytes || wireHashBytes(bytes) !== input.sha256) return null;
  if (input.isCurrent && !input.isCurrent()) return null;
  if (input.write) await input.write(bytes);
  else await writeSyncedLocalSubtitleFile({ rootDir: input.rootDir, storageKey: input.storageKey, sha256: input.sha256, bytes });
  return input.isCurrent && !input.isCurrent() ? null : bytes;
}
const deferredCollections = new Set<SyncCollection>(["title", "season", "episode", "copy", "source", "memory", "msg", "connector_secret", "setting"]);

function localRecord(coll: SyncCollection, row: SyncStateRow): LocalSyncRecord {
  const envelope = decode(row);
  const reclaimBlobSha256 = coll === "subtitle" && envelope.deleted ? /:([a-f0-9]{64})$/.exec(row.logicalKey)?.[1] : undefined;
  return { coll, envelope, remoteRev: row.remoteRev, localHash: row.localHash, pushedHash: row.pushedHash,
    ...(reclaimBlobSha256 ? { reclaimBlobSha256 } : {}) };
}

function stripDriveCredential(payload: unknown) {
  if (!payload) return null;
  const { credential: _private, ...rest } = payload as DrivePayload;
  return { ...rest, credentialEpoch: 0 };
}

function driveMetadataHash(payload: unknown) {
  if (!payload) return null;
  // `createdAt` is retained locally when a peer record is materialized over an
  // existing drive. An opt-out must not mistake that for an authored edit.
  const { createdAt: _createdAt, credential: _credential, credentialEpoch: _epoch, ...metadata } = payload as DrivePayload;
  return payloadHash(metadata);
}

function scrubOwnDriveCredentials(envelope: SyncEnvelope, ownDeviceId: string): SyncEnvelope {
  const { logicalKey, mergeState, ...head } = envelope;
  const versions = mergeState ?? [head];
  if (!versions.some(v => v.deviceId === ownDeviceId && v.payload &&
      ((v.payload as DrivePayload).credential !== undefined || (v.payload as DrivePayload).credentialEpoch !== 0))) return envelope;
  // The merged head can be a local metadata edit whose credential belongs to a
  // peer. Recompute it from the witnesses rather than treating it as self-authored.
  return versions.map((v): SyncEnvelope<DrivePayload> => ({ logicalKey, ...v,
    payload: v.deviceId === ownDeviceId ? stripDriveCredential(v.payload) : v.payload as DrivePayload | null,
  })).reduce((a, b) => mergeSyncEnvelope("drive", a, b));
}
