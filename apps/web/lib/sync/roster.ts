import { discoveryChannelsForStorageBrand, type SyncStateRow, type WorkflowRepository } from "@media-track/workflow";
import {
  classifyDevicePresence, deriveDeviceSlot, MAX_GROUP_DEVICES, rankExecutors,
  type DevicePayload, type DevicePresence, type RosterDevice, type SyncEnvelope, type VaultKeys,
} from "@media-track/workflow/sync";
import type { SyncDeviceRole, SyncGroupView } from "../sync-types";
import { loadEnabledConnectorsWithSecrets } from "../connector-registry";
import { hasUsableCredential, portableDriveKey } from "./drive-policy";

export interface PresenceCache { supported: boolean; serverTime: number; fetchedAtMs: number; devices: DevicePresence[] }
interface DeviceIdentity { deviceId: string; deviceLabel: string; role: SyncDeviceRole; joinedAt: number }

export const platformKind = () => process.env.MEDIA_TRACK_PLATFORM_KIND === "mobile" ? "mobile" as const
  : process.env.MEDIA_TRACK_DESKTOP === "1" ? "desktop" as const : "server" as const;

export function deviceProfile(row?: SyncStateRow): DevicePayload | null {
  if (row?.coll !== "device") return null;
  try {
    const envelope = JSON.parse(row.envelopeJson) as SyncEnvelope<DevicePayload> | null;
    const profile = envelope?.deleted === false ? envelope.payload : null;
    return profile?.v === 1 && profile.deviceId === row.logicalKey && typeof profile.label === "string" &&
      (profile.role === "primary" || profile.role === "follower") &&
      (profile.platformKind === "server" || profile.platformKind === "desktop" || profile.platformKind === "mobile") &&
      Number.isSafeInteger(profile.joinedAt) && profile.routingProtocol === 1 && Array.isArray(profile.acquireTargets) &&
      profile.acquireTargets.every(target => typeof target?.driveKey === "string" && Array.isArray(target.channels) &&
        target.channels.every((channel: unknown) => typeof channel === "string")) ? profile : null;
  } catch { return null; }
}

export function baseProfile(config: DeviceIdentity): DevicePayload {
  return { v: 1, deviceId: config.deviceId, label: config.deviceLabel, role: config.role,
    platformKind: platformKind(), acquireTargets: [], routingProtocol: 1, joinedAt: config.joinedAt };
}

export async function localDeviceProfile(repo: WorkflowRepository, accountId: string, config: DeviceIdentity): Promise<DevicePayload> {
  const profile = baseProfile(config);
  if (profile.role !== "primary" || profile.platformKind === "mobile") return profile;
  const runtime = await import("../workflow-runtime");
  const settings = runtime.getAccountScopedSettings(accountId, repo);
  if (await runtime.acquireLlmPreflightError({ settings })) return profile;
  const [drives, connectors, prowlarr] = await Promise.all([
    repo.listConnectedStorages(accountId), loadEnabledConnectorsWithSecrets(repo, accountId), runtime.getProwlarrConfig(settings),
  ]);
  const supported = new Set(connectors.flatMap(({ item }) => item.manifest.capabilities.media));
  if (prowlarr.baseURL && prowlarr.apiKey) supported.add("magnet");
  return { ...profile, acquireTargets: drives.flatMap(drive => {
    if (drive.status !== "active" || !hasUsableCredential(drive.provider, drive.payload)) return [];
    const driveKey = portableDriveKey(drive.provider, drive.providerUid);
    const channels = discoveryChannelsForStorageBrand(drive.provider).filter(channel => supported.has(channel)).sort();
    return driveKey && channels.length ? [{ driveKey, channels }] : [];
  }).sort((a, b) => a.driveKey.localeCompare(b.driveKey)) };
}

export const estimatedServerTime = (presence?: PresenceCache | null) => presence
  ? presence.serverTime + Math.max(0, Date.now() - presence.fetchedAtMs) : Date.now();

export async function buildRoster(input: {
  keys: VaultKeys; rows: readonly SyncStateRow[]; self: DevicePayload; presence: PresenceCache | null;
  patrolHolder: string | null; selfOnline?: boolean;
}): Promise<{ roster: RosterDevice[]; group: SyncGroupView }> {
  const { keys, rows, self, presence, patrolHolder, selfOnline } = input;
  const now = estimatedServerTime(presence);
  const profiles = new Map(rows.flatMap(row => { const profile = deviceProfile(row); return profile ? [[profile.deviceId, profile]] : []; }));
  if (profiles.get(self.deviceId)?.evictedAt == null) profiles.set(self.deviceId, self);
  const presenceBySlot = new Map(presence?.devices.map(d => [d.slot, d]));
  const seenSlots = new Set<string>();
  const roster = await Promise.all([...profiles.values()].map(async (profile): Promise<RosterDevice> => {
    const slot = await deriveDeviceSlot(keys.kId, profile.deviceId);
    seenSlots.add(slot);
    const observed = presenceBySlot.get(slot);
    const evictedAt = profile.evictedAt ?? observed?.evictedAt;
    const tier = selfOnline && profile.deviceId === self.deviceId && evictedAt == null ? "online" : classifyDevicePresence(observed?.lastSeenAt, now);
    return { ...profile, ...(evictedAt != null ? { evictedAt } : {}), slot, online: evictedAt == null && tier === "online",
      presence: tier, lastSeenAt: observed?.lastSeenAt ?? null, holdsPatrol: evictedAt == null && profile.deviceId === patrolHolder };
  }));
  for (const observed of presenceBySlot.values()) {
    if (seenSlots.has(observed.slot) || observed.evictedAt != null) continue;
    const tier = classifyDevicePresence(observed.lastSeenAt, now);
    roster.push({ v: 1, deviceId: `slot:${observed.slot}`, label: "同步组设备", platformKind: "server", role: "follower",
      acquireTargets: [], routingProtocol: 1, joinedAt: observed.createdAt, slot: observed.slot,
      online: tier === "online", presence: tier, lastSeenAt: observed.lastSeenAt, holdsPatrol: false });
  }
  const preferred = new Set(self.acquireTargets.map(t => rankExecutors(t.driveKey, roster)[0]?.deviceId));
  for (const device of roster) for (const target of device.acquireTargets) preferred.add(rankExecutors(target.driveKey, roster)[0]?.deviceId);
  const liveCount = presence?.supported ? presence.devices.filter(d => d.evictedAt == null).length : roster.filter(d => d.evictedAt == null).length;
  return { roster, group: { devices: roster.map(d => ({ deviceId: d.deviceId, label: d.label, platformKind: d.platformKind, role: d.role,
    isSelf: d.deviceId === self.deviceId, canAcquire: d.evictedAt == null && d.acquireTargets.length > 0,
    holdsPatrol: d.holdsPatrol, isPreferredExecutor: preferred.has(d.deviceId), presence: d.presence,
    lastSeenAt: d.lastSeenAt, registered: presenceBySlot.get(d.slot)?.evictedAt === null, evicted: d.evictedAt != null })),
    liveCount, maxDevices: MAX_GROUP_DEVICES, full: liveCount >= MAX_GROUP_DEVICES, presenceSupported: presence?.supported ?? false } };
}