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
  addOrUpdateConnector,
  listConnectorsForUi,
  readConnectorBindings,
  recheckConnector,
  recordConnectorSearchHealth,
  resetConnectorProbeRateLimitForTests,
  saveJsonSource,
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
