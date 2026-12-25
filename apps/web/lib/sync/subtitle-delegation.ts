import { setTimeout as delay } from "node:timers/promises";
import {
  createSubtitleProviderFromConfig, ingestAssrtSubtitlePackage, MAX_LOCAL_SUBTITLES_PER_EPISODE,
  MAX_ZIP_TOTAL_EXTRACTED_BYTES, prepareLocalSubtitleFile, resolveSubtitleTargetForFile, saveLocalSubtitleFile, verifyConnectorSubtitleTicket,
  type AssrtCandidate, type LocalSubtitleWrite, type SubtitleProviderConfig, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, cinemaRecord, deriveBlobId, installationNonce, isHlc,
  openSubtitleUpload, parseSubtitleAnswer, parseSubtitleQuery, safeSubtitleLabel, sealSubtitleUpload, sha256Hex,
  SUBTITLE_CANDIDATE_TTL, SUBTITLE_CAPABILITY_KEY, SUBTITLE_CAPABILITY_TTL, SUBTITLE_REQUEST_TTL, subtitleAnswerKey,
  subtitleLogicalKey, subtitleQueryKey, subtitleRequest, SyncHttpError,
  type CinemaDataClient, type CinemaSubtitleInbox, type DeviceGrant, type SubtitleDeclaration, type SubtitleHit,
  type SubtitleHost, type SubtitleQuery, type SubtitleResult, type SubtitleTarget, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import {
  confirmedSetting, hostDeclaration, localSubtitleConfig, searchSubtitleSources, supportsSubtitleType, trackedSubtitleTarget,
} from "../subtitle-service";
import { ingestViewerFile } from "../subtitle-session";
import { wireHash } from "./projection";
import { CinemaError, subtitleRoot } from "./v2-access";

type Context = {
  client: CinemaDataClient & CinemaSubtitleInbox;
  grant: DeviceGrant;
  repo: WorkflowRepository;
  accountId: string;
};
export type SubtitleCommand = SubtitleTarget & (
  { op: "search"; query: string } | { op: "import"; ref: string } | { op: "upload"; fileName: string; data: Uint8Array }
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

async function buildCommandFields(
  command: SubtitleCommand,
): Promise<
  | { op: "search"; query: string }
  | { op: "import"; ref: string }
  | { op: "upload"; fileName: string; sizeBytes: number; sha256: string }
> {
  switch (command.op) {
    case "upload":
      return {
        op: command.op,
        fileName: command.fileName,
        sizeBytes: command.data.length,
        sha256: await sha256Hex(command.data),
      };
    case "import":
      return { op: command.op, ref: command.ref };
    case "search":
      return { op: command.op, query: command.query };
  }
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
    if (command.op !== "upload" && !cap.mediaTypes.includes(command.mediaType)) throw new CinemaError("unconfigured");
    if (!await trackedSubtitleTarget(repo, accountId, command)) throw new CinemaError("not_in_library");
    const { tmdbId, mediaType, seasonNumber, episodeCode } = command;
    const id = installationNonce();
    const requestWindowMs = command.op === "upload"
      ? Math.min(SUBTITLE_REQUEST_TTL - 5000, UPLOAD_REQUEST_TIMEOUT_MS)
      : SUBTITLE_REQUEST_TTL - 5000;
    const commandFields = await buildCommandFields(command);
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
    // Viewer and host share query.deadline; cap wall-clock wait in case the platform clock stalls.
    const capMs = command.op === "upload" ? UPLOAD_REQUEST_TIMEOUT_MS : LOOKUP_REQUEST_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(query.deadline - now(), capMs)));
    const bounded = AbortSignal.any([timeout, signal]);
    for (let round = 0; now() < query.deadline && !bounded.aborted; round++) {
      await delay(round < 3 ? 650 : 1500, undefined, { signal: bounded }).catch(() => undefined);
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
      if (reply) {
        complete = true;
        return reply;
      }
    }
    signal.throwIfAborted();
  } finally {
    // Never cancel a successor, even if an HTTP response arrived late.
    if (!complete) {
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
  if (command.op === "upload" && !cancelConfirmed) {
    throw new CinemaError("unavailable", 503);
  }
  throw new CinemaError("timeout");
}

type HostRuntime = Context & {
  profile: WorkflowRepository;
  peers: () => string[];
  signal: AbortSignal;
  now: () => number;
  authorized: () => boolean;
  replicate: () => Promise<void>;
  withLock?: <T>(fn: (locked: HostRuntime) => Promise<T>) => Promise<T>;
  ticketValid?: () => boolean;
};

type CachedHit = { query: SubtitleQuery; candidate: AssrtCandidate; expiresAt: number; revision: string };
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

function displayHit(ref: string, candidate: AssrtCandidate, secrets: string[], index: number): SubtitleHit {
  const clean = (value: string, max: number, fallback: string) =>
    safeSubtitleLabel(value, max) && !reflected(value, secrets) ? value : fallback;
  const title = clean(candidate.title, 160, "字幕 " + (index + 1));
  const ext = /\.(srt|ass|ssa|vtt|sup|zip)\b/i.exec(title)?.[1]?.toLowerCase() as SubtitleHit["format"];
  return { ref, title, lang: clean(candidate.lang, 64, "未标注语言"),
    source: candidate.source === "connector" || candidate.source === "subdl" ? candidate.source : "assrt",
    ...(ext ? { format: ext } : {}) };
}

export class SubtitleHostBroker {
  private readonly candidates = new Map<string, CachedHit>();
  private readonly completed = new Map<string, CompletedResult>();

  clear() {
    this.candidates.clear();
    this.completed.clear();
  }

  private expire(now: number) {
    for (const [ref, hit] of this.candidates) {
      if (hit.expiresAt <= now) this.candidates.delete(ref);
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

  private storeCandidates(slot: string, entries: Array<{ ref: string; hit: CachedHit }>, now: number) {
    this.expire(now);
    for (const { ref, hit } of entries) {
      this.candidates.set(ref, hit);
    }
    let slotCount = 0;
    for (const hit of this.candidates.values()) {
      if (hit.query.slot === slot) slotCount++;
    }
    if (slotCount > MAX_CANDIDATES_PER_SLOT) {
      for (const [ref, hit] of this.candidates) {
        if (slotCount <= MAX_CANDIDATES_PER_SLOT) break;
        if (hit.query.slot === slot) {
          this.candidates.delete(ref);
          slotCount--;
        }
      }
    }
    while (this.candidates.size > MAX_TOTAL_CANDIDATES) {
      const oldest = this.candidates.keys().next().value;
      if (oldest === undefined) break;
      this.candidates.delete(oldest);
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
      const items: Array<{ slot: string; query: SubtitleQuery }> = [];
      for (const slot of locked.peers()) {
        const raw = await confirmedSetting(locked.repo, locked.accountId, subtitleQueryKey(slot), slot);
        const query = parseSubtitleQuery(raw, host, slot, locked.now());
        if (!query || !locked.authorized()) continue;
        const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
        if (parseSubtitleAnswer(prior, query, locked.now())) continue;
        items.push({ slot, query });
      }
      return items;
    });

    for (const { slot, query } of pending) {
      const cacheKey = `${slot}:${query.requestId}`;
      const queryKey = canonicalJsonStringify(query);
      const bounded = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(1, query.deadline - ctx.now()))]);

      type Plan =
        | { kind: "skip" }
        | { kind: "answer"; result: SubtitleResult; cached?: boolean }
        | { kind: "search"; cfg: SubtitleProviderConfig }
        | { kind: "import"; cfg: SubtitleProviderConfig; hit?: CachedHit; grant: DeviceGrant; client: HostRuntime["client"]; repo: WorkflowRepository; accountId: string };

      const plan = await runLocked<Plan>(async locked => {
        if (!checkValid(locked, slot, query.deadline)) return { kind: "skip" };
        const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
        if (parseSubtitleAnswer(prior, query, locked.now())) return { kind: "skip" };
        if (!await isCurrentQuery(locked, slot, query)) return { kind: "skip" };
        const done = this.completed.get(cacheKey);
        if (done && done.queryKey === queryKey && done.expiresAt > locked.now()) {
          return { kind: "answer", result: done.result, cached: true };
        }
        if (!await trackedSubtitleTarget(locked.repo, locked.accountId, query)) {
          return { kind: "answer", result: { status: "error", code: "not_in_library" } };
        }
        const cfg = query.op === "upload"
          ? await localSubtitleConfig(locked.profile, locked.accountId, "inspect").catch(() => null)
          : await localSubtitleConfig(locked.profile, locked.accountId).catch(() => null);
        if (!cfg) return { kind: "answer", result: { status: "error", code: query.op === "upload" ? "unavailable" : "unconfigured" } };
        if (!checkValid(locked, slot, query.deadline)) return { kind: "skip" };
        if (query.op === "search") return { kind: "search", cfg };
        if (query.op === "import") {
          const hit = this.candidates.get(query.ref);
          if (!hit || hit.query.slot !== query.slot || hit.query.incarnation !== query.incarnation ||
              hit.query.hostEpoch !== query.hostEpoch || hit.query.hostId !== query.hostId || !sameTarget(query, hit.query) ||
              hit.expiresAt <= locked.now() || hit.revision !== revisionOf(cfg)) {
            return { kind: "answer", result: { status: "error", code: "candidate_expired" } };
          }
          return { kind: "import", cfg, hit, grant: locked.grant, client: locked.client, repo: locked.repo, accountId: locked.accountId };
        }
        return { kind: "import", cfg, grant: locked.grant, client: locked.client, repo: locked.repo, accountId: locked.accountId };
      });

      if (plan.kind === "skip") continue;

      if (plan.kind === "answer") {
        await runLocked(async locked => {
          if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
          if (!await isCurrentQuery(locked, slot, query)) return;
          await put(locked, subtitleAnswerKey(slot), { ...subtitleRequest(query), ...plan.result }, locked.now());
          if (plan.result.status === "published" && query.op === "import") {
            this.candidates.delete(query.ref);
          }
        });
        continue;
      }

      if (plan.kind === "search") {
        let outcome: { result: SubtitleResult; cachedEntries?: Array<{ ref: string; hit: CachedHit }> };
        try {
          outcome = await this.runSearch(query as SubtitleQuery & { op: "search" }, plan.cfg, bounded, ctx.now);
        } catch (error) {
          if (error instanceof CinemaError && error.code === "partition_changed") continue;
          if (error instanceof SyncHttpError && error.status !== 404) throw error;
          if (error instanceof Error && (error.name === "Offline" || error.name === "SyncDeviceEvictedError" ||
              error.name === "SyncVaultResetError" || error.name === "SyncPaymentRequiredError")) throw error;
          outcome = { result: { status: "error", code: "source_failed" } };
        }
        if (bounded.aborted) continue;
        await runLocked(async locked => {
          if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
          await locked.replicate();
          if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
          if (!await isCurrentQuery(locked, slot, query)) return;
          const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
          if (parseSubtitleAnswer(prior, query, locked.now())) return;
          // Store refs before the answer CAS so a lost receipt cannot leave the
          // viewer holding refs the host never registered.
          if (outcome.cachedEntries?.length) {
            this.storeCandidates(slot, outcome.cachedEntries, locked.now());
          }
          await put(locked, subtitleAnswerKey(slot), { ...subtitleRequest(query), ...outcome.result }, locked.now());
        });
        continue;
      }

      // plan.kind === "import" (upload or candidate import): slow I/O runs OUTSIDE the exclusive lock.
      let staged: StagedImport;
      try {
        staged = await this.stageImport(
          { repo: plan.repo, accountId: plan.accountId, grant: plan.grant, client: plan.client, now: ctx.now },
          query as Exclude<SubtitleQuery, { op: "search" }>,
          plan.cfg,
          plan.hit,
          bounded,
          () => !bounded.aborted && ctx.authorized() && ctx.peers().includes(slot) && ctx.now() < query.deadline,
        );
      } catch (error) {
        if (error instanceof CinemaError && error.code === "partition_changed") continue;
        if (error instanceof SyncHttpError && error.status !== 404) throw error;
        if (error instanceof Error && (error.name === "Offline" || error.name === "SyncDeviceEvictedError" ||
            error.name === "SyncVaultResetError" || error.name === "SyncPaymentRequiredError")) throw error;
        staged = { kind: "error", result: { status: "error", code: query.op === "upload" ? "invalid_file" : "source_failed" } };
      }
      if (bounded.aborted) continue;

      await runLocked(async locked => {
        if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
        const prior = await confirmedSetting(locked.repo, locked.accountId, subtitleAnswerKey(slot), locked.grant.slot);
        if (parseSubtitleAnswer(prior, query, locked.now())) return;
        const done = this.completed.get(cacheKey);
        if (done && done.queryKey === queryKey && done.expiresAt > locked.now()) {
          await put(locked, subtitleAnswerKey(slot), { ...subtitleRequest(query), ...done.result }, locked.now());
          if (done.result.status === "published" && query.op === "import") {
            this.candidates.delete(query.ref);
          }
          return;
        }
        let result: SubtitleResult;
        if (staged.kind === "error") {
          await locked.replicate();
          if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
          if (!await isCurrentQuery(locked, slot, query)) return;
          result = staged.result;
        } else {
          await locked.replicate();
          if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
          if (!await isCurrentQuery(locked, slot, query)) return;
          if (!await trackedSubtitleTarget(locked.repo, locked.accountId, query)) {
            result = { status: "error", code: "not_in_library" };
          } else if (query.op === "import" && (locked.now() >= staged.validUntil ||
              revisionOf(await localSubtitleConfig(locked.profile, locked.accountId)) !== staged.cfgRevision)) {
            result = { status: "error", code: "candidate_expired" };
          } else {
            const hashes: string[] = [];
            let deduplicatedCount = staged.deduplicatedCount;
            let skippedCount = staged.skippedCount;
            let failure: "quota" | "unavailable" = "unavailable";
            for (const file of staged.files.values()) {
              if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
              try {
                const saved = await saveLocalSubtitleFile({ ...file, ...subtitleRoot(locked.profile), signal: bounded });
                if (saved.deduplicated) deduplicatedCount++;
                hashes.push(saved.subtitle.sha256);
              } catch (error) {
                if (error instanceof Error && error.message.startsWith("LOCAL_SUBTITLE_LIMIT_REACHED")) failure = "quota";
                skippedCount++;
              }
            }
            if (!hashes.length) {
              result = { status: "error", code: failure };
            } else {
              await locked.replicate();
              if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
              let allPublished = true;
              for (const hash of hashes) {
                const logicalKey = subtitleLogicalKey(query.mediaType, query.tmdbId, query.seasonNumber, query.episodeCode, hash);
                const row = await locked.repo.getSyncStateRecord!({ accountId: locked.accountId, coll: "subtitle", logicalKey });
                if (!row?.remoteRev || row.localHash !== row.pushedHash || (JSON.parse(row.envelopeJson) as SyncEnvelope).deleted ||
                    !await locked.client.headBlob(await deriveBlobId(locked.grant.keys.kId, hash))) {
                  allPublished = false;
                  break;
                }
              }
              if (!allPublished) {
                result = { status: "error", code: "unavailable" };
              } else {
                result = { status: "published", hashes, deduplicatedCount, skippedCount };
                // Cache before answer CAS so a lost receipt retries the CAS without re-importing.
                this.recordCompleted(slot, query, result, locked.now());
              }
            }
          }
        }
        if (!checkValid(locked, slot, query.deadline) || bounded.aborted) return;
        await put(locked, subtitleAnswerKey(slot), { ...subtitleRequest(query), ...result }, locked.now());
        if (result.status === "published" && query.op === "import") {
          this.candidates.delete(query.ref);
        }
      });
    }
  }

  private async runSearch(q: SubtitleQuery & { op: "search" }, cfg: SubtitleProviderConfig,
    signal: AbortSignal, now: () => number): Promise<{ result: SubtitleResult; cachedEntries?: Array<{ ref: string; hit: CachedHit }> }> {
    if (!supportsSubtitleType(cfg, q.mediaType)) return { result: { status: "error", code: "unconfigured" } };
    const found = await searchSubtitleSources({ ...cfg, tmdbId: q.tmdbId, mediaType: q.mediaType,
      ...(q.mediaType !== "movie" ? { seasonNumber: q.seasonNumber, episodeNumber: Number(q.episodeCode.split("E")[1]) } : {}),
    }, q.query, signal);
    if (found.issue && !found.candidates.length) return { result: { status: "error", code: found.issue } };
    const expiresAt = now() + SUBTITLE_CANDIDATE_TTL - 5000;
    const revision = revisionOf(cfg);
    const results = found.candidates.slice(0, 30);
    const secrets = [...privateValues(cfg), ...results.flatMap(candidate => privateReferences(cfg, candidate))];
    const cachedEntries: Array<{ ref: string; hit: CachedHit }> = [];
    const candidates = results.map((candidate, index) => {
      const ref = installationNonce();
      cachedEntries.push({ ref, hit: { query: q, expiresAt, revision, candidate } });
      return displayHit(ref, candidate, secrets, index);
    });
    return {
      result: { status: "candidates", expiresAt, candidates, ...(found.issue ? { partial: true } : {}) },
      cachedEntries,
    };
  }

  private async stageImport(
    ctx: Context & { now: () => number },
    q: Exclude<SubtitleQuery, { op: "search" }>,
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
          input = { ...input, fileName: "subtitle." + q.episodeCode + "." + record.ext };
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
        allowedSeasons: [q.seasonNumber], defaultSeasonNumber: q.seasonNumber, matchEpisodeCodes: [q.episodeCode],
        ...(single && !inferred ? { targetSeasonNumber: q.seasonNumber, targetEpisodeCode: q.episodeCode } : {}),
        saveFile: save,
      });
    }
    if (!files.size) return { kind: "error", result: { status: "error", code: "invalid_file" } };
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
