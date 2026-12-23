import { expect } from "vitest";
import * as portable from "../../../packages/workflow/src/sync/index.js";
import { base64Url, mac } from "./auth.js";
import { accountId, address, billingFixture, order, origin, settle, type BillingFixture } from "./billing-fixture.js";
import { sessionDigest } from "./control.js";
import { billingConfig } from "./billing-env.js";
import worker from "./index.js";
import { DAY } from "./store.js";

export type Portable = typeof portable;
export type Native = Exclude<portable.Surface, "portal">;
export const startConsent = { sharingVersion: 1, library: "local" } as const;
export const joinConsent = { sharingVersion: 1, library: "cloud-only" } as const;

export function fixtureCode(f: BillingFixture) {
  const code = /\b\d{6}\b/.exec(f.deliveries.at(-1)?.text ?? "")?.[0];
  if (!code) throw new Error("No fixture delivery");
  return code;
}
export function grant(result: portable.DeviceGrant | portable.DeviceStatus | { existing: true }) {
  if (!("verifiedLease" in result)) throw new Error("No device grant");
  return result;
}

export async function cinemaFixture(sync: Portable = portable) {
  const f = billingFixture();
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKeys = { test: base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) };
  Object.assign(f.env, { SYNC_KEK_VERSION: "1", SYNC_KEK: crypto.randomUUID(), LEASE_KID: "test",
    LEASE_AUDIENCE: "sync-test", LEASE_ED25519_PRIVATE_KEY: base64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))) });
  const routes: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    const parsed = new URL(request.url);
    if (parsed.origin !== origin || !parsed.pathname.startsWith("/v2/") || request.redirect !== "error" ||
        request.credentials !== "omit") throw new Error("Unexpected transport");
    routes.push(request.method + " " + parsed.pathname);
    const result = await worker.fetch(request, f.env, f.ctx);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    return result;
  };

  async function app(surface: Native = "desktop", options: Partial<portable.V2Options> = {}) {
    const installation = await sync.createInstallationProof();
    const client = new sync.MediarySyncV2Client({ surface, installation, audience: "sync-test", transport, publicKeys,
      clock: () => ({ boot: "test", clock: "including-sleep", elapsed: f.clock.now, includesSleep: true }), ...options });
    const login = async (mail = address) => {
      f.advance();
      const sent = await client.sendOtp("login", mail);
      return client.verifyOtp("login", sent, fixtureCode(f));
    };
    const intent = async (purpose: "switch_host" | "wipe_cinema", account: portable.CinemaAccount) => {
      f.advance();
      const sent = await client.sendOtp(purpose, account);
      return client.verifyOtp(purpose, sent, fixtureCode(f), account);
    };
    // Seat races are independent of the five-emails/hour budget. Only the
    // load fixtures provision extra, installation-bound *control* sessions.
    const control = async () => {
      const sessionToken = "ms2_" + sync.installationNonce();
      const config = billingConfig(f.env);
      const tag = await mac(config.sessionKey, "installation", installation.clientProof);
      f.sql.prepare("INSERT INTO login_sessions(digest,account_id,client_tag,surface,verified_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?,NULL)")
        .run(await sessionDigest(config, sessionToken), accountId(f.sql), tag, surface, f.clock.now, f.clock.now + DAY);
      return client.me({ surface, sessionToken, accountState: "active", passEnd: 0, serverTime: 0,
        rights: { mayBill: false, mayRequestOwnDeletion: false } });
    };
    return { installation, client, login, intent, control };
  }

  function pay(ref = "first") {
    order(f.sql, accountId(f.sql), ref);
    expect(settle(f.sql, ref, f.clock.now)).toBe(1);
  }
  function refund(ref = "first") {
    expect(settle(f.sql, ref, f.clock.now, true)).toBe(1);
  }
  async function cinema(surface: "nas" | "desktop" = "desktop", ready = true) {
    const host = await app(surface);
    const account = await host.login();
    pay();
    const session = grant(await host.client.start(account, startConsent));
    if (ready) await host.client.ready(session);
    return { ...host, account, session };
  }
  const count = (table: string) => Number(f.sql.prepare("SELECT count(*) FROM " + table).pluck().get());
  const close = async () => {
    try {
      await f.flush();
      expect(count("sync_guard")).toBe(0);
      expect(f.sql.pragma("foreign_key_check")).toEqual([]);
      expect(f.sql.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally { f.close(); }
  };
  return { ...f, sync, app, cinema, pay, refund, count, routes, transport, publicKeys, close };
}

export type CinemaFixture = Awaited<ReturnType<typeof cinemaFixture>>;
