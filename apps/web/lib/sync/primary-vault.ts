import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ConnectedStorageRow, CredentialRow, SyncStateRow, WorkflowRepository } from "@media-track/workflow";
import { newKeyId, seal, unseal, type ProtectedKeys } from "./v2-protection";

export const PRIMARY_MARKER = "primary_vault:v1";
export const LEGACY_DISCOVERY_CONFIG_KEYS = ["pansou_base_url", "haisou_api_key"] as const;
const prefix = "mediary:vault:v1:";
const indexed = "virtual_emby_token";
// Also cover the old global defaults. Model Center and Sync v2 boxes have
// independent keys and lifecycles and must never be wrapped a second time.
const names = [
  "pan115.cookie", "pan115_cookie", "session_secret", "agent_api_token", "virtual_emby_image_secret", indexed,
  "discovery:v1:ticket_hmac_secret", ...LEGACY_DISCOVERY_CONFIG_KEYS, "prowlarr_api_key", "prowlarr_base_url",
  "tmdb_api_key", "jev_api_key", "jev_base_url", "assrt_token", "subdl_api_key", "llm_api_key", "llm_base_url",
  "push_bark", "push_serverchan", "push_wecom", "push_webhook",
  "media_server_emby_url", "media_server_emby_api_key", "media_server_jellyfin_url", "media_server_jellyfin_api_key",
  "media_server_plex_url", "media_server_plex_token", "media_server_webhook_url",
  "channel_tg_bot_token", "channel_tg_api_root", "channel_tg_pairing_pending", "channel:wx_qr_sessions",
  "channel_wx_credentials", "channel_wx_sync_buf", "channel_wx_context_tokens", "channel_pending_confirmations",
];
export const sensitiveSetting = (name: string) => names.includes(name) || name.startsWith("discovery:v1:secret:");

export class PrimaryVaultError extends Error {
  constructor() {
    super("主库凭据无法解密或密钥不可用。请恢复原有 .vault-keys、桌面安全存储或 MEDIARY_MASTER_KEY / MEDIARY_MASTER_KEY_FILE，切勿重建密钥。");
  }
}

async function externalKey() {
  const { MEDIARY_MASTER_KEY: direct, MEDIARY_MASTER_KEY_FILE: file } = process.env;
  if (direct === undefined && file === undefined) return null;
  if (direct !== undefined && file !== undefined) throw new PrimaryVaultError();
  const text = (direct ?? await readFile(file!, "utf8")).trim();
  if (/^[a-f\d]{64}$/i.test(text)) return Buffer.from(text, "hex");
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length === 32 && [bytes.toString("base64"), bytes.toString("base64url")].includes(text)) return bytes;
  throw new PrimaryVaultError();
}

function open<T>(key: Buffer, purpose: string, box: string): T {
  try {
    if (!box || Buffer.from(box, "base64url").toString("base64url") !== box) throw new Error();
    return unseal<T>(key, purpose, box);
  } catch { throw new PrimaryVaultError(); }
}

function isSealed(row: CredentialRow) {
  if (row.scope !== "drive") return row.value.startsWith(prefix);
  try { return Object.hasOwn(JSON.parse(row.value) ?? {}, "sealed"); }
  catch { throw new PrimaryVaultError(); }
}

/** Publish a proof only after the protected file is durable. On an ambiguous
 * SQL failure preserve the candidate file: its marker may have committed. */
async function loadKey(raw: WorkflowRepository, keys: ProtectedKeys) {
  let marker = await raw.getSetting(PRIMARY_MARKER);
  if (marker === null) {
    let orphaned = false;
    await raw.migrateCredentials!(names, row => { orphaned ||= isSealed(row); return null; }, { dryRun: true });
    marker = await raw.getSetting(PRIMARY_MARKER);
    if (marker === null && orphaned) throw new PrimaryVaultError();
  }
  const external = await externalKey().catch(() => { throw new PrimaryVaultError(); });
  const stored = (op: "create" | "get", id: string) => keys(op, id).catch(() => { throw new PrimaryVaultError(); });
  if (marker === null) {
    const id = external ? "external" : newKeyId();
    const key = external ?? await stored("create", id);
    const candidate = JSON.stringify({ id, check: seal(key, prefix + id, PRIMARY_MARKER) });
    try {
      marker = await raw.setSettingIfAbsent!(PRIMARY_MARKER, candidate);
      if (marker === candidate) return key;
    } catch (error) {
      key.fill(0);
      throw error;
    }
    if (!external) {
      key.fill(0);
      await keys("destroy", id);
    }
  }
  let key: Buffer | null = external;
  try {
    const { id, check } = JSON.parse(marker);
    if (typeof id !== "string" || (id !== "external" && !/^[a-f0-9]{32}$/.test(id))) throw new Error();
    if (!key && id === "external") throw new Error();
    key ??= await stored("get", id);
    if (open(key, prefix + id, check) !== PRIMARY_MARKER) throw new Error();
    return key;
  } catch {
    key?.fill(0);
    throw new PrimaryVaultError();
  }
}

export async function openPrimaryVault(raw: WorkflowRepository, keys: ProtectedKeys) {
  if (!raw.migrateCredentials || !raw.setSettingIfAbsent) throw new PrimaryVaultError();
  const key = await loadKey(raw, keys);
  // 21 ASCII characters + 43 base64url characters = the 64-char SQL index.
  // Only the Emby lookup exposes equality. Its authenticated box stays randomized.
  const blindIndex = (value: string) => prefix + "idx:" +
    createHmac("sha256", key).update(prefix + indexed + "\0").update(value).digest("base64url");
  const purpose = (row: CredentialRow) => JSON.stringify([prefix, row.scope, row.accountId, row.name, row.uid]);
  const isIndexed = (row: CredentialRow) => row.scope === "account" && row.name === indexed;
  function encrypt(row: CredentialRow) {
    // SQL set*IfAbsent treats a blank value as an uninitialized setting.
    if (!row.value.trim()) return row.value;
    const header = isIndexed(row) ? blindIndex(row.value) : prefix;
    const value = header + seal(key, purpose(row), row.value);
    return row.scope === "drive" ? JSON.stringify({ sealed: value }) : value;
  }
  function decrypt(row: CredentialRow) {
    if (!isSealed(row)) return row.value;
    const box = row.scope === "drive" ? JSON.parse(row.value).sealed : row.value;
    if (typeof box !== "string" || !box.startsWith(prefix)) throw new PrimaryVaultError();
    const value = open<string>(key, purpose(row), box.slice(isIndexed(row) ? 64 : prefix.length));
    if (isIndexed(row) && !box.startsWith(blindIndex(value))) throw new PrimaryVaultError();
    return value;
  }
  try {
    await raw.migrateCredentials(names, row => {
      if (isSealed(row)) { decrypt(row); return null; }
      return row.value.trim() ? encrypt(row) : null;
    });
  } catch (error) {
    key.fill(0);
    throw error;
  }
  return {
    close() { key.fill(0); },
    lookup(name: string, value: string) { return name === indexed ? blindIndex(value) : undefined; },
    setting(write: boolean, accountId: string | null, name: string, value: string) {
      if (!sensitiveSetting(name)) return value;
      return (write ? encrypt : decrypt)({ scope: accountId === null ? "app" : "account", accountId, name, uid: null, value });
    },
    drive(write: boolean, row: ConnectedStorageRow, payload: unknown) {
      // ON CONFLICT(provider, provider_uid) preserves the old id on rebind.
      return JSON.parse((write ? encrypt : decrypt)({ scope: "drive", accountId: row.accountId,
        name: row.provider, uid: row.providerUid, value: JSON.stringify(payload) }));
    },
    state(write: boolean, row: SyncStateRow) {
      return (write ? encrypt : decrypt)({ scope: "state", accountId: row.accountId, name: row.coll,
        uid: row.logicalKey, value: row.envelopeJson });
    },
  };
}

export type PrimaryVault = Awaited<ReturnType<typeof openPrimaryVault>>;
