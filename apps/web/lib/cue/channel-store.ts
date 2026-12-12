import { randomBytes } from "node:crypto";
import type {
  ChannelMediaChoice,
  ChannelPendingConfirmationPayload,
  ExternalChannelKind,
  TelegramChannelStatusSnapshot,
  TelegramPairingPendingEntry,
  WeixinChannelStatusSnapshot,
  WeixinContextTokenEntry,
  WeixinCredentials,
  WorkflowRepository,
} from "@media-track/workflow";
import { pruneExpiredPairings, upsertTelegramPairingPending } from "@media-track/workflow";

// ---- Canonical account_settings keys (aligned with M4B spec) ----
export const CHANNEL_TG_BOT_TOKEN_KEY = "channel_tg_bot_token";
export const CHANNEL_TG_API_ROOT_KEY = "channel_tg_api_root";
export const CHANNEL_TG_ENABLED_KEY = "channel_tg_enabled";
export const CHANNEL_TG_ALLOW_FROM_KEY = "channel_tg_allow_from";
export const CHANNEL_TG_PAIRING_PENDING_KEY = "channel_tg_pairing_pending";
export const CHANNEL_TG_STATUS_KEY = "channel_tg_status";

export const CHANNEL_WX_CREDENTIALS_KEY = "channel_wx_credentials";
export const CHANNEL_WX_ENABLED_KEY = "channel_wx_enabled";
export const CHANNEL_WX_SYNC_BUF_KEY = "channel_wx_sync_buf";
export const CHANNEL_WX_CONTEXT_TOKENS_KEY = "channel_wx_context_tokens";
export const CHANNEL_WX_ALLOW_FROM_KEY = "channel_wx_allow_from";
export const CHANNEL_WX_STATUS_KEY = "channel_wx_status";

export const CHANNEL_PENDING_CONFIRMATIONS_KEY = "channel_pending_confirmations";
export const CHANNEL_RECENT_CHOICES_KEY = "channel_recent_choices";

const PENDING_CONFIRM_TTL_MS = 15 * 60 * 1000;
const PENDING_CONFIRM_MAX_ENTRIES = 20;
const RECENT_CHOICES_TTL_MS = 15 * 60 * 1000;
const CONFIRM_ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export interface StoredPendingConfirmation {
  confirmId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
  input: ChannelPendingConfirmationPayload;
  createdAt: string;
  expiresAt: string;
}

export interface StoredRecentChoices {
  channel: ExternalChannelKind;
  externalUserId: string;
  sourceMessageId?: string | undefined;
  choices: ChannelMediaChoice[];
  expiresAt: string;
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw?.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function generateShortConfirmId(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CONFIRM_ID_ALPHABET[bytes[i]! % CONFIRM_ID_ALPHABET.length]!;
  }
  return out;
}

/**
 * Strictly atomic JSON setting update backed by `compareAndSetAccountSetting`.
 * - Short-circuits when `serialized === raw` (no pointless CAS retries).
 * - NEVER degrades to a lockless `setAccountSetting` overwrite if CAS retries exhaust:
 *   returns `onConflictResult` (fail-closed!) or throws `CAS_CONFLICT` so concurrent
 *   double-clicks NEVER double-consume or double-enqueue actions!
 */
async function updateJsonSettingCas<T, R>(
  repo: WorkflowRepository,
  accountId: string,
  key: string,
  fallback: T,
  mutate: (current: T) => { next: T; result: R; changed?: boolean },
  options?: { maxAttempts?: number; onConflictResult?: () => R },
): Promise<R> {
  const maxAttempts = options?.maxAttempts ?? 8;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const raw = await repo.getAccountSetting(accountId, key);
    const parsed = safeParseJson<T>(raw, fallback);
    const { next, result, changed = true } = mutate(parsed);
    if (!changed) return result;
    const serialized = JSON.stringify(next);
    if (serialized === raw) return result;
    const ok = await repo.compareAndSetAccountSetting(accountId, key, raw, serialized);
    if (ok) return result;
  }
  if (options?.onConflictResult) {
    return options.onConflictResult();
  }
  throw new Error(`CAS_CONFLICT: concurrent update conflict on setting "${key}"`);
}

export function maskSecretToken(raw: string | null | undefined): string | null {
  const clean = (raw ?? "").trim();
  if (!clean) return null;
  if (clean.length <= 8) return "••••";
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

// ---- Telegram settings helpers ----

export async function getTelegramConfig(repo: WorkflowRepository, accountId: string): Promise<{
  token: string;
  apiRoot: string;
  enabled: boolean;
  allowFrom: string[];
  pendingPairings: TelegramPairingPendingEntry[];
  status: TelegramChannelStatusSnapshot;
}> {
  const [token, apiRoot, enabled, allowRaw, pendingRaw, statusRaw] = await Promise.all([
    repo.getAccountSetting(accountId, CHANNEL_TG_BOT_TOKEN_KEY),
    repo.getAccountSetting(accountId, CHANNEL_TG_API_ROOT_KEY),
    repo.getAccountSetting(accountId, CHANNEL_TG_ENABLED_KEY),
    repo.getAccountSetting(accountId, CHANNEL_TG_ALLOW_FROM_KEY),
    repo.getAccountSetting(accountId, CHANNEL_TG_PAIRING_PENDING_KEY),
    repo.getAccountSetting(accountId, CHANNEL_TG_STATUS_KEY),
  ]);

  const allowFrom = safeParseJson<string[]>(allowRaw, []).filter((v) => typeof v === "string" && /^\d+$/.test(v));
  const pendingPairings = pruneExpiredPairings(safeParseJson<TelegramPairingPendingEntry[]>(pendingRaw, []));
  const status = safeParseJson<TelegramChannelStatusSnapshot>(statusRaw, { state: "stopped" });

  return {
    token: token?.trim() ?? "",
    apiRoot: apiRoot?.trim() ?? "",
    enabled: enabled === "1",
    allowFrom,
    pendingPairings,
    status,
  };
}

export async function setTelegramStatus(
  repo: WorkflowRepository,
  accountId: string,
  status: TelegramChannelStatusSnapshot,
): Promise<void> {
  await repo.setAccountSetting(accountId, CHANNEL_TG_STATUS_KEY, JSON.stringify(status));
}

export async function upsertTelegramPairingPendingCas(
  repo: WorkflowRepository,
  accountId: string,
  params: {
    userId: string;
    username?: string | undefined;
    firstName?: string | undefined;
  },
): Promise<
  | { status: "created"; entry: TelegramPairingPendingEntry }
  | { status: "existing"; entry: TelegramPairingPendingEntry }
  | { status: "full" }
> {
  return updateJsonSettingCas<
    TelegramPairingPendingEntry[],
    | { status: "created"; entry: TelegramPairingPendingEntry }
    | { status: "existing"; entry: TelegramPairingPendingEntry }
    | { status: "full" }
  >(
    repo,
    accountId,
    CHANNEL_TG_PAIRING_PENDING_KEY,
    [],
    (entries) => {
      const res = upsertTelegramPairingPending({
        existing: entries,
        userId: params.userId,
        username: params.username,
        firstName: params.firstName,
      });
      if (res.status === "created") {
        return { next: res.next, result: { status: "created", entry: res.entry }, changed: true };
      }
      if (res.status === "existing") {
        return {
          next: res.next,
          result: { status: "existing", entry: res.entry },
          changed: res.next.length !== entries.length,
        };
      }
      return {
        next: res.next,
        result: { status: "full" },
        changed: res.next.length !== entries.length,
      };
    },
    { onConflictResult: () => ({ status: "full" }) },
  );
}

export async function approveTelegramPairingCode(
  repo: WorkflowRepository,
  accountId: string,
  code: string,
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const normalizedCode = code.trim().toUpperCase();
  if (!normalizedCode) return { ok: false, error: "配对码不能为空" };

  const matchedUserId = await updateJsonSettingCas<TelegramPairingPendingEntry[], string | null>(
    repo,
    accountId,
    CHANNEL_TG_PAIRING_PENDING_KEY,
    [],
    (entries) => {
      const active = pruneExpiredPairings(entries);
      const hit = active.find((e) => e.code.toUpperCase() === normalizedCode);
      if (!hit) return { next: active, result: null, changed: active.length !== entries.length };
      return {
        next: active.filter((e) => e.userId !== hit.userId),
        result: hit.userId,
        changed: true,
      };
    },
  );

  if (!matchedUserId) {
    return { ok: false, error: "配对码无效或已过期，请在 Telegram 重新发送一条消息获取新配对码。" };
  }

  await updateJsonSettingCas<string[], void>(repo, accountId, CHANNEL_TG_ALLOW_FROM_KEY, [], (list) => {
    if (list.includes(matchedUserId)) return { next: list, result: undefined, changed: false };
    return { next: [...list, matchedUserId], result: undefined, changed: true };
  });

  return { ok: true, userId: matchedUserId };
}

export async function rejectTelegramPairingCode(
  repo: WorkflowRepository,
  accountId: string,
  code: string,
): Promise<boolean> {
  const normalizedCode = code.trim().toUpperCase();
  return updateJsonSettingCas<TelegramPairingPendingEntry[], boolean>(
    repo,
    accountId,
    CHANNEL_TG_PAIRING_PENDING_KEY,
    [],
    (entries) => {
      const active = pruneExpiredPairings(entries);
      const next = active.filter((e) => e.code.toUpperCase() !== normalizedCode);
      return { next, result: next.length < active.length, changed: next.length !== entries.length };
    },
  );
}

export async function removeTelegramAllowedUser(
  repo: WorkflowRepository,
  accountId: string,
  userId: string,
): Promise<boolean> {
  const clean = userId.trim();
  return updateJsonSettingCas<string[], boolean>(repo, accountId, CHANNEL_TG_ALLOW_FROM_KEY, [], (list) => {
    const next = list.filter((id) => id !== clean);
    return { next, result: next.length < list.length, changed: next.length !== list.length };
  });
}

// ---- WeChat settings helpers ----

export async function getWeixinConfig(repo: WorkflowRepository, accountId: string): Promise<{
  credentials: WeixinCredentials | null;
  enabled: boolean;
  syncBuf: string;
  allowFrom: string[];
  contextTokens: Record<string, WeixinContextTokenEntry>;
  status: WeixinChannelStatusSnapshot;
}> {
  const [credRaw, enabled, syncBuf, allowRaw, ctxRaw, statusRaw] = await Promise.all([
    repo.getAccountSetting(accountId, CHANNEL_WX_CREDENTIALS_KEY),
    repo.getAccountSetting(accountId, CHANNEL_WX_ENABLED_KEY),
    repo.getAccountSetting(accountId, CHANNEL_WX_SYNC_BUF_KEY),
    repo.getAccountSetting(accountId, CHANNEL_WX_ALLOW_FROM_KEY),
    repo.getAccountSetting(accountId, CHANNEL_WX_CONTEXT_TOKENS_KEY),
    repo.getAccountSetting(accountId, CHANNEL_WX_STATUS_KEY),
  ]);

  const creds = safeParseJson<WeixinCredentials | null>(credRaw, null);
  const validCreds =
    creds && creds.botToken && creds.accountId && creds.ownerUserId && creds.baseUrl ? creds : null;
  const allowFrom = safeParseJson<string[]>(allowRaw, []).filter((v) => typeof v === "string" && v.trim().length > 0);
  const contextTokens = safeParseJson<Record<string, WeixinContextTokenEntry>>(ctxRaw, {});
  const status = safeParseJson<WeixinChannelStatusSnapshot>(statusRaw, { state: "stopped" });

  return {
    credentials: validCreds,
    enabled: enabled === "1",
    syncBuf: syncBuf ?? "",
    allowFrom,
    contextTokens,
    status,
  };
}

export async function setWeixinStatus(
  repo: WorkflowRepository,
  accountId: string,
  status: WeixinChannelStatusSnapshot,
): Promise<void> {
  await repo.setAccountSetting(accountId, CHANNEL_WX_STATUS_KEY, JSON.stringify(status));
}

export async function saveWeixinContextToken(
  repo: WorkflowRepository,
  accountId: string,
  wechatUserId: string,
  token: string,
): Promise<void> {
  const cleanUser = wechatUserId.trim();
  const cleanToken = token.trim();
  if (!cleanUser || !cleanToken) return;
  await updateJsonSettingCas<Record<string, WeixinContextTokenEntry>, void>(
    repo,
    accountId,
    CHANNEL_WX_CONTEXT_TOKENS_KEY,
    {},
    (map) => ({
      next: {
        ...map,
        [cleanUser]: { token: cleanToken, updatedAt: new Date().toISOString() },
      },
      result: undefined,
      changed: true,
    }),
  );
}

// ---- Pending confirmations (15-min TTL, atomic CAS consumption!) ----

function prunePendingConfirmations(
  dict: Record<string, StoredPendingConfirmation>,
  nowMs = Date.now(),
): Record<string, StoredPendingConfirmation> {
  const alive = Object.entries(dict).filter(([, entry]) => {
    const exp = Date.parse(entry.expiresAt);
    return Number.isFinite(exp) && exp > nowMs;
  });
  // Keep newest up to max entries
  alive.sort((a, b) => Date.parse(b[1].createdAt) - Date.parse(a[1].createdAt));
  return Object.fromEntries(alive.slice(0, PENDING_CONFIRM_MAX_ENTRIES));
}

export async function hasPendingChannelConfirmation(repo: WorkflowRepository, accountId: string) {
  const raw = await repo.getAccountSetting(accountId, CHANNEL_PENDING_CONFIRMATIONS_KEY);
  return Object.keys(prunePendingConfirmations(safeParseJson(raw, {}))).length > 0;
}

export async function stagePendingConfirmation(params: {
  repo: WorkflowRepository;
  accountId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
  payload: Omit<ChannelPendingConfirmationPayload, "confirmId">;
  nowMs?: number | undefined;
}): Promise<ChannelPendingConfirmationPayload> {
  const nowMs = params.nowMs ?? Date.now();
  return updateJsonSettingCas<Record<string, StoredPendingConfirmation>, ChannelPendingConfirmationPayload>(
    params.repo,
    params.accountId,
    CHANNEL_PENDING_CONFIRMATIONS_KEY,
    {},
    (dict) => {
      const pruned = prunePendingConfirmations(dict, nowMs);
      let confirmId = generateShortConfirmId();
      while (pruned[confirmId]) {
        confirmId = generateShortConfirmId();
      }
      const fullPayload: ChannelPendingConfirmationPayload = {
        ...params.payload,
        confirmId,
      };
      const record: StoredPendingConfirmation = {
        confirmId,
        channel: params.channel,
        externalUserId: params.externalUserId,
        input: fullPayload,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + PENDING_CONFIRM_TTL_MS).toISOString(),
      };
      const next = prunePendingConfirmations({ ...pruned, [confirmId]: record }, nowMs);
      return { next, result: fullPayload, changed: true };
    },
  );
}

/**
 * Atomically remove & return a pending confirmation by `confirmId` (verifying owner `externalUserId`).
 * Guarantees double-clicking Telegram inline buttons NEVER executes twice!
 */
export async function consumePendingConfirmationById(params: {
  repo: WorkflowRepository;
  accountId: string;
  confirmId: string;
  externalUserId: string;
  nowMs?: number | undefined;
}): Promise<{ status: "consumed"; record: StoredPendingConfirmation } | { status: "missing_or_expired" }> {
  const nowMs = params.nowMs ?? Date.now();
  return updateJsonSettingCas<
    Record<string, StoredPendingConfirmation>,
    { status: "consumed"; record: StoredPendingConfirmation } | { status: "missing_or_expired" }
  >(
    params.repo,
    params.accountId,
    CHANNEL_PENDING_CONFIRMATIONS_KEY,
    {},
    (dict) => {
      const pruned = prunePendingConfirmations(dict, nowMs);
      const hit = pruned[params.confirmId];
      if (!hit || hit.externalUserId !== params.externalUserId) {
        return {
          next: pruned,
          result: { status: "missing_or_expired" },
          changed: Object.keys(pruned).length !== Object.keys(dict).length,
        };
      }
      const { [params.confirmId]: _removed, ...rest } = pruned;
      return {
        next: rest,
        result: { status: "consumed", record: hit },
        changed: true,
      };
    },
    { onConflictResult: () => ({ status: "missing_or_expired" }) },
  );
}

/**
 * Atomically consume the newest active pending confirmation for `(channel, externalUserId)`
 * (used when WeChat user replies "确认" or "取消").
 */
export async function consumeLatestPendingConfirmationForUser(params: {
  repo: WorkflowRepository;
  accountId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
  nowMs?: number | undefined;
}): Promise<StoredPendingConfirmation | null> {
  const nowMs = params.nowMs ?? Date.now();
  return updateJsonSettingCas<Record<string, StoredPendingConfirmation>, StoredPendingConfirmation | null>(
    params.repo,
    params.accountId,
    CHANNEL_PENDING_CONFIRMATIONS_KEY,
    {},
    (dict) => {
      const pruned = prunePendingConfirmations(dict, nowMs);
      const matches = Object.values(pruned)
        .filter((r) => r.channel === params.channel && r.externalUserId === params.externalUserId)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const latest = matches[0];
      if (!latest) {
        return {
          next: pruned,
          result: null,
          changed: Object.keys(pruned).length !== Object.keys(dict).length,
        };
      }
      const { [latest.confirmId]: _removed, ...rest } = pruned;
      return { next: rest, result: latest, changed: true };
    },
    { onConflictResult: () => null },
  );
}

export async function restorePendingConfirmation(params: {
  repo: WorkflowRepository;
  accountId: string;
  record: StoredPendingConfirmation;
}): Promise<void> {
  const nowMs = Date.now();
  if (Date.parse(params.record.expiresAt) <= nowMs) return;
  await updateJsonSettingCas<Record<string, StoredPendingConfirmation>, void>(
    params.repo,
    params.accountId,
    CHANNEL_PENDING_CONFIRMATIONS_KEY,
    {},
    (dict) => {
      const pruned = prunePendingConfirmations(dict, nowMs);
      if (pruned[params.record.confirmId]) {
        return { next: pruned, result: undefined, changed: false };
      }
      return {
        next: { ...pruned, [params.record.confirmId]: params.record },
        result: undefined,
        changed: true,
      };
    },
  );
}

export async function clearPendingConfirmationsForUser(params: {
  repo: WorkflowRepository;
  accountId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
}): Promise<number> {
  return updateJsonSettingCas<Record<string, StoredPendingConfirmation>, number>(
    params.repo,
    params.accountId,
    CHANNEL_PENDING_CONFIRMATIONS_KEY,
    {},
    (dict) => {
      const pruned = prunePendingConfirmations(dict);
      let removed = 0;
      const next: Record<string, StoredPendingConfirmation> = {};
      for (const [id, rec] of Object.entries(pruned)) {
        if (rec.channel === params.channel && rec.externalUserId === params.externalUserId) {
          removed += 1;
        } else {
          next[id] = rec;
        }
      }
      return { next, result: removed, changed: removed > 0 || Object.keys(pruned).length !== Object.keys(dict).length };
    },
  );
}

// ---- Recent choices (for WeChat "1" / "2" / "3" quick selection) ----

export async function saveRecentChoicesForUser(params: {
  repo: WorkflowRepository;
  accountId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
  choices: ChannelMediaChoice[];
  sourceMessageId?: string | undefined;
  nowMs?: number | undefined;
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const slotKey = `${params.channel}:${params.externalUserId}`;
  await updateJsonSettingCas<Record<string, StoredRecentChoices>, void>(
    params.repo,
    params.accountId,
    CHANNEL_RECENT_CHOICES_KEY,
    {},
    (dict) => {
      const next: Record<string, StoredRecentChoices> = {};
      for (const [k, v] of Object.entries(dict)) {
        if (Date.parse(v.expiresAt) > nowMs) next[k] = v;
      }
      next[slotKey] = {
        channel: params.channel,
        externalUserId: params.externalUserId,
        ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
        choices: params.choices.slice(0, 4),
        expiresAt: new Date(nowMs + RECENT_CHOICES_TTL_MS).toISOString(),
      };
      return { next, result: undefined, changed: true };
    },
  );
}

/** Remove only channel actions created by the withdrawn assistant rows. Old choice
 * slots without provenance cannot be attributed safely and retain their normal TTL. */
export async function clearWithdrawnChannelState(
  repo: WorkflowRepository,
  accountId: string,
  rows: readonly { id: string; role: string; channel: string; partsJson: string }[],
): Promise<void> {
  const confirmIds = new Set<string>();
  const choiceMessages = new Set<string>();
  for (const row of rows) {
    if (row.role !== "assistant" || (row.channel !== "telegram" && row.channel !== "wechat")) continue;
    const parts = safeParseJson<unknown>(row.partsJson, []);
    if (!Array.isArray(parts)) continue;
    for (const part of parts as Array<{ type?: string; data?: { confirmId?: unknown } } | null>) {
      if (part?.type === "data-channel-pending" && typeof part.data?.confirmId === "string") confirmIds.add(part.data.confirmId);
      if (part?.type === "data-channel-choices") choiceMessages.add(row.id);
    }
  }

  const removeMatching = <T>(key: string, remove: (entry: T, id: string) => boolean) =>
    updateJsonSettingCas<Record<string, T>, void>(repo, accountId, key, {}, (dict) => {
      const entries = Object.entries(dict ?? {});
      const keep = entries.filter(([id, entry]) => !remove(entry, id));
      return { next: Object.fromEntries(keep), result: undefined, changed: entries.length !== keep.length };
    });
  await Promise.all([
    confirmIds.size > 0 && removeMatching<StoredPendingConfirmation>(CHANNEL_PENDING_CONFIRMATIONS_KEY, (_entry, id) => confirmIds.has(id)),
    choiceMessages.size > 0 && removeMatching<StoredRecentChoices>(CHANNEL_RECENT_CHOICES_KEY, (entry) =>
      Boolean(entry?.sourceMessageId && choiceMessages.has(entry.sourceMessageId))),
  ]);
}

export async function getRecentChoicesForUser(params: {
  repo: WorkflowRepository;
  accountId: string;
  channel: ExternalChannelKind;
  externalUserId: string;
  nowMs?: number | undefined;
}): Promise<ChannelMediaChoice[] | null> {
  const nowMs = params.nowMs ?? Date.now();
  const raw = await params.repo.getAccountSetting(params.accountId, CHANNEL_RECENT_CHOICES_KEY);
  const dict = safeParseJson<Record<string, StoredRecentChoices>>(raw, {});
  const hit = dict[`${params.channel}:${params.externalUserId}`];
  if (!hit || Date.parse(hit.expiresAt) <= nowMs || hit.choices.length === 0) return null;
  return hit.choices;
}
