import type { CinemaAccount, InstallationProof } from "../../../packages/workflow/src/sync/index.js";
import { mac, randomToken, seal } from "./auth.js";
import { billingConfig } from "./billing-env.js";
import { origin } from "./billing-fixture.js";
import { grant, joinConsent, startConsent, type CinemaFixture } from "./cinema-fixture.js";
import { sessionDigest } from "./control.js";
import { generateCode } from "./otp.js";
import { emailTag, reviewCodeMac, selectTenant } from "./review-tenant.js";
import { DAY, MINUTE } from "./store.js";
import { fixture } from "./test-fixture.js";

export async function reviewFixture(f: CinemaFixture) {
  const root = billingConfig(f.env);
  const from = f.clock.now, until = from + 25 * MINUTE;
  const codes = new Set<string>();
  async function tenant(platform: "ios" | "android") {
    const store = fixture();
    const mail = platform + "@example.org";
    const tag = await emailTag(root, mail);
    let code = generateCode();
    while (codes.has(code)) code = generateCode();
    codes.add(code);
    const codeMac = await reviewCodeMac(root, platform, tag, code);
    if (platform === "ios") Object.assign(f.env, {
      APPLE_REVIEW_ENABLED: "1", APPLE_REVIEW_EMAIL_TAG: tag, APPLE_REVIEW_CODE_MAC: codeMac,
      APPLE_REVIEW_FROM: String(from), APPLE_REVIEW_UNTIL: String(until), APPLE_REVIEW_DB: store.db, APPLE_REVIEW_BLOBS: store.bucket,
    });
    else Object.assign(f.env, {
      PLAY_REVIEW_ENABLED: "1", PLAY_REVIEW_EMAIL_TAG: tag, PLAY_REVIEW_CODE_MAC: codeMac,
      PLAY_REVIEW_DB: store.db, PLAY_REVIEW_BLOBS: store.bucket,
    });
    const cfg = await selectTenant(new Request(origin + "/v2/otp/send", { headers: { "X-Mediary-Platform": platform } }),
      f.env, billingConfig(f.env), from, { surface: "mobile", email: mail });
    if (!cfg.review || cfg.db !== store.db || cfg.bucket !== store.bucket) throw new Error("Missing isolated fixture");
    const scope = cfg.review.scope;
    // A dedicated host is provisioned before app review. No public login
    // creates a demo account or supplies checkout credentials.
    const id = crypto.randomUUID(), sessionToken = "ms2_" + randomToken();
    const box = await seal(cfg.boxKey, mail, "email", cfg.mode, id, tag);
    store.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at,expires_at) VALUES(?,?,?,?,?)")
      .run(id, tag, box, from, from + 365 * DAY);
    const host = await f.app("nas", { platform, scope });
    store.sql.prepare("INSERT INTO login_sessions(digest,account_id,client_tag,surface,verified_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?,NULL)")
      .run(await sessionDigest(cfg, sessionToken), id, await mac(cfg.sessionKey, "installation", host.installation.clientProof),
        "nas", from, from + 20 * MINUTE);
    const account: CinemaAccount = { sessionToken, surface: "nas", accountState: "needs_host", passEnd: from + 365 * DAY,
      serverTime: from, rights: { mayBill: false, mayRequestOwnDeletion: true } };
    const session = grant(await host.client.start(account, startConsent));
    await host.client.ready(session);
    const login = async (installation?: InstallationProof) => {
      const app = await f.app("mobile", { platform, installation: installation ?? await f.sync.createInstallationProof() });
      const sent = await app.client.sendOtp("login", mail);
      const account = await app.client.verifyOtp("login", sent, code);
      const grant = await app.client.join(account, joinConsent);
      return { ...app, account, grant };
    };
    return { store, mail, code, tag, platform, scope, login, host, session };
  }
  const apple = await tenant("ios"), play = await tenant("android");
  const close = () => { apple.store.close(); play.store.close(); };
  return { apple, play, from, until, close };
}
export type ReviewFixture = Awaited<ReturnType<typeof reviewFixture>>;
