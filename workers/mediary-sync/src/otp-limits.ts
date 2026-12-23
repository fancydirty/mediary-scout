import { mac } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import { batch, guard, guardMiss } from "./d1-batch.js";
import type { D1Database, D1PreparedStatement } from "./d1-store.js";
import { DAY, HttpError, MINUTE } from "./store.js";

export interface SlidingWindowRule { bucket: string; window: number; limit: number }

const RECIPIENT_LIMITS = [
  { window: MINUTE, limit: 1 },
  { window: 60 * MINUTE, limit: 5 },
  { window: DAY, limit: 10 },
] as const;

export const OTP_RESEND_MS = RECIPIENT_LIMITS[0].window;

export function inboxTag(config: BillingConfig, email: string) {
  const [local, domain] = email.split("@");
  return mac(config.rateKey, "inbox", config.mode, local!.split("+")[0]! + "@" + domain);
}

export function network(request: Request) {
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

const WINDOW_CLOCK_SQL = "(SELECT max(?,coalesce((SELECT max(at_ms) FROM otp_window WHERE bucket=?),0)) AS t) clock";
const WINDOW_RANGE_SQL = "bucket=? AND at_ms>clock.t-? AND at_ms<=clock.t";

export function slidingWindowReservations(db: D1Database, now: number, rules: readonly SlidingWindowRule[]) {
  const event = crypto.randomUUID();
  const params = (r: SlidingWindowRule) => [r.bucket, r.window, r.limit];
  const reservations: D1PreparedStatement[] = [];
  for (const bucket of new Set(rules.map(rule => rule.bucket))) {
    const checks = rules.filter(rule => rule.bucket === bucket);
    const condition = checks.map(() => `(SELECT count(*) FROM otp_window WHERE ${WINDOW_RANGE_SQL})<?`).join(" AND ");
    reservations.push(db.prepare(`INSERT INTO otp_window SELECT ?,clock.t,? FROM ${WINDOW_CLOCK_SQL} WHERE ${condition}`)
      .bind(bucket, event, now, bucket, ...checks.flatMap(params)), guard(db));
  }
  return reservations;
}

export async function throwIfSlidingWindowLimited(db: D1Database, now: number, rules: readonly SlidingWindowRule[]): Promise<never> {
  // Cloudflare D1 enforces a low SQLITE_LIMIT_COMPOUND_SELECT (<5 terms),
  // so query each rule inside one atomic batch instead of UNION ALL.
  const results = await batch(db, rules.map(r =>
    db.prepare(`SELECT min(at_ms)+? AS until_ms FROM otp_window, ${WINDOW_CLOCK_SQL}
      WHERE ${WINDOW_RANGE_SQL} HAVING count(*)>=?`).bind(r.window, now, r.bucket, r.bucket, r.window, r.limit)));
  const retry = results.reduce((max, r) => {
    const until = (r.results[0] as { until_ms?: number | null } | undefined)?.until_ms;
    return typeof until === "number" && until > max ? until : max;
  }, 0);
  if (retry > 0) throw new HttpError(429, "rate_limited", Math.max(1, Math.ceil((retry - now) / 1000)));
  throw new HttpError(409, "conflict");
}

export async function reserveSlidingWindow(db: D1Database, now: number, rules: readonly SlidingWindowRule[],
  writes: D1PreparedStatement[] = []) {
  const reservations = slidingWindowReservations(db, now, rules);
  try {
    return await batch(db, [...reservations, ...writes]);
  } catch (error) {
    if (!guardMiss(error)) throw error;
    return throwIfSlidingWindowLimited(db, now, rules);
  }
}

export async function otpLimits(config: BillingConfig, request: Request, clientTag: string, now: number,
  mailTag?: string, inboxTag?: string) {
  const { db } = config;
  const install = await mac(config.rateKey, "client", clientTag);
  const net = await mac(config.rateKey, "network", network(request));
  const rules: SlidingWindowRule[] = mailTag ? [
    ...RECIPIENT_LIMITS.map(r => ({ bucket: "mail:" + mailTag, ...r })),
    ...(inboxTag ? RECIPIENT_LIMITS.map(r => ({ bucket: "inbox:" + inboxTag, ...r })) : []),
    { bucket: "client:" + install, window: 60 * MINUTE, limit: 10 },
    { bucket: "net:" + net, window: 10 * MINUTE, limit: 30 },
    { bucket: "global", window: DAY, limit: config.budget },
  ] : [
    { bucket: "verify:client:" + install, window: 10 * MINUTE, limit: 30 },
    { bucket: "verify:net:" + net, window: 10 * MINUTE, limit: 100 },
  ];

  // Only a failed, rolled-back batch needs a second read for Retry-After.
  // A non-rate guard miss is handed back to its caller as a stale operation.
  return (writes: D1PreparedStatement[] = []) => reserveSlidingWindow(db, now, rules, writes);
}
