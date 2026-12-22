import type { D1Database } from "./d1-store.js";
import { normalizeEmail, type EmailBinding } from "./email.js";
import { HttpError, type BlobBucket } from "./store.js";

export interface BillingBindings {
  DB: D1Database;
  BLOBS: BlobBucket;
  EMAIL?: EmailBinding;
  MEDIARY_SYNC_ENV?: "test" | "prod";
  MEDIARY_SYNC_REQUIRE_DEVICE?: string;
  SYNC_ORIGIN?: string;
  EMAIL_FROM?: string;
  OTP_DAILY_BUDGET?: string | number;
  TEST_EMAIL_ALLOWLIST?: string;
  EMAIL_INDEX_KEY?: string;
  EMAIL_BOX_KEY?: string;
  OTP_HMAC_KEY?: string;
  RATE_LIMIT_KEY?: string;
  SESSION_KEY?: string;
  RESEND_API_KEY?: string;
}

const unavailable = () => new HttpError(503, "unavailable", 60);

function allowlist(value?: string) {
  if (!value?.trim()) throw unavailable();
  try {
    const values: unknown = value.trim().startsWith("[") ? JSON.parse(value) : value.trim().split(/[,\n]/);
    if (!Array.isArray(values) || !values.length) throw unavailable();
    return new Set(values.map(address => normalizeEmail(address)));
  } catch { throw unavailable(); }
}

export function billingConfig(env: BillingBindings) {
  const { DB, BLOBS, EMAIL, MEDIARY_SYNC_ENV: mode, SYNC_ORIGIN: origin, OTP_DAILY_BUDGET: budget,
    EMAIL_FROM: from, EMAIL_INDEX_KEY: indexKey, EMAIL_BOX_KEY: boxKey, OTP_HMAC_KEY: otpKey,
    RATE_LIMIT_KEY: rateKey, SESSION_KEY: sessionKey, RESEND_API_KEY: resend } = env;
  if (mode === undefined) throw new HttpError(404, "not_found");
  const expected = mode === "test" ? "https://sync-test.mediaryscout.app" : "https://sync.mediaryscout.app";
  const strong = (key?: string): key is string => typeof key === "string" && key.length >= 32 && !/\s/.test(key);
  if ((mode !== "test" && mode !== "prod") || origin !== expected || env.MEDIARY_SYNC_REQUIRE_DEVICE !== "1" ||
      !DB?.prepare || !DB.batch || !BLOBS?.list || !BLOBS.delete || (EMAIL !== undefined && !EMAIL?.send) ||
      from !== "noreply@mail.mediaryscout.app" || !/^[1-9]\d*$/.test(String(budget)) || !Number.isSafeInteger(Number(budget)) ||
      !strong(indexKey) || !strong(boxKey) || !strong(otpKey) || !strong(rateKey) || !strong(sessionKey) ||
      new Set([indexKey, boxKey, otpKey, rateKey, sessionKey]).size !== 5 ||
      (resend !== undefined && !resend.trim())) throw unavailable();
  return { db: DB, bucket: BLOBS, email: EMAIL, from, resend, mode, origin, budget: Number(budget),
    indexKey, boxKey, otpKey, rateKey, sessionKey, recipients: mode === "test" ? allowlist(env.TEST_EMAIL_ALLOWLIST) : null };
}
export type BillingConfig = ReturnType<typeof billingConfig>;
