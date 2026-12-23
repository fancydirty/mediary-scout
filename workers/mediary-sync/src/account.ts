import { deleteAccount, deletionStatus, type Background } from "./account-deletion.js";
import { installation, mac, OPAQUE_ID, sameHash } from "./auth.js";
import { billingConfig, unavailable, waffoConfig, type BillingBindings } from "./billing-env.js";
import { issueHandoff, redeemHandoff } from "./checkout-handoff.js";
import { cinemaPath, handleCinema } from "./cinema.js";
import { badRequest, describeControl, forbidden, logout, mayBill, requireControl } from "./control.js";
import { isObject, readJson } from "./handler.js";
import { createOrder, getOrders } from "./orders.js";
import { sendOtp, verifyOtp } from "./otp.js";
import { webhook } from "./pass-reconcile.js";
import { selectTenant } from "./review-tenant.js";
import { HttpError } from "./store.js";

// V2 is kept out of the v1 mobile-testing bundle and never inherits its CORS.
// Wire contract (executable examples in billing-fixture.ts)
//   clientProof = raw P-256 public key, unpadded base64url. Send in OTP
//   JSON or X-Mediary-Client-Proof for other authenticated operations.
//   X-Mediary-Signature = base64url ECDSA-SHA256 (raw r||s) on UTF-8
//   JSON.stringify(["mediary-sync-v2", origin, ...fields]). The operation
//   fields are checked by requireSignature or actionProof at each call site.
//   Portal POST/DELETE use exact Origin and X-Mediary-CSRF ("login" before
//   authentication, then csrfToken). Native clients use Bearer sessionToken.
export async function handleAccount(request: Request, env: BillingBindings, ctx?: Background, clock = Date.now) {
  async function route(): Promise<Response> {
    const url = new URL(request.url);
    const key = request.method + " " + url.pathname;
    const hook = key === "POST /v2/billing/waffo/webhook";
    const order = /^\/v2\/orders(?:\/([\w-]{1,128})(\/check)?)?$/.exec(url.pathname);
    if (cinemaPath.test(url.pathname) && env.MEDIARY_SYNC_ENV === undefined) throw unavailable();
    const root = billingConfig(env);
    if (url.origin !== root.origin) throw forbidden();
    if (hook) return webhook(request, root.db, waffoConfig(env), clock);
    const config = await selectTenant(request, env, root, clock());
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== config.origin) throw forbidden();
    if (cinemaPath.test(url.pathname)) return handleCinema(request, env, config, clock, ctx);
    const before = url.searchParams.get("before");
    if (url.hash || (url.search && (key !== "GET /v2/orders" || url.searchParams.size !== 1 ||
        !before || !OPAQUE_ID.test(before)))) throw badRequest();
    if (key === "POST /v2/checkout/handoff" || key === "POST /v2/checkout/handoff/redeem") {
      if (config.review) throw forbidden();
      const client = await installation(request.headers.get("X-Mediary-Client-Proof"), config.sessionKey);
      const redeem = key.endsWith("/redeem");
      if ((redeem || request.body) && request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new HttpError(415, "json_required");
      }
      const body = request.body ? await readJson(request, 512, !redeem) : {};
      if (!isObject(body)) throw badRequest();
      if (redeem) {
        if (Object.keys(body).some(field => field !== "ticket")) throw badRequest();
        return redeemHandoff(request, config, client, body.ticket, clock);
      }
      if (Object.keys(body).length) throw badRequest();
      return issueHandoff(request, config, client, clock);
    }
    if (order) {
      if (config.review) throw forbidden();
      const waffo = waffoConfig(env);
      const ref = order[1];
      const check = Boolean(order[2]);
      const create = key === "POST /v2/orders";
      if (!create && request.method !== (check ? "POST" : "GET")) throw new HttpError(404, "not_found");
      const client = await installation(request.headers.get("X-Mediary-Client-Proof"), config.sessionKey);
      const session = await requireControl(request, config, client, clock());
      if (!mayBill(session)) throw forbidden();
      const boundCsrf = request.headers.get("X-Mediary-CSRF");
      if (!create && !check && session.surface === "portal" && boundCsrf !== null &&
          !sameHash(await mac(config.sessionKey, "csrf", session.digest), boundCsrf)) {
        throw new HttpError(401, "unauthorized");
      }
      if (create) {
        if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          throw new HttpError(415, "json_required");
        }
        const body = await readJson(request, 4096);
        if (!isObject(body)) throw badRequest();
        return createOrder(request, body, config, waffo, session, client, clock);
      }
      if (check && request.body) {
        const body = await readJson(request, 256, true);
        if (!isObject(body) || Object.keys(body).length) throw badRequest();
      }
      return getOrders(config, waffo, session, clock, ref, check, before ?? undefined);
    }
    if (key === "GET /v2/account/deletion") return deletionStatus(request, config, clock());
    if (!["POST /v2/otp/send", "POST /v2/otp/verify", "GET /v2/me", "POST /v2/logout", "DELETE /v2/account"].includes(key)) {
      throw new HttpError(404, "not_found");
    }
    const isLogout = key === "POST /v2/logout";
    const hasBody = request.method !== "GET" && (!isLogout || request.body !== null);
    if (hasBody && !isLogout && request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new HttpError(415, "json_required");
    }
    const body = hasBody ? await readJson(request, 4096, isLogout) : {};
    if (!isObject(body)) throw badRequest();
    const tenant = key === "POST /v2/otp/send" && body.purpose === "login"
      ? await selectTenant(request, env, root, clock(), body) : config;
    const client = await installation(key.startsWith("POST /v2/otp/") ? body.clientProof :
      request.headers.get("X-Mediary-Client-Proof"), tenant.sessionKey);
    if (key === "POST /v2/otp/send") return sendOtp(request, body, tenant, client, clock, ctx);
    if (key === "POST /v2/otp/verify") return verifyOtp(request, body, config, client, clock);
    const session = await requireControl(request, config, client, clock());
    if (key === "DELETE /v2/account") return deleteAccount(request, body, config, session, client, clock, ctx);
    if (Object.keys(body).length) throw badRequest();
    if (key === "POST /v2/logout") return logout(request, config, client, session, clock());
    return Response.json(await describeControl(config, session, clock()));
  }

  let response;
  try { response = await route(); }
  catch (error) {
    const safe = error instanceof HttpError ? error : new HttpError(503, "unavailable", 5);
    response = Response.json({ error: safe.code }, { status: safe.status, headers: { "X-Mediary-Sync-Error": safe.code } });
    if (safe.retryAfter !== undefined) response.headers.set("Retry-After", String(safe.retryAfter));
  }
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  if (request.method === "HEAD" && response.body) {
    await response.body.cancel();
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}
