import type { RosterDevice } from "./routing.js";

/** The server's current pointer alone assigns work. An offline host queues
 * requests until it returns or the holder completes an explicit handoff. */
export function cinemaExecutorsV2(roster: readonly RosterDevice[], ownerSlot: string | null): RosterDevice[] {
  return roster.map(d => d.slot === ownerSlot && (d.platformKind === "server" || d.platformKind === "desktop") && (d.evictedAt === null || d.evictedAt === undefined)
    ? { ...d, role: "primary" } : { ...d, role: "follower", holdsPatrol: false, acquireTargets: [] });
}
