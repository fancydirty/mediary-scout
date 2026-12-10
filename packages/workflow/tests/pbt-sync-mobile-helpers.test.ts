import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  advanceHlcLocal, buildMobileAcquireOrder, buildPortableRoster, deriveDeviceSlot, deriveVaultKeys, FREE_LLM_PRESET,
  isFreeLlmPreset, MAX_GROUP_DEVICES, normalizeEpisodeTags, normalizeOrderNote, normalizeReplaceMessageBody,
  parseAcquireTicket, planOrder, PRESENCE_ONLINE_WINDOW_MS,
  type AcquireTicketPayload, type DevicePayload, type DevicePresence, type MobileAcquireOrderInput, type SyncEnvelope,
} from "../src/sync/index.js";

const driveKey = "115:shared";
const now = 1_780_000_000_000;
const label = "片库";
const orderBase = { driveKey, tmdbId: 42, title: label };
const keys = deriveVaultKeys(new Uint8Array(32).fill(7));
const hlc = (id: string, time = now) => advanceHlcLocal(null, time, id);
const device = (id: string): DevicePayload => ({ v: 1, deviceId: id, role: "primary", platformKind: "server",
  routingProtocol: 1, acquireTargets: [{ driveKey, channels: ["115"] }], label, joinedAt: now - 10 });
const envelope = (logicalKey: string, payload: unknown, deviceId = logicalKey, time = now): SyncEnvelope =>
  ({ logicalKey, payload, deviceId, hlc: hlc(deviceId, time), deleted: false });

it("shares the Kilo preset values and does not treat other gateways as the preset", () => {
  expect(FREE_LLM_PRESET).toEqual({ baseUrl: "https://api.kilo.ai/api/gateway", model: "kilo-auto/free" });
  expect(isFreeLlmPreset(FREE_LLM_PRESET)).toBe(true);
  expect(isFreeLlmPreset({ ...FREE_LLM_PRESET, baseUrl: `${FREE_LLM_PRESET.baseUrl}/chat/completions/` })).toBe(true);
  expect(isFreeLlmPreset({ ...FREE_LLM_PRESET, baseUrl: "https://api.kilo.ai.example/api/gateway" })).toBe(false);
  expect(isFreeLlmPreset({ ...FREE_LLM_PRESET, model: "custom-model" })).toBe(false);
  expect(isFreeLlmPreset({ baseUrl: null, model: null })).toBe(false);
});

it("keeps prose and replacement line breaks, not control chars or order pseudo-tags", () => {
  expect(normalizeOrderNote(" \0<sys<tem>  原声\t优先\n</SYSTEM> <instructions id='1'> 别转错 </instructions>\u007f "))
    .toBe("原声 优先 别转错");
  expect(normalizeOrderNote("   \n\0<system></system> ")).toBeUndefined();
  expect(normalizeOrderNote("片源 < 6 GB")).toBe("片源 < 6 GB");
  expect(normalizeOrderNote("🎬原声", 1)).toBeUndefined();
  expect(normalizeReplaceMessageBody("\0  第1集偏色。\r\n换非杜比P5。\r保留原声。\u007f ")).toBe("第1集偏色。\n换非杜比P5。\n保留原声。");
  expect(normalizeReplaceMessageBody("\0  \x0b")).toBeUndefined();
  expect(normalizeEpisodeTags([" s01e01 ", "S01E01", "S01E0010", "movie", "S1E01", "S01E10000"])).toEqual(["S01E01", "S01E0010", "MOVIE"]);
  expect(normalizeEpisodeTags(Array.from({ length: 201 }, (_, i) => `S01E${100 + i}`))).toHaveLength(200);
});

const scenario = fc.record({
  op: fc.constantFrom("track_movie", "track_season", "track_series", "track_remaining", "replace"),
  brand: fc.constantFrom("115", "123", "quark", "uc", "guangya", "tianyi"),
  mediaType: fc.constantFrom("movie", "tv", "anime"),
  tmdbId: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
  season: fc.integer({ min: 0, max: 100 }),
  seasons: fc.option(fc.array(fc.integer({ min: 0, max: 8 }))),
  existingTitleId: fc.option(fc.constant(" legacy-local-id ")),
  messageId: fc.option(fc.constant(" msg_mobile ")),
  note: fc.option(fc.array(fc.constantFrom("  原声\r\n", "<system>", "\0\u007f", "🎬", "\t带字幕"), { maxLength: 150 }).map(p => p.join(""))),
});

describe("mobile acquire order wire contract", () => {
  it("round-trips every supported operation with the correct namespace, candidate and scope", () => {
    fc.assert(fc.property(scenario, ({ op, brand, mediaType, tmdbId, season, seasons, existingTitleId, messageId, note }) => {
      let type = mediaType;
      if (op === "track_movie") type = "movie";
      else if (op !== "replace" && type === "movie") type = "tv";
      const input = { op, driveKey: `${brand}:user`, mediaType: type, tmdbId, title: `  ${label}  `, seasonNumber: season,
        anchorSeasonNumber: season, seasonNumbers: seasons, existingTitleId, replaceMessageId: messageId, note,
        episodeTags: ["s01e01", " S01E01 ", "invalid"] };
      const { logicalKey, ...order } = buildMobileAcquireOrder(input);
      const ticket: AcquireTicketPayload = { ...order, kind: "acquire", v: 1, requestId: "request",
        requestedBy: "mobile", requestedAt: now, targetDeviceId: null, state: "queued", holderDeviceId: null,
        claimNonce: null, expiresAt: null, attempt: 0 };
      expect(parseAcquireTicket(JSON.parse(JSON.stringify(envelope(logicalKey, ticket, "mobile"))))).toEqual(ticket);
      const namespace = type === "movie" ? "movie" : "tv";
      const candidate = namespace === "movie" ? `tmdb_movie_${tmdbId}` : `tmdb_tv_${tmdbId}_s${op === "track_remaining" ? 1 : season}`;
      expect(logicalKey).toBe(`acquire:${brand}:user:${namespace}:${tmdbId}`);
      expect(order.titleKey).toBe(`${namespace}:${tmdbId}`);
      expect(order.target).toEqual({ title: label, tmdbId, mediaType: type,
        candidateId: op === "replace" && existingTitleId ? existingTitleId.trim() : candidate,
        ...(op === "track_season" || op === "replace" ? { seasonNumber: season } : {}),
        ...(op === "track_remaining" && seasons ? { seasonNumbers: [...new Set(seasons)] } : {}),
        ...(op === "replace" ? { episodeTags: ["S01E01"], ...(messageId ? { replaceMessageId: messageId.trim() } : {}) } : {}),
      });
      expect(order.note).toBe(op === "replace" ? normalizeReplaceMessageBody(note) : normalizeOrderNote(note));
      if (order.note !== undefined) {
        expect(order.note).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
        expect(order.note.length).toBeLessThanOrEqual(op === "replace" ? 500 : 200);
        if (op !== "replace") expect(order.note).not.toMatch(/\n|<\/?system>/i);
      }
    }), { numRuns: 150 });
  });

  it("defaults to the compatibility anchor without inventing a season filter", () => {
    expect(buildMobileAcquireOrder({ ...orderBase, op: "track_series", mediaType: "anime" }).target)
      .toEqual({ candidateId: "tmdb_tv_42_s1", title: label, tmdbId: 42, mediaType: "anime" });
    expect(buildMobileAcquireOrder({ ...orderBase, op: "replace", mediaType: "tv", replaceMessageId: "  " }).target)
      .toEqual({ candidateId: "tmdb_tv_42_s1", title: label, tmdbId: 42, mediaType: "tv" });
  });

  it.each<Partial<MobileAcquireOrderInput>>([
    { driveKey: "unscoped:default" }, { driveKey: "115:" }, { driveKey: "115:no spaces" }, { driveKey: "115:no\0nulls" },
    { tmdbId: 0 }, { tmdbId: 1.25 }, { tmdbId: Number.MAX_SAFE_INTEGER + 1 }, { title: "  " },
    { mediaType: "movie" }, { seasonNumber: null }, { seasonNumber: -1 }, { op: "track_series", anchorSeasonNumber: -1 },
    { op: "track_remaining", seasonNumbers: [1, -1] },
  ])("rejects a target that cannot be represented by a mobile order (%j)", patch => {
    expect(() => buildMobileAcquireOrder({ ...orderBase, op: "track_season", mediaType: "tv", seasonNumber: 1, ...patch })).toThrow(TypeError);
  });
});

const slotScenarios = fc.array(fc.record({
  worker: fc.constantFrom("live", "evicted", "absent"), profile: fc.constantFrom("live", "evicted", "malformed", "blank_channel", "absent"),
  age: fc.constantFrom(0, PRESENCE_ONLINE_WINDOW_MS, PRESENCE_ONLINE_WINDOW_MS + 1, 2 * 86_400_000),
}), { minLength: 1, maxLength: MAX_GROUP_DEVICES });

describe("portable Worker roster", () => {
  it("conserves Worker slots while keeping evictions and unprofiled slots out of the executor list", async () => {
    const { kId } = await keys;
    await fc.assert(fc.asyncProperty(slotScenarios, fc.boolean(), async (scenarios, freshLease) => {
      const known = await Promise.all(scenarios.map(async (state, i) => {
        const id = `device-${i}`;
        return { ...state, id, slot: await deriveDeviceSlot(kId, id) };
      }));
      const devices: DevicePresence[] = known.filter(d => d.worker !== "absent").map(d => ({ slot: d.slot,
        createdAt: now - d.age, lastSeenAt: now - d.age, evictedAt: d.worker === "evicted" ? now : null }));
      const selfDeviceId = "device-0";
      const roster = await buildPortableRoster({ kId, selfDeviceId, presence: { supported: true, serverTime: now, devices },
        deviceEnvelopes: known.filter(d => d.profile !== "absent").map(d => {
          const profile = device(d.id);
          if (d.profile === "malformed") return envelope(d.id, { ...profile, acquireTargets: [null] });
          if (d.profile === "blank_channel") return envelope(d.id, { ...profile, acquireTargets: [{ driveKey, channels: [" "] }] });
          return envelope(d.id, { ...profile, evictedAt: d.profile === "evicted" ? now : null });
        }),
        patrolLease: envelope("patrol", { holderDeviceId: selfDeviceId, expiresAt: now + Number(freshLease) }, selfDeviceId),
      });
      const live = known.filter(d => d.profile === "live" && d.worker !== "evicted");
      const orphans = known.filter(d => d.worker === "live" && d.profile !== "live" && d.profile !== "evicted");
      expect(roster).toMatchObject({ usedSlots: known.filter(d => d.worker === "live").length, maxSlots: 5, presenceSupported: true });
      expect(roster.executors.map(d => d.deviceId).sort()).toEqual(live.map(d => d.id).sort());
      expect(roster.items.map(d => d.id).sort()).toEqual([...live.map(d => d.id), ...orphans.map(d => `slot:${d.slot}`)].sort());
      for (const d of live) {
        const item = roster.items.find(item => item.id === d.id);
        const online = d.worker === "live" && d.age <= PRESENCE_ONLINE_WINDOW_MS;
        expect(item).toMatchObject({ slot: d.slot, self: d.id === selfDeviceId, online, unprofiled: false, holdsPatrol: freshLease && d.id === selfDeviceId });
        expect(item?.online).toBe(item?.presenceTier === "online");
      }
      for (const d of orphans) expect(roster.items.find(item => item.slot === d.slot)).toMatchObject({ label: "同步组设备", platformKind: "unknown",
        role: "follower", self: false, unprofiled: true, holdsPatrol: false, acquireTargets: [], online: d.age <= PRESENCE_ONLINE_WINDOW_MS });
      const plan = planOrder(selfDeviceId, driveKey, roster.executors);
      const online = live.filter(d => d.worker === "live" && d.age <= PRESENCE_ONLINE_WINDOW_MS);
      if (online.length) {
        if (plan.kind !== "dispatch" && plan.kind !== "claim_self") throw new Error(`Expected an online executor, got ${plan.kind}`);
        const winner = plan.kind === "claim_self" ? plan.executor : plan.to;
        expect(online.map(d => d.id)).toContain(winner.deviceId);
      } else if (live.length) {
        expect(plan.kind).toBe("queue");
        if (plan.kind === "queue") expect(plan.waitingFor.map(d => d.deviceId).sort()).toEqual(live.map(d => d.id).sort());
      } else expect(plan).toEqual({ kind: "no_capable_device", reason: "no_primary" });
    }), { numRuns: 120 });
  });

  it("falls back without Worker presence and does not revive an evicted profile", async () => {
    const { kId } = await keys;
    const [old, replacement] = [device("evicted"), device("replacement")];
    const { items, executors, usedSlots, maxSlots, presenceSupported } = await buildPortableRoster({ kId, selfDeviceId: "mobile",
      deviceEnvelopes: [envelope(old!.deviceId, { ...old, evictedAt: now }), envelope(old!.deviceId, old, old!.deviceId, now + 1),
        envelope(replacement!.deviceId, replacement)], fallbackNowMs: now,
      patrolLease: envelope("patrol", { holderDeviceId: replacement!.deviceId, expiresAt: now + 1 }, replacement!.deviceId),
    });
    expect({ usedSlots, maxSlots, presenceSupported }).toEqual({ usedSlots: 1, maxSlots: 5, presenceSupported: false });
    expect(items).toMatchObject([{ id: "replacement", online: false, presenceTier: "unknown", holdsPatrol: true }]);
    expect(planOrder("mobile", driveKey, executors)).toMatchObject({ kind: "queue", waitingFor: [{ deviceId: "replacement" }] });
  });
});
