import type { DevicePayload, SyncPlatformKind } from "./merge.js";

export const PRESENCE_MAX_FUTURE_SKEW_MS = 60_000;
export const PRESENCE_ONLINE_WINDOW_MS = 180_000;
export const PRESENCE_RECENT_WINDOW_MS = 86_400_000;
export type PresenceTier = "online" | "recent" | "offline" | "unknown";

export function classifyDevicePresence(lastSeenAt: number | null | undefined, referenceNowMs: number): PresenceTier {
  if (lastSeenAt == null || !Number.isFinite(lastSeenAt) || !Number.isFinite(referenceNowMs)) return "unknown";
  const age = referenceNowMs - lastSeenAt;
  if (age < -PRESENCE_MAX_FUTURE_SKEW_MS) return "unknown";
  if (age <= PRESENCE_ONLINE_WINDOW_MS) return "online";
  if (age <= PRESENCE_RECENT_WINDOW_MS) return "recent";
  return "offline";
}

export interface RosterDevice extends Omit<DevicePayload, "platformKind"> {
  platformKind: SyncPlatformKind | "tv";
  slot: string;
  online: boolean;
  presence: PresenceTier;
  lastSeenAt: number | null;
  holdsPatrol: boolean;
}

export type OrderPlan =
  | { kind: "claim_self"; executor: RosterDevice }
  | { kind: "dispatch"; to: RosterDevice }
  | { kind: "queue"; waitingFor: RosterDevice[] }
  | { kind: "no_capable_device"; reason: "no_primary" | "drive_not_on_primary" | "no_connector_in_group" };

const kindRank: Record<RosterDevice["platformKind"], number> = { server: 0, desktop: 1, mobile: 9, tv: 9 };
const score = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const isLivePrimary = (d: RosterDevice) => (d.evictedAt === null || d.evictedAt === undefined) && d.role === "primary" && (d.platformKind === "server" || d.platformKind === "desktop");

export function rankExecutors(driveKey: string, roster: readonly RosterDevice[]): RosterDevice[] {
  return roster.filter(d => isLivePrimary(d) && d.acquireTargets.some(t => t.driveKey === driveKey && t.channels.length > 0))
    .sort((a, b) => Number(b.online) - Number(a.online) || Number(b.holdsPatrol) - Number(a.holdsPatrol) ||
      kindRank[a.platformKind] - kindRank[b.platformKind] || score(a.slot, b.slot));
}

export function planOrder(selfDeviceId: string, driveKey: string, roster: readonly RosterDevice[]): OrderPlan {
  const primaries = roster.filter(isLivePrimary);
  if (primaries.length === 0) return { kind: "no_capable_device", reason: "no_primary" };
  const ranked = rankExecutors(driveKey, primaries);
  const winner = ranked[0];
  if (!winner) {
    return { kind: "no_capable_device", reason: primaries.some(d => d.acquireTargets.length > 0)
      ? "drive_not_on_primary" : "no_connector_in_group" };
  }
  if (!winner.online) return { kind: "queue", waitingFor: ranked };
  return winner.deviceId === selfDeviceId ? { kind: "claim_self", executor: winner } : { kind: "dispatch", to: winner };
}
