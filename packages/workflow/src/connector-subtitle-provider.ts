import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  ConnectorSubtitleFetchRequestSchema,
  ConnectorSubtitleFileSchema,
  ConnectorSubtitleRefSchema,
  ConnectorSubtitleReplySchema,
  ConnectorSubtitleSearchRequestSchema,
  type VerifiedMediaContext,
} from "./connector-protocol.js";
import { DISCOVERY_LIMITS, fetchDiscoveryJson, normalizeDiscoveryBaseUrl, type DiscoveryEndpointOptions } from "./discovery-endpoint.js";
import type { AssrtCandidate, AssrtProviderPort, AssrtSubtitleFile, SubtitleCandidateRef } from "./subtitle-provider.js";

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
  now?: () => number;
}

function sanitizeSubtitleLabel(value: string, maxLength: number): string {
  return value.replace(/\p{Cc}+/gu, " ").trim().slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "");
}

export class ConnectorSubtitleProvider implements AssrtProviderPort {
  private readonly refs = new Map<number, string>();

  constructor(private readonly options: ConnectorSubtitleProviderOptions) {}

  async search(keyword: string): Promise<AssrtCandidate[]> {
    try {
      const body = ConnectorSubtitleSearchRequestSchema.parse({ keyword, mediaContext: this.options.mediaContext, episode: this.options.episode });
      const reply = ConnectorSubtitleReplySchema.parse(await this.post("search", body));
      const candidates: AssrtCandidate[] = [];
      const seen = new Set<number>();
      for (const { ref, title, lang, releaseSite, voteScore } of reply.results) {
        const id = this.idForRef(ref);
        const cached = this.refs.get(id);
        if (seen.has(id) || (cached !== undefined && cached !== ref)) continue;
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
        candidates.push({ id, title: sanitizeSubtitleLabel(title, 240), lang: sanitizeSubtitleLabel(lang, 64),
          source: "connector", ...(externalId ? { externalId } : {}),
          ...(releaseSite !== undefined ? { releaseSite: sanitizeSubtitleLabel(releaseSite, 80) } : {}),
          ...(voteScore !== undefined ? { voteScore } : {}) });
      }
      return candidates;
    } catch {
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
    return ticket && this.idForRef(ticket.ref) === input.id ? ticket.ref : undefined;
  }

  private async fetchRef(ref: string | undefined): Promise<AssrtSubtitleFile[]> {
    if (ref === undefined) return [];
    try {
      const body = ConnectorSubtitleFetchRequestSchema.parse({ ref });
      const { filename, text } = ConnectorSubtitleFileSchema.parse(await this.post("fetch", body));
      return [{ filename, url: "", inlineText: text }];
    } catch {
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
