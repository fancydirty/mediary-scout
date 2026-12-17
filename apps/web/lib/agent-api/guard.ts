import { NextResponse, type NextRequest } from "next/server";
import { getAgentApiToken, matchesAgentBearer } from "./auth";
import { hasSourceGrant, isSourceSetupBearer } from "./source-grant";
export { isSourceSetupBearer } from "./source-grant";

/**
 * Security-relevant gate for all /api/agent/* routes:
 * - No token configured → 404 (endpoints are invisible)
 * - Token configured but wrong/missing header → 401 + WWW-Authenticate
 * - Valid → null (caller proceeds)
 */
export async function agentApiGuard(request: NextRequest, scope?: "discovery" | "sources"): Promise<NextResponse | null> {
  const setup = isSourceSetupBearer(request);
  if (setup && scope && !request.nextUrl.searchParams.has("runId") && await hasSourceGrant(request)) return null;
  const configured = await getAgentApiToken();
  const reader = scope === "discovery" ? process.env.MEDIA_TRACK_DISCOVERY_TOKEN?.trim() : undefined;
  if (!configured && !reader) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const bearer = request.headers.get("authorization");
  const valid = !setup && (matchesAgentBearer(bearer, configured) || matchesAgentBearer(bearer, reader));
  if (!valid) {
    return NextResponse.json(
      { error: "unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
    );
  }
  return null;
}
