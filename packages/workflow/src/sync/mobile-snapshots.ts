import { FREE_LLM_PRESET as sharedPreset, normalizeCustomHeaders } from "../model-gate-shared.js";
import { attentionScope, type AttentionScope } from "./attention.js";
import { HOST_REMOTE_ENDPOINTS_SETTING_KEY } from "./host-endpoints.js";
import { titleLogicalKey, toMediaNamespace, type SyncMediaType } from "./identity.js";

export const MOBILE_SYNCED_LLM_SETTING_KEY = "cue:mobile:llm_v1";
export const MOBILE_FEED_DIGEST_SETTING_KEY = "mobile:feed:digest_v1";
export const MOBILE_ACTIVE_RUNS_SETTING_KEY = "mobile:runs:active_v1";
export const FREE_LLM_PRESET = { baseUrl: sharedPreset.baseURL, model: sharedPreset.modelId } as const;

export function isPrimaryMobileSettingKey(key: string): boolean {
  return key === HOST_REMOTE_ENDPOINTS_SETTING_KEY || key === MOBILE_SYNCED_LLM_SETTING_KEY ||
    key === MOBILE_FEED_DIGEST_SETTING_KEY || key === MOBILE_ACTIVE_RUNS_SETTING_KEY;
}

export interface MobileSyncedLlmPayload {
  v: 1;
  mode: "synced_primary" | "kilo_free";
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  displayLabel: string;
  fallbackReason?: "private_primary_endpoint" | "unconfigured" | "sharing_disabled" | "incompatible_protocol"
    | "incompatible_credential" | "dns_unverified";
}

interface MobileTitleIdentity {
  titleKey: string;
  tmdbId: number;
  mediaType: SyncMediaType;
  title: string;
  posterPath: string | null;
}

export interface MobileFeedAttentionItem extends AttentionScope {
  /** Older digests do not identify who initiated a search. */
  trigger?: "user" | "scheduled";
  resolved?: boolean;
  id: string;
  kind: "no_coverage" | "partial" | "transfer_failed" | "failed" | "drive_frozen";
  titleKey: string | null;
  tmdbId: number | null;
  mediaType: SyncMediaType | null;
  title: string;
  seasonNumber: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  summary: string;
  driveKey: string | null;
  driveLabel: string | null;
  createdAt: string;
}

export interface MobileFeedLandedItem extends MobileTitleIdentity {
  complete?: true;
  followUp?: string;
  id: string;
  dateIso: string;
  seasonNumber: number | null;
  episodeNumber?: number;
  backdropPath: string | null;
  addedBadge: string | null;
  summary: string;
  driveLabels: string[];
  sizeLabel: string | null;
  createdAt: string;
}

export interface MobileFeedScheduledItem extends MobileTitleIdentity {
  /** A past or current schedule with a result, not a prediction from an older host. */
  outcome?: boolean;
  key: string;
  dateIso: string;
  seasonNumber?: number;
  episodeNumber?: number;
  label: string;
  obtained: boolean;
}

export interface MobileFeedDigestPayload {
  v: 1;
  generatedAt: string;
  patrol: { lastCheckedAt: string | null; checkedCount: number } | null;
  attention: MobileFeedAttentionItem[];
  landed: MobileFeedLandedItem[];
  scheduled: MobileFeedScheduledItem[];
}

export interface MobileActiveRunItem extends MobileTitleIdentity {
  /** A background continuation can still have kind=replace. */
  trigger?: "user" | "scheduled";
  runId: string;
  seasonNumber: number | null;
  driveKey: string | null;
  driveLabel: string | null;
  kind: "acquire" | "replace" | "patrol";
  status: "queued" | "running" | "succeeded" | "failed" | "no_coverage" | "partial";
  /** Wire-compatibility flag: older v1 clients only accept "failed" for partial runs. */
  partial?: boolean;
  phase: "queued" | "searching" | "transferring" | "verifying" | "completed" | "failed";
  phaseLabel: string;
  percent: number;
  startedAt?: string;
  updatedAt: string;
}

export interface MobileActiveRunsPayload {
  v: 1;
  updatedAt: string | null;
  runs: MobileActiveRunItem[];
}

const MAX_JSON_LENGTH = 48_000;
const NON_PUBLIC_SUFFIXES = new Set(["localhost", "local", "localdomain", "lan", "internal", "home", "arpa", "test", "invalid", "example", "onion", "corp", "private", "intranet"]);
const DNS_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;

/** A portable syntactic check, not a DNS probe. The publisher and consumer both
 * refuse to pair a credential with a LAN-only or ambiguous URL. */
export function normalizeMobileLlmBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw.length > 2048 || !/^https:\/\/[^/@?#\\]+(?:\/|$)/i.test(raw) || /[\s\x00-\x1f\x7f?#\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const labels = host.split(".");
    const suffix = labels[labels.length - 1]!;
    if (host.length > 253 || labels.length < 2 || !labels.every(label => DNS_LABEL.test(label)) ||
        !/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(suffix) || NON_PUBLIC_SUFFIXES.has(suffix)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Accept the decoded JSON, a read-model string, or a sync setting's { value }. */
function readSnapshot(value: unknown): Record<string, unknown> | null {
  const wrapped = object(value);
  const raw = wrapped && !Object.prototype.hasOwnProperty.call(wrapped, "v") && Object.prototype.hasOwnProperty.call(wrapped, "value")
    ? wrapped.value : value;
  if (typeof raw !== "string") return object(raw);
  if (raw.length > MAX_JSON_LENGTH) return null;
  try { return object(JSON.parse(raw)); } catch { return null; }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length <= 2048;
const nonempty = (value: unknown): value is string => text(value) && value.trim().length > 0;
const nullableText = (value: unknown): value is string | null => value === null || text(value);
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nullableNumber = (value: unknown): value is number | null => value === null || nonnegative(value);
const mediaType = (value: unknown): value is SyncMediaType => value === "movie" || value === "tv" || value === "anime";
const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 35 &&
  value[10] === "T" && date(value.slice(0, 10)) && /^\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value.slice(11)) && Number.isFinite(Date.parse(value));
const optionalHeaderText = (value: unknown, limit: number): string | undefined =>
  typeof value === "string" && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() || undefined : undefined;

export function parseMobileSyncedLlm(value: unknown): MobileSyncedLlmPayload {
  const data = readSnapshot(value);
  const fallback: MobileSyncedLlmPayload = { v: 1, mode: "kilo_free", ...FREE_LLM_PRESET, displayLabel: "Kilo 免费池" };
  const invalid: MobileSyncedLlmPayload = { ...fallback, fallbackReason: "unconfigured" };
  if (data?.v !== 1) return invalid;
  const baseUrl = normalizeMobileLlmBaseUrl(data.baseUrl);
  const model = optionalHeaderText(data.model, 256);
  const displayLabel = optionalHeaderText(data.displayLabel, 320);
  if (!baseUrl || !model || !displayLabel) return invalid;
  if (data.mode === "kilo_free") {
    if (baseUrl !== FREE_LLM_PRESET.baseUrl || model !== FREE_LLM_PRESET.model) return invalid;
    const reason = data.fallbackReason;
    if (reason === "private_primary_endpoint" || reason === "sharing_disabled" || reason === "incompatible_protocol" ||
        reason === "incompatible_credential" || reason === "dns_unverified" || reason === "unconfigured") {
      return { ...fallback, displayLabel, fallbackReason: reason };
    }
    return fallback;
  }
  if (data.mode !== "synced_primary") return invalid;
  const apiKey = optionalHeaderText(data.apiKey, 8192);
  if (data.apiKey !== undefined && !apiKey) return invalid;
  let headers: Record<string, string> | undefined;
  if (data.headers !== undefined) {
    const normalizedHeaders = normalizeCustomHeaders(data.headers);
    if (!normalizedHeaders.ok) return invalid;
    if (Object.keys(normalizedHeaders.headers).length > 0) {
      headers = normalizedHeaders.headers;
    }
  }
  return {
    v: 1,
    mode: "synced_primary",
    baseUrl,
    model,
    displayLabel,
    ...(apiKey ? { apiKey } : {}),
    ...(headers ? { headers } : {}),
  };
}

function titleIdentity(row: Record<string, unknown>): MobileTitleIdentity | null {
  const { tmdbId, titleKey, title, posterPath, mediaType: type } = row;
  if (!nonnegative(tmdbId) || tmdbId === 0 || !mediaType(type) || titleKey !== titleLogicalKey(toMediaNamespace(type), tmdbId) ||
      !nonempty(title) || !nullableText(posterPath)) return null;
  return { titleKey, tmdbId, mediaType: type, title, posterPath };
}

function parseAttention(row: Record<string, unknown>): MobileFeedAttentionItem | null {
  const { id, kind, title, seasonNumber, posterPath, backdropPath, summary, driveKey, driveLabel, createdAt } = row;
  const subject = titleIdentity(row);
  if (!subject && (row.titleKey !== null || row.tmdbId !== null || (row.mediaType !== null && !mediaType(row.mediaType)))) return null;
  if (kind !== "no_coverage" && kind !== "partial" && kind !== "transfer_failed" && kind !== "failed" && kind !== "drive_frozen") return null;
  if (!nonempty(id) || !nonempty(title) || !nullableNumber(seasonNumber) || !nullableText(posterPath) || !nullableText(backdropPath) ||
      !nonempty(summary) || !nullableText(driveKey) || !nullableText(driveLabel) || !timestamp(createdAt)) return null;
  return { id, kind, ...attentionScope(row), ...(row.trigger === "user" || row.trigger === "scheduled" ? { trigger: row.trigger } : {}),
    ...(row.resolved === true ? { resolved: true } : {}), titleKey: subject?.titleKey ?? null, tmdbId: subject?.tmdbId ?? null, mediaType: subject?.mediaType ?? (mediaType(row.mediaType) ? row.mediaType : null),
    title, seasonNumber, posterPath, backdropPath, summary, driveKey, driveLabel, createdAt };
}

// Older v1 snapshots have no episode coordinates. Never infer them from display text.
function feedPosition(row: Record<string, unknown>) {
  const { seasonNumber, episodeNumber } = row;
  if (row.mediaType === "movie" || !nonnegative(seasonNumber) || !seasonNumber) return {};
  return nonnegative(episodeNumber) && episodeNumber ? { seasonNumber, episodeNumber } : { seasonNumber };
}

function parseLanded(row: Record<string, unknown>): MobileFeedLandedItem | null {
  const title = titleIdentity(row);
  const { id, dateIso, seasonNumber, addedBadge, backdropPath, summary, driveLabels, sizeLabel, createdAt } = row;
  if (!title || !nonempty(id) || !date(dateIso) || !nullableNumber(seasonNumber) || !nullableText(addedBadge) || !nullableText(backdropPath) ||
      !nonempty(summary) || !Array.isArray(driveLabels) || driveLabels.length > 16 || !Array.from(driveLabels).every(nonempty) ||
      !nullableText(sizeLabel) || !timestamp(createdAt)) return null;
  return { ...title, id, dateIso, seasonNumber, ...(row.complete === true && { complete: true }),
    ...(nonempty(row.followUp) ? { followUp: row.followUp } : {}), ...feedPosition(row), addedBadge, backdropPath, summary, driveLabels: [...driveLabels], sizeLabel, createdAt };
}

function parseScheduled(row: Record<string, unknown>): MobileFeedScheduledItem | null {
  const title = titleIdentity(row);
  const { key, dateIso, label, obtained } = row;
  return title && nonempty(key) && date(dateIso) && nonempty(label) && typeof obtained === "boolean"
    ? { ...title, key, dateIso, label, obtained, ...(row.outcome === true ? { outcome: true } : {}), ...feedPosition(row) } : null;
}

function parseRun(row: Record<string, unknown>): MobileActiveRunItem | null {
  const title = titleIdentity(row);
  const { runId, seasonNumber, driveKey, driveLabel, kind, status, phase, phaseLabel, percent, updatedAt } = row;
  if (!title || !nonempty(runId) || !nullableNumber(seasonNumber) || !nullableText(driveKey) || !nullableText(driveLabel) ||
      (kind !== "acquire" && kind !== "replace" && kind !== "patrol") ||
      (status !== "queued" && status !== "running" && status !== "succeeded" && status !== "failed" && status !== "no_coverage" && status !== "partial") ||
      (phase !== "queued" && phase !== "searching" && phase !== "transferring" && phase !== "verifying" && phase !== "completed" && phase !== "failed") ||
      !nonempty(phaseLabel) || typeof percent !== "number" || !Number.isFinite(percent) || !timestamp(updatedAt)) return null;
  return { ...title, runId, seasonNumber, driveKey, driveLabel, kind, status,
    ...(row.partial === true && (status === "failed" || status === "partial") ? { partial: true } : {}),
    phase, phaseLabel, percent: Math.max(0, Math.min(100, percent)),
    ...(row.trigger === "user" || row.trigger === "scheduled" ? { trigger: row.trigger } : {}),
    ...(timestamp(row.startedAt) ? { startedAt: row.startedAt } : {}), updatedAt };
}

function parseItems<T>(list: unknown[], parse: (row: Record<string, unknown>) => T | null, limit: number): T[] {
  return list.slice(0, limit).flatMap(value => {
    const row = object(value);
    const parsed = row && parse(row);
    return parsed === null ? [] : [parsed];
  });
}

export function parseMobileFeedDigest(value: unknown): MobileFeedDigestPayload | null {
  const data = readSnapshot(value);
  if (data?.v !== 1 || !timestamp(data.generatedAt) || !Array.isArray(data.attention) || !Array.isArray(data.landed) || !Array.isArray(data.scheduled)) return null;
  const p = object(data.patrol);
  const patrol = p && (p.lastCheckedAt === null || timestamp(p.lastCheckedAt)) && nonnegative(p.checkedCount)
    ? { lastCheckedAt: p.lastCheckedAt, checkedCount: p.checkedCount } : null;
  return { v: 1, generatedAt: data.generatedAt, patrol, attention: parseItems(data.attention, parseAttention, 20),
    landed: parseItems(data.landed, parseLanded, 35), scheduled: parseItems(data.scheduled, parseScheduled, 20) };
}

export function parseMobileActiveRuns(value: unknown): MobileActiveRunsPayload | null {
  const data = readSnapshot(value);
  if (data?.v !== 1 || (data.updatedAt !== null && !timestamp(data.updatedAt)) || !Array.isArray(data.runs)) return null;
  return { v: 1, updatedAt: data.updatedAt, runs: parseItems(data.runs, parseRun, 100) };
}
