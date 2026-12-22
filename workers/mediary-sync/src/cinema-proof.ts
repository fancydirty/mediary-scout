import { cinemaProofFields } from "../../../packages/workflow/src/sync/installation.js";
import { sha256Hex } from "../../../packages/workflow/src/sync/key.js";
import { installation, mac, OPAQUE_ID, requireSignature, sameHash, type Installation } from "./auth.js";
import type { CinemaConfig } from "./cinema-keys.js";
import { badRequest, forbidden } from "./control.js";
import { boundedBody, isObject } from "./handler.js";
import { HttpError, MINUTE, unauthorized } from "./store.js";

export interface CinemaRequest {
  request: Request;
  config: CinemaConfig;
  clock: () => number;
  client: Installation;
  challenge: string;
}
const lifetime = 2 * MINUTE;
const challengeMac = (config: CinemaConfig, client: Installation, issued: number, nonce: string, salt: string) =>
  mac(config.sessionKey, "cinema-challenge", config.mode, client.tag, issued, nonce, salt);

export async function authenticateCinema(request: Request, config: CinemaConfig, clock: () => number): Promise<CinemaRequest | Response> {
  const url = new URL(request.url);
  if (request.headers.has("Origin") || request.headers.has("Cookie")) throw forbidden();
  const client = await installation(request.headers.get("X-Mediary-Client-Proof"), config.sessionKey);
  if (url.pathname === "/v2/devices/challenge" && request.method === "POST") {
    const nonce = request.headers.get("X-Mediary-Nonce");
    if (!nonce || !OPAQUE_ID.test(nonce) || url.search) throw badRequest();
    const now = clock();
    const salt = crypto.randomUUID();
    return Response.json({ challenge: [now, nonce, salt, await challengeMac(config, client, now, nonce, salt)].join("."),
      expiresAt: now + lifetime });
  }
  const challenge = request.headers.get("X-Mediary-Challenge") ?? "";
  const fields = /^(\d{1,16})\.([\w-]{43})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(challenge);
  const issued = Number(fields?.[1]);
  const now = clock();
  if (!fields || !Number.isSafeInteger(issued) || issued > now || issued + lifetime <= now ||
      !sameHash(fields[4]!, await challengeMac(config, client, issued, fields[2]!, fields[3]!))) throw unauthorized();
  await requireSignature(request, client, ...await cinemaProofFields(request.method, url.pathname + url.search, request.headers));
  return { request, config, clock, client, challenge };
}

// The unique tuple is independent of the request's arrival time. The existing
// proof: garbage collection window exceeds the lifetime of any signed request.
export async function consumeProof(c: CinemaRequest) {
  const issued = Number(c.challenge.split(".", 1)[0]);
  const marker = "proof:" + await mac(c.config.rateKey, "cinema-used", c.challenge);
  const at = c.clock();
  if (issued > at || issued + lifetime <= at || (c.config.review && at >= c.config.review.until)) throw unauthorized();
  const row = await c.config.db.prepare(`INSERT INTO otp_window VALUES(?,?,'used')
    ON CONFLICT DO NOTHING RETURNING at_ms`).bind(marker, issued).first();
  if (!row) throw unauthorized();
}

export async function signedBody(c: CinemaRequest, max: number) {
  const bytes = c.request.body ? new Uint8Array(await boundedBody(c.request, max).arrayBuffer()) : new Uint8Array();
  if (!sameHash(await sha256Hex(bytes), c.request.headers.get("X-Mediary-Digest") ?? "")) throw unauthorized();
  return bytes;
}

export async function cinemaJson(c: CinemaRequest, max = 4096) {
  const bytes = await signedBody(c, max);
  if (!bytes.length) return {} as Record<string, unknown>;
  if (c.request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "json_required");
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (isObject(value)) return value;
  } catch { /* reject below */ }
  throw badRequest();
}
