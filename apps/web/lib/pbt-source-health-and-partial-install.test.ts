import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as owner,
  InMemoryWorkflowRepository,
  type ConnectorChannel,
} from "@media-track/workflow";
import {
  CONNECTOR_REGISTRY_KEY,
  addOrUpdateConnector,
  listConnectorsForUi,
  readConnectorBindings,
  recheckConnector,
  recordConnectorSearchHealth,
  reprobeConnector,
  resetConnectorProbeRateLimitForTests,
  saveJsonSource,
  type ConnectorHealth,
} from "./connector-registry";
import { mediaProvider } from "./discovery-sources";
import { inspectCueSources, sourceSetupForDrive } from "./cue/source-setup";

vi.mock("server-only", () => ({}));

const shareBase: Record<Exclude<ConnectorChannel, "magnet">, string> = {
  "115": "https://115.com/s/Hit",
  quark: "https://pan.quark.cn/s/Hit",
  uc: "https://drive.uc.cn/s/Hit",
  guangya: "https://www.guangyapan.com/s/990000000000000000_Hit",
  "123": "https://www.123912.com/s/Hit-1",
  tianyi: "https://cloud.189.cn/t/Hit",
};

const providerForChannel = {
  quark: "quark",
  uc: "uc",
  tianyi: "tianyi",
  "115": "pan115",
  "123": "pan123",
  guangya: "guangya",
} as const;

type ShareDriveChannel = keyof typeof providerForChannel;

function validHit(channel: ConnectorChannel) {
  return channel === "magnet"
    ? { kind: "magnet" as const, title: "样片", infoHash: "a".repeat(40) }
    : { kind: "share" as const, brand: channel, title: "样片", url: shareBase[channel] };
}

async function withConnectorServer(
  capabilities: ConnectorChannel[],
  handler: (reqChannels: ConnectorChannel[]) => unknown,
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/manifest.json") {
      return res.end(JSON.stringify({
        protocol: "mediary-connector",
        protocolVersion: 1,
        name: "Fixture",
        version: "1.0.0",
        capabilities: { media: capabilities, subtitles: "none" },
      }));
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.end(JSON.stringify(handler(body.channels ?? capabilities)));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

afterEach(() => {
  vi.useRealTimers();
  resetConnectorProbeRateLimitForTests();
});

it("requires a scoped update to demonstrate every retained channel and reports dropped scope without widening it", async () => {
  const channels: ConnectorChannel[] = ["quark", "115", "uc"];
  await withConnectorServer(channels, requested => ({ status: "ok", results: requested.map(validHit) }), async baseUrl => {
    const repo = new InMemoryWorkflowRepository();
    const test = { keyword: "样片", channels: ["quark", "115"] as ConnectorChannel[] };
    const added = await addOrUpdateConnector(repo, owner, { baseUrl }, { scope: "tested", test });
    if (!added.ok) throw Error(added.message);
    const { id, rev } = added.item;
    const before = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
    const one = { ...test, channels: ["115"] as ConnectorChannel[] };
    expect((await addOrUpdateConnector(repo, owner, { baseUrl }, { test: one, replace: { id, rev } })).ok).toBe(false);
    expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toBe(before);
    expect((await recheckConnector(repo, owner, id, rev, one)).ok).toBe(true);
    channels.shift();
    const dropped = await reprobeConnector(repo, owner, id);
    expect(dropped).toMatchObject({ ok: false, message: expect.stringContaining("通道") });
    const items = await listConnectorsForUi(repo, owner);
    expect(items).toMatchObject([{ id, rev, mediaScope: test.channels, lastProbe: { status: "degraded" } }]);
    expect(sourceSetupForDrive("quark", items, false)).toBe("repair");
    expect(sourceSetupForDrive("uc", items, false)).toBe("configure");
    channels.unshift("quark");
    expect((await reprobeConnector(repo, owner, id)).ok).toBe(true);
    expect(sourceSetupForDrive("quark", await listConnectorsForUi(repo, owner), false)).toBe("ready");
  });
});

it("preserves per-channel health facts across worker queries, narrower rechecks, unqueried drives, and out-of-order timestamps", async () => {
  const allChannels: ShareDriveChannel[] = ["quark", "uc", "tianyi", "115", "123", "guangya"];
  const outcomeArb = fc.constantFrom("found", "empty", "partial_hit", "partial_miss", "failed");

  await fc.assert(fc.asyncProperty(
    fc.shuffledSubarray(allChannels, { minLength: 3, maxLength: 3 }),
    outcomeArb,
    outcomeArb,
    async (picked, outcomeA, outcomeB) => {
      const chA = picked[0]!;
      const chB = picked[1]!;
      const chC = picked[2]!;
      resetConnectorProbeRateLimitForTests();
      const repo = new InMemoryWorkflowRepository();
      const replyFor = (ch: ConnectorChannel, mode: typeof outcomeA) => {
        if (mode === "found") return { status: "ok", results: [validHit(ch)] };
        if (mode === "empty") return { status: "ok", results: [] };
        if (mode === "partial_hit") return { status: "degraded", reason: "upstream", results: [validHit(ch)] };
        if (mode === "partial_miss") return { status: "degraded", reason: "upstream", results: [] };
        return { status: "fault", reason: "upstream", results: [] };
      };
      const modes = new Map<ConnectorChannel, typeof outcomeA>([[chA, outcomeA], [chB, outcomeB]]);

      await withConnectorServer([chA, chB, chC], ([requested]) => replyFor(requested!, modes.get(requested!)!), async baseUrl => {
        const added = await addOrUpdateConnector(repo, owner, { baseUrl });
        expect(added.ok).toBe(true);
        if (!added.ok) return;

        // 1. Worker query on chA records matched and per-channel fact without faulting unqueried chB/chC.
        const provider = mediaProvider(
          { connectors: await readConnectorBindings(repo, owner) },
          [chA],
          undefined,
          { repo, accountId: owner },
        )!;
        await provider.search({ workflowRunId: "w1", keyword: "样片" });

        const [afterA] = await listConnectorsForUi(repo, owner);
        const expectedA = outcomeA === "failed" || outcomeA === "partial_miss" ? "repair" : "ready";
        expect(sourceSetupForDrive(providerForChannel[chA], [afterA!], false)).toBe(expectedA);
        expect(sourceSetupForDrive(providerForChannel[chC], [afterA!], false)).toBe("ready");
        if (outcomeA === "found" || outcomeA === "partial_hit") {
          expect(afterA!.lastHealth?.matched).toContain(chA);
        } else {
          expect(afterA!.lastHealth?.matched ?? []).not.toContain(chA);
        }

        // 2. Narrower recheck on chB updates ONLY chB, preserving chA and leaving chC unqueried.
        const rechecked = await recheckConnector(repo, owner, added.item.id, added.item.rev, {
          keyword: "样片",
          channels: [chB],
        });
        expect(rechecked.ok).toBe(true);
        const [afterB] = await listConnectorsForUi(repo, owner);
        const expectedB = outcomeB === "failed" || outcomeB === "partial_miss" ? "repair" : "ready";
        expect(sourceSetupForDrive(providerForChannel[chA], [afterB!], false)).toBe(expectedA);
        expect(sourceSetupForDrive(providerForChannel[chB], [afterB!], false)).toBe(expectedB);
        expect(sourceSetupForDrive(providerForChannel[chC], [afterB!], false)).toBe("ready");
        expect(afterB!.lastHealth?.channels?.[chC]).toBeUndefined();
      });
    },
  ), {
    numRuns: 15,
    examples: [
      [["quark", "uc", "tianyi"], "partial_hit", "partial_hit"],
      [["quark", "uc", "tianyi"], "failed", "found"],
      [["quark", "uc", "tianyi"], "found", "failed"],
      [["quark", "uc", "tianyi"], "empty", "partial_miss"],
    ],
  });
});

it("never lets an older or sibling-channel timestamp clear a current drive fault or falsely retire a Cue repair link", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t1 = Date.parse("2026-12-17T11:00:00.000Z");
  const t2 = Date.parse("2026-12-17T12:00:00.000Z");
  const t3 = Date.parse("2026-12-17T12:05:00.000Z");

  const repo = new InMemoryWorkflowRepository();
  await repo.createAccount({
    id: owner, username: "owner", passwordHash: "none", groupId: null, isOwner: true,
    createdAt: new Date(t1).toISOString(),
  });
  await repo.upsertConnectedStorage({
    id: "d_quark", accountId: owner, provider: "quark", providerUid: "q1",
    payload: { cookie: "fake" }, createdAt: new Date(t1).toISOString(),
  });
  await repo.upsertConnectedStorage({
    id: "d_uc", accountId: owner, provider: "uc", providerUid: "u1",
    payload: { cookie: "fake" }, createdAt: new Date(t1).toISOString(),
  });

  await withConnectorServer(["quark", "uc"], ([ch]) => ({ status: "ok", results: [validHit(ch!)] }), async baseUrl => {
    vi.setSystemTime(t1);
    const added = await addOrUpdateConnector(repo, owner, { baseUrl });
    if (!added.ok) throw new Error(added.message);
    const { id, rev } = added.item;

    // At t1: quark matches.
    await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", ["quark"], ["quark"]);
    // At t3: uc matches later.
    vi.setSystemTime(t3);
    await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", ["uc"], ["uc"]);

    // Cue repair check at t2 for quark alone must NOT be retired by uc's t3 timestamp!
    const drives = await repo.listConnectedStorages(owner);
    const quarkCue = await inspectCueSources(repo, owner, drives.filter(d => d.id === "d_quark"));
    expect(quarkCue.sourceSetup).toBe("ready");
    expect(quarkCue.matchedAfter?.(t2)).toBe(false);

    // At t3: quark gets a NEW fault; a delayed t2 healthy write for quark MUST NOT clear the t3 fault.
    await recordConnectorSearchHealth(repo, owner, id, rev, "fault", "timeout", "lastHealth", "failed", [], ["quark"]);
    vi.setSystemTime(t2);
    await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", ["quark"], ["quark"]);
    const [afterDelayed] = await listConnectorsForUi(repo, owner);
    expect(sourceSetupForDrive("quark", [afterDelayed!], false)).toBe("repair");
    expect(sourceSetupForDrive("uc", [afterDelayed!], false)).toBe("ready");

    // An unscoped connector-wide fault at t3+1s faults BOTH drives, and checking uc alone does NOT clear quark.
    vi.setSystemTime(t3 + 1000);
    await recordConnectorSearchHealth(repo, owner, id, rev, "fault", "missing secret");
    vi.setSystemTime(t3 + 2000);
    await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", ["uc"], ["uc"]);
    const [afterUnscoped] = await listConnectorsForUi(repo, owner);
    expect(sourceSetupForDrive("uc", [afterUnscoped!], false)).toBe("ready");
    expect(sourceSetupForDrive("quark", [afterUnscoped!], false)).toBe("repair");
  });
});

it("applies one evidence-based partial install & safe-replacement policy across HTTP JSON and v1 connectors", async () => {
  const pagedDef = (version = "1.0.0", channels: ConnectorChannel[] = ["quark"]) => JSON.stringify({
    protocol: "mediary-source",
    schemaVersion: 1,
    id: "paged_idx",
    version,
    name: "Paged Index",
    channels,
    auth: "none",
    request: { method: "GET", path: "/list", fields: { keyword: "q" } },
    response: {
      results: "rows",
      success: { path: "ok", equals: true },
      total: "total",
      fields: { title: "name", url: "link", ...(channels.length > 1 ? { channel: "kind" } : {}) },
    },
  });

  const repo = new InMemoryWorkflowRepository();
  const testQuark = { keyword: "样片", channels: ["quark"] as ConnectorChannel[] };

  // 1. Format pollution alongside pagination (null row) MUST be rejected on first install.
  const polluted = await saveJsonSource(
    repo,
    owner,
    { baseUrl: "http://127.0.0.1:28931", definition: pagedDef(), test: testQuark },
    {
      test: testQuark,
      fetchImpl: async () => Response.json({
        ok: true,
        total: 10,
        rows: [null, { name: "样片", link: shareBase.quark }],
      }),
    },
  );
  expect(polluted.ok).toBe(false);

  // 2. Missing requested channel on paginated first install MUST be rejected.
  const missingChannel = await saveJsonSource(
    repo,
    owner,
    {
      baseUrl: "http://127.0.0.1:28931",
      definition: pagedDef("1.0.0", ["quark", "uc"]),
      test: { keyword: "样片", channels: ["quark", "uc"] },
    },
    {
      test: { keyword: "样片", channels: ["quark", "uc"] },
      fetchImpl: async () => Response.json({
        ok: true,
        total: 10,
        rows: [{ kind: "quark", name: "样片", link: shareBase.quark }],
      }),
    },
  );
  expect(missingChannel.ok).toBe(false);

  // 3. Clean paginated first install covering all requested channels succeeds with honest degraded/partial status.
  const first = await saveJsonSource(
    repo,
    owner,
    { baseUrl: "http://127.0.0.1:28931", definition: pagedDef("1.0.0", ["quark", "uc"]), test: { keyword: "样片", channels: ["quark", "uc"] } },
    {
      test: { keyword: "样片", channels: ["quark", "uc"] },
      fetchImpl: async () => Response.json({
        ok: true,
        total: 20,
        rows: [
          { kind: "quark", name: "样片 Q", link: shareBase.quark },
          { kind: "uc", name: "样片 U", link: shareBase.uc },
        ],
      }),
    },
  );
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  expect(first.item.lastHealth).toMatchObject({ status: "degraded", outcome: "partial", matched: ["quark", "uc"] });
  expect(first.check?.media).toMatchObject({ status: "partial", reason: "truncated", matched: ["quark", "uc"] });

  // 4. Replacement with clean pagination that shrinks verified scope (drops uc) MUST be rejected.
  const shrunk = await saveJsonSource(
    repo,
    owner,
    {
      baseUrl: "http://127.0.0.1:28931",
      definition: pagedDef("1.1.0", ["quark", "uc"]),
      test: testQuark,
      replace: { id: first.item.id, rev: first.item.rev },
    },
    {
      test: testQuark,
      fetchImpl: async () => Response.json({
        ok: true,
        total: 20,
        rows: [{ kind: "quark", name: "样片 Q", link: shareBase.quark }],
      }),
    },
  );
  expect(shrunk.ok).toBe(false);

  // 5. Replacement with clean pagination preserving full verified scope succeeds while staying degraded/partial.
  const safeUpdate = await saveJsonSource(
    repo,
    owner,
    {
      baseUrl: "http://127.0.0.1:28931",
      definition: pagedDef("1.1.0", ["quark", "uc"]),
      test: { keyword: "样片", channels: ["quark", "uc"] },
      replace: { id: first.item.id, rev: first.item.rev },
    },
    {
      test: { keyword: "样片", channels: ["quark", "uc"] },
      fetchImpl: async () => Response.json({
        ok: true,
        total: 25,
        rows: [
          { kind: "quark", name: "样片 Q2", link: shareBase.quark },
          { kind: "uc", name: "样片 U2", link: shareBase.uc },
        ],
      }),
    },
  );
  expect(safeUpdate.ok).toBe(true);
  if (!safeUpdate.ok) return;
  expect(safeUpdate.item).toMatchObject({ rev: 2, lastHealth: { status: "degraded", outcome: "partial", matched: ["quark", "uc"] } });

  // 6. V1 connector: genuine partial upstream allowed on first install (as degraded), protocol/polluted rejected, timeout rejected on replace.
  resetConnectorProbeRateLimitForTests();
  let v1Reply: unknown = { status: "degraded", reason: "protocol", results: [validHit("quark")] };
  await withConnectorServer(["quark"], () => v1Reply, async baseUrl => {
    const repo2 = new InMemoryWorkflowRepository();
    expect((await addOrUpdateConnector(repo2, owner, { baseUrl }, { test: testQuark })).ok).toBe(false);

    v1Reply = { status: "degraded", reason: "upstream", results: [null, validHit("quark")] };
    expect((await addOrUpdateConnector(repo2, owner, { baseUrl }, { test: testQuark })).ok).toBe(false);

    v1Reply = { status: "degraded", reason: "upstream", results: [validHit("quark")] };
    const installed = await addOrUpdateConnector(repo2, owner, { baseUrl }, { test: testQuark });
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    expect(installed.item.lastHealth).toMatchObject({ status: "degraded", outcome: "partial", matched: ["quark"] });

    // Replacement with upstream/timeout degradation MUST NOT overwrite existing source.
    v1Reply = { status: "degraded", reason: "timeout", results: [validHit("quark")] };
    const blockedReplace = await addOrUpdateConnector(
      repo2,
      owner,
      { baseUrl },
      { test: testQuark, replace: { id: installed.item.id, rev: installed.item.rev } },
    );
    expect(blockedReplace.ok).toBe(false);
    expect((await listConnectorsForUi(repo2, owner))[0]?.rev).toBe(1);
  });
});

it("re-evaluates partial replacement against latest registry state on commit and excludes empty lookups from verified hits", async () => {
  const def = JSON.stringify({
    protocol: "mediary-source",
    schemaVersion: 1,
    id: "race_idx",
    version: "1.0.0",
    name: "Race Index",
    channels: ["quark", "uc"],
    auth: "none",
    request: { method: "GET", path: "/list", fields: { keyword: "q" } },
    response: {
      results: "rows",
      success: { path: "ok", equals: true },
      total: "total",
      fields: { title: "name", url: "link", channel: "kind" },
    },
  });
  const testQuark = { keyword: "样片", channels: ["quark"] as ConnectorChannel[] };
  const testUc = { keyword: "样片", channels: ["uc"] as ConnectorChannel[] };

  let currentHandler: (pathname: string) => Promise<unknown> = async () => ({ status: "ok", results: [] });
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/manifest.json") {
      return res.end(JSON.stringify({
        protocol: "mediary-connector",
        protocolVersion: 1,
        name: "Race V1",
        version: "1.0.0",
        capabilities: { media: ["quark", "uc"], subtitles: "none" },
      }));
    }
    res.end(JSON.stringify(await currentHandler(pathname)));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    for (const kind of ["json", "v1"] as const) {
      const runInstall = (
        repo: InMemoryWorkflowRepository,
        testReq: { keyword: string; channels: ConnectorChannel[] },
        hitChannel: ShareDriveChannel,
        truncated: boolean,
        replace?: { id: string; rev: number },
        inFlight?: () => Promise<void>,
      ) => {
        currentHandler = async () => {
          if (inFlight) await inFlight();
          const hit = validHit(hitChannel);
          return kind === "json"
            ? { ok: true, total: truncated ? 5 : 1, rows: [{ kind: hitChannel, name: hit.title, link: shareBase[hitChannel] }] }
            : { status: truncated ? "degraded" : "ok", ...(truncated ? { reason: "truncated" } : {}), results: [hit] };
        };
        const opts = { test: testReq, ...(replace ? { replace } : {}) };
        return kind === "json"
          ? saveJsonSource(repo, owner, { baseUrl, definition: def, test: testReq, ...(replace ? { replace } : {}) }, opts)
          : addOrUpdateConnector(repo, owner, { baseUrl }, opts);
      };

      // 1. Concurrent same-revision hit on uc (both full found and degraded partial hit) blocks partial quark-only replacement.
      for (const concurrentMode of ["found", "partial_hit"] as const) {
        resetConnectorProbeRateLimitForTests();
        const repo = new InMemoryWorkflowRepository();
        const initial = await runInstall(repo, testQuark, "quark", false);
        expect(initial.ok).toBe(true);
        if (!initial.ok) continue;
        const { id, rev } = initial.item;

        const blocked = await runInstall(repo, testQuark, "quark", true, { id, rev }, async () => {
          if (concurrentMode === "found") {
            await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", ["uc"], ["uc"]);
          } else {
            await recordConnectorSearchHealth(repo, owner, id, rev, "degraded", "upstream", "lastHealth", "partial", ["uc"], ["uc"]);
          }
        });
        expect(blocked.ok).toBe(false);
        const [afterBlocked] = await listConnectorsForUi(repo, owner);
        expect(afterBlocked?.rev).toBe(rev);
        expect(afterBlocked?.lastHealth?.matched).toContain("uc");
      }

      // 2. Confirmed empty lookup on uc must NOT count as a prior hit, while existing quark hit protection stays intact.
      resetConnectorProbeRateLimitForTests();
      const repo = new InMemoryWorkflowRepository();
      const initial = await runInstall(repo, testQuark, "quark", false);
      expect(initial.ok).toBe(true);
      if (!initial.ok) continue;
      const { id, rev } = initial.item;

      await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "empty", [], ["uc"]);
      // Still cannot drop the previously verified quark hit by testing uc alone.
      const dropQuark = await runInstall(repo, testUc, "uc", true, { id, rev });
      expect(dropQuark.ok).toBe(false);
      // Covering quark succeeds because uc's empty lookup is not a verified hit.
      const keepQuark = await runInstall(repo, testQuark, "quark", true, { id, rev });
      expect(keepQuark.ok).toBe(true);
      if (keepQuark.ok) expect(keepQuark.item.rev).toBe(rev + 1);

      // 3. Unscoped empty status=ok also cannot masquerade as verified coverage of all channels.
      resetConnectorProbeRateLimitForTests();
      const repoUnscoped = new InMemoryWorkflowRepository();
      const seeded = await runInstall(repoUnscoped, testQuark, "quark", false);
      expect(seeded.ok).toBe(true);
      if (!seeded.ok) continue;
      await recordConnectorSearchHealth(repoUnscoped, owner, seeded.item.id, seeded.item.rev, "ok", undefined, "lastHealth", "empty");
      const replacedAfterUnscopedEmpty = await runInstall(
        repoUnscoped, testQuark, "quark", true, { id: seeded.item.id, rev: seeded.item.rev },
      );
      expect(replacedAfterUnscopedEmpty.ok).toBe(true);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("applies older connector-wide faults only to channels older than the fault while preserving newer per-channel recoveries", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const allChannels: ShareDriveChannel[] = ["quark", "uc", "tianyi", "115", "123", "guangya"];
  const base = Date.parse("2026-12-17T11:00:00.000Z");

  await fc.assert(fc.asyncProperty(
    fc.shuffledSubarray(allChannels, { minLength: 3, maxLength: 3 }),
    async ([chOlder, chRecovered, chUnseen]) => {
      resetConnectorProbeRateLimitForTests();
      const repo = new InMemoryWorkflowRepository();
      const manifestFetch: typeof fetch = async () => Response.json({
        protocol: "mediary-connector",
        protocolVersion: 1,
        name: "Global Fault Order",
        version: "1.0.0",
        capabilities: { media: [chOlder!, chRecovered!, chUnseen!], subtitles: "none" },
      });

      vi.setSystemTime(base);
      const added = await addOrUpdateConnector(repo, owner, { baseUrl: "http://127.0.0.1:28934" }, { fetchImpl: manifestFetch });
      if (!added.ok) throw new Error(added.message);
      const { id, rev } = added.item;

      // t1: chOlder hits.
      vi.setSystemTime(base + 1000);
      await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", [chOlder!], [chOlder!]);
      // t3: chRecovered recovers independently later; chUnseen has never been queried.
      vi.setSystemTime(base + 3000);
      await recordConnectorSearchHealth(repo, owner, id, rev, "ok", undefined, "lastHealth", "found", [chRecovered!], [chRecovered!]);
      // t2 (t1 < t2 < t3): delayed connector-wide fault arrives out of order.
      vi.setSystemTime(base + 2000);
      await recordConnectorSearchHealth(repo, owner, id, rev, "fault", "global outage");

      const afterDelayed = await listConnectorsForUi(repo, owner);
      expect(sourceSetupForDrive(providerForChannel[chRecovered!], afterDelayed, false)).toBe("ready");
      expect(sourceSetupForDrive(providerForChannel[chOlder!], afterDelayed, false)).toBe("repair");
      expect(sourceSetupForDrive(providerForChannel[chUnseen!], afterDelayed, false)).toBe("repair");
      expect(afterDelayed[0]?.lastHealth?.matched).toEqual([chRecovered]);

      // t0 (< t1): an even older global fault must be ignored completely.
      vi.setSystemTime(base + 500);
      await recordConnectorSearchHealth(repo, owner, id, rev, "fault", "stale outage");
      const afterStale = await listConnectorsForUi(repo, owner);
      expect(afterStale[0]?.lastHealth).toEqual(afterDelayed[0]?.lastHealth);

      // t4 (> t3): a genuinely newer global fault supersedes all channels without stale per-channel map.
      vi.setSystemTime(base + 4000);
      await recordConnectorSearchHealth(repo, owner, id, rev, "fault", "fresh outage");
      const afterFresh = await listConnectorsForUi(repo, owner);
      expect(afterFresh[0]?.lastHealth?.channels).toBeUndefined();
      expect(sourceSetupForDrive(providerForChannel[chRecovered!], afterFresh, false)).toBe("repair");
      expect(sourceSetupForDrive(providerForChannel[chOlder!], afterFresh, false)).toBe("repair");
      expect(sourceSetupForDrive(providerForChannel[chUnseen!], afterFresh, false)).toBe("repair");
    },
  ), { numRuns: 10 });
});

it("prunes removed channels from lastHealth on reprobe and manual same-source manifest update while preserving unchanged paths and legacy records", async () => {
  const baseUrl = "http://127.0.0.1:28935";
  const manifestOf = (media: ConnectorChannel[], version = "1.0.0"): typeof fetch => async () => Response.json({
    protocol: "mediary-connector",
    protocolVersion: 1,
    name: "Dynamic Source",
    version,
    capabilities: { media, subtitles: media.length ? "none" : "text-v1" },
  });

  // 1. Per-channel hit & fault pruning on reprobeConnector and same-source addOrUpdateConnector (without test).
  {
    const repo = new InMemoryWorkflowRepository();
    const added = await addOrUpdateConnector(repo, owner, { baseUrl }, { fetchImpl: manifestOf(["quark", "uc", "115"]) });
    if (!added.ok) throw new Error(added.message);
    const { id } = added.item;

    await recordConnectorSearchHealth(repo, owner, id, 1, "fault", "quark broken", "lastHealth", "failed", [], ["quark"]);
    await recordConnectorSearchHealth(repo, owner, id, 1, "ok", undefined, "lastHealth", "found", ["uc"], ["uc"]);
    await recordConnectorSearchHealth(repo, owner, id, 1, "ok", undefined, "lastHealth", "found", ["115"], ["115"]);

    // Unchanged manifest keeps lastHealth intact on reprobe.
    const unchanged = await reprobeConnector(repo, owner, id, { fetchImpl: manifestOf(["quark", "uc", "115"]) });
    expect(unchanged.ok).toBe(true);
    if (!unchanged.ok) throw new Error(unchanged.message);
    expect(unchanged.item.rev).toBe(1);
    expect(unchanged.item.lastHealth?.status).toBe("fault");
    expect(unchanged.item.lastHealth?.matched).toEqual(["115", "uc"]);

    // Manual same-source update removing faulted quark clears the fault and preserves uc + 115 hits.
    const manualDropFault = await addOrUpdateConnector(repo, owner, { baseUrl }, { fetchImpl: manifestOf(["uc", "115"], "1.1.0") });
    expect(manualDropFault.ok).toBe(true);
    if (!manualDropFault.ok) throw new Error(manualDropFault.message);
    expect(manualDropFault.item.lastHealth).toMatchObject({ status: "ok", outcome: "found", matched: ["115", "uc"] });
    expect(manualDropFault.item.lastHealth?.channels?.quark).toBeUndefined();
    expect(manualDropFault.item.lastHealth?.message).toBeUndefined();

    // Reprobe removing 115 drops 115 from matched/channels while keeping uc.
    const reprobeDrop115 = await reprobeConnector(repo, owner, id, { fetchImpl: manifestOf(["uc"], "1.2.0") });
    expect(reprobeDrop115.ok).toBe(true);
    if (!reprobeDrop115.ok) throw new Error(reprobeDrop115.message);
    expect(reprobeDrop115.item.lastHealth).toMatchObject({ status: "ok", outcome: "found", matched: ["uc"] });
    expect(reprobeDrop115.item.lastHealth?.channels?.["115"]).toBeUndefined();

    // Reprobe dropping the last recorded channel (uc -> tianyi) clears lastHealth completely.
    const reprobeSwapAll = await reprobeConnector(repo, owner, id, { fetchImpl: manifestOf(["tianyi"], "1.3.0") });
    expect(reprobeSwapAll.ok).toBe(true);
    if (!reprobeSwapAll.ok) throw new Error(reprobeSwapAll.message);
    expect(reprobeSwapAll.item.lastHealth).toBeUndefined();
  }

  // 2. Legacy records (without per-channel map) prune removed channels safely without losing remaining context.
  const writeLegacyHealth = async (repo: InMemoryWorkflowRepository, health: ConnectorHealth) => {
    const raw = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
    const parsed = JSON.parse(raw!);
    parsed.items[0].lastHealth = health;
    await repo.setAccountSetting(owner, CONNECTOR_REGISTRY_KEY, JSON.stringify(parsed));
  };

  const legacyCases: Array<{
    initial: ConnectorChannel[];
    next: ConnectorChannel[];
    legacy: ConnectorHealth;
    expectHealth: (h: ConnectorHealth | undefined) => void;
  }> = [
    {
      initial: ["quark", "uc"],
      next: ["uc"],
      legacy: { status: "ok", outcome: "found", observedAt: "2026-12-17T10:00:00.000Z", matched: ["quark", "uc"] },
      expectHealth: h => expect(h).toMatchObject({ status: "ok", outcome: "found", matched: ["uc"] }),
    },
    {
      initial: ["quark", "uc"],
      next: ["uc"],
      legacy: { status: "ok", outcome: "found", observedAt: "2026-12-17T10:00:00.000Z", matched: ["quark"] },
      expectHealth: h => expect(h).toBeUndefined(),
    },
    {
      initial: ["quark", "uc"],
      next: ["uc"],
      legacy: { status: "degraded", outcome: "partial", observedAt: "2026-12-17T10:00:00.000Z", matched: ["quark"], message: "upstream" },
      expectHealth: h => {
        expect(h).toMatchObject({ status: "degraded", outcome: "partial", message: "upstream" });
        expect(h?.matched).toBeUndefined();
      },
    },
    {
      initial: ["quark", "uc"],
      next: ["uc"],
      legacy: { status: "fault", observedAt: "2026-12-17T10:00:00.000Z", message: "global failure" },
      expectHealth: h => expect(h).toMatchObject({ status: "fault", message: "global failure" }),
    },
    {
      initial: ["quark"],
      next: ["uc"],
      legacy: { status: "fault", observedAt: "2026-12-17T10:00:00.000Z", message: "old channel failure" },
      expectHealth: h => expect(h).toBeUndefined(),
    },
    {
      initial: ["quark", "uc"],
      next: [],
      legacy: { status: "fault", observedAt: "2026-12-17T10:00:00.000Z", message: "global failure" },
      expectHealth: h => expect(h).toBeUndefined(),
    },
  ];

  for (const [idx, scenario] of legacyCases.entries()) {
    resetConnectorProbeRateLimitForTests();
    const repo = new InMemoryWorkflowRepository();
    const added = await addOrUpdateConnector(repo, owner, { baseUrl }, { fetchImpl: manifestOf(scenario.initial, `1.0.${idx}`) });
    if (!added.ok) throw new Error(added.message);
    await writeLegacyHealth(repo, scenario.legacy);
    const updated = await reprobeConnector(repo, owner, added.item.id, { fetchImpl: manifestOf(scenario.next, `2.0.${idx}`) });
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error(updated.message);
    scenario.expectHealth(updated.item.lastHealth);
  }
});
