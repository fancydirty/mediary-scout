import { randomBytes } from "node:crypto";
import { fromCloudflare, REMOTE_INGRESS_HEADER, TAILNET_INGRESS } from "./request-boundary";

const proofKey = Symbol.for("mediary.tailnet.ingress-proof");
const app = globalThis as typeof globalThis & { [proofKey]?: string };
function proof() {
  return (app[proofKey] ??= randomBytes(32).toString("base64url"));
}

export const TAILNET_PATHS = ["direct", "peer-relay", "private-derp", "derp", "unknown"] as const;
export type TailnetPath = (typeof TAILNET_PATHS)[number];
const TAILNET_PATH_SET = new Set<string>(TAILNET_PATHS);

export function isTailnetPath(value: unknown): value is TailnetPath {
  return typeof value === "string" && TAILNET_PATH_SET.has(value);
}

function parse(value: unknown): TailnetPath {
  return isTailnetPath(value) ? value : "unknown";
}

// The edge removes every caller-provided x-mediary-* header. Only the
// authenticated loopback bridge can mint a route for a single request.
export function stampTailnetHeaders(headers: Record<string, string>, path: unknown) {
  headers[REMOTE_INGRESS_HEADER] = TAILNET_INGRESS;
  headers["x-mediary-route"] = parse(path);
  headers["x-mediary-proof"] = proof();
}

export function verifiedTailnet(headers: Pick<Headers, "has" | "get">) {
  return headers.get(REMOTE_INGRESS_HEADER) === TAILNET_INGRESS &&
    !fromCloudflare(headers) && headers.get("x-mediary-proof") === proof();
}

export function tailnetPath(headers: Pick<Headers, "has" | "get">): TailnetPath | null {
  return verifiedTailnet(headers) ? parse(headers.get("x-mediary-route")) : null;
}

export function allowsTailnetMedia(headers: Pick<Headers, "has" | "get">) {
  const path = tailnetPath(headers);
  return path === "direct" || path === "peer-relay" || path === "private-derp";
}
