import { mac, sameHash } from "./auth.js";
import { unavailable, type BillingBindings, type BillingConfig } from "./billing-env.js";
import { forbidden } from "./control.js";
import { batch } from "./d1-batch.js";
import { normalizeEmail } from "./email.js";
import { maintainManaged } from "./retention.js";
import { unauthorized } from "./store.js";

const digest = (s: string | undefined): s is string => !!s && /^[0-9a-f]{64}$/.test(s);
const timestamp = (value?: string) => value && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))
  ? Number(value) : NaN;

export function emailTag(config: BillingConfig, email: string) {
  return mac(config.indexKey, "email-index", config.mode, email);
}

export function reviewCodeMac(config: BillingConfig, platform: "ios" | "android", tag: string, code: string) {
  return mac(config.otpKey, "review-code", config.mode, platform, tag, code);
}

function bindings(env: BillingBindings, root: BillingConfig) {
  return root.reserved.map(({ platform, tag, codeMac }) => {
    const apple = platform === "ios";
    const db = apple ? env.APPLE_REVIEW_DB : env.PLAY_REVIEW_DB;
    const bucket = apple ? env.APPLE_REVIEW_BLOBS : env.PLAY_REVIEW_BLOBS;
    const enabled = apple ? env.APPLE_REVIEW_ENABLED : env.PLAY_REVIEW_ENABLED;
    const from = apple ? timestamp(env.APPLE_REVIEW_FROM) : 0;
    const until = apple ? timestamp(env.APPLE_REVIEW_UNTIL) : Number.MAX_SAFE_INTEGER;
    const configured = !!(db || bucket || tag || codeMac || (enabled && enabled !== "0") ||
      (apple && (env.APPLE_REVIEW_FROM || env.APPLE_REVIEW_UNTIL)));
    return { platform, tag, codeMac, db, bucket, enabled, from, until, configured };
  });
}

type Binding = ReturnType<typeof bindings>[number];
function isolatedStorage(env: BillingBindings, tenant: Binding) {
  const { db, bucket, tag, from, until } = tenant;
  if (!db?.prepare || !db.batch || db === env.DB || !bucket?.list || !bucket.delete || !bucket.head || !bucket.get || !bucket.put ||
      bucket === env.BLOBS || env.APPLE_REVIEW_DB === env.PLAY_REVIEW_DB || env.APPLE_REVIEW_BLOBS === env.PLAY_REVIEW_BLOBS ||
      !digest(tag) || env.APPLE_REVIEW_EMAIL_TAG === env.PLAY_REVIEW_EMAIL_TAG || !(from < until)) throw unavailable();
  return { ...tenant, tag, db, bucket };
}

function isolated(env: BillingBindings, tenant: Binding) {
  const storage = isolatedStorage(env, tenant);
  if (!digest(tenant.codeMac) || env.APPLE_REVIEW_CODE_MAC === env.PLAY_REVIEW_CODE_MAC) throw unavailable();
  return { ...storage, codeMac: tenant.codeMac };
}

async function revoke(tenant: ReturnType<typeof isolatedStorage>, now: number) {
  const { db, tag } = tenant;
  const vault = "(SELECT vault_id FROM sync_accounts WHERE email_tag=?)";
  await batch(db, [
    db.prepare(`UPDATE login_sessions SET revoked_at=? WHERE revoked_at IS NULL
      AND account_id=(SELECT id FROM sync_accounts WHERE email_tag=?)`).bind(now, tag),
    db.prepare(`UPDATE device_slots SET session_hash=NULL,session_until=NULL,session_role=NULL
      WHERE session_hash IS NOT NULL AND vault_id=` + vault).bind(tag),
    // Evict all non-host reviewer seats so restarting a review window admits new reviewers.
    db.prepare(`UPDATE device_slots SET evicted_at=?
      WHERE evicted_at IS NULL AND vault_id=${vault}
        AND slot IS NOT (SELECT owner_slot FROM vaults WHERE id=device_slots.vault_id)`).bind(now, tag),
    db.prepare("DELETE FROM quick_logins WHERE vault_id=" + vault).bind(tag),
    db.prepare("UPDATE otp_challenges SET spent_at=? WHERE spent_at IS NULL AND email_tag=?").bind(now, tag),
  ]);
}

/** Login is selected by the complete normalized email HMAC. Subsequent
 * requests carry an opaque routing hint. It grants no authority: each tenant
 * uses separate storage, credential domains and the same authorization gates. */
export async function selectTenant(request: Request, env: BillingBindings, root: BillingConfig, now: number,
  login?: Record<string, unknown>): Promise<BillingConfig> {
  const scope = request.headers.get("X-Mediary-Scope");
  if (!scope && !login) return root;
  if (scope && login) throw forbidden();
  const tenants = bindings(env, root);
  if (tenants.some(t => t.configured && !digest(t.tag))) throw unavailable();
  const tag = login ? await emailTag(root, normalizeEmail(login.email)) : null;
  for (const t of tenants) {
    if (!t.tag || (tag && !sameHash(t.tag, tag))) continue;
    const hint = await mac(root.sessionKey, "tenant", root.mode, t.platform, t.tag, t.from, t.until);
    if (scope && !sameHash(scope, hint)) continue;
    if (t.enabled !== "1") throw forbidden();
    const tenant = isolated(env, t);
    if (request.headers.get("X-Mediary-Platform") !== t.platform || (login && login.surface !== "mobile")) throw forbidden();
    if (now < t.from || now >= t.until) {
      if (now >= t.until) await revoke(tenant, now);
      throw forbidden();
    }
    const domain = (key: string, purpose: string) => mac(key, purpose, root.mode, t.platform, tenant.tag);
    const [sessionKey, boxKey, rateKey] = await Promise.all([
      domain(root.sessionKey, "review-installation"),
      domain(root.boxKey, "review-email"),
      domain(root.rateKey, "review-limit"),
    ]);
    return {
      ...root, db: tenant.db, bucket: tenant.bucket, email: undefined, resend: undefined, recipients: null,
      sessionKey, boxKey, rateKey,
      review: { platform: t.platform, tag: tenant.tag, codeMac: tenant.codeMac, scope: hint, until: t.until },
    };
  }
  if (scope) throw unauthorized();
  return root;
}

export async function maintainReviews(env: BillingBindings, config: BillingConfig, now: number, clock: () => number) {
  const errors: unknown[] = [];
  for (const t of bindings(env, config)) {
    if (!t.configured || (t.enabled !== "1" && !t.db && !t.bucket)) continue;
    try {
      const tenant = t.enabled === "1" ? isolated(env, t) : isolatedStorage(env, t);
      if (t.enabled !== "1" || now >= tenant.until) await revoke(tenant, now);
      await maintainManaged(tenant.db, tenant.bucket, now, clock);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Review tenant maintenance failed");
}
