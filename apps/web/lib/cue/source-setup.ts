import { brandDiscoveryChannels, type ConnectedStorage, type WorkflowRepository } from "@media-track/workflow";
import { missingSourceKey, readConnectorBindings, type StoredConnectorItem } from "../connector-registry";
import { canManageCinema } from "../sync/access";
import { hasUsableCredential } from "../sync/drive-policy";
import { getAccountScopedSettings, getProwlarrConfig } from "../workflow-runtime";

export type SourceSetup = "connect_drive" | "configure" | "disabled" | "repair" | "ready" | "managed";
type Source = Pick<StoredConnectorItem, "enabled" | "manifest" | "lastHealth" | "lastProbe"> & { missingCredential?: boolean };

/** A configured path is enough to try a lookup, never evidence of a hit. */
export function sourceSetupForDrive(provider: string, connectors: readonly Source[], prowlarr: boolean): SourceSetup {
  const channels = brandDiscoveryChannels(provider);
  if (!channels.length) return "connect_drive";
  if (prowlarr && channels.includes("magnet")) return "ready";
  if (!prowlarr && connectors.length && connectors.every(item => !item.enabled)) return "disabled";
  const matching = connectors.filter(item => item.manifest.capabilities.media.some(c => channels.includes(c)));
  if (!matching.length) return "configure";
  const enabled = matching.filter(item => item.enabled);
  if (!enabled.length) return "disabled";
  return enabled.some(({ missingCredential, lastProbe, lastHealth }) => {
    if (missingCredential || (lastProbe && lastProbe.status !== "ok")) return false;
    if (!lastHealth || lastHealth.status === "ok") return true;
    return lastHealth.status === "degraded" && lastHealth.outcome === "partial" &&
      lastHealth.matched?.some(channel => channels.includes(channel));
  }) ? "ready" : "repair";
}

export function sourceSetupForDrives(providers: readonly string[], connectors: readonly Source[], prowlarr: boolean): SourceSetup {
  const states = providers.map(provider => sourceSetupForDrive(provider, connectors, prowlarr));
  return (["configure", "repair", "disabled", "ready"] as const).find(s => states.includes(s)) ?? "connect_drive";
}

export function usableCueDrive(drive: ConnectedStorage) {
  return drive.status === "active" && (process.env.MEDIA_TRACK_STORAGE_ADAPTER === "fake" ||
    hasUsableCredential(drive.provider, drive.payload));
}

export async function inspectCueSources(repo: WorkflowRepository, accountId: string, drives: readonly ConnectedStorage[]) {
  if (!await canManageCinema(accountId, repo)) return { sourceSetup: "managed" as const, forDrive: () => "managed" as const };
  const providers = drives.filter(usableCueDrive).map(d => d.provider);
  if (!providers.length) return { sourceSetup: "connect_drive" as const, forDrive: () => "connect_drive" as const };
  const [bindings, config] = await Promise.all([
    readConnectorBindings(repo, accountId), getProwlarrConfig(getAccountScopedSettings(accountId, repo)),
  ]);
  const sources = bindings.map(binding => ({ ...binding.item, missingCredential: missingSourceKey(binding) }));
  const prowlarr = !!(config.baseURL && config.apiKey);
  return {
    sourceSetup: sourceSetupForDrives(providers, sources, prowlarr),
    forDrive: (drive: ConnectedStorage): SourceSetup => usableCueDrive(drive)
      ? sourceSetupForDrive(drive.provider, sources, prowlarr) : "connect_drive",
  };
}

/** A follow-up hint must not obscure a real lookup or rejection if the
 * configuration changed, or a second repository read is temporarily down. */
async function setupHint(repo: WorkflowRepository, accountId: string, storageId?: string | null): Promise<{ sourceSetup?: SourceSetup }> {
  try {
    const drives = await repo.listConnectedStorages(accountId);
    const { sourceSetup } = await inspectCueSources(repo, accountId, drives.filter(d => !storageId || d.id === storageId));
    return sourceSetup === "ready" ? {} : { sourceSetup };
  } catch {
    return {};
  }
}

/** Host settings are deliberately absent from the cross-device receipt. */
export async function lookupSetup(repo: WorkflowRepository, accountId: string, result: { status: string; sourceSetup?: SourceSetup },
  storageId?: string | null) {
  if (result.sourceSetup) return { sourceSetup: result.sourceSetup };
  return result.status === "unconfigured" ? setupHint(repo, accountId, storageId) : {};
}

export async function setupForRefusal(repo: WorkflowRepository, accountId: string, storageId: string | null,
  code: string | undefined): Promise<{ sourceSetup?: SourceSetup }> {
  switch (code) {
    case "drive_unavailable": return { sourceSetup: "connect_drive" };
    case "all_connectors_disabled": return { sourceSetup: "disabled" };
    case "no_connector_configured": case "subtitle_only_connector": case "drive_channel_mismatch":
      return { sourceSetup: "configure" };
    case "no_primary": return { sourceSetup: "managed" };
    // The primary itself can also receive this group refusal.
    case "no_connector_in_group": case "drive_not_on_primary": return setupHint(repo, accountId, storageId);
    default: return {};
  }
}
