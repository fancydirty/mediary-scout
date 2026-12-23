import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyTooLargeError, readBoundedBodyBytes } from "../bounded-body";
import { isDemoMode } from "../demo-mode";
import { resolveIsDesktop } from "../playback-mode";
import { localControlOrigin, sourceAgentOrigin } from "../remote-identity";
import { resolveRequestOriginOrNull } from "../request-origin";
import { isSourceSetupHost } from "../source-setup-host";
import { isSameOriginMutation } from "../subtitle-api-auth";
import { canManageCinema } from "../sync/access";
import { getCurrentAccountId, getWorkflowRepository } from "../workflow-runtime";

const WAIT_MS = 10 * 60_000;
const ACCESS_MS = 30 * 60_000;
const digest = (s: string) => createHash("sha256").update(s).digest();
const nonce = () => randomBytes(32).toString("base64url");
const ticket = z.string().regex(/^[\w-]{43}$/);
const browserInput = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("begin") }),
  z.strictObject({ operation: z.enum(["cancel", "status"]), ticket }),
  z.strictObject({ operation: z.literal("approve"), ticket, code: z.string().regex(/^\d{6}$/) }),
]);
const agentInput = z.strictObject({ operation: z.enum(["claim", "status", "finish"]), ticket });

type Stage = { status: "waiting" } | { status: "finished" }
  | { status: "pending"; proof: Buffer; code: string }
  | { status: "approved"; proof: Buffer };
interface Grant {
  origin: string;
  agentOrigin: string;
  owner: string;
  browser: Buffer;
  ticket: Buffer;
  expires: number;
  stage: Stage;
}

// One local owner, one active grant. Next can load different bundles for
// settings, discovery and management routes. Nothing survives a restart.
const SESSION = Symbol.for("mediary.source-setup.v1");
const state = globalThis as typeof globalThis & { [SESSION]?: Grant };
function live() {
  if ((state[SESSION]?.expires ?? 0) <= Date.now()) delete state[SESSION];
  return state[SESSION];
}

// Forwarding headers can disqualify an otherwise-local request, never grant one.
function localPeer(value: string) {
  const address = value.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  return address !== "localhost" && isSourceSetupHost(address.includes(":") ? "[" + address + "]" : address);
}

function originFor(req: NextRequest, browser: boolean) {
  if (isDemoMode() || resolveIsDesktop()) return null;
  if (browser) {
    const origin = resolveRequestOriginOrNull(req.headers);
    return sourceAgentOrigin(req.headers) && isSameOriginMutation(req) && req.headers.get("origin") === origin ? origin : null;
  }
  const origin = localControlOrigin(req.headers);
  if (!origin || origin !== resolveRequestOriginOrNull(req.headers) || !isSourceSetupHost(new URL(origin).hostname)) return null;
  for (const header of ["x-forwarded-for", "x-real-ip"]) {
    const peers = req.headers.get(header);
    if (peers !== null && !peers.split(",").every(localPeer)) return null;
  }
  return req.headers.has("origin") || req.headers.has("sec-fetch-site") ? null : origin;
}

async function currentOwner(browser: boolean) {
  const before = live();
  const repo = getWorkflowRepository();
  const owner = (await repo.listAccounts()).find(account => account.isOwner);
  if (browser && owner && await getCurrentAccountId() !== owner.id) return null;
  const stamp = owner && await canManageCinema(owner.id, repo)
    ? digest(JSON.stringify([owner.id, owner.createdAt, owner.passwordHash])).toString("hex") : null;
  // Invalidate on ownership, host-role or password loss, even if later restored.
  if (before && before === live() && before.owner !== stamp) delete state[SESSION];
  return stamp;
}

function proofFor(req: NextRequest) {
  const bearer = req.headers.get("authorization");
  if (bearer?.slice(0, 7).toLowerCase() !== "bearer ") return;
  const proof = bearer.slice(7);
  return /^ms_setup_[\w-]{43}$/.test(proof) ? proof : undefined;
}

export function isSourceSetupBearer(req: NextRequest) {
  return !!proofFor(req);
}

export async function hasSourceGrant(req: NextRequest): Promise<boolean> {
  const grant = live();
  const proof = proofFor(req);
  if (!proof || grant?.stage.status !== "approved" || grant.agentOrigin !== originFor(req, false) ||
    !timingSafeEqual(grant.stage.proof, digest(proof))) return false;
  const owner = await currentOwner(false);
  // Recheck identity and expiry after the last await. Approval is never
  // renewed by polling or by a successful operation.
  return grant === live() && owner === grant.owner && grant.stage.status === "approved";
}

const reply = (payload: object, status = 200) =>
  NextResponse.json(payload, { status, headers: { "Cache-Control": "private, no-store" } });
const deny = () => reply({ error: "forbidden" }, 403);
const conflict = () => reply({ error: "conflict" }, 409);
const expired = () => reply({ status: "expired", error: "expired" }, 410);

function report(grant: Grant) {
  const { stage } = grant;
  if (stage.status === "finished") return reply({ status: "finished" });
  return reply({ status: stage.status, expiresAt: new Date(grant.expires).toISOString(),
    ...(stage.status === "pending" ? { code: stage.code } : {}) });
}

function browserStep(req: NextRequest, origin: string, owner: string, input: z.infer<typeof browserInput>) {
  const grant = live();
  const cookieName = "mt_source_setup_" + digest(origin).toString("hex").slice(0, 12);
  const cookie = req.cookies.get(cookieName)?.value;
  const bound = grant && cookie && grant.origin === origin && grant.owner === owner &&
    timingSafeEqual(grant.browser, digest(cookie));
  if (input.operation === "begin") {
    if (grant && grant.stage.status !== "finished" && !bound) return conflict();
    const ticket = nonce();
    const secret = nonce();
    const expires = Date.now() + WAIT_MS;
    state[SESSION] = { origin, agentOrigin: sourceAgentOrigin(req.headers)!, owner, expires, ticket: digest(ticket), browser: digest(secret), stage: { status: "waiting" } };
    const response = reply({ status: "waiting", ticket, expiresAt: new Date(expires).toISOString() });
    response.cookies.set(cookieName, secret, { path: "/api/settings/source-setup", httpOnly: true,
      secure: origin.startsWith("https:"), sameSite: "strict", maxAge: (WAIT_MS + ACCESS_MS) / 1000 });
    return response;
  }
  if (!grant || !timingSafeEqual(grant.ticket, digest(input.ticket))) return expired();
  if (!bound) return deny();
  if (input.operation === "status") return report(grant);
  if (grant.stage.status === "finished") return expired();
  if (input.operation === "approve") {
    if (grant.stage.status !== "pending" || grant.stage.code !== input.code) return conflict();
    grant.stage = { status: "approved", proof: grant.stage.proof };
    grant.expires = Date.now() + ACCESS_MS;
  } else grant.stage = { status: "finished" };
  return report(grant);
}

async function agentStep(req: NextRequest, origin: string, input: z.infer<typeof agentInput>) {
  const grant = live();
  if (!grant || !timingSafeEqual(grant.ticket, digest(input.ticket))) return expired();
  const token = proofFor(req);
  if (!token || token.endsWith(input.ticket) || grant.agentOrigin !== origin) return deny();
  const owner = await currentOwner(false);
  if (grant !== live() || grant.stage.status === "finished") return expired();
  if (grant.owner !== owner) return deny();
  const proof = digest(token);
  if (grant.stage.status === "waiting") {
    if (input.operation !== "claim") return deny();
    grant.stage = { status: "pending", proof, code: randomInt(1_000_000).toString().padStart(6, "0") };
  } else if (!timingSafeEqual(grant.stage.proof, proof)) {
    return input.operation === "claim" ? conflict() : deny();
  }
  if (input.operation === "finish") grant.stage = { status: "finished" };
  return report(grant);
}

async function sourceSetup(req: NextRequest, browser: boolean) {
  await connection();
  const origin = originFor(req, browser);
  if (!origin || (!browser && !proofFor(req))) return deny();
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return reply({ error: "invalid_content_type" }, 415);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBodyBytes(req, 1024)));
  } catch (error) {
    return reply({ error: "invalid_body" }, error instanceof BodyTooLargeError ? 413 : 400);
  }
  try {
    if (browser) {
      const input = browserInput.safeParse(raw);
      if (input.success) {
        const owner = await currentOwner(true);
        return owner ? browserStep(req, origin, owner, input.data) : deny();
      }
    } else {
      const input = agentInput.safeParse(raw);
      if (input.success) return await agentStep(req, origin, input.data);
    }
    return reply({ error: "invalid_body" }, 400);
  } catch {
    return reply({ error: "unavailable" }, 503);
  }
}

export const browserSourceSetup = (req: NextRequest) => sourceSetup(req, true);
export const agentSourceSetup = (req: NextRequest) => sourceSetup(req, false);
