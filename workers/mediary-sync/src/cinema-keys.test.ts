import { afterEach, beforeEach, expect, it } from "vitest";
import { sha256Hex } from "../../../packages/workflow/src/sync/key.js";
import { verifyDeviceLease } from "../../../packages/workflow/src/sync/device-lease.js";
import { base64Url } from "./auth.js";
import { billingConfig } from "./billing-env.js";
import { billingFixture, device, type BillingFixture } from "./billing-fixture.js";
import { cinemaConfig, leasePublicKey, newMaster, openMaster, signLease } from "./cinema-keys.js";
import { batch } from "./d1-batch.js";
import { now } from "./test-fixture.js";
import { DAY } from "./store.js";

let f: BillingFixture;
let pub: string;
let privateBytes: Uint8Array;
beforeEach(async () => {
  f = billingFixture();
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  privateBytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  pub = base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  Object.assign(f.env, { SYNC_KEK_VERSION: "1", SYNC_KEK: crypto.randomUUID(), LEASE_AUDIENCE: "sync-test",
    LEASE_KID: "fixture", LEASE_ED25519_PRIVATE_KEY: base64Url(privateBytes) });
});
afterEach(() => f.close());
const settings = () => cinemaConfig(f.env, billingConfig(f.env));

it("separates every secret and fails closed on incomplete S3 configuration without breaking S1", async () => {
  for (const name of ["SYNC_KEK_VERSION", "SYNC_KEK", "LEASE_AUDIENCE", "LEASE_KID", "LEASE_ED25519_PRIVATE_KEY"] as const) {
    const old = f.env[name]!;
    delete f.env[name];
    await expect(settings()).rejects.toMatchObject({ status: 503 });
    expect((await f.callV2("POST", "cinema/start")).status).toBe(503);
    f.env[name] = old;
  }
  for (const patch of [{ SYNC_KEK_VERSION: "01" }, { SYNC_KEK_VERSION: "0" }, { SYNC_KEK: "short" },
    { SYNC_KEK: f.env.OTP_HMAC_KEY! }, { LEASE_AUDIENCE: "sync" }, { LEASE_ED25519_PRIVATE_KEY: "invalid" },
    { SYNC_KEK_PREVIOUS: "{" }, { SYNC_KEK_PREVIOUS: '{"2":"wrong"}' }]) {
    await expect(cinemaConfig({ ...f.env, ...patch }, billingConfig(f.env))).rejects.toMatchObject({ status: 503 });
  }
  delete f.env.LEASE_KID;
  expect((await (await device(f)).login()).accountState).toBe("inactive");
});

it("signs from both PKCS#8 encodings and exports only the pinned public key", async () => {
  for (const key of [base64Url(privateBytes), "-----BEGIN PRIVATE KEY-----\n" +
    btoa(String.fromCharCode(...privateBytes)) + "\n-----END PRIVATE KEY-----"]) {
    f.env.LEASE_ED25519_PRIVATE_KEY = key;
    expect(await leasePublicKey(key)).toBe(pub);
    const id = { account: "a", device: "d", session: await sha256Hex("test"), epoch: 1, role: "host", generation: "v" } as const;
    const signed = await signLease(await settings(), id, "c", now, now + DAY, now + 100);
    expect(await verifyDeviceLease(signed, { fixture: pub }, { ...id, aud: "sync-test" }, "c")).toMatchObject({ exp: now + 100 });
  }
});

it("binds the envelope to the account, environment, vault, generation and KEK version, and rotates by CAS", async () => {
  const config = await settings();
  const a = await newMaster(config, "a");
  expect(a.box.length).toBe(60);
  expect(a.master.length).toBe(32);
  expect(a.keys).not.toHaveProperty("authToken");
  f.sql.exec("INSERT INTO sync_accounts(id,email_tag,email_box,created_at) VALUES('a','tag',x'11',0)");
  f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,'!',?,0,0)").run(a.vault_id, a.incarnation);
  f.sql.prepare("UPDATE sync_accounts SET vault_id=?,master_box=?,kek_version=1").run(a.vault_id, a.box);
  expect((await openMaster(config, a)).master).toEqual(a.master);
  await expect(openMaster({ ...config, mode: "prod" }, a)).rejects.toThrow();
  f.sql.prepare("UPDATE vaults SET incarnation='new'").run();
  await expect(openMaster(config, { ...a, incarnation: "new" })).rejects.toThrow();
  f.sql.prepare("UPDATE vaults SET incarnation=?").run(a.incarnation);
  const old = f.env.SYNC_KEK;
  f.env.SYNC_KEK_VERSION = "2";
  f.env.SYNC_KEK = crypto.randomUUID();
  await expect(openMaster(await settings(), a)).rejects.toThrow();
  f.env.SYNC_KEK_PREVIOUS = JSON.stringify({ 1: old });
  const next = await settings();
  const first = await openMaster(next, a), second = await openMaster(next, a);
  expect((await batch(f.db, first.rewrap))[0]?.meta.changes).toBe(1);
  expect((await batch(f.db, second.rewrap))[0]?.meta.changes).toBe(0);
  delete f.env.SYNC_KEK_PREVIOUS;
  expect((await openMaster(await settings(), a)).master).toEqual(a.master);
  const box = f.sql.prepare("SELECT master_box FROM sync_accounts").pluck().get() as Uint8Array;
  expect(new Uint8Array(box).slice(0, 12)).not.toEqual(a.box.slice(0, 12));
  box[18] = box[18]! ^ 1;
  f.sql.prepare("UPDATE sync_accounts SET master_box=?").run(box);
  await expect(openMaster(next, a)).rejects.toThrow();
});
