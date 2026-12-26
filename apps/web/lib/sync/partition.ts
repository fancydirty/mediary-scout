import { settingsDriveId, settingsDriveLabel } from "../settings-drive";
import {
  isStagingJanitorId, readLocalSubtitleFile, resolveLocalSubtitlesRootDir, SYNC_DRIVE_ALIASES_KEY, UNSCOPED_STORAGE, writeSyncedLocalSubtitleFile,
  type SyncProjection, type SyncProjectionRow, type SyncStateRow, type SyncStateWrite, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, deviceShortId, mergeSyncEnvelope, titleLogicalKey, toMediaNamespace,
  type DrivePayload, type ProgressPayload, type SyncEnvelope, type WorkspacePayload, type WorkspaceConflict,
} from "@media-track/workflow/sync";
import { DRIVE_MODES_KEY, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { CONFIG_KEY, entity, Projection, wireHash } from "./projection";
import { CinemaError } from "./v2-access";
import { applyWorkspaceProjection } from "./workspace";

type Reference = {
  coll: string; key: string; origin: "local" | "remote"; sourceDevice: string; sourceRevision: string;
  credentialRef: string | null; mode: "local_override" | "synced" | null;
};
const ORIGIN = "origin";
const id = (r: Reference) => JSON.stringify([r.coll, r.key, r.origin, r.sourceDevice]);
export function originRow(accountId: string, ref: Reference, now: number): SyncStateWrite {
  const envelopeJson = JSON.stringify(ref);
  const localHash = wireHash(envelopeJson);
  return { accountId, coll: ORIGIN, logicalKey: id(ref), updatedAt: new Date(now).toISOString(),
    localHash, pushedHash: localHash, envelopeJson, remoteRev: 0 };
}
export function referencesOf(rows: readonly SyncStateRow[]): Reference[] {
  return rows.filter(r => r.coll === ORIGIN).map(r => JSON.parse(r.envelopeJson) as Reference);
}

// Immutable witnesses cover credential rotations as well as the initial
// grant. Ignore caller-controlled metadata, field order and cookie wrapping.
// These records are local to this disposable partition, never on the wire.
export function sharedLoginWitnesses(profile: string, drive: string, payload: unknown): SyncStateWrite[] {
  const data = objectValue(payload);
  const material = ["accessToken", "refreshToken", "token", "sson", "sessionKey"].flatMap(k =>
    typeof data[k] === "string" && data[k] ? [data[k]] : []);
  if (typeof data.cookie === "string") {
    const fields = data.cookie.replace(/^\s*Cookie:\s*/i, "").split(";").map(field => field.trim()).filter(Boolean);
    material.push(fields.sort().join(";"));
    for (const field of fields) if (/^(?:SEID|__kps|__pus|__kp)=/i.test(field)) material.push(field);
  }
  return [...new Set(material)].map(value => {
    const hash = wireHash(JSON.stringify([drive, value]));
    return { accountId: profile, coll: "shared_login", logicalKey: hash, envelopeJson: "{}",
      localHash: hash, pushedHash: hash, remoteRev: 0, updatedAt: new Date().toISOString() };
  });
}
export async function originRecords(repo: WorkflowRepository, profile: string) {
  return referencesOf(await repo.listSyncStateRecords!(profile));
}

export function withoutDriveCredentials(envelope: SyncEnvelope): SyncEnvelope {
  const { mergeState: _oldWitnesses, ...head } = envelope;
  if (!head.payload) return head;
  const { credential: _private, ...metadata } = head.payload as DrivePayload;
  return { ...head, payload: { ...metadata, credentialEpoch: 0 } };
}

/** Drop every credential witness, including data pulled solely for a merge
 * preview. Only the device that shared a credential may withdraw it remotely. */
export function revokeDriveReferences(rows: readonly SyncStateRow[], profile: string, key: string, device: string,
  mode: DriveModes[string], now: number): SyncStateWrite[] {
  const states: SyncStateWrite[] = referencesOf(rows).filter(r => r.coll === "drive" && r.key === key)
    .map(ref => originRow(profile, { ...ref, mode, credentialRef: null }, now));
  const prior = rows.find(row => row.coll === "drive" && row.logicalKey === key);
  if (prior) {
    const envelope = withoutDriveCredentials(JSON.parse(prior.envelopeJson) as SyncEnvelope);
    const envelopeJson = canonicalJsonStringify(envelope);
    const localHash = wireHash(envelopeJson);
    states.push({ ...prior, envelopeJson, localHash, expectedLocalHash: prior.localHash,
      pushedHash: envelope.deviceId === device ? prior.pushedHash : localHash, projectionHash: null });
  }
  return states;
}

export function previewLibrary(local: SyncProjectionRow[], remote: SyncProjectionRow[]) {
  const ids = (rows: SyncProjectionRow[]) => new Set(rows.map(row => {
    const title = objectValue(row.payload);
    if ((title.type !== "movie" && title.type !== "tv" && title.type !== "anime") ||
        typeof title.tmdbId !== "number" || !Number.isSafeInteger(title.tmdbId) || title.tmdbId <= 0) throw new CinemaError("invalid_title");
    return titleLogicalKey(toMediaNamespace(title.type), title.tmdbId);
  }));
  const a = ids(local), b = ids(remote);
  const overlap = [...a].filter(k => b.has(k)).length;
  return { local: a.size, remote: b.size, overlap, merged: a.size + b.size - overlap };
}

export function projectedTitleRows(snapshot: SyncProjection): SyncProjectionRow[] {
  const driveIds = new Set(snapshot.connected_storages
    .filter(r => portableDriveKey(String(r.provider), String(r.provider_uid)))
    .map(r => String(r.id)));
  const aliased = new Set<string>();
  const aliasRow = snapshot.account_settings.find(r => r.key === SYNC_DRIVE_ALIASES_KEY);
  if (aliasRow) {
    for (const id of Object.values(objectValue(aliasRow.value))) {
      if (typeof id === "string" && id) aliased.add(id);
    }
  }
  const hasDrive = (storageId: string) => storageId === UNSCOPED_STORAGE || driveIds.has(storageId) || aliased.has(storageId);
  const referenced = new Set<string>();
  for (const season of snapshot.tracked_seasons) {
    if (isStagingJanitorId(String(season.id))) continue;
    if (hasDrive(String(season.connected_storage_id))) referenced.add(String(season.media_title_id));
  }
  return snapshot.media_titles.filter(row => referenced.has(String(row.id)));
}

export function preview(profile: string, local: SyncProjection, remote: SyncProjection, seq: number) {
  const counts = previewLibrary(projectedTitleRows(local), projectedTitleRows(remote));
  const hash = wireHash(canonicalJsonStringify([profile, local, seq]));
  return { ...counts, revision: hash, drives: local.connected_storages.map(r => ({
    id: settingsDriveId(String(r.id), String(r.provider_uid)), provider: String(r.provider),
    label: settingsDriveLabel(String(r.label || r.provider), String(r.provider_uid)) ?? "",
    conflict: remote.connected_storages.some(other => other.provider === r.provider && other.provider_uid === r.provider_uid),
  })) };
}

/** Keys are never inferred from brand alone. A new local drive requires a new
 * decision even if another account of this brand was already approved. */
export function consent(local: SyncProjection, modes: DriveModes): DriveModes {
  const choices: DriveModes = {};
  for (const row of local.connected_storages) {
    const key = portableDriveKey(String(row.provider), String(row.provider_uid));
    const choice = modes[settingsDriveId(String(row.id), String(row.provider_uid))] ?? modes[String(row.id)];
    if (!key || (choice !== "synced" && choice !== "local_override")) throw new CinemaError("drive_consent_required");
    choices[key] = choice;
  }
  return choices;
}

function localRevision(value: unknown) { return wireHash(canonicalJsonStringify(value)); }
const liveTypes = new Set(["title", "season", "episode", "copy", "drive", "progress", "setting", "workspace", "subtitle"]);
const startAuxTypes = new Set(["memory", "user_memory", "rejected", "source", "dead_link", "msg", "muse_space"]);
export const householdKey = (key: string) => key.replace(/^personal:[\w-]{43}:/, "");
export function sourceWrites(profile: string, device: string, rows: readonly SyncStateWrite[], projection: Projection,
  previous: readonly Reference[]) {
  const out = new Map<string, SyncStateWrite>();
  const known = new Map(previous.filter(r => r.coll === "drive" && r.credentialRef).map(r => [r.key, r]));
  for (const row of rows) {
    if (!liveTypes.has(row.coll)) continue;
    const value = JSON.parse(row.envelopeJson) as SyncEnvelope;
    const key = householdKey(row.logicalKey);
    const mode = row.coll === "drive" ? projection.driveMode(key) : null;
    // Re-signing an adopted drive as host or refreshing its cookie is not a
    // login event. The provenance of that reference must survive both.
    const original = mode && value.deviceId === device ? known.get(key) : undefined;
    const origin = original?.origin ?? (value.deviceId === device && !mode ? "local" : "remote");
    const sourceDevice = original?.sourceDevice ?? value.deviceId;
    const credentialRef = mode && !value.deleted && objectValue(value.payload).credential && mode !== "local_override"
      ? original?.credentialRef ?? wireHash(JSON.stringify([origin, sourceDevice, key])) : null;
    const ref: Reference = { coll: row.coll, key, origin, sourceDevice, mode, credentialRef,
      sourceRevision: row.remoteRev ? String(row.remoteRev) : row.localHash };
    if (mode === "local_override" && original?.origin === "local") ref.credentialRef = original.credentialRef;
    out.set(id(ref), originRow(profile, ref, Date.parse(row.updatedAt)));
    if (mode && origin === "remote") for (const witness of sharedLoginWitnesses(profile, key, objectValue(value.payload).credential)) {
      out.set(witness.logicalKey, witness);
    }
  }
  return [...out.values()];
}

export async function importLocal(input: {
  local: SyncProjection; repo: WorkflowRepository; accountId: string; device: string; now: number; dataDir: string;
  directory: string; modes: DriveModes; start: boolean; revision: string; preserveHost?: boolean;
}) {
  const { accountId, local, repo, device, now, modes, start } = input;
  const expected = await repo.readSyncProjection!(accountId);
  const projection = new Projection(accountId, expected);
  const config = objectValue(projection.settings.get(CONFIG_KEY));
  if (!input.preserveHost && config.imported) return;
  const choices = consent(local, modes);
  if (!input.preserveHost) {
    Object.assign(projection.modes, choices);
    projection.settings.set(DRIVE_MODES_KEY, JSON.stringify(projection.modes));
  }
  const original = new Projection(accountId, local);
  Object.assign(original.modes, choices);
  for (const r of local.connected_storages) delete original.modes[String(r.id)];
  const current = projection.collect();
  const states = await repo.listSyncStateRecords!(accountId);
  const deleted = new Set(states.filter(r => r.coll !== ORIGIN && objectValue(r.envelopeJson).deleted)
    .map(r => r.coll + "\0" + householdKey(r.logicalKey)));
  const localRefs: SyncStateWrite[] = [];
  const hlc = advanceHlcLocal(null, now, device);
  const conflicts: WorkspaceConflict[] = [];
  const workspace: Parameters<typeof applyWorkspaceProjection>[1][number][] = [];
  const deferredSettings: { envelope: SyncEnvelope; remote: ReturnType<typeof current.get> }[] = [];
  const snapshot = original.collect();
  const titles = new Map([...snapshot.values()].filter(r => r.coll === "title")
    .map(r => [r.key, { logicalKey: r.key, deviceId: device, hlc, deleted: false, payload: r.payload }]));
  for (const [identity, { coll, key, payload, row }] of snapshot) {
    if (!liveTypes.has(coll) && !(start && (coll === "connector" || coll === "connector_secret" || startAuxTypes.has(coll)))) continue;
    const remote = current.get(identity);
    const mode = coll === "drive" ? choices[key]! : null;
    const hasLogin = mode && row && hasUsableCredential(String(row.provider), row.payload);
    const ref: Reference = { coll, key, origin: "local", sourceDevice: device, sourceRevision: localRevision(payload), mode,
      credentialRef: hasLogin ? wireHash(JSON.stringify(["local", device, key])) : null };
    localRefs.push(originRow(accountId, ref, now));
    // Original local data remains intact in the unmounted profile. Never
    // resurrect a cloud tombstone with a pre-join snapshot or its children.
    const title = /^(movie|tv):\d+/.exec(key)?.[0];
    if (deleted.has(identity) || (title && deleted.has(entity("title", title))) ||
        (coll === "copy" && deleted.has(entity("season", key.slice(0, key.lastIndexOf(":")))))) continue;
    if (coll === "workspace") {
      const file = payload as WorkspacePayload;
      if (!remote) workspace.push({ path: key, payload: file, updatedAt: new Date(now).toISOString() });
      else if (file.contentHash !== objectValue(remote.payload).contentHash) {
        const stem = key.split("/").pop()!.slice(0, -3).toLowerCase().slice(0, 29);
        conflicts.push({ conflictCopyPath: "memories/" + stem + "-conflict-" + deviceShortId(device) + ".md",
          losingContent: file.content, losingDeviceId: device, losingHlc: hlc });
      }
      continue;
    }
    let envelope: SyncEnvelope = { logicalKey: key, deviceId: device, hlc, deleted: false, payload };
    if (remote && input.preserveHost) {
      // Existing standalone drive logins always win, even if a signed-in
      // household member has a newer credential epoch for the same UID.
      if (coll !== "progress") continue;
      const remoteProgress = remote.payload as ProgressPayload;
      const localProgress = payload as ProgressPayload;
      const remoteAt = Date.parse(String(remoteProgress.lastPlayedAt ?? "")) || 0;
      const localAt = Date.parse(String(localProgress.lastPlayedAt ?? "")) || 0;
      const remoteEnv: SyncEnvelope<ProgressPayload> = {
        logicalKey: key, deviceId: "remote", hlc: advanceHlcLocal(null, remoteAt, "remote"), deleted: false, payload: remoteProgress,
      };
      const localEnv: SyncEnvelope<ProgressPayload> = {
        logicalKey: key, deviceId: device, hlc: advanceHlcLocal(remoteEnv.hlc, Math.max(localAt, remoteAt), device), deleted: false, payload: localProgress,
      };
      const merged = mergeSyncEnvelope("progress", remoteEnv, localEnv);
      if (canonicalJsonStringify(merged.payload) === canonicalJsonStringify(remoteProgress)) continue;
      envelope = merged;
    } else if (remote && !(coll === "drive" && mode === "local_override")) continue;
    if (remote && coll === "drive" && mode === "local_override") {
      localRefs.push(...revokeDriveReferences(states, accountId, key, device, mode, now));
    }
    if (coll === "setting") {
      deferredSettings.push({ envelope, remote });
      continue;
    }
    const parentKey = objectValue(payload).titleKey;
    projection.apply(coll, envelope, remote, typeof parentKey === "string" ? titles.get(parentKey) : undefined);
    if (coll === "drive" && row) {
      const drive = [...projection.tables.connected_storages.values()].find(r =>
        r.provider === row.provider && r.provider_uid === row.provider_uid);
      if (drive) {
        drive.payload = row.payload;
        // A retained independent login carries its own health. A valid
        // household credential cannot unfreeze this account's local login.
        drive.status = row.status;
        drive.frozen_at = row.frozen_at;
        drive.frozen_reason = row.frozen_reason;
      }
    }
  }
  applyWorkspaceProjection(projection.settings, workspace, conflicts);
  for (const item of deferredSettings) projection.apply("setting", item.envelope, item.remote);
  if (start) {
    // Preserve this host's local connector configuration. Projection.collect
    // independently filters private endpoints, imported drivers and secrets
    // before producing the portable snapshot.
    for (const [key, value] of original.settings) {
      if (key === "discovery:v1:registry" || key.startsWith("discovery:v1:secret:")) projection.settings.set(key, value);
    }
  }
  const projected = projection.collect();
  for (const [identity, item] of snapshot) if (item.coll === "subtitle" && item.row && !current.has(identity)) {
    const target = projected.get(identity)?.row;
    if (!target) continue;
    const bytes = await readLocalSubtitleFile({ rootDir: resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: input.dataDir }),
      storageKey: String(item.row.storage_key) });
    if (!bytes) throw new CinemaError("missing_subtitle");
    await writeSyncedLocalSubtitleFile({ rootDir: resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: input.directory }), storageKey: String(target.storage_key),
      sha256: String(item.row.sha256), bytes });
  }
  // Receipts live in sync_state, in the same transaction as the projection.
  // A viewer retains host-only imports until an authorized host publishes.
  if (!input.preserveHost) projection.settings.set(CONFIG_KEY, JSON.stringify({ ...config, imported: input.revision,
    importCursor: config.cursor ?? 0 }));
  if (!await repo.commitSyncProjection!({ accountId, expected, changes: projection.changes(), states: input.preserveHost ? [] : localRefs })) {
    throw new CinemaError("local_changed");
  }
}
