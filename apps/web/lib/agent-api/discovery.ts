import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  CONNECTOR_CHANNELS, ConnectorChannelSchema, MAX_SOURCE_PACKAGE_BYTES, VerifiedMediaContextSchema, discoveryChannelsForStorageBrand, discoveryStatus, isUserVisibleWorkflowKind,
  type ConnectorChannel, type DiscoveryObservation, type DiscoveryOrigin, type PersistedWorkflowRunSnapshot, type ResourceSearchInput,
} from "@media-track/workflow";
import { BodyTooLargeError, readBoundedBodyBytes } from "../bounded-body";
import { connectorDisplayName, readConnectorBindings, claimProbe, installedCapabilities, missingSourceKey, type ConnectorHealth } from "../connector-registry";
import { isDemoMode } from "../demo-mode";
import { discoverySources, mediaProvider, type DiscoverySources } from "../discovery-sources";
import { verifyDiscoverySource } from "../discovery-verification";
import { readSourceImport } from "../source-import";
import { getCinemaRole } from "../sync/access";
import { resolveIsDesktop } from "../playback-mode";
import { hasUsableCredential } from "../sync/drive-policy";
import { getAccountScopedSettings, getProwlarrConfig, getWorkflowRepository } from "../workflow-runtime";
import { agentApiGuard, isSourceSetupBearer } from "./guard";
import { getOwnerAccountId } from "./owner";

const sourceId = z.union([z.uuid(), z.literal("prowlarr")]);
const query = {
  keyword: z.string().trim().min(1).max(256).refine(s => !/[\p{Cc}\uD800-\uDFFF]/u.test(s)),
  mediaContext: VerifiedMediaContextSchema.strict().optional(),
  episode: z.int().positive().optional(),
  channels: z.array(ConnectorChannelSchema).min(1).max(7).optional(),
};
const requestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("search"), ...query, sourceIds: z.array(sourceId).min(1).max(9).optional(),
    offset: z.int().min(0).max(4500).default(0), limit: z.int().min(1).max(200).default(100),
    snapshotId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({ operation: z.literal("verify"), sourceId, ...query }),
]).refine(({ mediaContext, episode }) => mediaContext?.mediaType !== "movie" || (episode === undefined && mediaContext.season === undefined))
  .refine(({ episode, mediaContext }) => episode === undefined || mediaContext?.season !== undefined)
  .refine(input => input.operation !== "search" || !input.offset || Boolean(input.snapshotId));

function json(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

async function access(request: NextRequest) {
  await connection();
  const denied = await agentApiGuard(request, "discovery");
  if (denied) return denied;
  if (isDemoMode()) return json({ error: "demo" }, 403);
  const repo = getWorkflowRepository();
  const accountId = await getOwnerAccountId();
  const role = await getCinemaRole(accountId, repo);
  if (role !== "standalone" && role !== "host") return json({ error: "host_required" }, 403);
  return { accountId, repo, role };
}

async function inventory({ accountId, repo }: { accountId: string; repo: ReturnType<typeof getWorkflowRepository> }) {
  const [connectors, prowlarr, drives] = await Promise.all([
    readConnectorBindings(repo, accountId), getProwlarrConfig(getAccountScopedSettings(accountId, repo)),
    repo.listConnectedStorages(accountId),
  ]);
  const channels = discoveryChannelsForStorageBrand(drives.filter(d =>
    d.status === "active" && hasUsableCredential(d.provider, d.payload)).map(d => d.provider));
  return { sources: discoverySources(connectors, prowlarr), channels };
}

function publicLabel(value: string, secrets: readonly (string | undefined)[]) {
  let label = value;
  for (const secret of secrets) if (secret) label = label.replaceAll(secret, "…");
  return label.replace(/(?:https?:\/\/|magnet:\?)[^\s]+/giu, "…")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim().slice(0, 240).replace(/[\uD800-\uDBFF]$/, "");
}

async function revoked(request: NextRequest) {
  return isSourceSetupBearer(request) && !!await agentApiGuard(request, "discovery");
}

const HEALTH_STATUSES = new Set<string>(["ok", "degraded", "fault"]);
const HEALTH_OUTCOMES = new Set<string>(["found", "empty", "partial", "failed"]);

function describeLastMedia(health: ConnectorHealth | undefined, declared: readonly ConnectorChannel[]) {
  if (!health || !HEALTH_STATUSES.has(health.status)) return undefined;
  const outcome = health.outcome && HEALTH_OUTCOMES.has(health.outcome) ? health.outcome : undefined;
  const matched = health.matched?.length
    ? CONNECTOR_CHANNELS.filter(c => health.matched!.includes(c))
    : undefined;
  let channels: Partial<Record<ConnectorChannel, {
    status: ConnectorHealth["status"];
    outcome: NonNullable<ConnectorHealth["outcome"]>;
    matched?: boolean;
  }>> | undefined;
  if (health.channels) {
    for (const channel of CONNECTOR_CHANNELS) {
      if (!declared.includes(channel)) continue;
      const entry = health.channels[channel];
      if (!entry || !HEALTH_STATUSES.has(entry.status) || !HEALTH_OUTCOMES.has(entry.outcome)) continue;
      channels ??= {};
      channels[channel] = {
        status: entry.status,
        outcome: entry.outcome,
        ...(typeof entry.matched === "boolean" ? { matched: entry.matched } : {}),
      };
    }
  }
  if (!outcome && health.status === "ok" && !channels) return undefined;
  return {
    status: health.status,
    ...(outcome ? { outcome } : {}),
    observedAt: health.observedAt,
    ...(matched?.length ? { matched } : {}),
    ...(channels ? { channels } : {}),
  };
}

function describeSources(sources: DiscoverySources) {
  return [
    ...sources.connectors.map(binding => {
      const { item, bearerToken } = binding;
      const capabilities = installedCapabilities(item);
      const lastMedia = describeLastMedia(item.lastHealth, capabilities.media);
      return {
        id: item.id, revision: item.rev, name: publicLabel(connectorDisplayName(item), [bearerToken]),
        kind: item.definition ? "http-json" : "connector",
        ...(item.definition ? { definitionId: item.definition.id } : {}),
        enabled: item.enabled, capabilities, version: item.manifest.version,
        ...(item.enabled && missingSourceKey(binding) ? { issue: "missing_credential" } : {}),
        ...(item.lastProbe ? { lastProbe: item.lastProbe.status } : {}),
        ...(lastMedia ? { lastMedia } : {}),
      };
    }),
    ...(sources.prowlarr ? [{ id: "prowlarr", kind: "prowlarr", name: "Prowlarr", enabled: true,
      capabilities: { media: ["magnet"] as ConnectorChannel[], subtitles: "none" } }] : []),
  ];
}

function originIds(origins: DiscoveryOrigin[] | undefined) {
  // One count per installation. An upstream indexer's arbitrary label stays on the host.
  const seen = new Map<string, DiscoveryOrigin>();
  for (const { sourceId: id, revision } of origins ?? []) {
    if (sourceId.safeParse(id).success) seen.set(id, { sourceId: id, ...(revision !== undefined ? { revision } : {}) });
  }
  return [...seen.values()];
}

export function discoveryRun(run: Pick<PersistedWorkflowRunSnapshot, "resourceSnapshots" | "transferAttempts">) {
  const candidates = new Map(run.resourceSnapshots.flatMap(s => s.candidates.map(c => [c.id, c] as const)));
  return {
    searches: run.resourceSnapshots.flatMap(s => s.searches ?? []),
    attempts: run.transferAttempts.map(attempt => ({
      candidateId: attempt.candidateId, status: attempt.status, materialized: attempt.materializedFileIds.length,
      kept: attempt.fate?.kept ?? null, thrownAway: attempt.fate?.thrownAway ?? null,
      origins: originIds(candidates.get(attempt.candidateId)?.origins),
    })),
  };
}

export async function GET(request: NextRequest) {
  const auth = await access(request);
  if (auth instanceof Response) return auth;
  const runId = request.nextUrl.searchParams.get("runId");
  if (runId !== null) {
    if (!runId || runId.length > 256) return json({ error: "invalid_run" }, 400);
    const run = await auth.repo.getWorkflowRunSnapshot(runId, auth.accountId);
    if (!run || !isUserVisibleWorkflowKind(run.workflowRun.kind)) return json({ error: "unknown_run" }, 404);
    return json(discoveryRun(run));
  }
  const { sources, channels } = await inventory(auth);
  if (await revoked(request)) return json({ error: "forbidden" }, 403);
  return json({ environment: { desktop: resolveIsDesktop(), role: auth.role }, channels, sources: describeSources(sources) });
}

export async function POST(request: NextRequest) {
  const auth = await access(request);
  if (auth instanceof Response) return auth;
  let raw: unknown;
  let length: number;
  try {
    const bytes = await readBoundedBodyBytes(request, MAX_SOURCE_PACKAGE_BYTES + 1024);
    length = bytes.length;
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    return json({ error: "invalid_body" }, error instanceof BodyTooLargeError ? 413 : 400);
  }
  const validation = z.strictObject({ operation: z.literal("validate"), definition: z.unknown() }).safeParse(raw);
  if (validation.success) {
    const preview = await readSourceImport({ kind: "text", value: JSON.stringify(validation.data.definition) });
    if (!preview.ok) return json({ error: "invalid_definition", message: preview.message }, 400);
    return json({ definitions: preview.definitions.map(d => ({ id: d.id, version: d.version, channels: d.channels, samplesPassed: d.samples?.length ?? 0 })) });
  }
  if (length > 16 * 1024) return json({ error: "invalid_body" }, 413);
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "invalid_query" }, 400);
  const body = parsed.data;
  const input: ResourceSearchInput = { keyword: body.keyword, ...(body.episode ? { episode: body.episode } : {}),
    ...(body.mediaContext ? { mediaContext: body.mediaContext } : {}) };
  const { sources, channels } = await inventory(auth);
  if (await revoked(request)) return json({ error: "forbidden" }, 403);
  if (body.operation === "verify") {
    if (!claimProbe(auth.accountId)) return json({ error: "too_many_checks" }, 429);
    const result = await verifyDiscoverySource(sources, body.sourceId, input, body.channels, request.signal);
    if (await revoked(request)) return json({ error: "forbidden" }, 403);
    return json(result, result.reason === "unknown_source" ? 404 : 200);
  }
  const allowed: ConnectorChannel[] = channels.filter(c => !body.channels || body.channels.includes(c));
  const descriptors = describeSources(sources);
  if (body.sourceIds?.some(id => !descriptors.some(source => source.id === id))) return json({ error: "unknown_source" }, 404);
  const selected = (id: string) => !body.sourceIds || body.sourceIds.includes(id);
  const skipped: DiscoveryObservation[] = [];
  for (const source of descriptors) {
    if (!selected(source.id)) continue;
    const reason = !source.enabled ? "disabled" : !source.capabilities.media.length ? "no_media"
      : !channels.length ? "no_drive" : !allowed.some(c => source.capabilities.media.includes(c)) ? "channel_mismatch" : null;
    if (reason) skipped.push({ sourceId: source.id, status: "skipped", reason, count: 0 });
  }
  const provider = mediaProvider({
    connectors: sources.connectors.filter(c => selected(c.item.id)),
    ...(sources.prowlarr && selected("prowlarr") ? { prowlarr: sources.prowlarr } : {}),
  }, allowed, request.signal);
  if (!provider) return json({ status: "skipped", reason: skipped[0]?.reason ?? "no_source", searches: skipped, candidates: [], total: 0, nextOffset: null });
  const snapshot = await provider.search(input);
  if (await revoked(request)) return json({ error: "forbidden" }, 403);
  if (body.snapshotId && body.snapshotId !== snapshot.id) return json({ error: "results_changed" }, 409);
  const total = snapshot.candidates.length;
  const secrets = [sources.prowlarr?.apiKey, ...sources.connectors.flatMap(c => [c.bearerToken, c.panSouAccount?.username, c.panSouAccount?.password])];
  const candidates = snapshot.candidates.slice(body.offset, body.offset + body.limit).map(c => {
    const { password, sizeBytes, postedAt, infoHash } = c.providerPayload;
    return {
      id: c.id, channel: c.type, origins: originIds(c.origins),
      title: publicLabel(c.title, [...secrets, typeof password === "string" ? password : undefined, typeof infoHash === "string" ? infoHash : undefined]),
      ...(typeof sizeBytes === "number" ? { sizeBytes } : {}),
      ...(typeof postedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(postedAt) ? { postedAt: postedAt.slice(0, 10) } : {}),
    };
  });
  return json({
    status: discoveryStatus(snapshot.sourceHealth, total), snapshotId: snapshot.id, searches: [...(snapshot.searches ?? []), ...skipped],
    total, candidates, nextOffset: body.offset + candidates.length < total ? body.offset + candidates.length : null,
  });
}
