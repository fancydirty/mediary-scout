import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { WorkflowRepository } from "@media-track/workflow";
import { normalizeCustomHeaders } from "@media-track/workflow/model-gate-shared";
import { managedFor } from "./sync/v2-access";
import { desktopKeys, protectedFiles, seal, unseal, type ProtectedKeys } from "./sync/v2-protection";
import type { ProviderConnection } from "./llm-providers";

// Local profile only. Never use a partition key, installation key, or a shared
// preference name. Electron's private bridge accepts opaque 32-hex IDs.
const KEY_SETTING = "llm_vault_key_v1";
const KEY_PREFIX = "4d4331";
export const SECRET_PREFIX = "llm_vault:v1:";
export const CENTER_SETTING = "llm_model_center_v1";
export const LEGACY_BACKUP = "llm_vault_legacy_v1";
export const conflict = "模型配置已被其他窗口更改，请刷新后重试。";
export const unavailable = "本机凭据保险箱不可用，请检查受保护存储和目录权限。";

export class ModelCenterError extends Error {
  constructor(message: string, readonly field = "llm") { super(message); }
}

export type ModelRepository = Pick<WorkflowRepository,
  "getAccountSetting" | "compareAndSetAccountSetting" | "compareAndSetAccountSettingsBatch">;
export type StoredConnection = ProviderConnection & {
  secretRef: string | null;
  legacy?: boolean;
  /** Preserved strictly for lossless AAD decryption of secrets sealed prior to Chat Completions unification. */
  legacyProtocol?: "anthropic";
  /** Preserved strictly for lossless AAD decryption when MiniMax's legacy Anthropic URL migrated. */
  legacyBaseURL?: string;
};

export interface SealedCredentialPayload {
  apiKey: string;
  customHeaders: Record<string, string>;
}

export function modelKeyStore(): ProtectedKeys {
  if (process.env.MEDIA_TRACK_DESKTOP === "1") return desktopKeys;
  const root = process.env.MEDIA_TRACK_DATA_DIR?.trim();
  return protectedFiles(root ? join(root, ".model-center-keys") : "");
}

export function hasModelKeyStore() {
  return process.env.MEDIA_TRACK_DESKTOP === "1" || !!process.env.MEDIA_TRACK_DATA_DIR?.trim();
}

export function keyDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function credentialPurpose(c: StoredConnection, ref: string, override?: { protocol?: string; baseURL?: string }) {
  return ["credential", c.connectionId, c.credentialRev, override?.protocol ?? c.protocol, override?.baseURL ?? c.baseURL, ref];
}

/** Only a name is kept in SQL. Never recreate a lost file for an existing name. */
async function loadKey(repo: ModelRepository, accountId: string, create: boolean) {
  const store = modelKeyStore();
  let id = await repo.getAccountSetting(accountId, KEY_SETTING);
  if (id === null && create) {
    const candidate = KEY_PREFIX + randomBytes(13).toString("hex");
    const key = await store("create", candidate);
    try {
      if (await repo.compareAndSetAccountSetting(accountId, KEY_SETTING, null, candidate)) {
        return { id: candidate, key: Buffer.from(key) };
      }
    } finally { key.fill(0); }
    // Only a definite CAS loss can retire this file. An exception might be
    // delivered after the DB committed (e.g. a concurrent partition change).
    await store("destroy", candidate);
    id = await repo.getAccountSetting(accountId, KEY_SETTING);
  }
  if (!id || !id.startsWith(KEY_PREFIX) || !/^[a-f0-9]{32}$/.test(id)) throw new Error();
  return { id, key: await store("get", id) };
}

export async function withModelKey<T>(repo: ModelRepository, accountId: string, create: boolean,
  fn: (key: Buffer, purpose: (fields: readonly unknown[]) => string) => T): Promise<T> {
  const { id, key } = await loadKey(repo, accountId, create).catch(() => { throw new ModelCenterError(unavailable); });
  try {
    return fn(key, fields => JSON.stringify(["mediary:model-center:v1", id, accountId, ...fields]));
  } finally { key.fill(0); }
}

function parseUnsealedPayload(raw: unknown): SealedCredentialPayload {
  if (typeof raw === "string") {
    if (!raw) throw new Error();
    return { apiKey: raw, customHeaders: {} };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
  const obj = raw as { apiKey?: unknown; customHeaders?: unknown };
  const apiKey = obj.apiKey === undefined ? "" : obj.apiKey;
  if (typeof apiKey !== "string") throw new Error();
  const normalizedHeaders = normalizeCustomHeaders(obj.customHeaders);
  if (!normalizedHeaders.ok) throw new Error();
  if (!apiKey && Object.keys(normalizedHeaders.headers).length === 0) throw new Error();
  return { apiKey, customHeaders: normalizedHeaders.headers };
}

export async function readCredentialPayload(
  repo: ModelRepository,
  accountId: string,
  c: StoredConnection,
): Promise<SealedCredentialPayload> {
  if (!c.secretRef) return { apiKey: "", customHeaders: {} };
  const ref = c.secretRef;
  const sealed = await repo.getAccountSetting(accountId, SECRET_PREFIX + ref);
  if (!sealed) throw new ModelCenterError(unavailable);
  return withModelKey(repo, accountId, false, (key, purpose) => {
    try {
      return parseUnsealedPayload(unseal<unknown>(key, purpose(credentialPurpose(c, ref)), sealed));
    } catch {
      if (c.legacyProtocol === "anthropic") {
        try {
          return parseUnsealedPayload(
            unseal<unknown>(
              key,
              purpose(credentialPurpose(c, ref, { protocol: "anthropic", baseURL: c.legacyBaseURL ?? c.baseURL })),
              sealed,
            ),
          );
        } catch {
          // Fall through to unavailable error below.
        }
      }
      throw new ModelCenterError(unavailable);
    }
  });
}

export async function readCredential(repo: ModelRepository, accountId: string, c: StoredConnection): Promise<string> {
  return (await readCredentialPayload(repo, accountId, c)).apiKey;
}

export interface PendingCredential {
  connection: StoredConnection;
  apiKey: string;
  customHeaders?: Record<string, string>;
}

/** Stage a new immutable ciphertext, then publish the reference and retire
 * replaced ciphertext in the same profile CAS. A loser cannot erase a winner. */
export async function commitModelSettings(repo: ModelRepository, accountId: string, expected: string | null,
  entries: { key: string; value: string }[], pending?: PendingCredential) {
  if (!repo.compareAndSetAccountSettingsBatch) throw new ModelCenterError(unavailable);
  const service = managedFor(repo);
  const origin = service?.signal;
  if (service?.attached && service.role !== "host") throw new ModelCenterError("请在影院主机上更改这项设置。");
  let staged: { key: string; value: string } | undefined;
  const normalizedHeaders = normalizeCustomHeaders(pending?.customHeaders);
  if (!normalizedHeaders.ok) throw new ModelCenterError(normalizedHeaders.error, "llm.customHeaders");
  const hasHeaders = Object.keys(normalizedHeaders.headers).length > 0;
  if (pending && (pending.apiKey || hasHeaders)) {
    const ref = pending.connection.secretRef;
    if (!ref) throw new ModelCenterError(unavailable);
    const payload = {
      ...(pending.apiKey ? { apiKey: pending.apiKey } : {}),
      ...(hasHeaders ? { customHeaders: normalizedHeaders.headers } : {}),
    };
    const value = await withModelKey(repo, accountId, true, (key, purpose) =>
      seal(key, purpose(credentialPurpose(pending.connection, ref)), payload));
    staged = { key: SECRET_PREFIX + ref, value };
    if (!await repo.compareAndSetAccountSetting(accountId, staged.key, null, value)) throw new ModelCenterError(conflict);
  }
  try {
    if (origin?.aborted || service?.attached && service.role !== "host") throw new ModelCenterError(conflict);
    if (await repo.compareAndSetAccountSettingsBatch(accountId, CENTER_SETTING, expected, entries)) return;
    throw new ModelCenterError(conflict);
  } catch (error) {
    // A lost CAS response does not imply rollback. Only the exact new
    // revision on the same mount can confirm success. Never retire a key
    // whose publication could not be ruled out.
    const lost = error instanceof ModelCenterError && error.message === conflict;
    const current = await repo.getAccountSetting(accountId, CENTER_SETTING).catch(() => undefined);
    if (!lost && !origin?.aborted && current && current === entries.find(item => item.key === CENTER_SETTING)?.value) return;
    if (staged && (lost || current === expected)) {
      await repo.compareAndSetAccountSetting(accountId, staged.key, staged.value, "");
    }
    throw error;
  }
}
