export interface WorkflowRuntimeEnv extends Record<string, string | undefined> {
  MEDIA_TRACK_WORKFLOW_ADAPTER?: string;
  MEDIA_TRACK_STORAGE_ADAPTER?: string;
  MEDIA_TRACK_AGENT_ADAPTER?: string;
}

/** The only valid agent adapters. `real` (a past compose typo) is NOT one — it
 *  passes silently then the worker can never drain the queue. */
export const VALID_AGENT_ADAPTERS = ["vercel-ai", "fake"] as const;
const VALID_AGENT_ADAPTER_SET: ReadonlySet<string> = new Set(VALID_AGENT_ADAPTERS);
// Old persisted driver and configuration keys are input-only compatibility values.
export const COMPAT_SEARCH_DRIVER = "pansou";
export const VALID_WORKFLOW_ADAPTERS = ["connector", COMPAT_SEARCH_DRIVER, "fake"] as const;
const VALID_WORKFLOW_ADAPTER_SET: ReadonlySet<string> = new Set(VALID_WORKFLOW_ADAPTERS);

/**
 * Boot-time + config-time runtime validation. Fail FAST and LOUD on a misconfig
 * (e.g. MEDIA_TRACK_AGENT_ADAPTER=real) instead of silently never draining the
 * queue. Used by instrumentation.register() at startup AND by a test that parses
 * docker-compose.yml — so a bad value can never ship undetected again.
 */
export function validateRuntimeConfig(env: WorkflowRuntimeEnv): void {
  const agent = env.MEDIA_TRACK_AGENT_ADAPTER;
  if (agent !== undefined && agent !== "" && !VALID_AGENT_ADAPTER_SET.has(agent)) {
    throw new Error(
      `MEDIA_TRACK_AGENT_ADAPTER_INVALID: "${agent}" — must be one of ${VALID_AGENT_ADAPTERS.join(", ")}.`,
    );
  }
  assertWorkflowAgentAdapterPolicy(env);
}

export function resolveWorkflowSearchAdapter(env: WorkflowRuntimeEnv): "connector" | "fake" {
  const explicit = env.MEDIA_TRACK_WORKFLOW_ADAPTER?.trim();
  if (explicit && !VALID_WORKFLOW_ADAPTER_SET.has(explicit)) {
    throw new Error(`MEDIA_TRACK_WORKFLOW_ADAPTER_INVALID: "${explicit}" — must be connector or fake.`);
  }
  if (explicit === "connector" || explicit === COMPAT_SEARCH_DRIVER) return "connector";
  return !explicit && env.MEDIA_TRACK_STORAGE_ADAPTER === "115" ? "connector" : "fake";
}

export function assertWorkflowAgentAdapterPolicy(env: WorkflowRuntimeEnv): void {
  const usesLiveProvider = resolveWorkflowSearchAdapter(env) !== "fake";
  const usesLiveStorage = env.MEDIA_TRACK_STORAGE_ADAPTER === "115";
  if (!usesLiveProvider && !usesLiveStorage) {
    return;
  }

  if (env.MEDIA_TRACK_AGENT_ADAPTER === "vercel-ai") {
    return;
  }

  throw new Error(
    "MEDIA_TRACK_AGENT_ADAPTER_REQUIRED_FOR_LIVE_WORKFLOW: set MEDIA_TRACK_AGENT_ADAPTER=vercel-ai when MEDIA_TRACK_WORKFLOW_ADAPTER=connector or MEDIA_TRACK_STORAGE_ADAPTER=115.",
  );
}
