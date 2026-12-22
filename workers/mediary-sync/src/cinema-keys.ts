import { deriveCinemaKeys, generateMasterSyncKey } from "../../../packages/workflow/src/sync/key.js";
import { MAX_DEVICE_LEASE_MS, type DeviceLeaseClaims, type LeaseBinding } from "../../../packages/workflow/src/sync/device-lease.js";
import { base64Url, boxKey, fromBase64Url, mac } from "./auth.js";
import { strong, unavailable, type BillingBindings, type BillingConfig } from "./billing-env.js";

const encoder = new TextEncoder();
const versionNumber = (value?: string) =>
  value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;

async function importSigningKey(input: string, extractable: boolean) {
  try {
    const pem = /^-----BEGIN PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+)\s*-----END PRIVATE KEY-----$/.exec(input.trim());
    const bytes = pem ? Uint8Array.from(atob(pem[1]!.replace(/\s/g, "")), c => c.charCodeAt(0)) : fromBase64Url(input, 512);
    return await crypto.subtle.importKey("pkcs8", bytes, "Ed25519", extractable, ["sign"]);
  } catch { throw unavailable(); }
}

/** Build/fixture helper only. No endpoint publishes a replacement trust anchor. */
export async function leasePublicKey(pkcs8: string) {
  const jwk = await crypto.subtle.exportKey("jwk", await importSigningKey(pkcs8, true));
  if (jwk.crv !== "Ed25519" || !jwk.x) throw unavailable();
  return jwk.x;
}

export async function cinemaConfig(env: BillingBindings, config: BillingConfig) {
  const { LEASE_KID: kid, LEASE_AUDIENCE: aud, LEASE_ED25519_PRIVATE_KEY: pkcs8, SYNC_KEK: kek } = env;
  const version = versionNumber(env.SYNC_KEK_VERSION);
  if (!version || !strong(kek) || !kid || !/^[A-Za-z0-9_-]{1,64}$/.test(kid) || !pkcs8 || pkcs8.length > 1024 ||
      aud !== (config.mode === "test" ? "sync-test" : "sync") ||
      !config.bucket.put || !config.bucket.get || !config.bucket.head) throw unavailable();
  const keys = new Map<number, string>([[version, kek]]);
  if (env.SYNC_KEK_PREVIOUS !== undefined) {
    let old: unknown;
    try { old = JSON.parse(env.SYNC_KEK_PREVIOUS); } catch { throw unavailable(); }
    if (!old || typeof old !== "object" || Array.isArray(old)) throw unavailable();
    for (const [key, value] of Object.entries(old)) {
      const v = versionNumber(key);
      if (!v || v >= version || typeof value !== "string" || !strong(value)) throw unavailable();
      keys.set(v, value);
    }
  }
  const seen = new Set([env.EMAIL_INDEX_KEY, env.EMAIL_BOX_KEY, env.OTP_HMAC_KEY, env.SESSION_KEY,
    env.RATE_LIMIT_KEY, env.WAFFO_PRIVATE_KEY, pkcs8]);
  for (const [v, key] of keys) {
    if (seen.has(key)) throw unavailable();
    seen.add(key);
    if (config.review) keys.set(v, await mac(key, "review-kek", config.mode, config.review.platform, config.review.tag));
  }
  return { ...config, version, keys, kid, aud, signer: await importSigningKey(pkcs8, false) };
}
export type CinemaConfig = Awaited<ReturnType<typeof cinemaConfig>>;

interface CinemaAddress { account_id: string; vault_id: string; incarnation: string }
interface BoxRow { kek_version: number; master_box: Uint8Array | number[] }

function aad(config: CinemaConfig, address: CinemaAddress, version: number) {
  return encoder.encode(JSON.stringify(["master-key", config.mode, address.account_id, address.vault_id,
    address.incarnation, version]));
}

async function sealMaster(config: CinemaConfig, address: CinemaAddress, master: Uint8Array) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(config, address, config.version) },
    await boxKey(config.keys.get(config.version)!), new Uint8Array(master));
  const box = new Uint8Array(nonce.length + ciphertext.byteLength);
  box.set(nonce);
  box.set(new Uint8Array(ciphertext), nonce.length);
  return box;
}

export async function newMaster(config: CinemaConfig, account: string) {
  const master = generateMasterSyncKey();
  const keys = await deriveCinemaKeys(master);
  const address = { account_id: account, vault_id: keys.vaultId, incarnation: crypto.randomUUID() };
  return { ...address, keys, master, box: await sealMaster(config, address, master) };
}

/** Only called after account/installation authorization. A rotate may lose a
 * race to another reader or an erase. Never overwrite a different envelope. */
export async function openMaster(config: CinemaConfig, address: CinemaAddress) {
  const { db } = config;
  const row = await db.prepare(`SELECT a.kek_version,a.master_box FROM sync_accounts a JOIN vaults v ON v.id=a.vault_id
    WHERE a.id=? AND v.id=? AND v.incarnation=? AND a.deleted_at IS NULL AND v.wiping=0`)
    .bind(address.account_id, address.vault_id, address.incarnation).first<BoxRow>();
  const secret = row && config.keys.get(row.kek_version);
  if (!row || !secret) throw unavailable();
  const box = new Uint8Array(row.master_box);
  if (box.length !== 60) throw unavailable();
  const master = new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: box.slice(0, 12), additionalData: aad(config, address, row.kek_version),
  }, await boxKey(secret), box.slice(12)));
  const keys = await deriveCinemaKeys(master);
  if (keys.vaultId !== address.vault_id) throw unavailable();
  const rewrap = row.kek_version === config.version ? [] : [
    db.prepare(`UPDATE sync_accounts SET kek_version=?,master_box=?
      WHERE id=? AND vault_id=? AND kek_version=? AND master_box=? AND deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM vaults WHERE id=? AND incarnation=? AND wiping=0)`)
      .bind(config.version, await sealMaster(config, address, master), address.account_id, address.vault_id,
        row.kek_version, box, address.vault_id, address.incarnation),
  ];
  return { master, keys, rewrap };
}

export async function signLease(config: CinemaConfig, binding: Omit<LeaseBinding, "aud">, challenge: string,
  iat: number, passEnd: number, sessionEnd: number) {
  const claims: DeviceLeaseClaims = { v: 1, kid: config.kid, aud: config.aud, ...binding, challenge, iat,
    passEnd, sessionEnd, exp: Math.min(iat + MAX_DEVICE_LEASE_MS, passEnd, sessionEnd) };
  const payload = encoder.encode(JSON.stringify(claims));
  const signature = await crypto.subtle.sign("Ed25519", config.signer, payload);
  return { payload: base64Url(payload), signature: base64Url(new Uint8Array(signature)) };
}
