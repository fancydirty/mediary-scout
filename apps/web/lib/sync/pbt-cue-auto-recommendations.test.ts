import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, cinemaPreferenceKey, hashSyncEnvelope, isCueAutoRecommendationsKey, resolveCueAutoRecommendations, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, readCueAutoRecommendations } from "../feed/cue-auto-recommendations";
import { canSetCueAutoRecommendations } from "./access";
import { wireHash } from "./projection";
import { RepositorySyncAdapter } from "./repository-adapter";
import { managedSession } from "./v2-access";

const accountId = "acct_default";
const hostSlot = "h".repeat(43), deskSlot = "d".repeat(43), phoneSlot = "p".repeat(43);
type Seat = { repo: SqliteWorkflowRepository; slot: string; role: "host" | "viewer"; cursor: number };
const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

function seat(slot: string, role: Seat["role"]): Seat {
  const db = new Database(":memory:");
  opened.push(db);
  return { repo: new SqliteWorkflowRepository(db), slot, role, cursor: 0 };
}
const adapter = (s: Seat) => new RepositorySyncAdapter(s.repo, accountId, s.slot,
  { managed: { role: s.role, surface: s.role === "host" ? "nas" : "desktop", now: Date.now } });

/** One sync cycle's upload: the seat's own dirty cue_auto_recommendations record. */
async function upload(s: Seat): Promise<{ envelope: SyncEnvelope; rev: number }[]> {
  const sync = adapter(s);
  await sync.loadCheckpoint();
  const dirty = (await sync.listDirtyRecords()).filter(r => r.coll === "setting" && isCueAutoRecommendationsKey(r.envelope.logicalKey));
  const sent = [];
  for (const record of dirty) {
    expect(record.envelope.logicalKey).toBe(cinemaPreferenceKey(s.slot, "cue_auto_recommendations"));
    expect(record.envelope.deviceId).toBe(s.slot);
    const rev = record.remoteRev + 1;
    await sync.markPushed({ coll: "setting", logicalKey: record.envelope.logicalKey, remoteRev: rev, pushedHash: record.localHash });
    sent.push({ envelope: record.envelope, rev });
  }
  return sent;
}

/** One sync cycle's download of peer records. */
async function deliver(s: Seat, records: { envelope: SyncEnvelope; rev: number }[]) {
  const sync = adapter(s);
  const checkpoint = await sync.loadCheckpoint();
  await sync.applyRemoteBatch({ checkpoint: { ...checkpoint, cursor: ++s.cursor }, blobs: [], workspaceConflicts: [],
    records: await Promise.all(records.map(async ({ envelope, rev }) => {
      const hash = await hashSyncEnvelope(envelope);
      const prior = await sync.getLocalRecord("setting", envelope.logicalKey);
      return { coll: "setting" as const, remoteRev: rev, envelope, localHash: hash, pushedHash: hash, expectedLocalHash: prior?.localHash ?? null };
    })) });
}

const effective = (s: Seat) => readCueAutoRecommendations(s.repo, accountId);

/** The viewer's local view of the current host (epoch 4) and its signed patrol ticket. */
async function hostTicketOnViewer(s: Seat, extra: Record<string, unknown>) {
  const prior = JSON.parse(await s.repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY) ?? "{}") as Record<string, unknown>;
  await s.repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ ...prior, deviceId: s.slot, configGeneration: 4,
    cinema: { hostId: hostSlot, standbyIds: [], rev: 4, times: [] } }));
  const envelopeJson = canonicalJsonStringify({ logicalKey: "patrol", deviceId: hostSlot, hlc: advanceHlcLocal(null, Date.now(), hostSlot),
    deleted: false, payload: { holderDeviceId: hostSlot, hostEpoch: 4, expiresAt: Date.now() + 60_000, orderId: "o", ...extra } });
  const hash = wireHash(envelopeJson);
  await s.repo.upsertSyncStateRecord!({ accountId, coll: "lease", logicalKey: "patrol", remoteRev: 7, localHash: hash, pushedHash: hash,
    envelopeJson, updatedAt: new Date().toISOString() });
}

describe("a desktop viewer publishes its seat record only after the host negotiated the Worker rule", () => {
  function managedRepo(role: "host" | "viewer", ticket: Record<string, unknown> | null) {
    const service = {
      attached: true, role, start: async () => {},
      decision: async () => ({ access: { view: "cinema", role, until: Date.now() + 60_000, epoch: 4 }, mayBill: false,
        mayRequestOwnDeletion: false, mayDispatch: true, mayWriteLocalDrive: true, mayRunCinemaJobs: role === "host" }),
      modelHost: () => ({ slot: hostSlot, epoch: 4, device: role === "host" ? hostSlot : deskSlot }),
    };
    return { [managedSession]: service,
      getSyncStateRecord: async () => ticket && { accountId, coll: "lease", logicalKey: "patrol", remoteRev: 3, localHash: "x", pushedHash: "x",
        envelopeJson: JSON.stringify({ logicalKey: "patrol", deviceId: hostSlot, hlc: "h", deleted: false, payload: ticket }) },
    } as unknown as WorkflowRepository;
  }
  const ticket = { holderDeviceId: hostSlot, hostEpoch: 4, expiresAt: Date.now() + 60_000, orderId: "o" };

  it("allows the host and standalone installs, and a viewer only with cuePreferenceVersion 1 from the current host", async () => {
    expect(await canSetCueAutoRecommendations(accountId, managedRepo("host", null))).toBe(true);
    expect(await canSetCueAutoRecommendations(accountId, managedRepo("viewer", { ...ticket, cuePreferenceVersion: 1 }))).toBe(true);
    expect(await canSetCueAutoRecommendations(accountId, managedRepo("viewer", ticket))).toBe(false);
    expect(await canSetCueAutoRecommendations(accountId, managedRepo("viewer", { ...ticket, cuePreferenceVersion: 1, hostEpoch: 3 }))).toBe(false);
    expect(await canSetCueAutoRecommendations(accountId, managedRepo("viewer", null))).toBe(false);
    expect(await canSetCueAutoRecommendations(accountId, seat(hostSlot, "host").repo)).toBe(true);
  });
});

describe("a queued viewer switch never stalls the same sync batch after a host handoff or downgrade", () => {
  it("holds cue_auto_recommendations while the live ticket lacks cuePreferenceVersion 1, and still sends progress", async () => {
    const desk = seat(deskSlot, "viewer");
    await hostTicketOnViewer(desk, { cuePreferenceVersion: 1 });
    await desk.repo.setAccountSetting(accountId, CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
    // The successor host (same epoch here, worst case) never negotiated the rule.
    await hostTicketOnViewer(desk, {});
    await desk.repo.upsertPlaybackProgress!({ accountId, mediaType: "movie", tmdbId: 765, seasonNumber: 0, episodeNumber: 0,
      positionTicks: 4_200_000_000, durationTicks: 56_000_000_000, played: false, playCount: 0, lastPlayedAt: "2026-12-30T10:10:00.000Z" });
    const dirty = async () => {
      const sync = adapter(desk);
      await sync.loadCheckpoint();
      return (await sync.listDirtyRecords()).map(r => r.coll + ":" + r.envelope.logicalKey);
    };
    const mine = "setting:" + cinemaPreferenceKey(deskSlot, "cue_auto_recommendations");
    const held = await dirty();
    expect(held).not.toContain(mine);
    expect(held.some(key => key.startsWith(`progress:personal:${deskSlot}:`))).toBe(true);
    // Still queued locally: it goes out as soon as the current host negotiates again.
    expect(await effective(desk)).toBe(false);
    await hostTicketOnViewer(desk, { cuePreferenceVersion: 1 });
    expect(await dirty()).toContain(mine);
    // A ticket from another epoch never counts.
    await hostTicketOnViewer(desk, { cuePreferenceVersion: 1, hostEpoch: 3 });
    expect(await dirty()).not.toContain(mine);
  });

  it("never lets a cleared seat's tombstone or a bare key mask a live seat's choice in the household view", async () => {
    const host = seat(hostSlot, "host");
    const at = Date.now();
    const deskOff = { logicalKey: cinemaPreferenceKey(deskSlot, "cue_auto_recommendations"), deviceId: deskSlot,
      hlc: advanceHlcLocal(null, at, deskSlot), deleted: false, payload: { value: "0" } } as SyncEnvelope;
    const phoneTomb = { logicalKey: cinemaPreferenceKey(phoneSlot, "cue_auto_recommendations"), deviceId: phoneSlot,
      hlc: advanceHlcLocal(null, at + 5_000, phoneSlot), deleted: true, payload: null } as SyncEnvelope;
    await deliver(host, [{ envelope: deskOff, rev: 1 }]);
    expect(await effective(host)).toBe(false);
    await deliver(host, [{ envelope: phoneTomb, rev: 1 }]);
    expect(await effective(host)).toBe(false);
    expect(resolveCueAutoRecommendations([deskOff, phoneTomb])).toBe(false);
    // Only tombstones left: back to the default.
    await deliver(host, [{ envelope: { ...deskOff, hlc: advanceHlcLocal(null, at + 9_000, deskSlot), deleted: true, payload: null }, rev: 2 }]);
    expect(await effective(host)).toBe(true);
  });
});

describe("自动选片推荐 converges across the host, a desktop viewer and a phone", () => {
  it("defaults on, then follows the newest seat by HLC everywhere without cross-seat writes", async () => {
    const host = seat(hostSlot, "host"), desk = seat(deskSlot, "viewer");
    expect(await effective(host)).toBe(true);
    expect(await effective(desk)).toBe(true);
    expect(await upload(host)).toEqual([]);

    // ① The host switches off; the desktop viewer receives it and hides the picks.
    await host.repo.setAccountSetting(accountId, CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
    const hostOff = await upload(host);
    expect(hostOff).toHaveLength(1);
    await deliver(desk, hostOff);
    expect(await desk.repo.getAccountSetting(accountId, CUE_AUTO_RECOMMENDATIONS_SETTING_KEY)).toBe("0");
    expect(await effective(desk)).toBe(false);
    // Merely receiving the value never makes the viewer an author.
    expect(await upload(desk)).toEqual([]);

    // ② A phone seat switches back on; both computers converge.
    const phoneOn = { envelope: { logicalKey: cinemaPreferenceKey(phoneSlot, "cue_auto_recommendations"), deviceId: phoneSlot,
      hlc: advanceHlcLocal(hostOff[0]!.envelope.hlc, Date.now(), phoneSlot),
      deleted: false, payload: { value: "1" } } as SyncEnvelope, rev: 1 };
    await deliver(host, [phoneOn]);
    await deliver(desk, [phoneOn]);
    expect(await effective(host)).toBe(true);
    expect(await effective(desk)).toBe(true);
    expect(await upload(host)).toEqual([]);
    expect(await upload(desk)).toEqual([]);

    // ③ The desktop viewer switches off under its own seat; host and phone follow.
    await hostTicketOnViewer(desk, { cuePreferenceVersion: 1 });
    await desk.repo.setAccountSetting(accountId, CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, "0");
    const deskOff = await upload(desk);
    expect(deskOff).toHaveLength(1);
    await deliver(host, deskOff);
    expect(await effective(host)).toBe(false);
    expect(resolveCueAutoRecommendations([hostOff[0]!.envelope, phoneOn.envelope, deskOff[0]!.envelope])).toBe(false);

    // An older record arriving late does not override the newer choice.
    await deliver(desk, [phoneOn]);
    expect(await effective(desk)).toBe(false);
  });
});
