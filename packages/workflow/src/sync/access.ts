import type { LeaseCheck } from "./device-lease.js";

export type Surface = "nas" | "desktop" | "mobile" | "portal";
export type Role = "standalone" | "host" | "viewer" | "standby";
export type Authority = "none" | "device" | "email" | "recent-owner";
type Locked = "expired" | "recheck" | "removed" | "needs-host" | "wiping" | "deleted";
type Account = "login" | "inactive" | "seats-full" | "confirm-merge";
export type Access =
  | { view: "solo"; scope: "local" | "current-host"; cloud: false }
  | { view: "cinema"; role: Exclude<Role, "standalone">; until: number; epoch: number }
  | { view: "locked"; cause: Locked }
  | { view: "account"; cause: Account };
export interface Decision {
  access: Access;
  mayBill: boolean;
  mayRequestOwnDeletion: boolean;
  mayDispatch: boolean;
  mayWriteLocalDrive: boolean;
  mayRunCinemaJobs: boolean;
  nextCheckAt?: number;
}
export interface SyncAccessInput {
  surface: Surface;
  role: Role;
  authority: Authority;
  account: boolean;
  exited?: boolean;
  purgePending?: boolean;
  status: "active" | Locked | Account;
  online: boolean;
  /** Verified session epoch and latest authoritative owner epoch. */
  epoch?: number;
  currentEpoch?: number;
  /** Trusted server time/high water, and the verified authorization cutoff. */
  now: number;
  until?: number;
  lease?: LeaseCheck["status"];
  /** The host adapter checks the short write ticket before each side effect. */
  writeTicket?: boolean;
}

function accessFor(i: SyncAccessInput): Access {
  const { status, surface, authority, role, epoch, until } = i;
  const local = surface === "nas" || surface === "desktop";
  if (surface === "portal") return { view: "account", cause: authority === "none" ? "login" : "inactive" };
  if (i.purgePending) return { view: "locked", cause: "wiping" };
  if (i.exited) return local ? { view: "solo", scope: "local", cloud: false } : { view: "account", cause: "login" };
  if (status === "deleted" || status === "wiping" || status === "removed") return { view: "locked", cause: status };
  if (role !== "host" && (status === "seats-full" || status === "confirm-merge" || status === "login" || status === "inactive")) {
    return { view: "account", cause: status };
  }
  if (role === "standalone") return local ? { view: "solo", scope: "local", cloud: false }
    : { view: "account", cause: i.account ? "inactive" : "login" };
  if (status === "needs-host") return { view: "locked", cause: status };
  if (authority === "none" || (surface === "mobile" && role !== "viewer") || (surface === "nas" && role !== "host") ||
      epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 1 || epoch !== i.currentEpoch) {
    return { view: "locked", cause: "recheck" };
  }
  const timed = until !== undefined && Number.isSafeInteger(until) && until > 0 && Number.isSafeInteger(i.now) && i.now >= 0;
  // A time cutoff retains a trusted clock anchor. Explicit denial/revocation
  // clears it and must never grant access to the host's working copy.
  if (i.lease === "lock" && (!timed || i.now < until)) return { view: "locked", cause: "recheck" };
  if (status !== "active" || i.lease !== "allow" || !timed || until <= i.now || (role === "host" && !i.online)) {
    return role === "host" ? { view: "solo", scope: "current-host", cloud: false }
      : { view: "locked", cause: status === "expired" ? "expired" : "recheck" };
  }
  return { view: "cinema", role, until, epoch };
}

export function evaluateSyncAccess(input: SyncAccessInput): Decision {
  const access = accessFor(input);
  const owner = input.account && !input.exited && input.status !== "deleted" &&
    (input.authority === "email" || input.authority === "recent-owner");
  const active = access.view === "cinema" && input.online;
  const jobs = active && access.role === "host" && input.writeTicket === true;
  return { access, mayRequestOwnDeletion: owner, mayBill: owner && input.surface !== "mobile",
    mayDispatch: active, mayWriteLocalDrive: access.view === "solo" || jobs, mayRunCinemaJobs: jobs,
    ...(access.view === "cinema" ? { nextCheckAt: access.until } : {}) };
}
