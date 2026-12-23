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
  WAFFO_ENVIRONMENT?: "test" | "prod";
  WAFFO_MERCHANT_ID?: string;
  WAFFO_STORE_ID?: string;
  WAFFO_PRODUCT_MONTH?: string;
  WAFFO_PRODUCT_YEAR?: string;
  WAFFO_PRIVATE_KEY?: string;
  SYNC_KEK_VERSION?: string;
  SYNC_KEK?: string;
  SYNC_KEK_PREVIOUS?: string;
  LEASE_KID?: string;
  LEASE_AUDIENCE?: string;
  LEASE_ED25519_PRIVATE_KEY?: string;
  APPLE_REVIEW_ENABLED?: string;
  APPLE_REVIEW_FROM?: string;
  APPLE_REVIEW_UNTIL?: string;
  APPLE_REVIEW_EMAIL_TAG?: string;
  APPLE_REVIEW_CODE_MAC?: string;
  APPLE_REVIEW_DB?: D1Database;
  APPLE_REVIEW_BLOBS?: BlobBucket;
  PLAY_REVIEW_ENABLED?: string;
  PLAY_REVIEW_EMAIL_TAG?: string;
  PLAY_REVIEW_CODE_MAC?: string;
  PLAY_REVIEW_DB?: D1Database;
  PLAY_REVIEW_BLOBS?: BlobBucket;
}

export const PORTAL_PATHS = {
  checkout: "/checkout",
  orders: "/orders",
  deleteAccount: "/delete-account",
} as const;

export const unavailable = () => new HttpError(503, "unavailable", 60);
export const strong = (key?: string): key is string => typeof key === "string" && key.length >= 32 && !/\s/.test(key);

function expectedOriginFor(mode: "test" | "prod") {
  return mode === "test" ? "https://sync-test.mediaryscout.app" : "https://sync.mediaryscout.app";
}

/** Storage maintenance (retention/erasure) only needs valid mode, origin binding,
 * device header enforcement, D1 and R2 — never let a missing OTP key or bad email
 * budget paralyze scheduled data erasure. */
export function hasStorageMaintenanceConfig(env: BillingBindings): boolean {
  const mode = env.MEDIARY_SYNC_ENV;
  return (mode === "test" || mode === "prod") &&
    env.SYNC_ORIGIN === expectedOriginFor(mode) &&
    env.MEDIARY_SYNC_REQUIRE_DEVICE === "1" &&
    typeof env.DB?.prepare === "function" &&
    typeof env.DB?.batch === "function" &&
    typeof env.BLOBS?.list === "function" &&
    typeof env.BLOBS?.delete === "function";
}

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
  if ((mode !== "test" && mode !== "prod") || origin !== expectedOriginFor(mode) || env.MEDIARY_SYNC_REQUIRE_DEVICE !== "1" ||
      !DB?.prepare || !DB.batch || !BLOBS?.list || !BLOBS.delete || (EMAIL !== undefined && !EMAIL?.send) ||
      from !== "noreply@mail.mediaryscout.app" || !/^[1-9]\d*$/.test(String(budget)) || !Number.isSafeInteger(Number(budget)) ||
      !strong(indexKey) || !strong(boxKey) || !strong(otpKey) || !strong(rateKey) || !strong(sessionKey) ||
      new Set([indexKey, boxKey, otpKey, rateKey, sessionKey]).size !== 5 ||
      (resend !== undefined && !resend.trim())) throw unavailable();
  const reserved = [
    { platform: "ios", tag: env.APPLE_REVIEW_EMAIL_TAG, codeMac: env.APPLE_REVIEW_CODE_MAC },
    { platform: "android", tag: env.PLAY_REVIEW_EMAIL_TAG, codeMac: env.PLAY_REVIEW_CODE_MAC },
  ] as const;
  return { db: DB, bucket: BLOBS, email: EMAIL, from, resend, mode, origin, budget: Number(budget), reserved,
    indexKey, boxKey, otpKey, rateKey, sessionKey, recipients: mode === "test" ? allowlist(env.TEST_EMAIL_ALLOWLIST) : null };
}
export type BillingConfig = ReturnType<typeof billingConfig> & {
  review?: { platform: "ios" | "android"; tag: string; scope: string; codeMac: string; until: number };
};

// A partially configured cashier must never disable login or account deletion.
export function waffoConfig(env: BillingBindings) {
  const { WAFFO_ENVIRONMENT: environment, WAFFO_MERCHANT_ID: merchantId, WAFFO_STORE_ID: storeId,
    WAFFO_PRODUCT_MONTH: month, WAFFO_PRODUCT_YEAR: year, WAFFO_PRIVATE_KEY: privateKey } = env;
  if ((environment !== "test" && environment !== "prod") || environment !== env.MEDIARY_SYNC_ENV ||
      !merchantId?.trim() || !storeId?.trim() || !month?.trim() || !year?.trim() || !privateKey?.trim() ||
      month === year || [merchantId, storeId, month, year].some(value => /\s/.test(value))) throw unavailable();
  return { environment, merchantId, storeId, month, year, privateKey };
}
export type WaffoConfig = ReturnType<typeof waffoConfig>;
