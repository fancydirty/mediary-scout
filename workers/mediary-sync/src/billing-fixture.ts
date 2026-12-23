import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import { base64Url } from "./auth.js";
import type { Surface } from "./control.js";
import type { EmailMessage, Purpose } from "./email.js";
import worker, { type Env } from "./index.js";
import { MINUTE, DAY } from "./store.js";
import { fixture, now, token, vaultId } from "./test-fixture.js";

const verifier = createHash("sha256").update(token).digest("hex");
export function managed(f: { sql: SQL }, id = vaultId, expiry = now + DAY) {
  f.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at,expires_at) VALUES(?,?,x'01',0,?)")
    .run(id, "tag-" + id, expiry);
  f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,?,'initial',0,?)")
    .run(id, verifier, now - 240 * DAY);
  f.sql.prepare("UPDATE sync_accounts SET vault_id=?,kek_version=1,master_box=x'01' WHERE id=?").run(id, id);
}

export const origin = "https://sync-test.mediaryscout.app";
export const address = "test.person+sync@example.org";
export const second = "second@example.org";
export const addresses = Array.from({ length: 110 }, (_, i) => "user" + i + "@example.org");
export interface Sent { challengeId: string; expiresAt: number; resendAt: number; code: string }
export interface Session {
  sessionToken?: string; cookie?: string; csrfToken?: string; actionChallenge: string;
  revision: number; email: string; sessionExpiresAt: number; accountState: string; passEnd: number;
  rights: { mayBill: boolean; mayRequestOwnDeletion: boolean };
}
export interface Intent {
  deletionIntent: string; operationId: string; receipt: string; revision: number; expiresAt: number;
}
type HeadersMap = Record<string, string>;

export function billingFixture(schemaSql?: string) {
  const f = fixture(schemaSql);
  const clock = { now };
  const timer = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const deliveries: EmailMessage[] = [];
  const jobs: Promise<unknown>[] = [];
  const env: Env = {
    DB: f.db, BLOBS: f.bucket, EMAIL: { async send(message) { deliveries.push(message); } },
    MEDIARY_SYNC_ENV: "test", MEDIARY_SYNC_REQUIRE_DEVICE: "1", SYNC_ORIGIN: origin,
    EMAIL_FROM: "noreply@mail.mediaryscout.app", OTP_DAILY_BUDGET: "300",
    TEST_EMAIL_ALLOWLIST: [address, second, ...addresses].join(","),
    EMAIL_INDEX_KEY: "i".repeat(32), EMAIL_BOX_KEY: "b".repeat(32), SESSION_KEY: "s".repeat(32),
    RATE_LIMIT_KEY: "r".repeat(32), OTP_HMAC_KEY: "o".repeat(32),
  };
  const ctx = { waitUntil(work: Promise<unknown>) { jobs.push(work); } };
  const flush = async () => { await Promise.all(jobs.splice(0)); };
  const call = (method: string, path: string, body?: unknown, headers: HeadersMap = {}, target = origin) => {
    const init = body === undefined ? {} : { body: JSON.stringify(body) };
    return worker.fetch(new Request(target + "/v2/" + path, {
      method, headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.4", ...headers }, ...init,
    }), env, ctx);
  };
  const status = (receipt: string) => call("GET", "account/deletion", undefined, { Authorization: "Receipt " + receipt });
  const advance = (ms = MINUTE) => { clock.now += ms; };
  const close = () => { timer.mockRestore(); f.close(); };
  return { ...f, env, clock, advance, deliveries, ctx, flush, callV2: call, status, close };
}
export type BillingFixture = ReturnType<typeof billingFixture>;

export async function device(f: BillingFixture, surface: Surface = "desktop") {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const clientProof = base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const sign = async (...fields: (string | number)[]) => {
    const data = new TextEncoder().encode(JSON.stringify(["mediary-sync-v2", origin, ...fields]));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data);
    return base64Url(new Uint8Array(signature));
  };
  function headers(session?: Session) {
    const result: HeadersMap = { "X-Mediary-Client-Proof": clientProof };
    if (surface === "portal") {
      result.Origin = origin;
      result["X-Mediary-CSRF"] = session?.csrfToken ?? "login";
    }
    if (session?.cookie) result.Cookie = session.cookie;
    if (session?.sessionToken) result.Authorization = "Bearer " + session.sessionToken;
    return result;
  }
  async function sendRequest(purpose: Purpose = "login", session?: Session, email = address, extra: HeadersMap = {}) {
    const auth = headers(session);
    if (session) {
      auth["X-Mediary-Challenge"] = session.actionChallenge;
      auth["X-Mediary-Signature"] = await sign("otp/send", purpose, session.actionChallenge);
    }
    return f.callV2("POST", "otp/send", {
      surface, clientProof, purpose, ...(purpose === "login" ? { email } : {}),
    }, { ...auth, ...extra });
  }
  async function send(purpose: Purpose = "login", session?: Session, email = address) {
    const before = f.deliveries.length;
    const res = await sendRequest(purpose, session, email);
    expect(res.status).toBe(202);
    expect(f.deliveries.length).toBe(before + 1);
    const code = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)?.[0];
    if (!code) throw new Error("Missing code");
    return { ...await res.json(), code } as Sent;
  }
  async function verify(sent: Sent, purpose: Purpose = "login", session?: Session, extra: HeadersMap = {}) {
    const { challengeId, code } = sent;
    return f.callV2("POST", "otp/verify", { purpose, surface, challengeId, clientProof, code }, {
      ...headers(session), "X-Mediary-Signature": await sign("otp/verify", purpose, challengeId, code), ...extra,
    });
  }
  async function login(email = address) {
    const res = await verify(await send("login", undefined, email));
    expect(res.status).toBe(200);
    const session = await res.json() as Session;
    const cookie = res.headers.get("Set-Cookie");
    if (cookie) session.cookie = cookie.split(";")[0]!;
    return session;
  }
  const me = (s: Session, extra: HeadersMap = {}) => f.callV2("GET", "me", undefined, { ...headers(s), ...extra });
  async function refresh(s: Session) {
    const res = await me(s);
    expect(res.status).toBe(200);
    return { ...s, ...await res.json() } as Session;
  }
  async function logout(s: Session, extra: HeadersMap = {}) {
    return f.callV2("POST", "logout", undefined, { ...headers(s), "X-Mediary-Challenge": s.actionChallenge,
      "X-Mediary-Signature": await sign("logout", s.actionChallenge), ...extra });
  }
  async function intent(s: Session) {
    f.advance();
    const sent = await send("delete_account", s);
    const res = await verify(sent, "delete_account", s);
    expect(res.status).toBe(200);
    return await res.json() as Intent;
  }
  async function remove(s: Session, proof: Intent, body: Record<string, unknown> = {}, extra: HeadersMap = {}) {
    return f.callV2("DELETE", "account", { confirm: true, revision: proof.revision, ...body }, {
      ...headers(s), "X-Mediary-Deletion-Intent": proof.deletionIntent, "Idempotency-Key": proof.operationId,
      "X-Mediary-Signature": await sign("account/delete", proof.deletionIntent, proof.operationId, proof.revision), ...extra,
    });
  }
  return { clientProof, surface, sign, headers, sendRequest, send, verify, login, me, refresh, logout, intent, remove };
}

export const parallel = <T>(n: number, work: (i: number) => Promise<T>) =>
  Promise.all(Array.from({ length: n }, (_, i) => work(i)));

// SQL-only collaborators for the migration triggers. No checkout transport
// or HTTP order surface belongs in this stage.
type SQL = ReturnType<typeof fixture>["sql"];

export function order(sql: SQL, account: string, ref: string, days: 30 | 365 = 30) {
  sql.prepare(`INSERT INTO pass_orders(ref,account_id,request_id,env,store_id,product_id,price_cents,currency,days,
    terms_rev,privacy_rev,accepted_at,query_after,state,checkout_until,checkout_box)
    VALUES(?,?,?,'test','store','sample',?,'CNY',?,'2','2',0,0,'pending',910,x'02')`)
    .run(ref, account, ref, days === 30 ? 1000 : 6800, days);
}

export function settle(sql: SQL, ref: string, at: number, refund = false, payment = "payment-" + ref) {
  const state = refund ? "refunded" : "paid";
  return sql.prepare(`UPDATE pass_orders SET state=?,provider_order=?,payment_id=?,settled_at=?
    WHERE ref=? AND state<>'refunded' AND (state<>'paid' OR ?='refunded')`)
    .run(state, "order-" + ref, payment, at, ref, state).changes;
}

export function seat(sql: SQL, vault: string, slot: string, kind = "desktop", proof = vault + "-" + slot) {
  sql.prepare(`INSERT INTO device_slots(vault_id,slot,created_at,last_seen_at,kind,proof_tag,owner_verified)
    VALUES(?,?,0,0,?,?,?)`).run(vault, slot, kind, proof, Number(kind !== "mobile"));
}

export function issue(sql: SQL, vault: string, slot: string, role: string, until: number) {
  sql.prepare(`UPDATE device_slots SET session_hash=?,session_until=?,session_role=? WHERE vault_id=? AND slot=?`)
    .run(vault + "-" + slot + "-data", until, role, vault, slot);
}

export function attachCinema(sql: SQL, account: string, id = vaultId) {
  sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,?,'initial',0,0)").run(id, verifier);
  sql.prepare("UPDATE sync_accounts SET vault_id=?,kek_version=1,master_box=x'11' WHERE id=?").run(id, account);
}

export function activeCinema(sql: SQL, account: string, at: number, id = vaultId, hostProof?: string) {
  order(sql, account, id + "-paid");
  settle(sql, id + "-paid", at);
  attachCinema(sql, account, id);
  seat(sql, id, "host", "desktop", hostProof);
  sql.prepare("UPDATE vaults SET owner_slot='host',host_epoch=1 WHERE id=?").run(id);
  issue(sql, id, "host", "host", at + DAY);
  sql.prepare("UPDATE vaults SET ready_at=? WHERE id=?").run(at, id);
  seat(sql, id, "phone", "mobile");
  issue(sql, id, "phone", "viewer", at + DAY);
  sql.prepare("INSERT INTO quick_logins VALUES(?,?,1,?,?)").run(id, id + "-qr", at, at + 120000);
  sql.prepare("INSERT INTO cinema_links VALUES(?,?,'sealed',?)").run(id, id + "-legacy", at + 120000);
  sql.prepare("INSERT INTO records VALUES(?,'device','k',1,1,0,'x','client','sample',?)").run(id, at);
  sql.prepare("INSERT INTO blobs(vault_id,blob_id,size_bytes,created_at) VALUES(?,'sample',5,?)").run(id, at);
  sql.prepare("INSERT INTO rate_limits VALUES(?,1,2)").run(id);
  return id;
}

export const accountId = (sql: SQL) => sql.prepare("SELECT id FROM sync_accounts ORDER BY rowid LIMIT 1").pluck().get() as string;

export function expectGone(sql: SQL, vault: string) {
  for (const table of ["device_slots", "records", "blobs", "rate_limits", "quick_logins", "cinema_links", "vault_locks"]) {
    expect(sql.prepare("SELECT count(*) FROM " + table + " WHERE vault_id=?").pluck().get(vault)).toBe(0);
  }
  expect(sql.prepare("SELECT count(*) FROM vaults WHERE id=?").pluck().get(vault)).toBe(0);
  expect(sql.pragma("foreign_key_check")).toEqual([]);
  expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
}
