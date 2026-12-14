import type { NextRequest } from "next/server";
import { getAgentApiToken, verifyAgentApiToken } from "../agent-api/auth";
import { getOwnerAccountId } from "../agent-api/owner";

export type McpAuthResult =
  | { ok: true; mode: "static_bearer"; accountId: string }
  | { ok: false; status: 401 | 404; headers: Record<string, string>; error: string };

/**
 * Static Bearer authentication gate for `/api/mcp`:
 * - Stealth 404 when no Static Bearer token is configured.
 * - Accepts configured Static Bearer token (constant-time SHA-256 compare).
 * - Otherwise returns 401 with `WWW-Authenticate: Bearer`.
 */
export async function authenticateMcpRequest(
  request: NextRequest | Request,
  _canonicalOrigin: string,
): Promise<McpAuthResult> {
  const staticToken = await getAgentApiToken();
  if (!staticToken) {
    return {
      ok: false,
      status: 404,
      headers: { "Cache-Control": "no-store" },
      error: "not found",
    };
  }

  const authHeader = request.headers.get("authorization");
  if (await verifyAgentApiToken(authHeader)) {
    const ownerAccountId = await getOwnerAccountId();
    return {
      ok: true,
      mode: "static_bearer",
      accountId: ownerAccountId,
    };
  }

  return {
    ok: false,
    status: 401,
    headers: {
      "WWW-Authenticate": "Bearer",
      "Cache-Control": "no-store",
    },
    error: "unauthorized",
  };
}
