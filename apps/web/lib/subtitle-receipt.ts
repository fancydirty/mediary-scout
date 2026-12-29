import { createHash } from "node:crypto";
import type { MediaType, WorkflowRepository } from "@media-track/workflow";
import { canonicalJsonStringify } from "@media-track/workflow/sync";
import { serializeLocalSubtitle, SUBTITLE_NO_STORE } from "./subtitle-api-auth";
import { subtitleCapabilities, subtitleError, subtitleMessages, subtitleTracks } from "./subtitle-service";
import { managedFor } from "./sync/v2-access";

const key = "subtitle_imports:v1";
const STALE_PENDING_MS = 90_000;
const isId = (id: string) => /^[\w-]{43}$/.test(id);
type Title = { accountId: string; tmdbId: number; mediaType: MediaType };
type Receipt = { requestId: string; intent: string; at: number; tmdbId: number; mediaType: MediaType; epoch: number;
  done?: true; selectedId?: string; error?: keyof typeof subtitleMessages; landedCount?: number; deduplicatedCount?: number; skippedCount?: number };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: SUBTITLE_NO_STORE });
const pending = (requestId: string) => json({ requestId, pending: true }, 202);
const decode = (raw: string | null): Receipt[] => raw ? JSON.parse(raw) : [];

// One bounded, partition-local journal. Never save file data, provider refs,
// display strings, or the client's complete HTTP response as a receipt.
async function update(repo: WorkflowRepository, accountId: string, next: Receipt, finish = false) {
  for (let retry = 0; retry < 5; retry++) {
    const raw = await repo.getAccountSetting(accountId, key);
    const list = decode(raw);
    const prior = list.find(r => r.requestId === next.requestId);
    if (prior && (!finish || prior.intent !== next.intent)) return prior;
    const value = JSON.stringify([next, ...list.filter(r => r.requestId !== next.requestId)].slice(0, 64));
    if (await repo.compareAndSetAccountSettingsBatch!(accountId, key, raw, [{ key, value }])) return null;
  }
  throw new Error("subtitle_receipt_conflict");
}

export async function readSubtitleReceipt(repo: WorkflowRepository, title: Title, requestId: string) {
  if (!isId(requestId)) return subtitleError("invalid_target");
  const service = managedFor(repo), signal = service?.signal;
  const receipt = decode(await repo.getAccountSetting(title.accountId, key)).find(r => r.requestId === requestId);
  if (!receipt) return json({ ok: false, code: "missing_receipt" }, 404);
  if (receipt.tmdbId !== title.tmdbId || receipt.mediaType !== title.mediaType ||
      receipt.epoch !== (service?.epoch ?? 0) || signal?.aborted) return subtitleError("partition_changed");
  if (receipt.error) return subtitleError(receipt.error);
  const settledLocal = Boolean(receipt.selectedId || receipt.done);
  const recovered = !settledLocal && service?.attached ? await service.subtitleReceipt(requestId) : null;
  if (signal?.aborted) return subtitleError("partition_changed");
  if (recovered?.status === "error") {
    const errCode = Object.hasOwn(subtitleMessages, recovered.code) ? recovered.code : "invalid_file";
    await update(repo, title.accountId, { ...receipt, done: true, error: errCode }, true).catch(() => undefined);
    return subtitleError(errCode);
  }
  if (!settledLocal && !recovered) {
    if (Date.now() - receipt.at > STALE_PENDING_MS) {
      await update(repo, title.accountId, { ...receipt, done: true, error: "timeout" }, true).catch(() => undefined);
      return subtitleError("timeout");
    }
    return pending(requestId);
  }
  const capabilities = await subtitleCapabilities(repo, title.accountId, title.mediaType);
  const rows = await subtitleTracks(repo, title, capabilities);
  if (receipt.done && !receipt.selectedId) {
    if (signal?.aborted) return subtitleError("partition_changed");
    return json({ ok: true, requestId, capabilities,
      subtitles: rows.map(serializeLocalSubtitle), landedCount: receipt.landedCount ?? 0,
      skippedCount: receipt.skippedCount ?? 0, deduplicatedCount: receipt.deduplicatedCount ?? 0 });
  }
  const selected = rows.find(row => receipt.selectedId ? row.id === receipt.selectedId :
    recovered?.status === "published" && row.sha256 === recovered.hashes[0] && row.origin === "cinema" &&
      row.seasonNumber === recovered.seasonNumber && row.episodeCode === recovered.episodeCode);
  if (signal?.aborted) return subtitleError("partition_changed");
  if (!selected) return subtitleError("unavailable");
  if (recovered?.status === "published" && !receipt.selectedId) {
    await update(repo, title.accountId, {
      ...receipt,
      done: true,
      selectedId: selected.id,
      landedCount: recovered.hashes.length,
      deduplicatedCount: recovered.deduplicatedCount,
      skippedCount: recovered.skippedCount,
    }, true).catch(() => undefined);
  }
  return json({ ok: true, requestId, selectedId: selected.id, scope: selected.origin, capabilities,
    subtitles: rows.map(serializeLocalSubtitle),
    landedCount: receipt.landedCount ?? (recovered?.status === "published" ? recovered.hashes.length : 1),
    skippedCount: receipt.skippedCount ?? (recovered?.status === "published" ? recovered.skippedCount : 0),
    deduplicatedCount: receipt.deduplicatedCount ?? (recovered?.status === "published" ? recovered.deduplicatedCount : 0) });
}

export async function withSubtitleReceipt(repo: WorkflowRepository, title: Title, id: string | null, intent: unknown,
  execute: () => Promise<Response>) {
  if (!id) return execute(); // legacy clients
  if (!isId(id)) return subtitleError("invalid_target");
  const service = managedFor(repo), signal = service?.signal;
  const record: Receipt = { requestId: id, at: Date.now(), epoch: service?.epoch ?? 0,
    tmdbId: title.tmdbId, mediaType: title.mediaType,
    intent: createHash("sha256").update(canonicalJsonStringify(intent)).digest("hex") };
  const prior = await update(repo, title.accountId, record);
  if (signal?.aborted) return subtitleError("partition_changed");
  if (prior) return prior.intent === record.intent ? readSubtitleReceipt(repo, title, id) : subtitleError("invalid_target");
  let response: Response;
  try {
    response = await execute();
  } catch (error) {
    if (signal?.aborted) return subtitleError("partition_changed");
    const maybeCode = (error as { code?: unknown } | null)?.code;
    if (typeof maybeCode === "string" && maybeCode !== "offline" && maybeCode !== "unavailable" && maybeCode !== "timeout" &&
        Object.hasOwn(subtitleMessages, maybeCode)) {
      record.done = true;
      record.error = maybeCode as keyof typeof subtitleMessages;
      await update(repo, title.accountId, record, true);
      return subtitleError(record.error);
    }
    return pending(id);
  }
  if (signal?.aborted) return subtitleError("partition_changed");
  const data = await response.json();
  if (!response.ok && (data.code === "offline" || data.code === "unavailable" || data.code === "timeout" || data.pending)) {
    // Assignment was sent, but the network may have failed after the host wrote it.
    return pending(id);
  }
  if (response.ok) {
    record.done = true;
    if (data.selectedId) record.selectedId = data.selectedId;
    record.landedCount = data.landedCount;
    record.deduplicatedCount = data.deduplicatedCount;
    record.skippedCount = data.skippedCount;
  } else {
    record.done = true;
    record.error = Object.hasOwn(subtitleMessages, data.code) ? data.code : "invalid_file";
  }
  await update(repo, title.accountId, record, true);
  if (signal?.aborted) return subtitleError("partition_changed");
  return json({ ...data, requestId: id }, response.status);
}
