import { classifyDevicePresence, MAX_GROUP_DEVICES, type DevicePresence, type RosterDevice } from "@media-track/workflow/sync";
import type { SyncGroupView } from "../sync-types";
import { deviceLabel, deviceSummary } from "./device-summary";
import type { ManagedSummary } from "./v2-actions";

export interface PresenceCache { supported: boolean; serverTime: number; fetchedAtMs: number; devices: DevicePresence[] }
export const estimatedServerTime = (presence?: PresenceCache | null) => presence
  ? presence.serverTime + Math.max(0, Date.now() - presence.fetchedAtMs) : Date.now();

/** The actual device rows come from the signed installation's cached Worker
 * roster. Encrypted profile labels and local preferences cannot grant a role. */
export function buildRoster(state: ManagedSummary) {
  const summary = deviceSummary(state);
  const roster: RosterDevice[] = (state.devices ?? []).map((d, index) => {
    const presence = summary.active && summary.fresh ? classifyDevicePresence(d.lastSeenAt, state.serverNow) : "unknown";
    const role = d.role === "host" && (d.kind === "nas" || d.kind === "desktop") ? "primary" : "follower";
    let platformKind: RosterDevice["platformKind"] = "desktop";
    if (d.kind === "mobile") platformKind = "mobile";
    else if (d.kind === "nas") platformKind = "server";
    else if (d.kind === "tv") platformKind = "tv";
    return { v: 1, slot: d.slot, deviceId: d.slot, label: d.self ? state.localLabel : deviceLabel(d.kind, index + 1),
      role,
      platformKind,
      acquireTargets: [], routingProtocol: 1, joinedAt: 0, online: presence === "online", presence, lastSeenAt: d.lastSeenAt,
      holdsPatrol: role === "primary" && d.self && state.mayRunCinemaJobs };
  });
  const group: SyncGroupView = {
    liveCount: roster.length, maxDevices: MAX_GROUP_DEVICES, full: roster.length >= MAX_GROUP_DEVICES,
    presenceSupported: true,
    devices: roster.map((d, index) => ({ deviceId: d.deviceId, label: d.label, platformKind: d.platformKind,
      role: d.role, isSelf: !!state.devices?.[index]?.self, canAcquire: d.role === "primary" && summary.active,
      holdsPatrol: d.holdsPatrol, isPreferredExecutor: d.role === "primary", presence: d.presence,
      lastSeenAt: d.lastSeenAt, registered: true, evicted: false })),
  };
  return { roster, group };
}
