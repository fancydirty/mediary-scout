import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, SYNC_DRIVE_ALIASES_KEY, SYNC_PREFERENCE_KEYS, SYNC_PROJECTION_TABLES, UNSCOPED_STORAGE, syncProjectionTables, isStagingJanitorId,
  sanitizeSubtitleFileName, type MediaTitle, type SyncProjection, type SyncProjectionCommit, type SyncProjectionRow, type SyncProjectionTable,
} from "@media-track/workflow";
import {
  connectorLogicalKey, connectorSecretLogicalKey, copyLogicalKey, deadLinkLogicalKey, driveLogicalKey, episodeLogicalKey,
  memoryLogicalKey, msgLogicalKey, museSpaceLogicalKey, progressLogicalKey,
  rejectedLogicalKey, seasonLogicalKey, settingLogicalKey, sourceLogicalKey, subtitleLogicalKey, titleLogicalKey,
  toMediaNamespace, userMemoryLogicalKey, workspaceLogicalKey, withTitleGenres,
  type DrivePayload, type EpisodePayload, type EpisodeStatePayload, type SyncCollection, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { DRIVE_MODES_KEY, UNSCOPED_DRIVE_KEY, credentialMode, exportDrive, isPortableDriveKey, objectValue, portableDriveKey, receiveDriveCredential, toDbProvider, type DriveModes } from "./drive-policy";
import { readWorkspaceProjection, workspacePayload } from "./workspace";

export const CONFIG_KEY = SYNC_LOCAL_CONFIG_KEY;
const REGISTRY = "discovery:v1:registry";
const SECRET = "discovery:v1:secret:";
const MAX_CONNECTORS = 8;
const localChecks = ["lastHealth", "lastProbe", "lastSubtitleSearch", "lastSubtitleFetch"];

export function isShareablePublicConnector(item: Record<string, unknown>): boolean {
  return !Object.hasOwn(item, "definition") && !Object.hasOwn(item, "driver") && item.networkClass === "public" && /^https:\/\//i.test(String(item.baseUrl ?? "")) && /^https:\/\//i.test(String(item.origin ?? ""));
}
const prefs = new Set<string>(SYNC_PREFERENCE_KEYS);
const mediaTypes = new Set(["movie", "tv", "anime"]);
const subtitleExtensions = new Set(["srt", "ass", "ssa", "vtt", "sup"]);
const flags = new Set(["played", "is_forced", "is_hearing_impaired", "permanent", "urgent", "pinned"]);
const keyedDrive = /^(?:115|123|quark|uc|guangya|tianyi|pikpak|unscoped):/;

const text = (x: unknown) => String(x ?? "");
const json = (x: unknown): unknown => typeof x === "string" ? JSON.parse(x) : x;
const array = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
const prop = (x: unknown, key: string) => objectValue(x)[key];
const decodeIds = (x: unknown) => array(json(x)).map(id => {
  if (typeof id === "number" && !Number.isSafeInteger(id)) throw new Error("Unsafe synced file ID");
  return text(id);
});
const omit = (r: SyncProjectionRow, ...keys: string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));
const pk = (table: SyncProjectionTable, row: SyncProjectionRow) => JSON.stringify(SYNC_PROJECTION_TABLES[table][0].split(" ").map(key => row[key]));
export const entity = (coll: SyncCollection, key: string) => `${coll}\0${key}`;
export const wireHash = (value: string) => createHash("sha256").update(value).digest("hex");

const auxiliaries = {
  muse_space: "muse_spaces", memory: "agent_memories",
  user_memory: "user_memories", rejected: "rejected_resources", source: "episode_sources", dead_link: "dead_links", msg: "user_messages",
} satisfies Partial<Record<SyncCollection, SyncProjectionTable>>;
type Aux = keyof typeof auxiliaries;
function isAux(coll: SyncCollection): coll is Aux { return Object.hasOwn(auxiliaries, coll); }
function auxKey(coll: Aux, row: SyncProjectionRow): string {
  switch (coll) {
    case "muse_space": return museSpaceLogicalKey(text(row.slug));
    case "memory": return memoryLogicalKey(text(row.scope), text(row.title_key), text(row.name));
    case "user_memory": return userMemoryLogicalKey(text(row.key));
    case "rejected": return rejectedLogicalKey(text(row.id));
    case "source": return sourceLogicalKey(text(row.drive), text(row.title_key), text(row.episode));
    case "dead_link": return deadLinkLogicalKey(text(row.key));
    case "msg": return msgLogicalKey(text(row.id));
  }
}

interface Projected {
  coll: SyncCollection;
  key: string;
  payload: unknown;
  row?: SyncProjectionRow;
}
interface SeasonRef { titleKey: string; driveKey: string; seasonNumber: number }
const seasonKey = ({ titleKey, driveKey, seasonNumber }: SeasonRef) => {
  const [ns, tmdbId] = titleKey.split(":");
  return seasonLogicalKey(ns as "movie" | "tv", tmdbId!, seasonNumber, driveKey);
};
const copyKey = ({ titleKey, driveKey, seasonNumber }: SeasonRef, episodeCode: string) => {
  const [ns, tmdbId] = titleKey.split(":");
  return copyLogicalKey(ns as "movie" | "tv", tmdbId!, seasonNumber, driveKey, episodeCode);
};
const progressKey = (r: SyncProjectionRow) => progressLogicalKey(toMediaNamespace(r.media_type as MediaTitle["type"]), text(r.tmdb_id), Number(r.season_number), Number(r.episode_number));
const decimalTicks = (value: unknown) => text(value).replace(/^0+(?=\d)/, "");
// SQL booleans differ between SQLite and PostgreSQL. Compare exactly the
// same lossless projection we publish, including the playback reset epoch.
function progressPayload(row: SyncProjectionRow) {
  return {
    tmdbId: row.tmdb_id, mediaType: row.media_type, seasonNumber: row.season_number, episodeNumber: row.episode_number,
    positionTicks: decimalTicks(row.position_ticks), durationTicks: decimalTicks(row.duration_ticks), played: Boolean(row.played),
    playCount: row.play_count, lastPlayedAt: row.last_played_at, resetAt: row.reset_at ?? null,
  };
}
const subtitleKey = (r: SyncProjectionRow) => subtitleLogicalKey(r.media_type as MediaTitle["type"], text(r.tmdb_id), Number(r.season_number), text(r.episode_code), text(r.sha256));
const titleKeyOf = (t: MediaTitle) => titleLogicalKey(toMediaNamespace(t.type), t.tmdbId);
const episodeBucket = (id: unknown, storage: unknown) => JSON.stringify([id, storage]);

// SQL rows are replaced rather than edited. Keep parsed copy payloads across
// both snapshots of a page and across SQLite pages sharing unchanged rows.
const copyPayloads = new WeakMap<SyncProjectionRow, object>();

export class Projection {
  readonly tables: Record<SyncProjectionTable, Map<string, SyncProjectionRow>>;
  readonly settings: Map<string, string>;
  private readonly drives = new Map<string, SyncProjectionRow>();
  private readonly driveKeys = new Map<string, string>();
  private readonly driveAliases = new Map<string, string>();
  private readonly titles = new Map<string, SyncProjectionRow>();
  private readonly titleKeys = new Map<string, string>();
  private readonly tombstonedTitles = new Set<string>();
  private readonly seasons = new Map<string, SyncProjectionRow>();
  private readonly seasonRefs = new Map<string, SeasonRef>();
  private readonly episodeRows = new Map<string, Map<string, SyncProjectionRow>>();
  private readonly copyRows = new Map<string, Map<string, SyncProjectionRow>>();
  readonly modes: DriveModes;

  constructor(readonly accountId: string, readonly before: SyncProjection) {
    this.tables = Object.fromEntries(syncProjectionTables.map(t => [t, new Map(before[t].map(r => [pk(t, r), r]))])) as Projection["tables"];
    this.settings = new Map(before.account_settings.map(r => [text(r.key), text(r.value)]));
    this.modes = objectValue(this.settings.get(DRIVE_MODES_KEY)) as DriveModes;
    for (const [key, id] of Object.entries(objectValue(this.settings.get(SYNC_DRIVE_ALIASES_KEY)))) {
      if (typeof id === "string" && id) {
        this.driveAliases.set(key, id);
        // Retain newer clients' aliases without indexing their seasons here.
        if (isPortableDriveKey(key)) this.driveKeys.set(id, key);
      }
    }
    for (const r of before.connected_storages) this.indexDrive(r);
    for (const r of before.media_titles) this.indexTitle(r);
    for (const r of before.tracked_seasons) this.indexSeason(r);
    for (const [table, index, scope] of [["episode_states", this.episodeRows, "connected_storage_id"], ["episode_copies", this.copyRows, "storage_id"]] as const) {
      for (const r of before[table]) {
        const key = episodeBucket(r.tracked_season_id, r[scope]);
        const group = index.get(key) ?? new Map();
        group.set(text(r.episode_code), r);
        index.set(key, group);
      }
    }
  }

  private indexDrive(row: SyncProjectionRow) {
    const key = portableDriveKey(text(row.provider), text(row.provider_uid));
    if (!key) return;
    this.drives.set(key, row);
    this.rememberDrive(key, text(row.id));
  }
  private rememberDrive(key: string, id: string) {
    this.driveKeys.set(id, key);
    if (this.driveAliases.get(key) === id) return;
    this.driveAliases.set(key, id);
    this.settings.set(SYNC_DRIVE_ALIASES_KEY, JSON.stringify(Object.fromEntries(this.driveAliases)));
  }
  private indexTitle(row: SyncProjectionRow) {
    const title = json(row.payload) as MediaTitle;
    const key = titleKeyOf(title);
    this.titles.set(key, row);
    this.titleKeys.set(text(row.id), key);
  }
  private indexSeason(row: SyncProjectionRow) {
    if (isStagingJanitorId(text(row.id))) return;
    const titleKey = this.titleKeys.get(text(row.media_title_id));
    const driveKey = this.portableStorage(text(row.connected_storage_id));
    if (titleKey && driveKey) {
      const ref = { titleKey, driveKey, seasonNumber: Number(prop(row.payload, "seasonNumber")) };
      this.seasons.set(seasonKey(ref), row);
      this.seasonRefs.set(episodeBucket(row.id, row.connected_storage_id), ref);
    }
  }
  driveMode(key: string) { return credentialMode(this.modes, this.driveAliases.get(key) ?? "", key); }
  private portableStorage(id: string) { return id === UNSCOPED_STORAGE ? UNSCOPED_DRIVE_KEY : this.driveKeys.get(id); }
  private localStorage(key: string) {
    if (key === UNSCOPED_DRIVE_KEY) return UNSCOPED_STORAGE;
    return isPortableDriveKey(key) ? this.driveAliases.get(key) : undefined;
  }
  private put(table: SyncProjectionTable, row: SyncProjectionRow) { this.tables[table].set(pk(table, row), row); }
  private remove(table: SyncProjectionTable, row: SyncProjectionRow | undefined) { if (row) this.tables[table].delete(pk(table, row)); }
  private seasonBucket(row: SyncProjectionRow) { return episodeBucket(row.id, row.connected_storage_id); }

  // A title can be durable before it is visible: the first season creates
  // its SQL row from the stored envelope. A drive tombstone also owns an alias.
  missingParent(coll: SyncCollection, envelope: SyncEnvelope, available: (id: string) => boolean): string | undefined {
    const key = envelope.logicalKey, payload = objectValue(envelope.payload);
    const drive = (value: unknown) => {
      const id = entity("drive", text(value));
      return this.localStorage(text(value)) || available(id) ? undefined : id;
    };
    switch (coll) {
      case "season": {
        const title = entity("title", text(payload.titleKey));
        return drive(payload.driveKey) ?? (this.titles.has(text(payload.titleKey)) || available(title) ? undefined : title);
      }
      case "episode":
      case "copy": {
        const parent = coll === "copy" ? key.slice(0, key.lastIndexOf(":")) : key;
        const id = entity("season", parent);
        return this.seasons.has(parent) || available(id) ? undefined : id;
      }
      case "memory": return keyedDrive.test(text(payload.provider)) ? drive(payload.provider) : undefined;
      case "msg":
      case "source": return payload.drive ? drive(payload.drive) : undefined;
      case "setting":
        if (key === "drive_order") for (const value of array(json(payload.value))) {
          const missing = drive(value);
          if (missing) return missing;
        }
        break;
      case "connector_secret": {
        const id = entity("connector", key);
        if (!available(id) && !this.registry().items.some(item => item.id === key && item.hasToken && item.origin === payload.origin)) return id;
        break;
      }
    }
    return undefined;
  }

  collect(): Map<string, Projected> {
    const result = new Map<string, Projected>();
    const add = (coll: SyncCollection, key: string, payload: unknown, row?: SyncProjectionRow) => {
      result.set(entity(coll, key), { coll, key, payload, ...(row ? { row } : {}) });
    };
    for (const row of this.tables.connected_storages.values()) {
      const payload = exportDrive(row, this.modes);
      if (payload) add("drive", driveLogicalKey(payload.provider, payload.providerUid), payload, row);
    }
    const referenced = new Set([...this.seasons.values()].map(r => r.media_title_id));
    for (const [key, row] of this.titles) if (referenced.has(row.id)) {
      add("title", key, withTitleGenres(omit(objectValue(row.payload), "id")), row);
    }
    for (const [key, row] of this.seasons) {
      const bucket = this.seasonBucket(row);
      const ref = this.seasonRefs.get(bucket)!;
      add("season", key, { ...omit(objectValue(row.payload), "id", "mediaTitleId"), ...ref }, row);
      const episodes = Object.fromEntries([...(this.episodeRows.get(bucket) ?? [])].map(([code, ep]) => {
        const record = objectValue(ep.payload);
        return [code, { ...omit(record, "trackedSeasonId", "obtained", "episodeCode"), status: record.obtained ? "obtained" : "missing",
          verifiedFileIds: decodeIds(record.verifiedFileIds ?? []).sort() }];
      }));
      const [ns, tmdbId] = ref.titleKey.split(":");
      add("episode", episodeLogicalKey(ns as "movie" | "tv", tmdbId!, ref.seasonNumber, ref.driveKey), { episodes });
      for (const [code, copy] of this.copyRows.get(bucket) ?? []) {
        let payload = copyPayloads.get(copy);
        if (!payload) {
          payload = {
            fileIds: decodeIds(copy.file_ids), sizeBytes: copy.size_bytes == null ? null : text(copy.size_bytes), quality: copy.quality,
            runId: copy.run_id, recordedAt: copy.recorded_at, fileStatus: copy.file_status, verifiedAt: copy.verified_at,
            subtitleFiles: json(copy.subtitle_files), bindingSource: copy.binding_source,
          };
          copyPayloads.set(copy, payload);
        }
        add("copy", copyKey(ref, code), payload, copy);
      }
    }
    for (const row of this.tables.playback_progress.values()) {
      // Emby runtime-only startup hints have no viewing timestamp.
      const payload = progressPayload(row);
      if (!payload.lastPlayedAt && !payload.played && payload.positionTicks === "0") continue;
      add("progress", progressKey(row), payload, row);
    }
    for (const row of this.tables.local_subtitles.values()) add("subtitle", subtitleKey(row), {
      ...omit(row, "account_id", "id", "storage_key"), is_forced: Boolean(row.is_forced), is_hearing_impaired: Boolean(row.is_hearing_impaired), size_bytes: Number(row.size_bytes),
    }, row);
    for (const [path, { content, meta }] of readWorkspaceProjection(this.settings)) {
      add("workspace", workspaceLogicalKey(path), workspacePayload(path, content, meta.locked));
    }
    for (const coll of Object.keys(auxiliaries) as Aux[]) for (const row of this.tables[auxiliaries[coll]].values()) {
      const payload = omit(row, "account_id");
      for (const [key, v] of Object.entries(payload)) if (flags.has(key)) payload[key] = Boolean(v);
      if (payload.size_bytes != null) payload.size_bytes = text(payload.size_bytes);
      if (coll === "msg" || coll === "source") {
        const driveKey = row.drive ? this.portableStorage(text(row.drive)) : "";
        if (driveKey === undefined) continue;
        payload.drive = driveKey;
      }
      if (coll === "memory" && text(row.provider).startsWith("cs_")) {
        const driveKey = this.portableStorage(text(row.provider));
        if (!driveKey) continue;
        payload.provider = driveKey;
      }
      if (coll === "msg") {
        if (row.status === "withdrawn") continue;
        // A run's claim belongs to this installation; only completed reply/run references are portable.
        if (row.status === "processing") { payload.status = "pending"; payload.run_id = null; }
        if (row.status === "done") payload.status = "processed";
      }
      add(coll, auxKey(coll, payload), payload, row);
    }
    const registry = this.registry();
    for (const item of registry.items) {
      const id = text(item.id);
      if (!validConnectorId(id)) continue;
      const shareable = isShareablePublicConnector(item);
      if (shareable) add("connector", connectorLogicalKey(id), omit(item, ...localChecks));
      const raw = this.settings.get(SECRET + id);
      const secret = objectValue(raw);
      if (shareable && item.hasToken && secret.v === 1 && secret.origin === item.origin && typeof secret.token === "string" && secret.token) {
        add("connector_secret", connectorSecretLogicalKey(id), { v: 1, origin: secret.origin, token: secret.token });
      }
    }
    for (const key of prefs) {
      const value = this.settings.get(key);
      if (value === undefined) continue;
      if (key === "drive_order") {
        const ids = array(json(value));
        add("setting", settingLogicalKey(key), { value: JSON.stringify(ids.flatMap(id => this.portableStorage(text(id)) ?? [])) });
      } else add("setting", settingLogicalKey(key), { value });
    }
    return result;
  }

  private registry() {
    const raw = objectValue(this.settings.get(REGISTRY));
    return { v: 1, rev: Number(raw.rev ?? 0), items: array(raw.items).map(objectValue) };
  }

  projectProgress(envelope: SyncEnvelope, current: Projected | undefined) {
    if (envelope.deleted || !envelope.payload) return null;
    const payload = objectValue(envelope.payload);
    if (![payload.positionTicks, payload.durationTicks].every(v => typeof v === "string" && /^\d{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n)) {
      throw new Error("Invalid synced playback ticks");
    }
    const row = { account_id: this.accountId, tmdb_id: payload.tmdbId, media_type: current?.row?.media_type ?? payload.mediaType,
      season_number: payload.seasonNumber, episode_number: payload.episodeNumber, position_ticks: payload.positionTicks, duration_ticks: payload.durationTicks,
      played: payload.played, play_count: payload.playCount, last_played_at: payload.lastPlayedAt, reset_at: payload.resetAt ?? null };
    if (!mediaTypes.has(text(row.media_type)) || progressKey(row) !== envelope.logicalKey) throw new Error("Invalid synced playback identity");
    return { row, payload: progressPayload(row) };
  }

  apply(coll: SyncCollection, envelope: SyncEnvelope, current: Projected | undefined, titleEnvelope?: SyncEnvelope,
    adoptGroupLogin = false, preserveTitleGenres?: boolean): void {
    const key = envelope.logicalKey;
    const raw = envelope.deleted ? null : envelope.payload;
    const payload = objectValue(raw);
    const existing = current?.row;
    if (isAux(coll)) {
      const table = auxiliaries[coll];
      if (!raw) { this.remove(table, existing); return; }
      if (auxKey(coll, payload) !== key) throw new Error("Invalid sync auxiliary identity");
      if (coll === "dead_link" && this.accountId !== DEFAULT_ACCOUNT_ID) return;
      const row: SyncProjectionRow = { ...payload, account_id: this.accountId };
      if (existing?.id !== undefined && ["muse_space", "memory", "user_memory"].includes(coll)) row.id = existing.id;
      if (coll === "memory" && keyedDrive.test(text(payload.provider))) {
        row.provider = this.localStorage(text(payload.provider));
        if (row.provider === undefined) return;
      }
      if (coll === "msg" || coll === "source") {
        const id = payload.drive ? this.localStorage(text(payload.drive)) : "";
        if (id === undefined) return;
        row.drive = id;
        if (coll === "msg") {
          if (payload.status === "processed") {
            row.status = "done";
            // The join can select a newer pending edit as its display body but
            // keeps the processed witness. Retain its reply and completion time.
            const completed = envelope.mergeState?.find(v => !v.deleted && prop(v.payload, "status") === "processed");
            if (completed) for (const field of ["processed_at", "run_id", "reply"]) row[field] = prop(completed.payload, field);
          } else if (payload.status === "pending" && existing?.status === "processing") {
            row.status = "processing";
            row.run_id = existing.run_id;
          }
        }
      }
      this.put(table, row);
      return;
    }
    switch (coll) {
      case "drive": {
        const prior = this.drives.get(key);
        const override = this.driveMode(key) === "local_override";
        if (envelope.deleted) {
          if (!override && prior) { this.remove("connected_storages", prior); this.drives.delete(key); }
          // A fresh replica may only ever see the tombstone, not the original drive.
          if (!this.driveAliases.has(key) && isPortableDriveKey(key)) this.rememberDrive(key, newStorageId());
          break;
        }
        const p = raw as DrivePayload | null;
        if (typeof p?.provider !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(p.provider) ||
          typeof p.providerUid !== "string" || !p.providerUid || p.providerUid !== p.providerUid.trim() ||
          /\p{Cc}/u.test(p.providerUid) || driveLogicalKey(p.provider, p.providerUid) !== key) {
          throw new Error("Invalid synced drive identity");
        }
        // A future provider is still a valid mailbox record. Keep its envelope
        // and cursor but leave the SQL projection empty on this client.
        const provider = toDbProvider(p.provider);
        if (!provider) return;
        // An old standalone login has its own epoch, unrelated to the
        // cinema's. Respect the join choice once, then compare group epochs.
        const update = override ? null : receiveDriveCredential(provider, p, adoptGroupLogin ? undefined : prior);
        const unfreeze = update && (update.unfreeze || adoptGroupLogin);
        const row = {
          ...prior, id: this.driveAliases.get(key) ?? newStorageId(), account_id: this.accountId,
          provider, provider_uid: p.providerUid, label: p.label, created_at: prior?.created_at ?? p.createdAt,
          root_cid: p.rootCid, movies_cid: p.moviesCid, tv_cid: p.tvCid, anime_cid: p.animeCid,
          payload: update ? JSON.stringify(update.payload) : prior?.payload ?? "{}",
          status: unfreeze ? "active" : prior?.status ?? "active",
          frozen_reason: unfreeze ? null : prior?.frozen_reason ?? null, frozen_at: unfreeze ? null : prior?.frozen_at ?? null,
        };
        // pg needs JSON text for new rows; a pre-existing override payload is never updated.
        this.put("connected_storages", row);
        this.indexDrive(row);
        break;
      }
      case "title": {
        if (!raw) {
          if (existing && ![...this.tables.tracked_seasons.values()].some(row => row.media_title_id === existing.id)) {
            this.remove("media_titles", existing);
            this.tombstonedTitles.delete(key);
          } else if (existing) {
            this.tombstonedTitles.add(key);
          }
          break;
        }
        if (this.titles.has(key)) {
          const keepExisting = preserveTitleGenres === undefined
            ? !this.tombstonedTitles.has(key) && !envelope.mergeState?.some(v => v.deleted)
            : preserveTitleGenres && !this.tombstonedTitles.has(key);
          this.writeTitle(key, raw as MediaTitle, keepExisting);
        }
        break;
      }
      case "season": {
        const prior = this.seasons.get(key);
        if (!raw) {
          if (prior) {
            const bucket = this.seasonBucket(prior);
            for (const ep of this.episodeRows.get(bucket)?.values() ?? []) this.remove("episode_states", ep);
            for (const copy of this.copyRows.get(bucket)?.values() ?? []) this.remove("episode_copies", copy);
            this.episodeRows.delete(bucket);
            this.copyRows.delete(bucket);
            this.seasons.delete(key);
            this.remove("tracked_seasons", prior);
          }
          break;
        }
        const ref = raw as SeasonRef;
        if (seasonKey(ref) !== key) throw new Error("Invalid synced season identity");
        const storageId = this.localStorage(ref.driveKey);
        if (!storageId) return;
        const parent = this.titles.get(ref.titleKey) ?? (titleEnvelope && !titleEnvelope.deleted && titleEnvelope.payload
          ? this.writeTitle(ref.titleKey, titleEnvelope.payload as MediaTitle) : undefined);
        if (!parent) return;
        const id = prior?.id ?? `${parent.id}_s${ref.seasonNumber}`;
        const row = { id, media_title_id: parent.id, connected_storage_id: storageId, account_id: this.accountId,
          payload: JSON.stringify({ ...omit(payload, "titleKey", "driveKey"), id, mediaTitleId: parent.id }) };
        this.put("tracked_seasons", row);
        this.indexSeason(row);
        break;
      }
      case "episode": {
        const season = this.seasons.get(key);
        if (!season) return;
        const bucket = this.seasonBucket(season);
        const previous = this.episodeRows.get(bucket) ?? new Map<string, SyncProjectionRow>();
        const next = new Map<string, SyncProjectionRow>();
        for (const [code, ep] of Object.entries((raw as EpisodePayload | null)?.episodes ?? {})) {
          if (ep.deleted) continue;
          const row = { tracked_season_id: season.id, connected_storage_id: season.connected_storage_id, episode_code: code,
            payload: JSON.stringify({ ...omit(ep, "deleted", "resetAt", "status"), episodeCode: code, trackedSeasonId: season.id,
              obtained: ep.status === "obtained", verifiedFileIds: ep.verifiedFileIds ?? [] }) };
          this.put("episode_states", row);
          next.set(code, row);
        }
        for (const [code, old] of previous) if (!next.has(code)) this.remove("episode_states", old);
        this.episodeRows.set(bucket, next);
        break;
      }
      case "copy": {
        if (!raw) {
          if (existing) this.copyRows.get(episodeBucket(existing.tracked_season_id, existing.storage_id))?.delete(text(existing.episode_code));
          this.remove("episode_copies", existing);
          break;
        }
        const index = key.lastIndexOf(":");
        const season = this.seasons.get(key.slice(0, index));
        if (!season) return;
        const code = key.slice(index + 1);
        const row = { tracked_season_id: season.id, storage_id: season.connected_storage_id, episode_code: code,
          file_ids: JSON.stringify(decodeIds(payload.fileIds)), size_bytes: payload.sizeBytes, quality: payload.quality, run_id: payload.runId,
          recorded_at: payload.recordedAt, file_status: payload.fileStatus, verified_at: payload.verifiedAt,
          subtitle_files: JSON.stringify(payload.subtitleFiles ?? []), binding_source: payload.bindingSource };
        this.put("episode_copies", row);
        const bucket = this.seasonBucket(season);
        const group = this.copyRows.get(bucket) ?? new Map();
        group.set(code, row);
        this.copyRows.set(bucket, group);
        break;
      }
      case "progress": {
        const progress = this.projectProgress(envelope, current);
        if (progress) this.put("playback_progress", progress.row);
        else this.remove("playback_progress", existing);
        break;
      }
      case "subtitle": {
        if (!raw) { this.remove("local_subtitles", existing); break; }
        const ext = text(payload.ext), sha256 = text(payload.sha256);
        if (!mediaTypes.has(text(payload.media_type)) || !subtitleExtensions.has(ext) || !sanitizeSubtitleFileName(text(payload.file_name)) ||
            !/^[a-f0-9]{64}$/.test(sha256) || subtitleKey(payload) !== key) throw new Error("Invalid synced subtitle metadata");
        const id = existing?.id ?? `lsub_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
        // Keep local storage paths and IDs out of the encrypted portable envelope.
        const hash = wireHash(this.accountId).slice(0, 12);
        // The authenticated envelope retains the host choice. It is not a
        // SQL column or a locally editable part of the projection baseline.
        this.put("local_subtitles", { ...omit(payload, "cinema_preferred_at"), id, account_id: this.accountId,
          storage_key: existing?.storage_key ?? `${hash}/${payload.media_type}_${Number(payload.tmdb_id)}/${payload.media_type === "movie" ? "movie" : `s${Number(payload.season_number)}`}/${id}.${ext}` });
        break;
      }
      case "connector": {
        if (!validConnectorId(key) || (raw && payload.id !== key)) throw new Error("Invalid synced connector ID");
        const registry = this.registry();
        const prior = registry.items.find(item => item.id === key);
        if (prior && !isShareablePublicConnector(prior)) break;
        if (raw && !isShareablePublicConnector(payload)) {
          if (!prior) this.settings.delete(SECRET + key);
          break;
        }
        if (raw && !prior && registry.items.length >= MAX_CONNECTORS) break;
        registry.items = registry.items.filter(item => item.id !== key);
        if (raw) {
          const checks = prior && prior.origin === payload.origin && prior.rev === payload.rev
            ? Object.fromEntries(localChecks.filter(k => prior[k]).map(k => [k, prior[k]])) : {};
          registry.items.push({ ...omit(payload, ...localChecks), ...checks });
        } else this.settings.delete(SECRET + key);
        registry.rev++;
        this.settings.set(REGISTRY, JSON.stringify(registry));
        break;
      }
      case "connector_secret": {
        if (!validConnectorId(key)) throw new Error("Invalid synced connector secret ID");
        const prior = this.registry().items.find(item => item.id === key);
        if (prior && !isShareablePublicConnector(prior)) break;
        if (!raw) this.settings.delete(SECRET + key);
        else {
          if (prior?.hasToken && prior.origin === payload.origin && typeof payload.token === "string" && payload.v === 1) {
            this.settings.set(SECRET + key, JSON.stringify({ v: 1, origin: payload.origin, token: payload.token }));
          }
        }
        break;
      }
      case "setting": {
        if (!prefs.has(key)) return;
        if (!raw) this.settings.delete(key);
        else if (typeof payload.value === "string") {
          if (key === "drive_order") {
            const ids = array(json(payload.value)).map(drive => this.localStorage(text(drive)));
            if (ids.every(id => id !== undefined)) this.settings.set(key, JSON.stringify(ids));
          } else this.settings.set(key, payload.value);
        }
        break;
      }
    }
  }

  private writeTitle(key: string, payload: MediaTitle, preserveExisting = true): SyncProjectionRow {
    if (!mediaTypes.has(payload.type) || !Number.isSafeInteger(payload.tmdbId) || titleKeyOf(payload) !== key) throw new Error("Invalid synced title identity");
    const existing = this.titles.get(key);
    const id = existing?.id ?? `tmdb_${toMediaNamespace(payload.type)}_${payload.tmdbId}`;
    const title = withTitleGenres(payload, preserveExisting && existing ? prop(existing.payload, "genres") : undefined);
    this.tombstonedTitles.delete(key);
    const row = { id, payload: JSON.stringify({ ...title, id }) };
    this.put("media_titles", row);
    this.indexTitle(row);
    return row;
  }

  changes(tables: readonly SyncProjectionTable[] = syncProjectionTables): SyncProjectionCommit["changes"] {
    if (tables.includes("account_settings")) {
      this.tables.account_settings.clear();
      for (const [key, value] of this.settings) this.put("account_settings", { account_id: this.accountId, key, value });
    }
    const adds: Array<SyncProjectionCommit["changes"][number]> = [], removes: typeof adds = [];
    for (const table of tables) {
      const serialize = (row: SyncProjectionRow) => JSON.stringify(table === "playback_progress" ? progressPayload(row) : row);
      const before = new Map(this.before[table].map(row => [pk(table, row), row]));
      for (const [key, after] of this.tables[table]) {
        const prior = before.get(key);
        before.delete(key);
        if (prior !== after && (!prior || serialize(prior) !== serialize(after))) adds.push({ table, ...(prior ? { before: prior } : {}), after });
      }
      for (const old of before.values()) removes.push({ table, before: old });
    }
    return [...adds, ...removes.reverse()];
  }
}

const newStorageId = () => `cs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const validConnectorId = (value: string) => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

export function projectEpisodeChanges(next: EpisodePayload, previous: EpisodePayload | null, hlc: string): EpisodePayload {
  const episodes: Record<string, EpisodeStatePayload> = { ...next.episodes };
  for (const [code, old] of Object.entries(previous?.episodes ?? {})) {
    const current = Object.hasOwn(episodes, code) ? episodes[code] : undefined;
    if (!current) {
      episodes[code] = old.deleted ? old : { ...old, status: "missing", deleted: true, verifiedFileIds: [], resetAt: hlc, copyEpoch: hlc };
      continue;
    }
    const ids = new Set(current.verifiedFileIds ?? []);
    if ((old.status === "obtained" && current.status === "missing") || old.verifiedFileIds?.some(id => !ids.has(id))) {
      episodes[code] = { ...current, copyEpoch: hlc };
    } else if (old.copyEpoch !== undefined) {
      episodes[code] = { ...current, copyEpoch: old.copyEpoch };
    }
  }
  return { episodes };
}
