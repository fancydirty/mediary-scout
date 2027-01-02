import { setTimeout as delay } from "node:timers/promises";
import {
  createSubtitleProviderFromConfig, ingestAssrtSubtitlePackage, isSubtitleRateLimitError, MAX_LOCAL_SUBTITLES_PER_EPISODE,
  MAX_ZIP_TOTAL_EXTRACTED_BYTES, prepareLocalSubtitleFile, resolveSubtitleTargetForFile, saveLocalSubtitleFile, subtitleSearchIssue, verifyConnectorSubtitleTicket,
  type AssrtCandidate, type LocalSubtitleWrite, type SubtitleProviderConfig, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, cinemaRecord, installationNonce, isHlc,
  openSubtitleUpload, parseSubtitleAnswer, parseSubtitleQuery, safeSubtitleLabel, sealSubtitleUpload, sha256Hex,
  SUBTITLE_CANDIDATE_TTL, SUBTITLE_CAPABILITY_KEY, SUBTITLE_CAPABILITY_TTL, SUBTITLE_REQUEST_TTL, subtitleAnswerKey,
  cleanSubtitleTitle, subtitleFormat, subtitleLanguageLabel, subtitleMatch, subtitleRelease,
  subtitleActivityKey, subtitleLogicalKey, subtitleQueryKey, subtitleRequest, SyncHttpError, type SubtitleHints,
  type CinemaDataClient, type CinemaSubtitleInbox, type DeviceGrant, type SubtitleDeclaration, type SubtitleHit,
  type SubtitleHost, type SubtitleQuery, type SubtitleResult, type SubtitleTarget, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import {
  confirmedSetting, hostDeclaration, isConfirmedSubtitleEnvelope, localSubtitleConfig, searchSubtitleSources, supportsSubtitleType, trackedSubtitleTarget,
} from "../subtitle-service";
import { ingestViewerFile } from "../subtitle-session";
import { isUpdateHoldActive, whileInFlight } from "../update-hold";
import { wireHash } from "./projection";
import { sendSubtitlePoke } from "./subtitle-activity";
import { publishSubtitlePreference } from "./subtitle-preference";
import { readHostTicket } from "./v2-host";
import { CinemaError, subtitleRoot } from "./v2-access";

type Context = {
  client: CinemaDataClient & CinemaSubtitleInbox;
  grant: DeviceGrant;
  repo: WorkflowRepository;
  accountId: string;
};
type Candidates = Extract<SubtitleResult, { status: "candidates" }>;
export type SubtitleCommand = SubtitleTarget & { requestId?: string } & (
  | ({ op: "search"; query: string; onProgress?: (page: Candidates) => void } & SubtitleHints)
  | { op: "import" | "versions"; ref: string }
  | { op: "prefer"; sha256: string; enabled: boolean }
  | { op: "upload"; fileName: string; data: Uint8Array }
);
const assignment = (g: DeviceGrant): SubtitleHost =>
  ({ v: 1, hostId: g.ownerSlot, hostEpoch: g.hostEpoch, incarnation: g.incarnation });
const sameTarget = (a: SubtitleTarget, b: SubtitleTarget) => a.mediaType === b.mediaType && a.tmdbId === b.tmdbId &&
  a.seasonNumber === b.seasonNumber && a.episodeCode === b.episodeCode;
const changed = () => new CinemaError("partition_changed", 403);
const payload = (value: unknown) => ({ value: canonicalJsonStringify(value) });
const UPLOAD_REQUEST_TIMEOUT_MS = 35_000;
const LOOKUP_REQUEST_TIMEOUT_MS = 65_000;
const MAX_CANDIDATES_PER_SLOT = 120;
const MAX_TOTAL_CANDIDATES = 600;
const MAX_COMPLETED_RESULTS = 200;

async function buildCommandFields(command: SubtitleCommand, interactive: boolean) {
  const { op } = command;
  switch (op) {
    case "upload":
      return { op, fileName: command.fileName, sizeBytes: command.data.length, sha256: await sha256Hex(command.data) };
    case "prefer":
      return { op, sha256: command.sha256, enabled: command.enabled };
    case "versions":
    case "import":
      return { op, ref: command.ref };
    case "search":
      return { op, query: command.query,
        ...(interactive && command.onProgress ? { progressive: true as const } : {}),
        ...(interactive && command.preference ? { preference: command.preference } : {}),
        ...(interactive && command.release ? { release: command.release } : {}) };
  }
}

async function interactiveOrigins(ctx: Context, now: number) {
  const { ticket, row } = await readHostTicket(ctx.repo, ctx.accountId);
  if (!ticket || !row?.remoteRev || row.pushedHash !== row.localHash || ticket.holderDeviceId !== ctx.grant.ownerSlot ||
      ticket.hostEpoch !== ctx.grant.hostEpoch || ticket.expiresAt <= now || !Array.isArray(ticket.subtitlePokeOrigins)) return null;
  return ticket.subtitlePokeOrigins;
}

// Read accepted, authenticated receipts even after the execution deadline.
// Revalidate at the last instant at which both records could be accepted.
// This read path cannot submit, extend or resurrect a command.
export async function confirmedImportReceipt(ctx: Context, requestId: string) {
  const { repo, accountId, grant } = ctx;
  const raw = await confirmedSetting(repo, accountId, subtitleQueryKey(grant.slot), grant.slot);
  if (!raw || typeof raw !== "object" || !("value" in raw) || typeof raw.value !== "string") return null;
  let deadline: number;
  try { deadline = JSON.parse(raw.value).deadline; } catch { return null; }
  if (!Number.isSafeInteger(deadline)) return null;
  const q = parseSubtitleQuery(raw, assignment(grant), grant.slot, deadline - 1);
  if (!q || q.requestId !== requestId || (q.op !== "upload" && q.op !== "import")) return null;
  const value = await confirmedSetting(repo, accountId, subtitleAnswerKey(grant.slot), grant.ownerSlot);
  const result = parseSubtitleAnswer(value, q, deadline - 1);
  return result?.status === "published" || result?.status === "error" ? result : null;
}

export async function notifySubtitleActivity(ctx: Context, target: SubtitleTarget, now: number, signal: AbortSignal,
  pull?: () => Promise<void>) {
  const origins = await interactiveOrigins(ctx, now);
  const host = assignment(ctx.grant);
  if (!origins || !await hostDeclaration(ctx.repo, ctx.accountId, host, now) ||
      !await trackedSubtitleTarget(ctx.repo, ctx.accountId, target) || signal.aborted) return;
  const slot = ctx.grant.slot, requestId = installationNonce();
  const query: SubtitleQuery = { ...target, ...host, op: "wake", slot, requestId, deadline: now + SUBTITLE_REQUEST_TTL - 5000 };
  if (!parseSubtitleQuery(payload(query), host, slot, now)) return;
  try {
    await put(ctx, subtitleActivityKey(slot), query, now);
  } catch (error) {
    if (error instanceof CinemaError && error.code === "subtitle_conflict" && pull && !signal.aborted) {
      await pull();
      await put(ctx, subtitleActivityKey(slot), query, now);
    } else {
      throw error;
    }
  }
  void sendSubtitlePoke(ctx.grant.keys, host, slot, requestId, now, origins, signal).catch(() => undefined);
}

// Unlike persistent preferences these commands must never queue offline. Only
// the signed Worker CAS becomes authoritative. A normal pull mirrors its ack.
async function put(ctx: Context, logicalKey: string, value: unknown, now: number,
  file?: { id: string; bytes: Uint8Array }, cancelRev?: number) {
  const { repo, accountId, grant, client } = ctx;
  const prior = await repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey });
  const previous = prior ? (JSON.parse(prior.envelopeJson) as SyncEnvelope).hlc : null;
  const rev = cancelRev ?? prior?.remoteRev ?? 0;
  const item = await cinemaRecord(grant.keys, "setting", {
    logicalKey, deviceId: grant.slot, hlc: advanceHlcLocal(isHlc(previous) ? previous : null, now, grant.slot),
    deleted: value === null, payload: value === null ? null : payload(value),
  }, rev);
  const reply = file ? await client.putSubtitleUpload(file.id, item, file.bytes) : await client.pushBatch([item], grant.incarnation);
  const result = "results" in reply ? reply.results[0] : reply;
  if (reply.incarnation !== grant.incarnation || !result?.ok || result.rev !== rev + 1 || !Number.isSafeInteger(result.seq)) {
    throw new CinemaError("subtitle_conflict");
  }
  return result;
}

type ViewerChannel = {
  now: () => number;
  signal: AbortSignal;
  // The grant rotates on refresh. Always get the current one in the same
  // queue as the replica, never hold this lock between polls.
  step: <T>(run: (ctx: Context, pull: () => Promise<void>) => Promise<T>) => Promise<T>;
};

/** Called serially for a single local installation. One request per slot. */
export async function askForSubtitles(channel: ViewerChannel, command: SubtitleCommand): Promise<SubtitleResult> {
  const { signal, step, now } = channel;
  signal.throwIfAborted();
  const started = await step(async (ctx, pull) => {
    await pull();
    const { accountId, grant, repo } = ctx;
    const host = assignment(grant);
    const cap = await hostDeclaration(repo, accountId, host, now());
    if (!cap || (command.op === "upload" && !cap.inbox)) throw new CinemaError("unsupported");
    const origins = await interactiveOrigins(ctx, now());
    if ((command.op === "versions" || command.op === "prefer") && !origins) throw new CinemaError("unsupported");
    if (command.op !== "upload" && command.op !== "prefer" && !cap.mediaTypes.includes(command.mediaType)) throw new CinemaError("unconfigured");
    if (!await trackedSubtitleTarget(repo, accountId, command)) throw new CinemaError("not_in_library");
    const { tmdbId, mediaType, seasonNumber, episodeCode } = command;
    const id = command.requestId ?? installationNonce();
    const requestWindowMs = command.op === "upload"
      ? Math.min(SUBTITLE_REQUEST_TTL - 5000, UPLOAD_REQUEST_TIMEOUT_MS)
      : SUBTITLE_REQUEST_TTL - 5000;
    const commandFields = await buildCommandFields(command, !!origins);
    if (command.requestId) {
      const key = subtitleQueryKey(grant.slot);
      const previous = parseSubtitleQuery(await confirmedSetting(repo, accountId, key, grant.slot), host, grant.slot, now());
      if (previous?.requestId === id) {
        if (!sameTarget(command, previous) ||
            !Object.entries(commandFields).every(([k, v]) => previous[k as keyof SubtitleQuery] === v)) throw changed();
        const row = await repo.getSyncStateRecord!({ accountId, logicalKey: key, coll: "setting" });
        if (!row) throw changed();
        return { query: previous, receipt: { rev: row.remoteRev, seq: 0 } };
      }
    }
    const query: SubtitleQuery = {
      ...host, slot: grant.slot, requestId: id, deadline: now() + requestWindowMs,
      tmdbId, mediaType, seasonNumber, episodeCode,
      ...commandFields,
    };
    if (!parseSubtitleQuery(payload(query), host, grant.slot, now())) throw new CinemaError("invalid_target");
    const file = command.op === "upload" && query.op === "upload" ?
      { id, bytes: await sealSubtitleUpload(grant.keys, query, command.data) } : undefined;
    signal.throwIfAborted();
    const logicalKey = subtitleQueryKey(grant.slot);
    try {
      const receipt = await put(ctx, logicalKey, query, now(), file);
      if (origins) void sendSubtitlePoke(grant.keys, host, grant.slot, id, now(), origins, signal).catch(() => undefined);
      return { query, receipt };
    } catch (error) {
      // A transport failure can follow a successful CAS. Recover the exact
      // request by reading the slot once. Never submit the file twice.
      if (!(error instanceof Error && ["Offline", "TimeoutError"].includes(error.name) ||
          error instanceof SyncHttpError && error.status >= 500 && error.status !== 507)) throw error;
      await pull();
      const seen = await confirmedSetting(repo, accountId, logicalKey, grant.slot);
      const row = await repo.getSyncStateRecord!({ accountId, logicalKey, coll: "setting" });
      if (!row || parseSubtitleQuery(seen, host, grant.slot, now())?.requestId !== id) throw error;
      return { query, receipt: { rev: row.remoteRev, seq: 0 } };
    }
  });
  const { query, receipt } = started;
  let complete = false;
  let cancelConfirmed = false;
  try {
    let lastSeq = receipt.seq;
    let shown = 0;
    // Viewer and host share query.deadline; cap wall-clock wait in case the platform clock stalls.
    const capMs = command.op === "upload" ? UPLOAD_REQUEST_TIMEOUT_MS : LOOKUP_REQUEST_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(query.deadline - now(), capMs)));
    const bounded = AbortSignal.any([timeout, signal]);
    for (let round = 0; now() < query.deadline && !bounded.aborted; round++) {
      await delay(round < 6 ? 400 : 1000, undefined, { signal: bounded }).catch(() => undefined);
      if (bounded.aborted) break;
      const reply = await step(async (ctx, pull) => {
        const { client, grant, repo, accountId } = ctx;
        if (grant.slot !== query.slot || grant.ownerSlot !== query.hostId ||
            grant.incarnation !== query.incarnation || grant.hostEpoch !== query.hostEpoch) throw changed();
        const status = await client.status();
        if (status.incarnation !== query.incarnation) throw changed();
        if (status.nextSeq <= lastSeq) return null;
        await pull();
        lastSeq = status.nextSeq;
        if (now() >= query.deadline || bounded.aborted) return null;
        const own = await confirmedSetting(repo, accountId, subtitleQueryKey(query.slot), query.slot);
        if (parseSubtitleQuery(own, assignment(grant), grant.slot, now())?.requestId !== query.requestId) {
          if (now() >= query.deadline || bounded.aborted) return null;
          throw changed();
        }
        const value = await confirmedSetting(repo, accountId, subtitleAnswerKey(query.slot), query.hostId);
        const answer = parseSubtitleAnswer(value, query, now());
        if (answer?.status === "published") {
          const local = await repo.listLocalSubtitles!({ accountId, tmdbId: query.tmdbId, mediaType: query.mediaType,
            seasonNumber: query.seasonNumber, episodeCode: query.episodeCode });
          if (!answer.hashes.every(hash => local.some(s => s.sha256 === hash))) throw new CinemaError("unavailable");
        }
        return answer;
      });
      signal.throwIfAborted();
      if (reply?.status === "candidates" && reply.pending && command.op === "search") {
        if (reply.candidates.length > shown) command.onProgress?.(reply);
        shown = reply.candidates.length;
        continue;
      }
      if (reply) {
        complete = true;
        return reply;
      }
    }
    signal.throwIfAborted();
  } finally {
    // Never cancel a successor, even if an HTTP response arrived late.
    if (!complete && (command.op === "search" || command.op === "versions" || !command.requestId)) {
      await step(async ctx => {
        if (ctx.grant.slot === query.slot && ctx.grant.hostEpoch === query.hostEpoch && ctx.grant.incarnation === query.incarnation) {
          await put(ctx, subtitleQueryKey(query.slot), null, now(), undefined, receipt.rev);
          cancelConfirmed = true;
        }
      }).catch(() => {
        cancelConfirmed = false;
      });
    }
  }
  signal.throwIfAborted();
  // For uploads, fall back to a local session only when cancellation was confirmed;
  // an unknown publication outcome must not split-brain with a slow host commit.
  if (command.op === "upload") throw new CinemaError(cancelConfirmed ? "timeout" : "unavailable", 503);
  throw new CinemaError(command.op === "search" || command.op === "versions" ? "timeout" : "unavailable");
}

type HostRuntime = Context & {
  profile: WorkflowRepository;
  peers: () => string[];
  signal: AbortSignal;
  now: () => number;
  authorized: () => boolean;
  activate?: (openedAt: number) => void;
  replicate: (pullOnly?: boolean) => Promise<void>;
  withLock?: <T>(fn: (locked: HostRuntime) => Promise<T>) => Promise<T>;
  ticketValid?: () => boolean;
};

type SearchQuery = Extract<SubtitleQuery, { op: "search" }>;
type ImportQuery = Extract<SubtitleQuery, { op: "import" | "upload" }>;
type CachedHit = { query: SearchQuery; candidate: AssrtCandidate; expiresAt: number; revision: string; version?: string; parent?: string };
type CachedEntry = { ref: string; hit: CachedHit };
type PublishHits = (result: SubtitleResult, entries: CachedEntry[]) => Promise<void>;
type ImportReceipt = { hash: string; deduplicatedCount: number; skippedCount: number };
type CompletedResult = { slot: string; requestId: string; queryKey: string; result: SubtitleResult; expiresAt: number };
type StagedImport =
  | { kind: "error"; result: SubtitleResult }
  | {
      kind: "staged";
      files: Map<string, LocalSubtitleWrite>;
      deduplicatedCount: number;
      skippedCount: number;
      validUntil: number;
      cfgRevision: string;
    };
const revisionOf = (cfg: SubtitleProviderConfig) => wireHash(JSON.stringify([
  cfg.assrtToken, cfg.subdlApiKey, cfg.connectors?.map(c => [c.connectorId, c.configRev, c.baseUrl, c.expectedOrigin, c.bearerToken]),
]));
const privateValues = (cfg: SubtitleProviderConfig) => [
  cfg.assrtToken, cfg.subdlApiKey, ...(cfg.connectors ?? []).flatMap(c => [c.baseUrl, c.expectedOrigin, c.bearerToken,
    typeof c.ticketSecret === "string" ? c.ticketSecret : undefined]),
].filter((s): s is string => !!s);
function privateReferences(cfg: SubtitleProviderConfig, candidate: AssrtCandidate) {
  const ticket = candidate.externalId;
  if (!ticket) return [];
  if (candidate.source === "connector") {
    for (const c of cfg.connectors ?? []) {
      if (!c.ticketSecret || !c.accountId) continue;
      const verified = verifyConnectorSubtitleTicket(ticket, c.ticketSecret,
        { accountId: c.accountId, connectorId: c.connectorId, configRev: c.configRev });
      if (verified) return [ticket, verified.ref];
    }
  }
  return [ticket, ticket.split("/").at(-1)!].filter(Boolean);
}
const reflected = (label: string, secrets: string[]) =>
  secrets.some(s => label === s || (s.length >= 4 && label.includes(s)));

export function displayHit(ref: string, candidate: AssrtCandidate, secrets: string[], hints: SubtitleHints = {}): SubtitleHit {
  const clean = (value: string | undefined, max: number) => safeSubtitleLabel(value, max) && !reflected(value, secrets)
    ? cleanSubtitleTitle(value) : "";
  const name = clean(candidate.title, 512);
  const label = clean(candidate.lang, 64);
  const lang = candidate.versions && candidate.versions > 1 && /简|簡/.test(label) && /繁/.test(label)
    ? "简体 · 繁体" + (/双语|雙語/.test(label) ? " · 双语" : "")
    : subtitleLanguageLabel(label, name) || label || "外挂字幕";
  const release = subtitleRelease(name);
  const site = clean(candidate.releaseSite, 64).replace(/^SubDL(?: · )?/i, "");
  const formats = candidate.versions && candidate.formats?.filter(f => /^(?:ASS|SSA|VTT|SUP|SRT)$/.test(f)).join(" + ");
  const title = [formats, release.label, site && !release.label.includes(site) && site].filter(Boolean).join(" · ");
  const format = subtitleFormat(name);
  return { ref, title: title || (name && name.length <= 90 ? name : lang), lang,
    source: candidate.source === "connector" || candidate.source === "subdl" ? candidate.source : "assrt",
    ...(format ? { format } : {}),
    ...(candidate.versions && candidate.versions > 1 ? { versions: candidate.versions } : {}),
    ...(subtitleMatch(name, hints.release).matched ? { matched: true } : {}) };
}

export function subtitleSecrets(cfg: SubtitleProviderConfig, rows: AssrtCandidate[]) {
  return [...privateValues(cfg), ...rows.flatMap(candidate => privateReferences(cfg, candidate))];
}

const finished = (prior: unknown, q: SubtitleQuery, now: number) => {
  const a = parseSubtitleAnswer(prior, q, now);
  return a && !(a.status === "candidates" && a.pending);
};

// Count first so an updater cannot observe idle between admission and the
// first irreversible write. Leave a held request unanswered for the next host.
function withSubtitleCommit(work: () => Promise<void>) {
  return whileInFlight(async () => {
    if (isUpdateHoldActive(Date.now())) return;
    await work();
  });
}

// Partition-local, bounded to the most recent command per slot. No provider
// URL, file contents or private reference is persisted here or projected to Sync.
const receiptKey = (q: ImportQuery) => "subtitle_receipt:v1:" + q.slot;
async function saveImportReceipt(ctx: Context, q: ImportQuery, receipt: ImportReceipt) {
  await ctx.repo.setAccountSetting(ctx.accountId, receiptKey(q),
    JSON.stringify({ requestId: q.requestId, query: wireHash(canonicalJsonStringify(q)), ...receipt }));
}
async function loadImportReceipt(ctx: Context, q: ImportQuery): Promise<ImportReceipt | null> {
  const value = await ctx.repo.getAccountSetting(ctx.accountId, receiptKey(q));
  if (!value) return null;
  const saved = JSON.parse(value);
  if (saved.requestId !== q.requestId) return null;
  if (saved.query !== wireHash(canonicalJsonStringify(q)) || !/^[\da-f]{64}$/.test(saved.hash)) throw changed();
  return saved;
}

export class SubtitleHostBroker {
  private readonly candidates = new Map<string, CachedHit>();
  private readonly versionCandidates = new Map<string, CachedHit>();
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, CompletedResult>();

  clear() {
    this.candidates.clear();
    this.versionCandidates.clear();
    this.completed.clear();
    this.inFlight.clear();
  }

  private expire(now: number) {
    for (const [ref, hit] of this.candidates) {
      if (hit.expiresAt <= now) this.candidates.delete(ref);
    }
    for (const [ref, hit] of this.versionCandidates) {
      if (hit.expiresAt <= now) this.versionCandidates.delete(ref);
    }
    for (const [key, entry] of this.completed) {
      if (entry.expiresAt <= now) this.completed.delete(key);
    }
  }

  private recordCompleted(slot: string, query: SubtitleQuery, result: SubtitleResult, now: number) {
    const cacheKey = `${slot}:${query.requestId}`;
    this.completed.set(cacheKey, {
      slot,
      requestId: query.requestId,
      queryKey: canonicalJsonStringify(query),
      result,
      expiresAt: Math.max(query.deadline, now + SUBTITLE_REQUEST_TTL),
    });
    while (this.completed.size > MAX_COMPLETED_RESULTS) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }

  private storeCandidates(slot: string, entries: Array<{ ref: string; hit: CachedHit }>, now: number, pool: "search" | "version" = "search") {
    this.expire(now);
    const target = pool === "version" ? this.versionCandidates : this.candidates;
    for (const { ref, hit } of entries) {
      target.set(ref, hit);
    }
    let slotCount = 0;
    for (const hit of target.values()) {
      if (hit.query.slot === slot) slotCount++;
    }
    if (slotCount > MAX_CANDIDATES_PER_SLOT) {
      for (const [ref, hit] of target) {
        if (slotCount <= MAX_CANDIDATES_PER_SLOT) break;
        if (hit.query.slot === slot) {
          target.delete(ref);
          slotCount--;
        }
      }
    }
    while (target.size > MAX_TOTAL_CANDIDATES) {
      const oldest = target.keys().next().value;
      if (oldest === undefined) break;
      target.delete(oldest);
    }
  }

  private async announceCapability(ctx: HostRuntime): Promise<SubtitleProviderConfig | null> {
    const { accountId, grant, repo, now } = ctx;
    if (isDemoMode() || grant.role !== "host" || grant.ownerSlot !== grant.slot || !ctx.authorized()) return null;
    const host = assignment(grant);
    const available = await localSubtitleConfig(ctx.profile, accountId, "inspect").catch(() => null);
    if (!available) return null;
    const mediaTypes = (["movie", "tv", "anime"] as const).filter(type => supportsSubtitleType(available, type));
    const prev = await hostDeclaration(repo, accountId, host, now());
    if (!prev || !prev.inbox || prev.expiresAt < now() + 90_000 || prev.mediaTypes.join() !== mediaTypes.join()) {
      const cap: SubtitleDeclaration = { ...host, inbox: true, mediaTypes, expiresAt: now() + SUBTITLE_CAPABILITY_TTL - 5000 };
      await put(ctx, SUBTITLE_CAPABILITY_KEY, cap, now());
    }
    return available;
  }

  async serve(ctx: HostRuntime, announceOnly = false) {
    const runLocked = <T>(fn: (locked: HostRuntime) => Promise<T>): Promise<T> =>
      ctx.withLock ? ctx.withLock(fn) : fn(ctx);
    const checkValid = (locked: HostRuntime, slot: string, deadline: number) =>
      !locked.signal.aborted &&
      locked.authorized() &&
      locked.peers().includes(slot) &&
      locked.now() < deadline &&
      (locked.ticketValid ? locked.ticketValid() : true);
    const isCurrentQuery = async (locked: HostRuntime, slot: string, expected: SubtitleQuery) => {
      const raw = await confirmedSetting(locked.repo, locked.accountId, subtitleQueryKey(slot), slot);
      const latest = parseSubtitleQuery(raw, assignment(locked.grant), slot, locked.now());
      return Boolean(latest && canonicalJsonStringify(latest) === canonicalJsonStringify(expected));
    };

    if (announceOnly) {
      this.expire(ctx.now());
      await this.announceCapability(ctx);
      return;
    }

    const pending = await runLocked(async locked => {
      this.expire(locked.now());
      const available = await this.announceCapability(locked);
      if (!available) return [];
      const host = assignment(locked.grant);
      const items: Array<{ slot: string; query: Exclude<SubtitleQuery, { op: "wake" }> }> = [];
      for (const slot of locked.peers()) {
        if (locked.activate) {
          const activity = await confirmedSetting(locked.repo, locked.accountId, subtitleActivityKey(slot), slot);
          const wake = parseSubtitleQuery(activity, host, slot, locked.now());
          if (wake?.op === "wake") locked.activate(wake.deadline - SUBTITLE_REQUEST_TTL + 5000);
        }
        const raw = await confirmedSetting(locked.repo, locked.accountId, subtitleQueryKey(slot), slot);
        const query = parseSubtitleQuery(raw, host, slot, locked.now());
        if (!query || query.op === "wake" || !locked.authorized()) continue;
        if (this.inFlight.has(`${slot}:${query.requestId}`)) continue;
        if (query.op !== "upload") locked.activate?.(query.deadline - SUBTITLE_REQUEST_TTL + 5000);
        const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
        if (finished(prior, query, locked.now())) continue;
        items.push({ slot, query });
      }
      return items;
    });

    const settled = await Promise.allSettled(pending.map(async ({ slot, query }) => {
      const cacheKey = `${slot}:${query.requestId}`;
      if (this.inFlight.has(cacheKey)) return;
      this.inFlight.add(cacheKey);
      const queryKey = canonicalJsonStringify(query);
      const bounded = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(1, query.deadline - ctx.now()))]);
      const valid = (locked: HostRuntime) => !bounded.aborted && checkValid(locked, slot, query.deadline);
      const current = async (locked: HostRuntime) => {
        if (!valid(locked) || !await isCurrentQuery(locked, slot, query)) return false;
        const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
        return valid(locked) && !finished(prior, query, locked.now());
      };
      const answer = async (locked: HostRuntime, result: SubtitleResult) => {
        if (!valid(locked)) return;
        await put(locked, subtitleAnswerKey(slot), { ...subtitleRequest(query), ...result }, locked.now());
        if (!(result.status === "candidates" && result.pending) && !this.completed.has(cacheKey)) {
          this.recordCompleted(slot, query, result, locked.now());
        }
        if (result.status === "published" && query.op === "import") {
          this.candidates.delete(query.ref);
          this.versionCandidates.delete(query.ref);
        }
      };
      try {
        const plan = await runLocked(async locked => {
          if (!await current(locked)) return;
          const done = this.completed.get(cacheKey);
          if (done) {
            await locked.replicate(true);
            if (!await current(locked)) return;
            const replay = () => answer(locked, done.queryKey === queryKey ? done.result : { status: "error", code: "candidate_expired" });
            if (query.op === "search" || query.op === "versions") await replay();
            else await withSubtitleCommit(replay);
            return;
          }
          if (!await trackedSubtitleTarget(locked.repo, locked.accountId, query)) {
            await answer(locked, { status: "error", code: "not_in_library" });
            return;
          }
          if (query.op === "prefer") {
            await locked.replicate(true);
            if (!await current(locked)) return;
            await withSubtitleCommit(async () => {
              const ok = await publishSubtitlePreference(locked, query, query.sha256, query.enabled, locked.now(), () => valid(locked));
              const result: SubtitleResult = ok
                ? { status: "published", hashes: [query.sha256], deduplicatedCount: 0, skippedCount: 0 }
                : { status: "error", code: "unavailable" };
              this.recordCompleted(slot, query, result, locked.now());
              await answer(locked, result);
            });
            return;
          }
          if (query.op === "import" || query.op === "upload") {
            const saved = await loadImportReceipt(locked, query);
            if (saved) {
              await withSubtitleCommit(() => this.confirmImport(locked, query, saved, () => current(locked), answer));
              return;
            }
          }
          const cfg = await localSubtitleConfig(locked.profile, locked.accountId, query.op === "upload" ? "inspect" : "use").catch(() => null);
          if (!cfg) {
            await answer(locked, { status: "error", code: query.op === "upload" ? "unavailable" : "unconfigured" });
            return;
          }
          const hit = "ref" in query ? (this.candidates.get(query.ref) ?? this.versionCandidates.get(query.ref)) : undefined;
          if ("ref" in query && (!hit || hit.query.slot !== slot || hit.query.incarnation !== query.incarnation ||
              hit.query.hostEpoch !== query.hostEpoch || hit.query.hostId !== query.hostId || !sameTarget(query, hit.query) ||
              hit.expiresAt <= locked.now() || hit.revision !== revisionOf(cfg))) {
            await answer(locked, { status: "error", code: "candidate_expired" });
            return;
          }
          return { cfg, hit, ctx: locked };
        });
        if (!plan || !valid(ctx)) return;
        const { cfg, hit } = plan;
        if (query.op === "search" || query.op === "versions") {
          const publish = async (result: SubtitleResult, entries: CachedEntry[]) => runLocked(async locked => {
            if (!valid(locked)) return;
            await locked.replicate(true);
            if (!await current(locked)) return;
            // Install refs before the answer CAS, including an intermediate
            // page. The viewer may import a fast hit immediately.
            this.storeCandidates(slot, entries, locked.now(), query.op === "versions" ? "version" : "search");
            await answer(locked, result);
          });
          try {
            if (query.op === "search") await this.runSearch(query, cfg, bounded, ctx.now, publish);
            else await this.versions(plan.ctx, query, hit!, cfg, bounded, publish);
          } catch (error) {
            if (bounded.aborted || error instanceof CinemaError && error.code === "partition_changed") return;
            if (error instanceof SyncHttpError || error instanceof Error && ["Offline", "SyncDeviceEvictedError",
              "SyncVaultResetError", "SyncPaymentRequiredError"].includes(error.name)) throw error;
            const rateLimited = isSubtitleRateLimitError(error) || subtitleSearchIssue(error) === "rate_limited";
            await publish({ status: "error", code: rateLimited ? "rate_limited" : "source_failed" }, []);
          }
          return;
        }
        if (query.op === "prefer") return;
        const commit = async (locked: HostRuntime, staged: StagedImport) => {
          if (staged.kind === "error") return answer(locked, staged.result);
          if (!await trackedSubtitleTarget(locked.repo, locked.accountId, query)) {
            return answer(locked, { status: "error", code: "not_in_library" });
          }
          if (query.op === "import" && (locked.now() >= staged.validUntil ||
              revisionOf(await localSubtitleConfig(locked.profile, locked.accountId)) !== staged.cfgRevision)) {
            return answer(locked, { status: "error", code: "candidate_expired" });
          }
          if (staged.files.size !== 1) return answer(locked, {status:"error",code:"invalid_file"});
          const [hash, file] = staged.files.entries().next().value!;
          const receipt = { hash, deduplicatedCount: staged.deduplicatedCount, skippedCount: staged.skippedCount };
          // Journal the intended hash before the first file write. A restart
          // can only verify that exact file; it can never refetch a changed ZIP.
          await saveImportReceipt(locked, query, receipt);
          if (!valid(locked)) return;
          try {
            const saved = await saveLocalSubtitleFile({ ...file, ...subtitleRoot(locked.profile), signal: bounded });
            if (saved.subtitle.sha256 !== hash) throw new CinemaError("invalid_file");
            if (saved.deduplicated) {
              receipt.deduplicatedCount++;
              await saveImportReceipt(locked, query, receipt);
            }
          } catch (error) {
            const code = error instanceof Error && error.message.startsWith("LOCAL_SUBTITLE_LIMIT_REACHED") ? "quota" : "unavailable";
            return answer(locked, { status: "error", code });
          }
          await this.confirmImport(locked, query, receipt, () => current(locked), answer);
        };
        const stageAndCommit = async () => {
          let staged: StagedImport;
          try {
            staged = await this.stageImport(plan.ctx, query, cfg, hit, bounded, () => valid(ctx));
          } catch (error) {
            if (bounded.aborted || error instanceof CinemaError && error.code === "partition_changed") return;
            if (error instanceof SyncHttpError && error.status !== 404 || error instanceof Error &&
                ["Offline", "SyncDeviceEvictedError", "SyncVaultResetError", "SyncPaymentRequiredError"].includes(error.name)) throw error;
            const rateLimited = isSubtitleRateLimitError(error) || subtitleSearchIssue(error) === "rate_limited";
            staged = {
              kind: "error",
              result: {
                status: "error",
                code: query.op === "upload" ? "invalid_file" : rateLimited ? "rate_limited" : "source_failed",
              },
            };
          }
          if (bounded.aborted) return;
          await runLocked(async locked => {
            if (!valid(locked)) return;
            await locked.replicate(true);
            if (!await current(locked)) return;
            if (query.op === "upload") return commit(locked, staged);
            return withSubtitleCommit(() => commit(locked, staged));
          });
        };
        // Taking an upload consumes the one-shot inbox entry. Admit it once
        // before staging. Provider downloads are retryable and stay uncounted.
        if (query.op === "upload") await withSubtitleCommit(stageAndCommit);
        else await stageAndCommit();
      } finally {
        this.inFlight.delete(cacheKey);
      }
    }));
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  private async confirmImport(ctx: HostRuntime, q: ImportQuery, receipt: ImportReceipt,
    stillCurrent: () => Promise<boolean>,
    answer: (ctx: HostRuntime, result: SubtitleResult) => Promise<void>) {
    if (!await stillCurrent()) return;
    await ctx.replicate();
    if (!await stillCurrent()) return;
    const { hash, deduplicatedCount, skippedCount } = receipt;
    const logicalKey = subtitleLogicalKey(q.mediaType, q.tmdbId, q.seasonNumber, q.episodeCode, hash);
    const row = await ctx.repo.getSyncStateRecord!({ accountId: ctx.accountId, coll: "subtitle", logicalKey });
    const verified = isConfirmedSubtitleEnvelope(row, logicalKey) &&
      await publishSubtitlePreference(ctx, q, hash, true, ctx.now(), () => true);
    if (!await stillCurrent()) return;
    const result: SubtitleResult = verified ? { status: "published", hashes: [hash], deduplicatedCount, skippedCount }
      : { status: "error", code: "unavailable" };
    this.recordCompleted(q.slot, q, result, ctx.now());
    await answer(ctx, result);
  }

  private async runSearch(q: SearchQuery, cfg: SubtitleProviderConfig, signal: AbortSignal, now: () => number, publish: PublishHits) {
    if (!supportsSubtitleType(cfg, q.mediaType)) return publish({ status: "error", code: "unconfigured" }, []);
    const expiresAt = now() + SUBTITLE_CANDIDATE_TTL - 5000;
    const revision = revisionOf(cfg);
    const entries: CachedEntry[] = [];
    const candidates: SubtitleHit[] = [];
    const append = (rows: AssrtCandidate[]) => {
      const secrets = subtitleSecrets(cfg, rows);
      for (const candidate of rows.slice(0, 30 - candidates.length)) {
        const ref = installationNonce();
        entries.push({ ref, hit: { query: q, expiresAt, revision, candidate } });
        const item = displayHit(ref, candidate, secrets, q);
        if (!q.progressive) {
          delete item.matched;
          delete item.versions;
        }
        candidates.push(item);
      }
    };
    const found = await searchSubtitleSources({ ...cfg, tmdbId: q.tmdbId, mediaType: q.mediaType,
      ...(q.mediaType !== "movie" ? { seasonNumber: q.seasonNumber, episodeNumber: Number(q.episodeCode.split("E")[1]) } : {}),
    }, q.query, signal, q, q.progressive ? async (batch, pending) => {
      if (candidates.length >= 30) return;
      append(batch);
      await publish({ status: "candidates", expiresAt, candidates: [...candidates], pending }, entries);
    } : undefined);
    if (found.issue && !found.candidates.length) return publish({ status: "error", code: found.issue }, []);
    append(found.candidates.slice(candidates.length));
    await publish({ status: "candidates", expiresAt, candidates, ...(found.issue ? { partial: true } : {}) }, entries);
  }

  private async versions(ctx: HostRuntime, q: Extract<SubtitleQuery, { op: "versions" }>, hit: CachedHit,
    cfg: SubtitleProviderConfig, signal: AbortSignal, publish: PublishHits) {
    if (hit.version || hit.candidate.source === "connector") return publish({status:"error",code:"candidate_expired"}, []);
    const provider = createSubtitleProviderFromConfig({ ...cfg, tmdbId: q.tmdbId, mediaType: q.mediaType, signal,
      ...(q.mediaType !== "movie" ? { seasonNumber: q.seasonNumber, episodeNumber: Number(q.episodeCode.split("E")[1]) } : {}) });
    const fetchFiles = () => provider!.detailByCandidate(hit.candidate);
    const files = await fetchFiles();
    const result = await ingestAssrtSubtitlePackage({
      repository: ctx.repo, accountId: ctx.accountId, tmdbId: q.tmdbId, mediaType: q.mediaType, files, signal,
      candidateId: hit.candidate.id, source: hit.candidate.source ?? "assrt", refreshFiles: fetchFiles, inspectOnly: true,
      allowedSeasons: [q.seasonNumber], defaultSeasonNumber: q.seasonNumber, matchEpisodeCodes: [q.episodeCode],
      preferredLanguage: hit.query.preference, release: hit.query.release,
    });
    if (!result.versions.length) return publish({ status: "error", code: result.rateLimited ? "rate_limited" : "invalid_file" }, []);
    const secrets = subtitleSecrets(cfg, [hit.candidate]);
    const entries: CachedEntry[] = [];
    const candidates = result.versions.map(v => {
      const ref = installationNonce();
      entries.push({ ref, hit: { ...hit, version: v.id, parent: q.ref } });
      const { versions: _count, formats: _formats, ...candidate } = hit.candidate;
      const item = displayHit(ref, { ...candidate, title: v.fileName, lang: v.language }, secrets, hit.query);
      delete item.versions;
      item.title = item.title.slice(0, 64).trim().replace(/[\uD800-\uDBFF]$/, "");
      return item;
    });
    await publish({ status: "candidates", expiresAt: hit.expiresAt, candidates }, entries);
  }

  private async stageImport(
    ctx: Context & { now: () => number },
    q: ImportQuery,
    cfg: SubtitleProviderConfig,
    hit: CachedHit | undefined,
    signal: AbortSignal,
    valid: () => boolean,
  ): Promise<StagedImport> {
    const { repo, accountId, grant, client } = ctx;
    // Stage bounded, validated content in memory. A slow provider cannot write
    // to the household until a fresh lock + pull rechecks the sender and assignment.
    const files = new Map<string, LocalSubtitleWrite>();
    let size = 0;
    const secrets = privateValues(cfg);
    const save = async (input: LocalSubtitleWrite) => {
      signal.throwIfAborted();
      if (!sameTarget(input, q)) throw changed();
      const { record, normalized } = prepareLocalSubtitleFile(input);
      if (files.has(record.sha256)) return { subtitle: record, deduplicated: true };
      if (files.size >= MAX_LOCAL_SUBTITLES_PER_EPISODE || size + normalized.length > MAX_ZIP_TOTAL_EXTRACTED_BYTES) {
        throw new CinemaError("quota");
      }
      if (q.op === "import") {
        if (secrets.some(s => s.length >= 6 && normalized.includes(s))) throw new CinemaError("invalid_file");
        // A provider may use a download key as its basename. Match first,
        // then publish a neutral name instead of the private reference.
        if (!safeSubtitleLabel(input.fileName, 200) || reflected(input.fileName, secrets)) {
          input = { ...input, fileName: record.title + "." + q.episodeCode + "." + record.ext };
        }
      }
      files.set(record.sha256, input);
      size += normalized.length;
      return { subtitle: record, deduplicated: false };
    };
    let staged;
    let validUntil = q.deadline;
    const cfgRevision = revisionOf(cfg);
    if (q.op === "upload") {
      const ciphertext = await client.takeSubtitleUpload(q.requestId);
      const bytes = await openSubtitleUpload(grant.keys, q, ciphertext);
      staged = await ingestViewerFile(repo, accountId, q, q.fileName, Buffer.from(bytes), save);
    } else {
      if (!hit || hit.query.slot !== q.slot || hit.query.incarnation !== q.incarnation ||
          hit.query.hostEpoch !== q.hostEpoch || hit.query.hostId !== q.hostId || !sameTarget(q, hit.query) ||
          hit.expiresAt <= ctx.now() || hit.revision !== cfgRevision) {
        return { kind: "error", result: { status: "error", code: "candidate_expired" } };
      }
      validUntil = Math.min(validUntil, hit.expiresAt);
      const { candidate } = hit;
      secrets.push(...privateReferences(cfg, candidate));
      const provider = createSubtitleProviderFromConfig({ ...cfg, tmdbId: q.tmdbId, mediaType: q.mediaType, signal,
        ...(q.mediaType === "movie" ? {} : { seasonNumber: q.seasonNumber, episodeNumber: Number(q.episodeCode.split("E")[1]) }) });
      if (!provider) return { kind: "error", result: { status: "error", code: "unconfigured" } };
      const fetchFiles = () => provider.detailByCandidate(candidate);
      const entries = await fetchFiles();
      if (!entries.length || !valid()) return { kind: "error", result: { status: "error", code: "source_failed" } };
      const single = entries.length === 1 && !/\.zip$/i.test(entries[0]!.filename);
      const inferred = single && resolveSubtitleTargetForFile({ fileName: entries[0]!.filename, mediaType: q.mediaType,
        defaultSeasonNumber: q.seasonNumber });
      staged = await ingestAssrtSubtitlePackage({
        repository: repo, accountId, tmdbId: q.tmdbId, mediaType: q.mediaType, files: entries, signal,
        candidateId: candidate.id, source: candidate.source ?? "assrt", refreshFiles: fetchFiles,
        singleSelection: true, version: hit.version, preferredLanguage: hit.query.preference, release: hit.query.release,
        allowedSeasons: [q.seasonNumber], defaultSeasonNumber: q.seasonNumber, matchEpisodeCodes: [q.episodeCode],
        ...(single && !inferred ? { targetSeasonNumber: q.seasonNumber, targetEpisodeCode: q.episodeCode } : {}),
        saveFile: save,
      });
    }
    if (!files.size) return { kind: "error", result: { status: "error", code: isSubtitleRateLimitError(staged?.error) ? "rate_limited" : "invalid_file" } };
    if (!valid() || signal.aborted) throw changed();
    return {
      kind: "staged",
      files,
      deduplicatedCount: staged.deduplicatedCount,
      skippedCount: staged.skippedCount,
      validUntil,
      cfgRevision,
    };
  }
}
