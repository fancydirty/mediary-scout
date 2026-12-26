import { isFreeLlmPreset, type AgentModelOptions, type AgentModelRoute } from "@media-track/workflow";
import { isDemoMode } from "./demo-mode";
import { resolveAndValidateLlmEndpoint } from "./llm-endpoint-guard";
import { checkCodingPlan, getEnabledConnection, readModelCenter, type CenterSnapshot } from "./llm-model-center";
import { activeModelRef, canServeAsFallback, type ModelRef, type ModelRole } from "./llm-providers";
import { CENTER_SETTING, hasModelKeyStore, readCredential, type ModelRepository } from "./llm-vault";

export interface ResolvedAgentModel extends AgentModelOptions {
  source: "db" | "env" | "free-preset" | "synced";
  connectionId?: string;
  routingRevision?: number;
  shareWithMobile?: boolean;
}

async function resolveRef(repo: ModelRepository, accountId: string, { state }: CenterSnapshot, ref: ModelRef) {
  const c = getEnabledConnection(state, ref);
  checkCodingPlan(c.baseURL, c.protocol, c.presetId);
  const apiKey = await readCredential(repo, accountId, c);
  const route: AgentModelRoute = { baseURL: c.baseURL, modelId: ref.modelId, protocol: c.protocol, ...(apiKey ? { apiKey } : {}) };
  return route;
}

async function fallbackFor(repo: ModelRepository, accountId: string, snapshot: CenterSnapshot, ref: ModelRef, primary: AgentModelRoute) {
  const { state } = snapshot;
  const standby = state.routing.fallbackRef;
  if (!state.routing.enabled || !standby || (ref.connectionId === standby.connectionId && ref.modelId === standby.modelId)) return;
  const c = getEnabledConnection(state, standby);
  const model = c.models.find(m => m.modelId === standby.modelId);
  if (!model || !canServeAsFallback(c, model)) return;
  const [a, b] = await Promise.all([resolveAndValidateLlmEndpoint(primary.baseURL), resolveAndValidateLlmEndpoint(c.baseURL)]);
  if (!a.ok || !b.ok || a.scope === "unknown" || a.scope !== b.scope) return;
  if (a.scope === "public" && (a.parsed.protocol !== "https:" || b.parsed.protocol !== "https:")) return;
  const candidate = await resolveRef(repo, accountId, snapshot, standby);
  if (isFreeLlmPreset(primary) && !isFreeLlmPreset(candidate)) return;
  return Object.freeze({ ...candidate, scope: a.scope });
}

/** Read only the chosen connection and, for execution, its authorized backup.
 * A racing key retirement may invalidate a read; retry with a whole new index,
 * never combine a new credential with a route from the old revision. */
export async function resolveCenterRoute(repo: ModelRepository, accountId: string, role: ModelRole, includeFallback: boolean) {
  for (let attempt = 0; ; attempt++) {
    const snapshot = await readModelCenter(repo, accountId, !isDemoMode() && hasModelKeyStore());
    const { state } = snapshot;
    const ref = activeModelRef(state.routing, role);
    if (!ref) return null;
    try {
      const c = getEnabledConnection(state, ref);
      const primary = await resolveRef(repo, accountId, snapshot, ref);
      let fallback: AgentModelOptions["fallback"] | undefined;
      if (includeFallback) {
        try {
          fallback = await fallbackFor(repo, accountId, snapshot, ref, primary);
        } catch {
          if (!attempt && snapshot.raw !== await repo.getAccountSetting(accountId, CENTER_SETTING)) continue;
          // Standby credential loss must not take down a healthy primary.
          fallback = undefined;
        }
      }
      const result: ResolvedAgentModel = {
        ...primary, source: "db", connectionId: ref.connectionId, routingRevision: state.revision,
        shareWithMobile: c.shareWithMobile, ...(fallback ? { fallback } : {}),
      };
      return Object.freeze(result);
    } catch (error) {
      if (attempt || snapshot.raw === await repo.getAccountSetting(accountId, CENTER_SETTING)) throw error;
    }
  }
}
