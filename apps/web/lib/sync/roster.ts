import { createHash } from "node:crypto";
import { discoveryChannelsForStorageBrand, fetchDiscoveryJson, normalizeDiscoveryBaseUrl, type DiscoveryMediaChannel, type SyncStateRow, type WorkflowRepository } from "@media-track/workflow";
import {
  cinemaExecutors, classifyDevicePresence, type CinemaPolicy, deriveDeviceSlot, MAX_GROUP_DEVICES, rankExecutors,
  type DevicePayload, type DevicePresence, type RosterDevice, type SyncEnvelope, type VaultKeys,
} from "@media-track/workflow/sync";
import type { SyncDeviceRole, SyncGroupView } from "../sync-types";
import { installedCapabilities, loadEnabledConnectorsWithSecrets, probeSource } from "../connector-registry";
import { hasUsableCredential, portableDriveKey } from "./drive-policy";

export interface PresenceCache { supported: boolean; serverTime: number; fetchedAtMs: number; devices: DevicePresence[] }
interface DeviceIdentity { deviceId: string; deviceLabel: string; role: SyncDeviceRole; joinedAt: number; cinema?: CinemaPolicy }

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
  const role = config.cinema ? (config.deviceId === config.cinema.hostId ? "primary" : "follower") : config.role;
  return { v: 1, deviceId: config.deviceId, label: config.deviceLabel, role, cinemaProtocol: 1,
    platformKind: platformKind(), acquireTargets: [], routingProtocol: 1, joinedAt: config.joinedAt };
}

// Probe a standby only when it could actually take work. A stored manifest
// proves configuration, not connectivity after the home server loses power.
const readiness = new Map<string, { digest: string; until: number; channels: Set<DiscoveryMediaChannel> }>();
async function reachableChannels(deviceId: string, connectors: Awaited<ReturnType<typeof loadEnabledConnectorsWithSecrets>>,
  prowlarr: { baseURL?: string | undefined; apiKey?: string | undefined }) {
  const digest = createHash("sha256").update(JSON.stringify([connectors.map(c => [c.item.id, c.item.rev, c.item.baseUrl, c.bearerToken]), prowlarr])).digest("hex");
  const cached = readiness.get(deviceId);
  if (cached?.digest === digest && cached.until > Date.now()) return cached.channels;
  const channels = new Set<DiscoveryMediaChannel>();
  const probes = connectors.map(async binding => {
    const { item } = binding;
    // A JSON mapping has no manifest endpoint. Never send a made-up search
    // (or its key) to infer readiness for an unattended host takeover.
    const media = installedCapabilities(item).media;
    if (item.definition || !media.length) return;
    const response = await probeSource(item.baseUrl, item.driver, binding, {
      ...(item.networkClass ? { expectedNetworkClass: item.networkClass } : {}),
    });
    if (response.ok) for (const channel of response.manifest.capabilities.media) {
      if (media.includes(channel)) channels.add(channel);
    }
  });
  if (prowlarr.baseURL && prowlarr.apiKey) {
    const { baseURL, apiKey } = prowlarr;
    probes.push((async () => {
      const base = normalizeDiscoveryBaseUrl(baseURL);
      const result = await fetchDiscoveryJson(base + "/api/v1/system/status", { timeoutMs: 4000, maxBytes: 64 * 1024,
        expectedOrigin: new URL(base).origin, authHeader: { name: "X-Api-Key", value: apiKey } });
      if (typeof result === "object" && result && "version" in result && typeof result.version === "string") channels.add("magnet");
    })());
  }
  await Promise.allSettled(probes);
  readiness.set(deviceId, { digest, until: Date.now() + 60_000, channels });
  return channels;
}

export async function localDeviceProfile(repo: WorkflowRepository, accountId: string, config: DeviceIdentity,
  verifyStandby = false): Promise<DevicePayload> {
  const profile = baseProfile(config);
  const standby = config.cinema?.standbyIds.includes(profile.deviceId);
  if (profile.platformKind === "mobile" || (profile.role !== "primary" && !standby)) return profile;
  const runtime = await import("../workflow-runtime");
  const settings = runtime.getAccountScopedSettings(accountId, repo);
  if (await runtime.acquireLlmPreflightError({ settings })) return profile;
  const [drives, connectors, prowlarr] = await Promise.all([
    repo.listConnectedStorages(accountId), loadEnabledConnectorsWithSecrets(repo, accountId), runtime.getProwlarrConfig(settings),
  ]);
  const verify = standby && verifyStandby && !runtime.isFakeWorkflowAdapter();
  const supported = verify ? await reachableChannels(config.deviceId, connectors, prowlarr)
    : new Set(connectors.flatMap(({ item }) => installedCapabilities(item).media));
  if (!verify && prowlarr.baseURL && prowlarr.apiKey) supported.add("magnet");
  // A primary accepts explicit orders on its signed-in drives even without
  // installed sources. Standbys still need a reachable home source to take over.
  const publicLookup = profile.role === "primary" && runtime.canUseExaMcp();
  return { ...profile, acquireTargets: drives.flatMap(drive => {
    if (drive.status !== "active" || !hasUsableCredential(drive.provider, drive.payload)) return [];
    const driveKey = portableDriveKey(drive.provider, drive.providerUid);
    const channels = discoveryChannelsForStorageBrand(drive.provider).filter(channel => publicLookup || supported.has(channel)).sort();
    return driveKey && channels.length ? [{ driveKey, channels }] : [];
  }).sort((a, b) => a.driveKey.localeCompare(b.driveKey)) };
}

export const estimatedServerTime = (presence?: PresenceCache | null) => presence
  ? presence.serverTime + Math.max(0, Date.now() - presence.fetchedAtMs) : Date.now();

export async function buildRoster(input: {
  keys: VaultKeys; rows: readonly SyncStateRow[]; self: DevicePayload; presence: PresenceCache | null;
  patrolHolder: string | null; selfOnline?: boolean; cinema?: CinemaPolicy | undefined;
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
  const executors = cinemaExecutors(roster, input.cinema);
  const preferred = new Set<string>();
  for (const device of executors) for (const target of device.acquireTargets) {
    const first = rankExecutors(target.driveKey, executors)[0];
    if (first) preferred.add(first.deviceId);
  }
  const liveCount = presence?.supported ? presence.devices.filter(d => d.evictedAt == null).length : roster.filter(d => d.evictedAt == null).length;
  return { roster: executors, group: { devices: roster.map(d => ({ deviceId: d.deviceId, label: d.label, platformKind: d.platformKind,
    role: input.cinema ? (input.cinema.hostId === d.deviceId ? "primary" : "follower") : d.role,
    supportsHandoff: d.cinemaProtocol === 1 && d.platformKind !== "mobile",
    isSelf: d.deviceId === self.deviceId, canAcquire: d.evictedAt == null && d.acquireTargets.length > 0,
    holdsPatrol: d.holdsPatrol, isPreferredExecutor: preferred.has(d.deviceId), presence: d.presence,
    lastSeenAt: d.lastSeenAt, registered: presenceBySlot.get(d.slot)?.evictedAt === null, evicted: d.evictedAt != null })),
    liveCount, maxDevices: MAX_GROUP_DEVICES, full: liveCount >= MAX_GROUP_DEVICES, presenceSupported: presence?.supported ?? false } };
}
