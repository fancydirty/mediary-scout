import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  readLocalSubtitleFile, resolveLocalSubtitleFilePath, resolveLocalSubtitlesRootDir, writeSyncedLocalSubtitleFile,
  type SyncProjectionCommit, type SyncStateRow, type SyncStateWrite, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, isHlc, isSyncCollection, mergeSyncEnvelope,
  type DrivePayload, type EpisodePayload, type LeaseGrant, type LeasePayload, type LocalSyncRecord, type ProgressPayload,
  type SyncApplyBatch, type SyncCheckpoint, type SyncCollection, type SyncEnvelope, type SyncPushReceipt,
  type SyncStorageAdapter, type WorkspacePayload,
} from "@media-track/workflow/sync";
import { CONFIG_KEY, Projection, entity, projectEpisodeChanges, wireHash } from "./projection";
import { applyWorkspaceProjection } from "./workspace";

const payloadHash = (payload: unknown) => wireHash(canonicalJsonStringify(payload));
const envelopeHash = (envelope: SyncEnvelope) => payloadHash(envelope);
const decode = (row: SyncStateRow) => JSON.parse(row.envelopeJson) as SyncEnvelope;
const updatedAt = (hlc: string) => new Date(Number(hlc.slice(0, 15))).toISOString();
const rank: Partial<Record<SyncCollection, number>> = { drive: 0, title: 1, season: 2, connector: 3, connector_secret: 4, setting: 6 };
const UNPROJECTED = null;

export class SyncLocalRaceError extends Error {
  constructor() { super("Local data changed during sync; retry the cycle"); }
}

/** The SQL backends implement the same guarded transaction over the live tables,
 * full envelopes, and the page cursor. Subtitle bytes are written before that
 * transaction and only made visible to readers once their DB rows commit. */
export class RepositorySyncAdapter implements SyncStorageAdapter {
  private projection!: Projection;
  private states = new Map<string, SyncStateRow>();
  private checkpoint!: SyncCheckpoint;
  private readonly rootDir: string;

  constructor(private readonly repo: WorkflowRepository, private readonly accountId: string,
    private readonly deviceId: string, options?: { rootDir?: string }) {
    if (!repo.readSyncProjection || !repo.commitSyncProjection || !repo.listSyncStateRecords || !repo.markSyncStatePushed) {
      throw new Error("Repository does not support Mediary Sync");
    }
    this.rootDir = options?.rootDir ?? resolveLocalSubtitlesRootDir();
  }

  async loadCheckpoint(): Promise<SyncCheckpoint> {
    const [rows, states] = await Promise.all([this.repo.readSyncProjection!(this.accountId), this.repo.listSyncStateRecords!(this.accountId)]);
    this.projection = new Projection(this.accountId, rows);
    this.states = new Map(states.flatMap(row => isSyncCollection(row.coll) ? [[entity(row.coll, row.logicalKey), row]] : []));
    const config = this.config();
    let hlc = isHlc(config.hlc) ? config.hlc : null;
    for (const row of this.states.values()) {
      const envelope = decode(row);
      for (const clock of [envelope.hlc, ...(envelope.mergeState ?? []).map(v => v.hlc)]) if (isHlc(clock) && (!hlc || clock > hlc)) hlc = clock;
    }
    const cursor = Number(config.cursor ?? 0);
    this.checkpoint = { cursor, hlc };
    const writes: SyncStateWrite[] = [];
    const current = this.projection.collect();
    const nextClock = () => (hlc = advanceHlcLocal(hlc, Date.now(), this.deviceId));
    for (const [id, data] of current) {
      const prior = this.states.get(id);
      let projectionHash = payloadHash(data.payload);
      if (projectionHash === prior?.projectionHash) continue;
      const prev = prior && decode(prior);
      const clock = nextClock();
      let payload = data.payload;
      if (data.coll === "workspace") {
        const previous = prev?.payload as WorkspacePayload | null | undefined;
        if (previous) payload = { ...(payload as WorkspacePayload), baseHash: previous.contentHash };
      } else if (data.coll === "progress") {
        const current = payload as ProgressPayload;
        const previous = prev?.payload as ProgressPayload | null | undefined;
        if (!current.played && current.positionTicks === "0" && previous && (previous.played || previous.positionTicks !== "0")) {
          payload = { ...current, resetAt: clock };
          projectionHash = payloadHash(payload);
          this.projection.apply("progress", { logicalKey: data.key, hlc: clock, deviceId: this.deviceId, deleted: false, payload }, data);
        }
      } else if (data.coll === "episode") {
        payload = projectEpisodeChanges(payload as EpisodePayload, prev?.payload as EpisodePayload | null, clock);
      }
      const authored: SyncEnvelope = { logicalKey: data.key, hlc: clock, deviceId: this.deviceId, deleted: false, payload };
      // Opting out must never send old credentials from merge evidence; opting
      // back in authors a fresh live version even if the label has not changed.
      const override = data.coll === "drive" && this.projection.driveMode(data.key) === "local_override";
      const envelope = prev ? mergeSyncEnvelope(data.coll, override ? withoutDriveCredential(prev) : prev, authored) : authored;
      writes.push(this.state(data.coll, envelope, projectionHash, prior, prior?.remoteRev ?? 0, prior?.pushedHash ?? null));
    }
    for (const [id, prior] of this.states) {
      if (!isSyncCollection(prior.coll) || prior.coll === "lease" || prior.coll === "device" || current.has(id) || prior.projectionHash == null) continue;
      const prev = decode(prior);
      if (prev.deleted) continue;
      writes.push(this.state(prior.coll, { logicalKey: prior.logicalKey, hlc: nextClock(), deviceId: this.deviceId, deleted: true, payload: null }, null,
        prior, prior.remoteRev, prior.pushedHash));
    }
    if (writes.length) await this.commit(writes, { cursor, hlc });
    return this.checkpoint;
  }

  private config(): Record<string, unknown> { return JSON.parse(this.projection.settings.get(CONFIG_KEY) ?? "{}"); }

  private state(coll: SyncCollection, envelope: SyncEnvelope, projectionHash: string | null,
    prior: SyncStateRow | undefined, remoteRev: number, pushedHash: string | null): SyncStateWrite {
    return { accountId: this.accountId, coll, logicalKey: envelope.logicalKey, remoteRev, localHash: envelopeHash(envelope),
      pushedHash, envelopeJson: canonicalJsonStringify(envelope), updatedAt: updatedAt(envelope.hlc), projectionHash, expectedLocalHash: prior?.localHash ?? null };
  }

  async getLocalRecord(coll: SyncCollection, logicalKey: string): Promise<LocalSyncRecord | null> {
    const row = this.mergeCandidate(coll, logicalKey);
    return row ? { coll, envelope: decode(row), remoteRev: row.remoteRev, localHash: row.localHash, pushedHash: row.pushedHash } : null;
  }

  private mergeCandidate(coll: SyncCollection, logicalKey: string): SyncStateRow | undefined {
    const row = this.states.get(entity(coll, logicalKey));
    // A clean local override is a metadata mirror, not a second credential
    // author. Joining its scrubbed history into every new remote credential
    // would generate a spurious push (and a credential echo on the Primary).
    if (row && coll === "drive" && row.pushedHash === row.localHash && this.projection.driveMode(logicalKey) === "local_override") return undefined;
    return row;
  }

  async listDirtyRecords(): Promise<LocalSyncRecord[]> {
    const dirty: LocalSyncRecord[] = [];
    for (const row of this.states.values()) if (isSyncCollection(row.coll) && row.localHash !== row.pushedHash) {
      dirty.push({ coll: row.coll, envelope: decode(row), remoteRev: row.remoteRev, localHash: row.localHash, pushedHash: row.pushedHash });
    }
    return dirty;
  }

  async markPushed(receipt: SyncPushReceipt): Promise<void> {
    await this.repo.markSyncStatePushed!({ accountId: this.accountId, ...receipt });
    const row = this.states.get(entity(receipt.coll, receipt.logicalKey));
    if (row) Object.assign(row, { remoteRev: receipt.remoteRev, pushedHash: receipt.pushedHash });
  }

  async applyRemoteBatch(batch: SyncApplyBatch): Promise<void> {
    const incoming = new Map(batch.records.map(record => [entity(record.coll, record.envelope.logicalKey), record]));
    for (const record of incoming.values()) if (record.expectedLocalHash !==
      (this.mergeCandidate(record.coll, record.envelope.logicalKey)?.localHash ?? null)) throw new SyncLocalRaceError();
    const current = this.projection.collect();
    const pending = new Map([...this.states].flatMap(([id, row]) => {
      if (!isSyncCollection(row.coll) || row.projectionHash !== UNPROJECTED || incoming.has(id)) return [];
      const envelope = decode(row);
      // Rows received before a parent (e.g. a drive or title) remain durable and
      // are retried after that parent arrives on a subsequent Worker page.
      return envelope.deleted || !deferredCollections.has(row.coll) ? [] : [[id, { coll: row.coll, envelope }] as const];
    }));
    const work = [...new Map([...pending, ...incoming]).entries()].sort(([, a], [, b]) => (rank[a.coll] ?? 5) - (rank[b.coll] ?? 5));
    const workspace: Parameters<typeof applyWorkspaceProjection>[1][number][] = [];
    let leaseUpdate: { observedLease: { holderDeviceId: string | null; expiresAtMs: number | null }; leaseGrant?: null } | undefined;
    const config = this.config();
    const storedGrant = config.leaseGrant as LeaseGrant | null;
    for (const [id, { coll, envelope }] of work) {
      if (coll === "workspace") {
        workspace.push({ path: envelope.logicalKey, payload: envelope.deleted ? null : envelope.payload as WorkspacePayload,
          updatedAt: updatedAt(envelope.hlc) });
      } else if (coll === "lease" && envelope.logicalKey === "patrol") {
        const lease = !envelope.deleted ? envelope.payload as LeasePayload : null;
        const rev = incoming.get(id)?.remoteRev ?? 0;
        if (!storedGrant || rev >= storedGrant.rev) leaseUpdate = {
          observedLease: { holderDeviceId: lease?.holderDeviceId ?? null, expiresAtMs: lease?.expiresAt ?? null },
          ...(storedGrant && lease?.holderDeviceId !== this.deviceId ? { leaseGrant: null } : {}),
        };
      } else if (coll !== "setting") {
        const titleKey = coll === "season" && !envelope.deleted ? (envelope.payload as { titleKey?: string })?.titleKey : undefined;
        const titleId = titleKey && entity("title", titleKey);
        const stored = titleId ? this.states.get(titleId) : undefined;
        const title = titleId ? incoming.get(titleId)?.envelope ?? (stored && decode(stored)) : undefined;
        this.projection.apply(coll, envelope, current.get(id), title);
      }
    }
    applyWorkspaceProjection(this.projection.settings, workspace, batch.workspaceConflicts);
    // A direct preference on this page takes precedence over the derived MEMORY defaults.
    for (const [id, { coll, envelope }] of work) if (coll === "setting") this.projection.apply(coll, envelope, current.get(id));
    const projected = this.projection.collect();
    const writes: SyncStateWrite[] = [];
    for (const [id, record] of incoming) {
      const coll = record.coll;
      let { envelope, pushedHash } = record;
      if (coll === "drive" && this.projection.driveMode(envelope.logicalKey) === "local_override") {
        envelope = withoutDriveCredential(envelope);
        // A local override never pushes a credential, including on the core's
        // immediate CAS retry (which reuses the application passed to this callback).
        record.envelope = envelope;
        if (record.localHash === record.pushedHash) pushedHash = envelopeHash(envelope);
        record.localHash = envelopeHash(envelope);
        record.pushedHash = pushedHash;
      }
      const data = projected.get(id);
      writes.push(this.state(coll, envelope, data ? payloadHash(data.payload) : UNPROJECTED, this.states.get(id), record.remoteRev, pushedHash));
    }
    // A parent tombstone, connector change, or the derived topic index can also
    // change materialized data for an entity that was not on this page. Update
    // its projection baseline without inventing a local author or erasing evidence.
    for (const [id, row] of this.states) {
      if (incoming.has(id)) continue;
      const old = current.get(id), next = projected.get(id);
      if (!old && !next) continue;
      const baseline = next ? payloadHash(next.payload) : UNPROJECTED;
      if (row.projectionHash !== baseline) writes.push({ ...row, projectionHash: baseline, expectedLocalHash: row.localHash });
    }
    // New conflict files have no sync_state record yet. Author them on the next
    // cycle so an identical replay will not produce duplicate copies.
    const candidates = new Map(batch.blobs.map(blob => [blob.sha256, blob.bytes]));
    const changes = this.projection.changes();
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
      await this.commit(writes, batch.checkpoint, leaseUpdate);
    } catch (error) {
      await Promise.all(staged.map(key => this.unlinkSubtitle(key)));
      throw error;
    }
    await Promise.all(changes.flatMap(change => change.table === "local_subtitles" && change.before && !change.after
      ? [this.unlinkSubtitle(String(change.before.storage_key))] : []));
  }

  private async commit(states: readonly SyncStateWrite[], checkpoint: SyncCheckpoint, configUpdate?: object) {
    const config = this.config();
    this.projection.settings.set(CONFIG_KEY, JSON.stringify({ ...config, ...checkpoint, ...configUpdate }));
    const next = await this.repo.commitSyncProjection!({ accountId: this.accountId, expected: this.projection.before, changes: this.projection.changes(), states });
    if (!next) {
      throw new SyncLocalRaceError();
    }
    for (const row of states) this.states.set(entity(row.coll as SyncCollection, row.logicalKey), row);
    this.checkpoint = checkpoint;
    this.projection = new Projection(this.accountId, next);
  }

  async hasBlob(sha256: string): Promise<boolean> { return !!await this.readBlob(sha256); }

  async readBlob(sha256: string): Promise<Uint8Array | null> {
    for (const row of this.projection.before.local_subtitles) if (row.sha256 === sha256) {
      const bytes = await readLocalSubtitleFile({ rootDir: this.rootDir, storageKey: String(row.storage_key) });
      if (bytes && wireHashBytes(bytes) === sha256) return bytes;
    }
    return null;
  }

  private async ensureSubtitle(change: SyncProjectionCommit["changes"][number], candidates: Map<string, Uint8Array>, staged: string[]) {
    const row = change.after!;
    const storageKey = String(row.storage_key), sha256 = String(row.sha256);
    const local = await readLocalSubtitleFile({ rootDir: this.rootDir, storageKey });
    if (local && wireHashBytes(local) === sha256) return;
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
const deferredCollections = new Set<SyncCollection>(["title", "season", "episode", "copy", "source", "memory", "msg", "connector_secret", "setting"]);

function withoutDriveCredential(envelope: SyncEnvelope): SyncEnvelope {
  const clean = (payload: unknown) => {
    if (!payload) return null;
    const { credential: _private, ...rest } = payload as DrivePayload;
    return { ...rest, credentialEpoch: 0 };
  };
  return { ...envelope, payload: clean(envelope.payload),
    ...(envelope.mergeState ? { mergeState: envelope.mergeState.map(witness => ({ ...witness, payload: clean(witness.payload) })) } : {}) };
}
