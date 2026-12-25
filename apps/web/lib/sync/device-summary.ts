import { classifyDevicePresence, MAX_GROUP_DEVICES, PRESENCE_ONLINE_WINDOW_MS,
  type Access, type PresenceTier, type Role } from "@media-track/workflow/sync";

export interface DeviceSource {
  scope: string;
  revision: number;
  surface: "nas" | "desktop" | "mobile";
  phase: string;
  enabled: boolean;
  localLabel: string;
  role: Role;
  access: Access;
  online: boolean;
  upgradeRequired?: boolean;
  observedAt: number | null;
  serverNow: number;
  lastSuccessAt: number | null;
  passEnd: number | null;
  hostExpired?: boolean;
  purgeAt?: number | null;
  accountState?: string;
  mayBill: boolean;
  mayRequestOwnDeletion: boolean;
  legacy?: boolean;
  deletionPending?: boolean;
  hasCinema?: boolean;
  hasLocalLibrary?: boolean;
  hasLocalDrives?: boolean;
  draining?: boolean;
  needsEmail?: boolean;
  preparingActive?: boolean;
  syncProgress?: { pulled: number; hasMore: boolean };
  preparingError?: string;
  devices?: { slot: string; role: Role; kind: string; self: boolean; lastSeenAt: number; ownerVerified?: boolean }[];
}

export type DeviceRow = {
  label: string; kind: string; role: Role; self: boolean; presence: PresenceTier;
};

export function deviceLabel(kind: string, index: number) {
  let type = "电脑";
  if (kind === "nas") type = "NAS";
  else if (kind === "mobile") type = "手机";
  else if (kind === "tv") type = "电视";
  return index > 0 ? type + " " + index : type;
}

/** Only this projection crosses the persistent shell / activity boundary.
 * No control session, email, device slot, order, drive or account identifiers. */
export function deviceSummary(source: DeviceSource) {
  const { access, enabled, role, phase, surface, localLabel, lastSuccessAt, observedAt, serverNow } = source;
  const locked = access.view === "locked";
  const expired = access.view === "solo" && access.scope === "current-host" && source.hostExpired === true ||
    locked && access.cause === "expired";
  const fresh = !source.upgradeRequired && source.online && observedAt !== null && serverNow >= observedAt - 60_000 &&
    serverNow - observedAt <= PRESENCE_ONLINE_WINDOW_MS;
  const active = !source.upgradeRequired && enabled && phase === "mounted" && access.view === "cinema" && access.role === role && access.until > serverNow;
  const devices = !locked && enabled ? source.devices ?? [] : [];
  const used = devices.length;
  const roster: DeviceRow[] = devices.map((d, i) => ({
    label: d.self ? localLabel : deviceLabel(d.kind, i + 1), self: d.self, kind: d.kind, role: d.role,
    presence: active && fresh ? classifyDevicePresence(d.lastSeenAt, serverNow) : "unknown" as const,
  })).sort((a, b) => Number(b.self) - Number(a.self));
  const holder = source.mayRequestOwnDeletion;
  const readyHost = active && fresh && surface !== "mobile" && role === "host" && !source.draining &&
    roster.some(d => d.self && d.role === "host") && (source.passEnd ?? 0) > serverNow;
  return {
    scope: source.scope, revision: source.revision, phase, enabled, surface, localLabel, role,
    access, lastSuccessAt, observedAt, serverNow, fresh, active, expired, roster, used, limit: MAX_GROUP_DEVICES,
    passEnd: source.passEnd, purgeAt: source.purgeAt ?? null, accountState: source.accountState,
    deletionPending: !!source.deletionPending, legacy: !!source.legacy, hasCinema: !!source.hasCinema, hasLocalLibrary: !!source.hasLocalLibrary,
    hasLocalDrives: !!source.hasLocalDrives, needsEmail: !!source.needsEmail, draining: !!source.draining,
    ...(source.syncProgress && Number.isSafeInteger(source.syncProgress.pulled) && source.syncProgress.pulled >= 0 &&
      typeof source.syncProgress.hasMore === "boolean" && {
        syncProgress: { pulled: source.syncProgress.pulled, hasMore: source.syncProgress.hasMore },
      }),
    ...(source.preparingActive ? { preparingActive: true } : {}),
    ...(source.upgradeRequired ? { upgradeRequired: true } : {}),
    ...(source.preparingError ? { preparingError: source.preparingError } : {}),
    holder, mayBill: surface !== "mobile" && holder && source.mayBill,
    canIssue: readyHost && used < MAX_GROUP_DEVICES,
    canAddTv: readyHost,
  };
}

export type DeviceSummary = ReturnType<typeof deviceSummary>;
export const CLIENT_UPGRADE_MESSAGE = "需要更新客户端后继续同步";

export function deviceWarning(s: DeviceSummary): "soon" | "expired" | null {
  if (!s.enabled || s.surface === "mobile" || s.phase !== "mounted" || s.role !== "host") return null;
  if (s.expired && s.access.view === "solo") return "expired";
  const remaining = (s.passEnd ?? 0) - s.serverNow;
  return s.active && s.fresh && remaining > 0 && remaining <= 7 * 86_400_000 ? "soon" : null;
}

/** The scope is captured at request start. An operation may itself install
 * a new partition, but a previous partition's late response cannot do so. */
export function newerSummary(current: DeviceSummary, incoming: DeviceSummary, requestedScope: string) {
  return current.scope !== requestedScope || incoming.revision < current.revision ? current : incoming;
}
