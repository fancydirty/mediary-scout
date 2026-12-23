import { mac } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import { batch, guard, guardMiss } from "./d1-batch.js";
import type { D1PreparedStatement } from "./d1-store.js";
import { DAY, HttpError, MINUTE } from "./store.js";

export function inboxTag(config: BillingConfig, email: string) {
  const [local, domain] = email.split("@");
  return mac(config.rateKey, "inbox", config.mode, local!.split("+")[0]! + "@" + domain);
}

function network(request: Request) {
  // Trust only the edge header. Aggregate IPv4 /24 and IPv6 /64. Canonicalize
  // compressed forms before taking the prefix. Missing IPs share a bucket.
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip.split(".").slice(0, 3).map(Number).join(".");
  if (/^[\da-f:.]+$/i.test(ip) && ip.includes(":")) {
    try {
      const normalized = new URL("http://[" + ip + "]").hostname.slice(1, -1);
      const [start, end] = normalized.split("::");
      const left = start ? start.split(":") : [];
      const right = end ? end.split(":") : [];
      return [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right].slice(0, 4).join(":");
    } catch { /* share the unknown-network quota */ }
  }
  return "unknown";
}

interface Rule { bucket: string; window: number; limit: number }

export async function otpLimits(config: BillingConfig, request: Request, clientTag: string, now: number,
  mailTag?: string, inboxTag?: string) {
  const { db } = config;
  const install = await mac(config.rateKey, "client", clientTag);
  const net = await mac(config.rateKey, "network", network(request));
  const rules: Rule[] = mailTag ? [
    { bucket: "mail:" + mailTag, window: MINUTE, limit: 1 },
    { bucket: "mail:" + mailTag, window: 60 * MINUTE, limit: 5 },
    { bucket: "mail:" + mailTag, window: DAY, limit: 10 },
    ...(inboxTag ? [
      { bucket: "inbox:" + inboxTag, window: MINUTE, limit: 1 },
      { bucket: "inbox:" + inboxTag, window: 60 * MINUTE, limit: 5 },
      { bucket: "inbox:" + inboxTag, window: DAY, limit: 10 },
    ] : []),
    { bucket: "client:" + install, window: 60 * MINUTE, limit: 10 },
    { bucket: "net:" + net, window: 10 * MINUTE, limit: 30 },
    { bucket: "global", window: DAY, limit: config.budget },
  ] : [
    { bucket: "verify:client:" + install, window: 10 * MINUTE, limit: 30 },
    { bucket: "verify:net:" + net, window: 10 * MINUTE, limit: 100 },
  ];
  const event = crypto.randomUUID();
  // Isolates may reach D1 out of timestamp order. Advance each bucket's
  // clock monotonically inside the write, so an earlier in-flight request
  // cannot miss a send already committed a millisecond ahead of its clock.
  const clock = "(SELECT max(?,coalesce((SELECT max(at_ms) FROM otp_window WHERE bucket=?),0)) AS t) clock";
  const range = "bucket=? AND at_ms>clock.t-? AND at_ms<=clock.t";
  const params = (r: Rule) => [r.bucket, r.window, r.limit];
  const reservations: D1PreparedStatement[] = [];
  for (const bucket of new Set(rules.map(rule => rule.bucket))) {
    const checks = rules.filter(rule => rule.bucket === bucket);
    const condition = checks.map(() => `(SELECT count(*) FROM otp_window WHERE ${range})<?`).join(" AND ");
    reservations.push(db.prepare(`INSERT INTO otp_window SELECT ?,clock.t,? FROM ${clock} WHERE ${condition}`)
      .bind(bucket, event, now, bucket, ...checks.flatMap(params)), guard(db));
  }

  // Only a failed, rolled-back batch needs a second read for Retry-After.
  // A non-rate guard miss is handed back to its caller as a stale operation.
  return async (writes: D1PreparedStatement[] = []) => {
    try {
      return await batch(db, [...reservations, ...writes]);
    } catch (error) {
      if (!guardMiss(error)) throw error;
      // Cloudflare D1 enforces a low SQLITE_LIMIT_COMPOUND_SELECT (~5 terms),
      // so query each rule inside one atomic batch instead of UNION ALL.
      const results = await batch(db, rules.map(r =>
        db.prepare(`SELECT min(at_ms)+? AS until_ms FROM otp_window, ${clock}
          WHERE ${range} HAVING count(*)>=?`).bind(r.window, now, r.bucket, ...params(r))));
      const retry = results.reduce((max, r) => {
        const until = (r.results[0] as { until_ms?: number | null } | undefined)?.until_ms;
        return typeof until === "number" && until > max ? until : max;
      }, 0);
      if (retry > 0) throw new HttpError(429, "rate_limited", Math.max(1, Math.ceil((retry - now) / 1000)));
      throw new HttpError(409, "conflict");
    }
  };
}
