import { classifyDevicePresence, MAX_GROUP_DEVICES, PRESENCE_ONLINE_WINDOW_MS,
  type Access, type PresenceTier, type Role } from "@media-track/workflow/sync";

import type { SyncPass } from "../sync-types";

export interface DeviceSource extends SyncPass {
  scope: string;
  revision: number;
  subtitleRevision?: number;
  hostEndpointRevision?: number;
  detailsRevision?: string;
  viewerModelLabel?: string;
  surface: "nas" | "desktop" | "mobile";
  phase: string;
  enabled: boolean;
  localLabel: string;
  role: Role;
  access: Access;
  online: boolean;
  upgradeRequired?: boolean;
  observedAt: number | null;
  lastSuccessAt: number | null;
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
  devices?: (NamedDevice & { role: Role; self: boolean; lastSeenAt: number; ownerVerified?: boolean })[];
}

export type DeviceRow = {
  label: string; kind: string; role: Role; self: boolean; presence: PresenceTier;
};

type NamedDevice = { slot: string; kind: string; displayName?: string; self?: boolean };

const SURFACE_FALLBACK_LABELS: Record<DeviceSource["surface"], string> = {
  nas: "本机 NAS",
  mobile: "这台手机",
  desktop: "这台电脑",
};

function deviceKindLabel(kind: string): string {
  switch (kind) {
    case "nas": return "NAS";
    case "mobile": return "手机";
    case "tv": return "电视";
    default: return "电脑";
  }
}

const MAX_DISPLAY_LABEL_CODE_POINTS = 80;
const LINK_OR_CREDENTIAL = /@|\b[a-z][a-z0-9+.-]*:(?!\s)|\b(?:https?|ftp|file|data|javascript|vbscript|mailto|blob)\s*:|:\/\/|www\.|[\p{L}\p{N}-]+\.[\p{L}\p{N}-]+(?::\d+)?[/?#=]|\?[^=]*=|(?:authorization|(?:set-)?cookie|(?:access_|refresh_)?token|sig(?:nature)?|api[_-]?key|session|bearer|receipt)\s*[:=]/iu;
function normalizedName(value: string) {
  return value.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").trim();
}
function deviceComparisonKey(value: string) {
  return normalizedName(value).replace(/\s+/gu, " ");
}

export function safeDeviceName(value: unknown) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)) return;
  const name = value.trim();
  if ([...name].length > 48) return;
  const norm = normalizedName(value);
  const compact = norm.replace(/\s+/gu, "");
  if (!norm || LINK_OR_CREDENTIAL.test(norm) || /[\w-]{43}/.test(norm) || /[\w-]{43}/.test(compact)) return;
  return name;
}

// Reserve stable type labels, then unique approved names, before allocating
// suffixes. Probing successive five-digit values terminates even when two
// different slots have the same initial display code.
function allocateLabels(entries: { slot: string; kind: string; name: string | undefined }[]) {
  const ordered = [...entries].sort((a, b) => a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0);
  const labels = new Map<string, string>();
  const used = new Set<string>();
  const assign = (slot: string, name: string) => {
    used.add(deviceComparisonKey(name));
    labels.set(slot, name);
  };
  function distinguish(slot: string, base: string) {
    let hash = 2166136261;
    for (const char of slot) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    const head = [...base].slice(0, MAX_DISPLAY_LABEL_CODE_POINTS - 8).join("");
    let probe = hash >>> 0;
    let label: string;
    do {
      label = head + " · " + (probe++).toString(36).padStart(5, "0").slice(-5).toUpperCase();
    } while (used.has(deviceComparisonKey(label)));
    assign(slot, label);
  }
  const counts = new Map<string, number>();
  for (const { slot, kind, name } of ordered) {
    if (!name) distinguish(slot, kind);
    else {
      const key = deviceComparisonKey(name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const { slot, name } of ordered) {
    if (!name) continue;
    const key = deviceComparisonKey(name);
    if (counts.get(key) === 1 && !used.has(key)) assign(slot, name);
  }
  for (const { slot, name } of ordered) {
    if (name && !labels.has(slot)) distinguish(slot, name);
  }
  return labels;
}

export function deviceLabels(devices: readonly NamedDevice[], localLabel?: string) {
  return allocateLabels(devices.map(d => ({ slot: d.slot, kind: deviceKindLabel(d.kind),
    name: safeDeviceName(d.displayName) ?? (d.self ? safeDeviceName(localLabel) : undefined) })));
}

// A display discriminator, never a credential or a source of authority.
// Fold the entire opaque slot so neither a prefix nor its position is exposed.
export function deviceLabel(device: NamedDevice, localLabel?: string, peers: readonly NamedDevice[] = []) {
  const all = peers.some(p => p.slot === device.slot) ? peers : [...peers, device];
  return deviceLabels(all, localLabel).get(device.slot)!;
}

/** Only this projection crosses the persistent shell / activity boundary.
 * No control session, email, device slot, order, drive or account identifiers. */
export function deviceSummary(source: DeviceSource) {
  const { access, enabled, role, phase, surface, lastSuccessAt, observedAt, serverNow } = source;
  const localLabel = safeDeviceName(source.localLabel) ?? SURFACE_FALLBACK_LABELS[surface];
  const locked = access.view === "locked";
  const expired = access.view === "solo" && access.scope === "current-host" && source.hostExpired === true ||
    locked && access.cause === "expired";
  const fresh = !source.upgradeRequired && source.online && observedAt !== null && serverNow >= observedAt - 60_000 &&
    serverNow - observedAt <= PRESENCE_ONLINE_WINDOW_MS;
  const active = !source.upgradeRequired && enabled && phase === "mounted" && access.view === "cinema" && access.role === role &&
    access.until > serverNow && (source.passEnd === null || source.passEnd > serverNow);
  const devices = !locked && enabled ? source.devices ?? [] : [];
  const used = devices.length;
  const labels = deviceLabels(devices, localLabel);
  const roster: DeviceRow[] = devices.map(d => ({
    label: labels.get(d.slot)!, self: d.self, kind: d.kind, role: d.role,
    presence: active && fresh ? classifyDevicePresence(d.lastSeenAt, serverNow) : "unknown" as const,
  })).sort((a, b) => Number(b.self) - Number(a.self));
  const holder = source.mayRequestOwnDeletion;
  const readyHost = active && fresh && surface !== "mobile" && role === "host" && !source.draining &&
    roster.some(d => d.self && d.role === "host") && (source.passEnd ?? 0) > serverNow;
  return {
    scope: source.scope, revision: source.revision, phase, enabled, surface, localLabel, role,
    ...(source.detailsRevision && { detailsRevision: source.detailsRevision }),
    ...(active && source.subtitleRevision !== undefined && { subtitleRevision: source.subtitleRevision }),
    ...(active && Number.isSafeInteger(source.hostEndpointRevision) && { hostEndpointRevision: source.hostEndpointRevision }),
    ...(active && (role === "viewer" || role === "standby") && source.viewerModelLabel &&
      { viewerModelLabel: source.viewerModelLabel }),
    access, lastSuccessAt, observedAt, serverNow, fresh, active, expired, roster, used, limit: MAX_GROUP_DEVICES,
    passEnd: source.passEnd, purgeAt: source.purgeAt ?? null, accountState: source.accountState,
    ...(surface !== "mobile" && holder && validTrialEnd(source.trialEndsAt) && { trialEndsAt: source.trialEndsAt }),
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
    canIssue: readyHost && holder && used < MAX_GROUP_DEVICES,
    canAddTv: readyHost,
  };
}

export type DeviceSummary = ReturnType<typeof deviceSummary>;
export const CLIENT_UPGRADE_MESSAGE = "需要更新客户端后继续同步";
const DAY_MS = 86_400_000;

export function validTrialEnd(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isTrialOnly(s: SyncPass) {
  return validTrialEnd(s.trialEndsAt) && s.trialEndsAt > s.serverNow && s.passEnd === s.trialEndsAt;
}

const SHANGHAI_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});
const SHANGHAI_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
});

export function trialStatus(s: SyncPass) {
  if (!isTrialOnly(s)) return null;
  const remaining = s.trialEndsAt! - s.serverNow;
  if (remaining > 2 * DAY_MS) return `免费体验中 · 还剩 ${Math.ceil(remaining / DAY_MS)} 天`;
  if (remaining >= DAY_MS) return "免费体验还剩 2 天 · 购买时长后剩余时间自动顺延";
  const dayWord = SHANGHAI_DAY.format(s.serverNow) === SHANGHAI_DAY.format(s.trialEndsAt) ? "今天" : "明天";
  return `免费体验将在${dayWord} ${SHANGHAI_TIME.format(s.trialEndsAt)} 结束 · 本机功能不受影响`;
}

export function deviceWarning(s: DeviceSummary): "soon" | "expired" | null {
  if (!s.enabled || s.surface === "mobile" || s.phase !== "mounted" || s.role !== "host") return null;
  if (s.expired && s.access.view === "solo") return "expired";
  const remaining = (s.passEnd ?? 0) - s.serverNow;
  return s.active && s.fresh && remaining > 0 && remaining <= (isTrialOnly(s) ? 2 : 7) * DAY_MS ? "soon" : null;
}

/** The scope is captured at request start. An operation may itself install
 * a new partition, but a previous partition's late response cannot do so. */
export function newerSummary(current: DeviceSummary, incoming: DeviceSummary, requestedScope: string) {
  const older = incoming.revision < current.revision ||
    (incoming.revision === current.revision && incoming.serverNow < current.serverNow);
  return current.scope !== requestedScope || older ? current : incoming;
}
