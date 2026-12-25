import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  ConnectorSubtitleFetchRequestSchema,
  ConnectorSubtitleFileSchema,
  ConnectorSubtitleRefSchema,
  ConnectorSubtitleReplySchema,
  ConnectorSubtitleSearchRequestSchema,
  type VerifiedMediaContext, type ConnectorQuery,
} from "./connector-protocol.js";
import {
  connectorFailure, discoveryObservation, queryExclusion, replyHealth, type DiscoveryObservation,
} from "./discovery-evidence.js";
import { createDiscoveryCredentialGuard, type DiscoveryCredentialGuard } from "./discovery-credentials.js";
import { DISCOVERY_LIMITS, DiscoveryEndpointError, fetchDiscoveryJson, normalizeDiscoveryBaseUrl, type DiscoveryEndpointOptions } from "./discovery-endpoint.js";
import type { AssrtCandidate, AssrtProviderPort, AssrtSubtitleFile, SubtitleCandidateRef, SubtitleSearchWarning } from "./subtitle-provider.js";

export const CONNECTOR_SYNTHETIC_MIN_ID = 3_000_000_001;
export const CONNECTOR_SYNTHETIC_MAX_ID = 3_999_999_999;
export const CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS = 30 * 60;
const MAX_CACHED_REFS = 512;

const scopeFields = {
  accountId: z.string().min(1).max(128),
  connectorId: z.string().min(1).max(128),
  configRev: z.union([z.int().nonnegative(), z.string().min(1).max(128)]),
};
const ticketSchema = z.object({ ...scopeFields, v: z.literal(1), ref: ConnectorSubtitleRefSchema, exp: z.int().positive() });
export type ConnectorSubtitleTicket = z.infer<typeof ticketSchema>;
export type ConnectorSubtitleTicketScope = Pick<ConnectorSubtitleTicket, "accountId" | "connectorId" | "configRev">;
export type ConnectorSubtitleTicketSecret = string | Uint8Array;

function sign(payload: string, secret: ConnectorSubtitleTicketSecret): Buffer {
  return createHmac("sha256", secret).update(`mediary:connector-subtitle:v1:${payload}`).digest();
}

export function signConnectorSubtitleTicket(
  input: ConnectorSubtitleTicketScope & { ref: string },
  secret: ConnectorSubtitleTicketSecret,
  nowMs = Date.now(),
): string {
  if (!secret.length) throw new Error("CONNECTOR_TICKET_SECRET_REQUIRED");
  const ticket = ticketSchema.parse({ ...input, v: 1, exp: Math.floor(nowMs / 1000) + CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS });
  const payload = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `${payload}.${sign(payload, secret).toString("base64url")}`;
}

export function verifyConnectorSubtitleTicket(
  value: string,
  secret: ConnectorSubtitleTicketSecret,
  scope: ConnectorSubtitleTicketScope,
  nowMs = Date.now(),
): ConnectorSubtitleTicket | null {
  if (!secret.length || !/^[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const [payload, signature] = value.split(".") as [string, string];
  const expected = Buffer.from(sign(payload, secret).toString("base64url"));
  if (!timingSafeEqual(Buffer.from(signature), expected)) return null;
  try {
    const ticket = ticketSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (ticket.exp <= Math.floor(nowMs / 1000) || ticket.accountId !== scope.accountId ||
        ticket.connectorId !== scope.connectorId || ticket.configRev !== scope.configRev) return null;
    return ticket;
  } catch {
    return null;
  }
}

export interface ConnectorSubtitleProviderOptions extends DiscoveryEndpointOptions {
  baseUrl: string;
  connectorId: string;
  configRev: ConnectorSubtitleTicketScope["configRev"];
  accountId?: string;
  ticketSecret?: ConnectorSubtitleTicketSecret;
  expectedOrigin?: string;
  mediaContext?: VerifiedMediaContext;
  episode?: number;
  query?: ConnectorQuery;
  onObservation?: (stage: "search" | "fetch", observation: DiscoveryObservation) => void | Promise<void>;
  now?: () => number;
}

function sanitizeSubtitleLabel(value: string, maxLength: number): string {
  return value.replace(/\p{Cc}+/gu, " ").trim().slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "");
}

export class ConnectorSubtitleProvider implements AssrtProviderPort {
  private readonly refs = new Map<number, string>();
  private readonly credentialGuard: DiscoveryCredentialGuard;

  constructor(private readonly options: ConnectorSubtitleProviderOptions) {
    this.credentialGuard = createDiscoveryCredentialGuard({ bearerToken: options.bearerToken });
  }

  supportsCurrentType() {
    const { query, mediaContext } = this.options;
    return !query?.types || !mediaContext || query.types.includes(mediaContext.mediaType);
  }

  private async record(stage: "search" | "fetch", observation: DiscoveryObservation, onIncomplete?: SubtitleSearchWarning) {
    if (observation.status !== "empty" && observation.status !== "found") {
      onIncomplete?.(observation.reason === "timeout" || observation.reason === "rate_limited" ? observation.reason : "source_failed");
    }
    try { await this.options.onObservation?.(stage, observation); } catch { /* Advisory only. */ }
  }

  async search(keyword: string, onIncomplete?: SubtitleSearchWarning): Promise<AssrtCandidate[]> {
    const { mediaContext, episode, query, connectorId: sourceId } = this.options;
    const input = { keyword, ...(mediaContext ? { mediaContext } : {}), ...(episode !== undefined ? { episode } : {}) };
    const excluded = queryExclusion(query, input);
    if (excluded) {
      await this.record("search", { sourceId, status: "skipped", count: 0, ...excluded }, onIncomplete);
      return [];
    }
    try {
      const body = ConnectorSubtitleSearchRequestSchema.parse(query?.episode === false ? { keyword, mediaContext } : input);
      const raw = await this.post("search", body);
      const reply = ConnectorSubtitleReplySchema.safeParse(raw);
      if (!reply.success) throw new DiscoveryEndpointError("invalid_json", "Invalid connector subtitle reply");
      const received = (raw as { results: unknown[] }).results.length;
      const candidates: AssrtCandidate[] = [];
      const seen = new Set<number>();
      let accepted = 0;
      let tainted = false;
      for (const { ref, title, lang, releaseSite, voteScore } of reply.data.results) {
        const cleanTitle = sanitizeSubtitleLabel(title, 240);
        const cleanLang = sanitizeSubtitleLabel(lang, 64);
        const cleanReleaseSite = releaseSite !== undefined ? sanitizeSubtitleLabel(releaseSite, 80) : undefined;
        if (this.credentialGuard.active && this.credentialGuard.matchesAny([
          ref, title, lang, releaseSite, cleanTitle, cleanLang, cleanReleaseSite,
        ])) {
          tainted = true;
          continue;
        }
        const id = this.idForRef(ref);
        const cached = this.refs.get(id);
        if (cached !== undefined && cached !== ref) continue;
        accepted++;
        if (seen.has(id)) continue;
        const scope = this.scope();
        const secret = this.options.ticketSecret;
        const externalId = scope && secret?.length
          ? signConnectorSubtitleTicket({ ...scope, ref }, secret, this.options.now?.())
          : undefined;
        this.refs.delete(id);
        if (this.refs.size >= MAX_CACHED_REFS) {
          const oldest = this.refs.keys().next().value;
          if (oldest !== undefined) this.refs.delete(oldest);
        }
        this.refs.set(id, ref);
        seen.add(id);
        candidates.push({
          id, title: cleanTitle, lang: cleanLang,
          source: "connector", ...(externalId ? { externalId } : {}),
          ...(cleanReleaseSite !== undefined ? { releaseSite: cleanReleaseSite } : {}),
          ...(voteScore !== undefined ? { voteScore } : {}),
        });
      }
      const health = replyHealth(sourceId, reply.data, received, accepted, 30, tainted);
      await this.record("search", discoveryObservation({ sourceId }, health, candidates.length, { received }), onIncomplete);
      return candidates;
    } catch (error) {
      const failure = discoveryObservation({ sourceId }, connectorFailure(sourceId, error), 0);
      if (error instanceof DiscoveryEndpointError && error.status === 429) failure.reason = "rate_limited";
      if (error instanceof DiscoveryEndpointError && (error.status === 408 || error.status === 504 || error.timedOut)) {
        failure.reason = "timeout";
      }
      await this.record("search", failure, onIncomplete);
      return []; // External subtitles remain a soft goal, not an acquisition failure.
    }
  }

  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    return this.fetchRef(this.refs.get(id));
  }

  acceptsTicket(input: SubtitleCandidateRef): boolean {
    return this.ticketRef(input) !== undefined;
  }

  async detailByCandidate(input: SubtitleCandidateRef): Promise<AssrtSubtitleFile[]> {
    return input.externalId !== undefined ? this.fetchRef(this.ticketRef(input)) : this.detail(input.id);
  }

  private idForRef(ref: string): number {
    const hash = createHash("sha256").update(JSON.stringify([this.options.accountId, this.options.connectorId, ref])).digest();
    return CONNECTOR_SYNTHETIC_MIN_ID + (hash.readUInt32BE(0) % (CONNECTOR_SYNTHETIC_MAX_ID - CONNECTOR_SYNTHETIC_MIN_ID + 1));
  }

  private scope(): ConnectorSubtitleTicketScope | undefined {
    const { accountId, connectorId, configRev } = this.options;
    return accountId ? { accountId, connectorId, configRev } : undefined;
  }

  private ticketRef(input: SubtitleCandidateRef): string | undefined {
    const scope = this.scope();
    const secret = this.options.ticketSecret;
    if (!input.externalId || !scope || !secret) return undefined;
    const ticket = verifyConnectorSubtitleTicket(input.externalId, secret, scope, this.options.now?.());
    if (!ticket || this.idForRef(ticket.ref) !== input.id) return undefined;
    if (this.credentialGuard.active && this.credentialGuard.matchesValue(ticket.ref)) return undefined;
    return ticket.ref;
  }

  private async fetchRef(ref: string | undefined): Promise<AssrtSubtitleFile[]> {
    if (ref === undefined) return [];
    const sourceId = this.options.connectorId;
    if (this.credentialGuard.active && this.credentialGuard.matchesValue(ref)) {
      await this.record("fetch", { sourceId, status: "failed", count: 0, reason: "protocol" });
      return [];
    }
    try {
      const body = ConnectorSubtitleFetchRequestSchema.parse({ ref });
      const file = ConnectorSubtitleFileSchema.safeParse(await this.post("fetch", body));
      if (!file.success) {
        await this.record("fetch", { sourceId, status: "failed", count: 0, reason: "incompatible_text" });
        return [];
      }
      if (this.credentialGuard.active && (
        this.credentialGuard.matchesValue(file.data.filename) ||
        this.credentialGuard.matchesValue(file.data.text)
      )) {
        await this.record("fetch", { sourceId, status: "failed", count: 0, reason: "protocol" });
        return [];
      }
      await this.record("fetch", { sourceId, status: "found", count: 1 });
      return [{ filename: file.data.filename, url: "", inlineText: file.data.text }];
    } catch (error) {
      const failure = discoveryObservation({ sourceId }, connectorFailure(sourceId, error), 0);
      if (error instanceof DiscoveryEndpointError && error.status === 429) failure.reason = "rate_limited";
      if (error instanceof DiscoveryEndpointError && (error.status === 408 || error.status === 504 || error.timedOut)) {
        failure.reason = "timeout";
      }
      await this.record("fetch", failure);
      return [];
    }
  }

  private post(route: "search" | "fetch", body: object): Promise<unknown> {
    const baseUrl = normalizeDiscoveryBaseUrl(this.options.baseUrl);
    return fetchDiscoveryJson(`${baseUrl}/subtitles/${route}`, {
      ...this.options,
      ...(route === "search" ? DISCOVERY_LIMITS.subtitleSearch : DISCOVERY_LIMITS.subtitleFetch),
      expectedOrigin: this.options.expectedOrigin ?? new URL(baseUrl).origin,
      body,
    });
  }
}
