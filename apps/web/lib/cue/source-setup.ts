import { brandDiscoveryChannels, type ConnectedStorage, type ConnectorChannel, type WorkflowRepository } from "@media-track/workflow";
import { installedCapabilities, missingSourceKey, readConnectorBindings, type ConnectorHealth, type StoredConnectorItem } from "../connector-registry";
import { canManageCinema } from "../sync/access";
import { hasUsableCredential } from "../sync/drive-policy";
import { getAccountScopedSettings, getProwlarrConfig, prowlarrCheckFingerprint, PROWLARR_LAST_MATCH_SETTING_KEY } from "../workflow-runtime";
import type { CueUIMessage } from "./shared";

export type SourceSetup = "connect_drive" | "configure" | "disabled" | "repair" | "ready" | "managed";
type Source = Pick<StoredConnectorItem, "enabled" | "manifest" | "mediaScope" | "lastHealth" | "lastProbe"> & { missingCredential?: boolean };

function connectorUsableForChannels(source: Source, channels: readonly ConnectorChannel[]): boolean {
  const { missingCredential, lastProbe, lastHealth } = source;
  if (missingCredential || (lastProbe && lastProbe.status !== "ok")) return false;
  if (!lastHealth) return true;
  if (lastHealth.channels) {
    const supported = installedCapabilities(source).media.filter(c => channels.includes(c));
    let sawProblem = false;
    for (const c of supported) {
      const entry = lastHealth.channels[c];
      if (!entry) continue;
      if (entry.status === "ok" || (entry.status === "degraded" && entry.outcome === "partial" && entry.matched)) {
        return true;
      }
      sawProblem = true;
    }
    return !sawProblem;
  }
  if (lastHealth.status === "ok") return true;
  return lastHealth.status === "degraded" && lastHealth.outcome === "partial" &&
    Boolean(lastHealth.matched?.some(channel => channels.includes(channel)));
}

function channelMatchedAfter(health: ConnectorHealth | undefined, channel: ConnectorChannel, time: number): boolean {
  if (!health) return false;
  if (health.channels) {
    const entry = health.channels[channel];
    return Boolean(entry?.matched && entry.status !== "fault" && Date.parse(entry.observedAt) > time);
  }
  return Boolean(health.status !== "fault" && health.matched?.includes(channel) && Date.parse(health.observedAt) > time);
}

/** A configured path is enough to try a lookup, never evidence of a hit. */
export function sourceSetupForDrive(provider: string, connectors: readonly Source[], prowlarr: boolean): SourceSetup {
  const channels = brandDiscoveryChannels(provider);
  if (!channels.length) return "connect_drive";
  if (prowlarr && channels.includes("magnet")) return "ready";
  if (!prowlarr && connectors.length && connectors.every(item => !item.enabled)) return "disabled";
  const matching = connectors.filter(item => installedCapabilities(item).media.some(c => channels.includes(c)));
  if (!matching.length) return "configure";
  const enabled = matching.filter(item => item.enabled);
  if (!enabled.length) return "disabled";
  return enabled.some(source => connectorUsableForChannels(source, channels)) ? "ready" : "repair";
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
  let verifiedAt = 0;
  if (config.baseURL && config.apiKey && providers.some(p => brandDiscoveryChannels(p).includes("magnet"))) {
    const last = await repo.getAccountSetting(accountId, PROWLARR_LAST_MATCH_SETTING_KEY);
    const [fingerprint, time] = last?.split(":") ?? [];
    if (fingerprint === prowlarrCheckFingerprint(config.baseURL, config.apiKey)) verifiedAt = Number(time);
  }
  return {
    sourceSetup: sourceSetupForDrives(providers, sources, prowlarr),
    matchedAfter: (time: number) => verifiedAt > time || sources.some(item => item.enabled && !item.missingCredential &&
      (!item.lastProbe || item.lastProbe.status === "ok") &&
      providers.some(provider => brandDiscoveryChannels(provider).some(channel =>
        installedCapabilities(item).media.includes(channel) && channelMatchedAfter(item.lastHealth, channel, time)))),
    forDrive: (drive: ConnectedStorage): SourceSetup => usableCueDrive(drive)
      ? sourceSetupForDrive(drive.provider, sources, prowlarr) : "connect_drive",
  };
}

/** Only update the action on the latest displayed reply. The original
 * conversation and the facts observed at the time of the lookup stay intact. */
export async function refreshCueSetupLink(repo: WorkflowRepository, accountId: string, drives: readonly ConnectedStorage[],
  latest: CueUIMessage | undefined) {
  if (latest?.role !== "assistant") return;
  const output = latest.parts.flatMap(part => {
    const { state, output } = (part ?? {}) as { state?: string; output?: Record<string, unknown> };
    return state === "output-available" && output?.sourceSetup ? [output] : [];
  }).at(-1);
  if (!output || !["connect_drive", "configure", "disabled", "repair"].includes(String(output.sourceSetup))) return;
  const current = await inspectCueSources(repo, accountId, drives);
  if (current.sourceSetup !== "ready") return;
  const time = typeof output.checkedAt === "number" ? output.checkedAt : Date.parse(latest.metadata?.createdAt ?? "");
  if (output.sourceSetup !== "repair" || current.matchedAfter?.(time)) output.setupResolved = true;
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
