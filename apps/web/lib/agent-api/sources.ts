import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { COMPAT_SEARCH_DRIVER, ConnectorChannelSchema, MAX_SOURCE_PACKAGE_BYTES, VerifiedMediaContextSchema } from "@media-track/workflow";
import { BodyTooLargeError, readBoundedBodyBytes } from "../bounded-body";
import {
  addOrUpdateConnector, installedCapabilities, panSouAccountSchema, recheckConnector, saveJsonSource, setConnectorEnabled, sourceFailureCode, type ItemResult,
} from "../connector-registry";
import { isDemoMode } from "../demo-mode";
import { canManageCinema } from "../sync/access";
import { getWorkflowRepository } from "../workflow-runtime";
import { getAgentApiToken } from "./auth";
import { agentApiGuard } from "./guard";
import { getOwnerAccountId } from "./owner";

const revision = z.strictObject({ id: z.uuid(), rev: z.int().positive() });
const installation = {
  operation: z.literal("install"),
  baseUrl: z.string().trim().min(1).max(2048),
  accessKey: z.string().max(2048).optional(),
  replace: revision.optional(),
  scope: z.literal("tested").optional(),
  test: z.strictObject({
    keyword: z.string().trim().min(1).max(256).refine(s => !/[\p{Cc}\uD800-\uDFFF]/u.test(s)),
    channels: z.array(ConnectorChannelSchema).min(1).max(7).optional(),
    mediaContext: VerifiedMediaContextSchema.strict().optional(),
    episode: z.int().positive().optional(),
  }).refine(({ mediaContext, episode }) =>
    (mediaContext?.mediaType !== "movie" || mediaContext.season === undefined) &&
    (episode === undefined || mediaContext?.season !== undefined)),
};
const command = z.union([
  z.strictObject({ ...installation, kind: z.literal("connector"), account: panSouAccountSchema.optional() })
    .refine(body => !body.account || body.accessKey === undefined),
  z.strictObject({ ...installation, kind: z.literal("http-json"), definition: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ...installation, kind: z.literal(COMPAT_SEARCH_DRIVER), panSouAccount: panSouAccountSchema.optional() })
    .refine(body => !body.panSouAccount || body.accessKey === undefined),
  z.strictObject({ operation: z.literal("setEnabled"), ...revision.shape, enabled: z.boolean() }),
  z.strictObject({ operation: z.literal("recheck"), ...revision.shape, test: installation.test }),
]);
const reply = (value: unknown, status = 200) => NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });

function resultOf(result: ItemResult) {
  if (!result.ok) {
    const error = sourceFailureCode(result);
    const status = { forbidden: 403, conflict: 409, rate_limited: 429, unverified: 422, invalid_source: 400 }[error];
    return reply({ error, message: result.message, ...(result.check ? { check: result.check } : {}) }, status);
  }
  const { item, check } = result;
  // Do not serialize the binding, definition, server address or actual results.
  return reply({ ok: true, source: {
    id: item.id, revision: item.rev, kind: item.definition ? "http-json" : "connector",
    enabled: item.enabled, capabilities: installedCapabilities(item),
  }, ...(check ? { check } : {}) });
}

export async function POST(request: NextRequest) {
  await connection();
  const denied = await agentApiGuard(request, "sources");
  if (denied) return denied;
  if (isDemoMode()) return reply({ error: "demo" }, 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return reply({ error: "invalid_type" }, 415);
  let raw: unknown;
  try {
    const bytes = await readBoundedBodyBytes(request, MAX_SOURCE_PACKAGE_BYTES + 16 * 1024);
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    return reply({ error: "invalid_body" }, err instanceof BodyTooLargeError ? 413 : 400);
  }
  const parsed = command.safeParse(raw);
  if (!parsed.success) return reply({ error: "invalid_command" }, 400);
  const body = parsed.data;
  try {
    const repo = getWorkflowRepository();
    const account = await getOwnerAccountId();
    const recheck = async () => !request.signal.aborted && !isDemoMode() && await getOwnerAccountId() === account &&
      await canManageCinema(account, repo) && !await agentApiGuard(request, "sources");
    if (!await recheck()) return reply({ error: "host_required" }, 403);
    if (body.operation === "setEnabled") {
      return resultOf(await setConnectorEnabled(repo, account, body.id, body.enabled, body.rev, recheck));
    }
    if (body.operation === "recheck") {
      return resultOf(await recheckConnector(repo, account, body.id, body.rev, body.test, { recheck, signal: request.signal }));
    }
    // A credential for Mediary must never become an upstream credential.
    const keys = new Set([request.headers.get("authorization")?.slice(7), await getAgentApiToken(), process.env.MEDIA_TRACK_DISCOVERY_TOKEN?.trim()].filter(Boolean));
    const accountLogin = body.kind === "connector" ? body.account : body.kind === COMPAT_SEARCH_DRIVER ? body.panSouAccount : undefined;
    if ([body.accessKey?.trim(), accountLogin?.username, accountLogin?.password].some(v => v && keys.has(v))) {
      return reply({ error: "invalid_credential" }, 400);
    }
    const opts = { recheck, signal: request.signal, test: body.test, ...(body.replace ? { replace: body.replace } : {}),
      ...(body.scope ? { scope: body.scope } : {}) };
    if (body.kind === "http-json") return resultOf(await saveJsonSource(repo, account, {
      baseUrl: body.baseUrl, definition: JSON.stringify(body.definition), test: body.test,
      ...(body.accessKey !== undefined ? { accessKey: body.accessKey } : {}),
      ...(body.replace ? { replace: body.replace } : {}),
    }, opts));
    return resultOf(await addOrUpdateConnector(repo, account, {
      baseUrl: body.baseUrl, ...(body.kind === COMPAT_SEARCH_DRIVER ? { driver: COMPAT_SEARCH_DRIVER } : {}),
      ...(body.accessKey !== undefined ? { bearerToken: body.accessKey } : {}),
      ...(accountLogin ? { account: accountLogin } : {}),
    }, opts));
  } catch {
    return reply({ error: "setup_failed" }, 500);
  }
}
