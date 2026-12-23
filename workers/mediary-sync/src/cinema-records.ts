import { cueQueryKey, parseCueQuery } from "../../../packages/workflow/src/sync/cue.js";
import { cinemaPreferenceKey, cinemaProgressKey, cinemaRequestKey } from "../../../packages/workflow/src/sync/cinema-records.js";
import { openSyncRecord, type OpenedSyncRecord } from "../../../packages/workflow/src/sync/codec.js";
import { deviceShortId, isHlc, isSyncCollection } from "../../../packages/workflow/src/sync/identity.js";
import { sha256Hex } from "../../../packages/workflow/src/sync/key.js";
import { ACQUIRE_ORDER_LIMITS, buildMobileAcquireOrder, type MobileAcquireOrderInput } from "../../../packages/workflow/src/sync/mobile-helpers.js";
import { OPAQUE_ID } from "./auth.js";
import { openMaster } from "./cinema-keys.js";
import { cinemaJson, consumeProof, type CinemaRequest } from "./cinema-proof.js";
import { canOwnerDesktopMerge, dataBatch, dataSession, type DataSession } from "./cinema-session.js";
import { badRequest, forbidden } from "./control.js";
import { casOutcomes, recordCas } from "./d1-store.js";
import { isObject, itemInput, jsonList, queryInt } from "./handler.js";
import {
  devicePresence, envelope, HttpError, mailboxFull, MAX_BATCH_BODY_BYTES, MAX_BATCH_SIZE, MAX_RECORD_BYTES,
  MAX_RECORDS, MAX_VAULT_BLOB_BYTES, PRESENCE_COALESCE_MS, type DeviceSlotRow, type RecordInput, type RecordRow,
} from "./store.js";

export async function readCinema(c: CinemaRequest, url: URL) {
  const m = await dataSession(c);
  await consumeProof(c);
  const now = c.clock(), { db } = c.config;
  const head = db.prepare("SELECT next_seq,record_count,blob_bytes FROM vaults WHERE id=?").bind(m.vault_id);
  type Head = { next_seq: number; record_count: number; blob_bytes: number };
  if (url.pathname === "/v2/status") {
    const [result] = await dataBatch(c, m, [head]);
    const h = result!.results[0] as Head;
    return Response.json({ exists: true, serverTime: now, incarnation: m.incarnation, nextSeq: h.next_seq,
      recordCount: h.record_count, blobBytes: h.blob_bytes, quota: { maxRecords: MAX_RECORDS, maxBlobBytes: MAX_VAULT_BLOB_BYTES } });
  }
  const params = url.searchParams;
  for (const key of params.keys()) if (key !== "since" && key !== "limit") throw badRequest();
  const since = queryInt(params, "since", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = queryInt(params, "limit", MAX_BATCH_SIZE, 1, MAX_BATCH_SIZE);
  const page = [
    head,
    db.prepare(`UPDATE device_slots SET last_seen_at=? WHERE vault_id=? AND slot=? AND evicted_at IS NULL
      AND last_seen_at<=?`).bind(now, m.vault_id, m.slot, now - PRESENCE_COALESCE_MS),
    db.prepare(`SELECT slot,created_at,last_seen_at,evicted_at FROM device_slots
      WHERE vault_id=? AND evicted_at IS NULL ORDER BY created_at,slot`).bind(m.vault_id),
  ];
  // Keep both the high-water mark and every slice in the same guarded snapshot.
  for (let offset = 0; offset <= limit; offset += 70) {
    page.push(db.prepare(`SELECT coll,ek,rev,seq,deleted,hlc,device,ct FROM records
      WHERE vault_id=? AND seq>? ORDER BY seq LIMIT ? OFFSET ?`).bind(m.vault_id, since, Math.min(70, limit + 1 - offset), offset));
  }
  const [result, , roster, ...parts] = await dataBatch(c, m, page);
  const rows = parts.flatMap(p => p.results as RecordRow[]);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const nextSeq = rows.at(-1)?.seq ?? Math.max(since, (result!.results[0] as Head).next_seq);
  const summary = { exists: true, incarnation: m.incarnation, hostEpoch: m.host_epoch, nextSeq, hasMore,
    serverTime: now, device: "live", devices: (roster!.results as DeviceSlotRow[]).map(devicePresence) };
  return jsonList(JSON.stringify(summary).slice(0, -1) + ',"changes":[',
    rows.map(row => ({ coll: row.coll, ek: row.ek, ...envelope(row) })), "]}");
}

const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every(k => keys.includes(k));
const integer = (n: unknown, min = 0): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= min;
const ticks = (n: unknown) => typeof n === "string" && /^\d{1,19}$/.test(n) && BigInt(n) <= 9223372036854775807n;
const plain = (value: unknown, max: number) =>
  typeof value === "string" && value.length <= max && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);

function progress(record: OpenedSyncRecord, slot: string) {
  const { logicalKey, payload: p } = record;
  if (record.deleted) return logicalKey.startsWith("personal:" + slot + ":") &&
    /^(?:tv|movie):[1-9]\d*:s\d+:e[1-9]\d*$/.test(logicalKey.slice(slot.length + 10));
  if (!isObject(p) || !only(p, ["mediaType", "tmdbId", "seasonNumber", "episodeNumber", "positionTicks", "durationTicks",
    "played", "playCount", "lastPlayedAt", "resetAt"])) return false;
  const { mediaType, tmdbId, seasonNumber, episodeNumber } = p;
  return (mediaType === "movie" || mediaType === "tv" || mediaType === "anime") &&
    integer(tmdbId, 1) && integer(seasonNumber) && integer(episodeNumber, 1) &&
    (mediaType !== "movie" || (seasonNumber === 1 && episodeNumber === 1)) &&
    logicalKey === cinemaProgressKey(slot, { mediaType, tmdbId, seasonNumber, episodeNumber }) &&
    ticks(p.positionTicks) && ticks(p.durationTicks) && typeof p.played === "boolean" && integer(p.playCount) &&
    (p.resetAt === null || (isHlc(p.resetAt) && p.resetAt <= record.hlc)) &&
    typeof p.lastPlayedAt === "string" && p.lastPlayedAt.length <= 35 && Number.isFinite(Date.parse(p.lastPlayedAt));
}

function preference(r: OpenedSyncRecord, slot: string) {
  const quality = r.logicalKey === cinemaPreferenceKey(slot, "quality_preference");
  if (!quality && r.logicalKey !== cinemaPreferenceKey(slot, "preferred_language")) return false;
  const p = r.payload;
  return r.deleted || (isObject(p) && only(p, ["value"]) && typeof p.value === "string" &&
    (quality ? ["high", "medium", "any"].includes(p.value) : plain(p.value, 64)));
}

function requestIntent(record: OpenedSyncRecord, m: DataSession, rev: number) {
  const p = record.payload;
  if (record.coll !== "lease" || record.deleted || rev !== 0 || !isObject(p) ||
      !only(p, ["kind", "v", "requestId", "requestedBy", "hostEpoch", "order"]) ||
      p.v !== 1 || p.kind !== "request" || typeof p.requestId !== "string" || !OPAQUE_ID.test(p.requestId) ||
      p.requestedBy !== m.slot || p.hostEpoch !== m.host_epoch ||
      record.logicalKey !== cinemaRequestKey(m.slot, p.requestId) || !isObject(p.order)) return false;
  const o = p.order;
  if (!only(o, ["op", "driveKey", "mediaType", "tmdbId", "title", "seasonNumber", "anchorSeasonNumber",
    "seasonNumbers", "existingTitleId", "replaceMessageId", "episodeTags", "note"]) ||
    !plain(o.driveKey, ACQUIRE_ORDER_LIMITS.driveKey) || !plain(o.title, ACQUIRE_ORDER_LIMITS.title) ||
    ![o.seasonNumber, o.anchorSeasonNumber].every(v => v == null || integer(v)) ||
    ![o.existingTitleId, o.replaceMessageId].every(v => v == null || plain(v, ACQUIRE_ORDER_LIMITS.existingTitleId)) ||
    (o.note != null && (typeof o.note !== "string" || o.note.length > ACQUIRE_ORDER_LIMITS.note)) ||
    (o.seasonNumbers != null && (!Array.isArray(o.seasonNumbers) || o.seasonNumbers.length > ACQUIRE_ORDER_LIMITS.seasonNumbers ||
      !o.seasonNumbers.every(n => integer(n)))) ||
    (o.episodeTags != null && (!Array.isArray(o.episodeTags) || o.episodeTags.length > ACQUIRE_ORDER_LIMITS.episodeTags ||
      !o.episodeTags.every(tag => plain(tag, ACQUIRE_ORDER_LIMITS.episodeTagLength))))) return false;
  // Reuse the portable builder's six-drive, supported operation, TMDB and
  // season checks. No viewer supplies a ticket, executor, receipt or deadline.
  buildMobileAcquireOrder(o as unknown as MobileAcquireOrderInput);
  return true;
}

const MERGE_PUBLISH_COLLECTIONS = new Set<string>(["title", "season", "episode", "copy", "subtitle", "workspace", "drive"]);
const WORKSPACE_MEMORY_PATH = /^memories\/[a-z0-9][a-z0-9-]{1,47}\.md$/;
const validWorkspaceKey = (key: string) => key === "SOUL.md" || key === "MEMORY.md" || WORKSPACE_MEMORY_PATH.test(key);
const canOwnerDesktopPublishMerge = (m: DataSession, requests: boolean) =>
  !requests && m.actual_role !== "host" && canOwnerDesktopMerge(m);

async function authorizeWrites(c: CinemaRequest, m: DataSession, items: RecordInput[], requests: boolean) {
  if (m.actual_role === "host" && !requests) return [];
  const mergeDesktop = canOwnerDesktopPublishMerge(m, requests);
  if (items.some(i => {
    if (i.device !== m.slot) return true;
    if (requests) return i.coll !== "lease";
    if (i.coll === "progress" || i.coll === "setting") return false;
    if (mergeDesktop && MERGE_PUBLISH_COLLECTIONS.has(i.coll)) {
      return i.expectedRev !== 0 || i.deleted;
    }
    return true;
  })) {
    throw forbidden();
  }
  const { keys, rewrap } = await openMaster(c.config, m);
  try {
    for (const item of items) {
      const { coll } = item;
      if (!isSyncCollection(coll)) throw forbidden();
      const record = await openSyncRecord(keys, { ...item, coll, rev: item.expectedRev + 1 });
      if (record.mergeState || record.deviceId !== m.slot || !record.hlc.endsWith("-" + deviceShortId(m.slot))) {
        throw forbidden();
      }
      if (requests) {
        if (!requestIntent(record, m, item.expectedRev)) throw forbidden();
      } else if (coll === "progress") {
        if (!progress(record, m.slot)) throw forbidden();
      } else if (coll === "setting") {
        if (record.logicalKey === cueQueryKey(m.slot)) {
          if (!record.deleted) {
            if (!m.owner_slot) throw forbidden();
            const p = record.payload;
            if (!isObject(p) || !only(p, ["value"]) || !parseCueQuery(p.value, m.owner_slot, c.clock(), { strictKeys: true })) {
              throw forbidden();
            }
          }
        } else if (!preference(record, m.slot)) throw forbidden();
      } else if (mergeDesktop && MERGE_PUBLISH_COLLECTIONS.has(coll)) {
        if (record.deleted || item.expectedRev !== 0 || !isObject(record.payload)) throw forbidden();
        if (coll === "workspace") {
          const wp = record.payload;
          if (!validWorkspaceKey(record.logicalKey) || wp.path !== record.logicalKey ||
              typeof wp.content !== "string" || typeof wp.contentHash !== "string" ||
              wp.contentHash !== await sha256Hex(wp.content)) {
            throw forbidden();
          }
        }
      } else {
        throw forbidden();
      }
    }
  } catch { throw forbidden(); }
  return rewrap;
}

export type CinemaWriteMode = "batch" | "requests" | "record";

export async function writeCinema(c: CinemaRequest, mode: CinemaWriteMode, path?: { coll: string; ek: string }) {
  const m = await dataSession(c);
  const requests = mode === "requests";
  const multi = mode === "batch";
  const body = await cinemaJson(c, multi ? MAX_BATCH_BODY_BYTES : MAX_RECORD_BYTES + 4096);
  if ("expectedIncarnation" in body && body.expectedIncarnation !== m.incarnation) throw new HttpError(409, "vault_reset");
  if (multi && (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_BATCH_SIZE)) throw badRequest();
  const items = multi ? (body.items as unknown[]).map(raw => itemInput(raw))
    : [itemInput(body, path && { ...path, tombstone: c.request.method === "DELETE" })];
  if (new Set(items.map(i => i.coll + "/" + i.ek)).size !== items.length) throw badRequest();
  await consumeProof(c);
  const rewrap = await authorizeWrites(c, m, items, requests);
  const now = c.clock();
  const statements = recordCas(c.config.db, m.vault_id, items, now, { mode: "v2", incarnation: m.incarnation });
  let rows;
  try {
    rows = await dataBatch(c, m, [...statements, ...rewrap], true);
  } catch (error) {
    if (error instanceof Error && error.message.includes("mediary_mailbox_full")) throw mailboxFull();
    throw error;
  }
  const results = casOutcomes(items, rows);
  const meta = { serverTime: now, incarnation: m.incarnation };
  if (multi) return jsonList(JSON.stringify(meta).slice(0, -1) + ',"results":[', results, "]}");
  return Response.json({ ...meta, ...results[0] }, { status: results[0]!.ok ? 200 : 409 });
}
