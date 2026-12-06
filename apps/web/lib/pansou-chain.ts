import {
  isRetiredPanSouBaseUrl,
  PanSouResourceProvider,
  type ResourceProvider,
  type ResourceType,
} from "@media-track/workflow";

/** DB > env > blank. Keep a retired value distinguishable from blank for the settings UI. */
export function resolveUserPanSouBaseUrl(
  dbValue: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  return dbValue?.trim() || env.PANSOU_BASE_URL?.trim() || "";
}

export function buildPanSouProviderChain(input: {
  userBaseURL: string;
  allowedTypes: ResourceType[];
  /** Record live search health for the settings badge, which never probes the network. */
  onSourceHealth?: (healthy: boolean) => void;
}): ResourceProvider | null {
  const baseURL = input.userBaseURL.trim();
  if (!baseURL || isRetiredPanSouBaseUrl(baseURL)) return null;
  const provider = new PanSouResourceProvider({ baseURL, allowedTypes: input.allowedTypes });
  return input.onSourceHealth ? observeHealth(provider, input.onSourceHealth) : provider;
}

/** Observe the configured source without changing its result or swallowing errors. */
export function observeHealth(
  provider: ResourceProvider,
  report: (healthy: boolean) => void,
): ResourceProvider {
  return {
    search: async (searchInput) => {
      try {
        const snapshot = await provider.search(searchInput);
        const status = snapshot.sourceHealth?.status ?? "healthy";
        report(status === "healthy" || status === "degraded");
        return snapshot;
      } catch (error) {
        report(false);
        throw error;
      }
    },
  };
}
