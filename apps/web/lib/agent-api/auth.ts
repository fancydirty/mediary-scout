import { createHash, timingSafeEqual } from "node:crypto";
import { getWorkflowRepository } from "../workflow-runtime";

/** True when `MEDIA_TRACK_AGENT_TOKEN` is injected via env (Desktop / Compose `.env`). */
export function isAgentTokenEnvManaged(): boolean {
  return Boolean(process.env.MEDIA_TRACK_AGENT_TOKEN?.trim());
}

/**
 * Agent API token: env MEDIA_TRACK_AGENT_TOKEN takes precedence over persisted
 * value in app_settings. Desktop auto-generates and injects via env; container
 * opt-in by setting env explicitly or saving via Settings UI.
 */
export async function getAgentApiToken(): Promise<string | null> {
  const envToken = process.env.MEDIA_TRACK_AGENT_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }
  const stored = await getWorkflowRepository().getSetting("agent_api_token");
  return stored?.trim() || null;
}

/**
 * Constant-time SHA-256 bearer token comparison (eliminates length-timing oracle).
 * Returns true if valid, false otherwise.
 * If no token is configured, returns false (all requests fail → 404 semantics).
 */
export async function verifyAgentApiToken(authHeader: string | null): Promise<boolean> {
  const configured = await getAgentApiToken();
  if (!configured || !authHeader) {
    return false;
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const provided = match?.[1];
  if (!provided) {
    return false;
  }
  const configuredDigest = createHash("sha256").update(configured, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(configuredDigest, providedDigest);
}
