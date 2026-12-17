import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../skills/mediary-sources/scripts/setup.mjs", import.meta.url));
const owner = "a".repeat(64);
const secret = "reserved-fixture-secret";

interface Call {
  path: string;
  body: Record<string, unknown>;
}

let home: string;
let origin: string;
let calls: Call[];
let status: number;
let inventoryReply: unknown;
let postReply: unknown;

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  calls.push({ path: `${req.method} ${req.url}`, body });
  const payload = req.method === "GET" ? inventoryReply : postReply;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
});

beforeEach(async () => {
  home = await mkdtemp(joinTmp("m2-source-contract-"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No listener");
  origin = `http://127.0.0.1:${addr.port}`;
  calls = [];
  status = 200;
  inventoryReply = { environment: { desktop: false, role: "standalone" }, channels: ["115", "quark", "magnet"], sources: [] };
  postReply = {};
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

function joinTmp(prefix: string): string {
  return `${tmpdir()}/${prefix}`;
}

function runCli(args: string[], input?: unknown) {
  return new Promise<{ code: number; data: Record<string, unknown>; text: string }>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [script, ...args],
      {
        timeout: 12_000,
        encoding: "utf8",
        env: { NODE_ENV: "test", HOME: home, USERPROFILE: home, MEDIARY_BASE_URL: origin, MEDIA_TRACK_AGENT_TOKEN: owner },
      },
      (error, stdout, stderr) => {
        try {
          if (error && typeof error.code !== "number") throw error;
          const text = stdout + stderr;
          expect(text).not.toContain(owner);
          expect(text).not.toContain(secret);
          resolve({ code: Number(error?.code ?? 0), data: JSON.parse(stdout || stderr), text });
        } catch (err) {
          reject(err);
        }
      },
    );
    child.stdin!.end(input === undefined ? "" : JSON.stringify(input));
  });
}

describe("setup.mjs neutral protocol contract", () => {
  it("stays neutral and fails closed on unauthorized singletons in a blank environment", async () => {
    const doc = await runCli(["doctor", "--admin"]);
    expect(doc.code).toBe(0);
    expect(doc.data).toMatchObject({
      sources: [],
      drives: [
        { channel: "115", available: ["115", "magnet"], configured: [], issues: ["missing"] },
        { channel: "quark", available: ["quark"], configured: [], issues: ["missing"] },
      ],
    });
    expect(doc.text).not.toMatch(/pansou|prowlarr|tgReachable/i);

    // Requesting an uninstalled singleton fails closed after checking the authorized inventory.
    expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["magnet"] }))
      .toMatchObject({ code: 1, data: { error: "unknown_source" } });
    expect(await runCli(["search", "--admin"], { keyword: "样片", sourceIds: ["prowlarr"], channels: ["magnet"] }))
      .toMatchObject({ code: 1, data: { error: "unknown_source" } });
    expect(await runCli(["search", "--admin"], { keyword: "样片", offset: 1, snapshotId: "prowlarr_0123456789ab" }))
      .toMatchObject({ code: 1, data: { error: "unknown_source" } });
    expect(calls.every((c) => c.path === "GET /api/agent/discovery")).toBe(true);

    // Even if a search response tries to smuggle an unauthorized singleton ID or snapshot prefix, it fails closed.
    postReply = {
      status: "found",
      snapshotId: "prowlarr_0123456789ab",
      searches: [{ sourceId: "prowlarr", status: "found", count: 1 }],
      total: 1,
      nextOffset: null,
      candidates: [{ title: "样片", channel: "magnet", origins: [{ sourceId: "prowlarr" }] }],
    };
    const smuggled = await runCli(["search", "--admin"], { keyword: "样片", channels: ["magnet"] });
    expect(smuggled).toMatchObject({ code: 1, data: { error: "invalid_response" } });
    expect(smuggled.text).not.toContain("prowlarr");
  }, 30_000);

  it("supports explicitly specified native installs, preserves real diagnostics, and rejects mismatched kinds", async () => {
    const id = randomUUID();
    const nativeSource = {
      id,
      kind: "pansou",
      enabled: true,
      revision: 1,
      capabilities: { media: ["quark", "magnet"], subtitles: "none" },
    };
    const diagnostics = { authEnabled: true, pluginCount: 9, channelCount: 7, tgReachable: false };
    const media = { sourceId: id, status: "found", count: 2, matched: ["quark"] };
    postReply = { ok: true, source: nativeSource, check: { sourceId: id, media, diagnostics } };

    const installed = await runCli(["install", "--admin"], {
      kind: "pansou",
      baseUrl: "https://index.example.invalid",
      panSouAccount: { username: "u", password: secret },
      test: { keyword: "样片", channels: ["quark"] },
    });
    expect(installed).toMatchObject({
      code: 0,
      data: { saved: true, verified: true, source: { id, kind: "pansou", revision: 1 }, check: { diagnostics } },
    });

    // Unverified 422 preserves real diagnostics and reason without echoing arbitrary messages.
    status = 422;
    postReply = {
      error: "unverified",
      message: secret,
      check: { sourceId: id, diagnostics, media: { sourceId: id, status: "failed", count: 0, reason: "auth", message: secret } },
    };
    expect(await runCli(["install", "--admin"], {
      kind: "pansou",
      baseUrl: "https://index.example.invalid",
      test: { keyword: "样片", channels: ["quark"] },
    })).toMatchObject({
      code: 1,
      data: { error: "unverified", http: 422, saved: false, verified: false, check: { diagnostics, media: { reason: "auth" } } },
    });

    // Host cannot reply with a different kind than requested, nor a non-UUID singleton on install.
    status = 200;
    postReply = { ok: true, source: nativeSource, check: { sourceId: id, media } };
    expect(await runCli(["install", "--admin"], {
      kind: "connector",
      baseUrl: "https://index.example.invalid",
      test: { keyword: "样片", channels: ["quark"] },
    })).toMatchObject({ code: 1, data: { error: "invalid_response" } });

    postReply = {
      ok: true,
      source: { id: "pansou", kind: "pansou", enabled: true, capabilities: { media: ["quark"], subtitles: "none" } },
      check: { sourceId: "pansou", media: { sourceId: "pansou", status: "found", count: 1, matched: ["quark"] } },
    };
    expect(await runCli(["install", "--admin"], {
      kind: "pansou",
      baseUrl: "https://index.example.invalid",
      test: { keyword: "样片", channels: ["quark"] },
    })).toMatchObject({ code: 1, data: { error: "invalid_response" } });
  }, 30_000);

  it("supports already-installed singleton and managed native services with authorized inventory binding", async () => {
    const managedId = randomUUID();
    const prowlarrEntry = {
      id: "prowlarr",
      kind: "prowlarr",
      enabled: true,
      capabilities: { media: ["magnet"], subtitles: "none" },
    };
    const managedEntry = {
      id: managedId,
      revision: 2,
      kind: "pansou",
      enabled: true,
      capabilities: { media: ["quark"], subtitles: "none" },
    };
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["115", "quark", "magnet"],
      sources: [prowlarrEntry, managedEntry],
    };

    // 1. doctor exposes both installed sources cleanly.
    expect(await runCli(["doctor", "--admin"])).toMatchObject({
      code: 0,
      data: {
        sources: [
          { id: "prowlarr", kind: "prowlarr", media: ["magnet"] },
          { id: managedId, revision: 2, kind: "pansou", media: ["quark"] },
        ],
      },
    });

    // 2. Singleton verify succeeds on declared channel and preserves real native failure codes.
    postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "found", count: 2, matched: ["magnet"] } };
    expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["magnet"] }))
      .toMatchObject({ code: 0, data: { verified: true, check: { sourceId: "prowlarr" } } });

    for (const nativeCode of ["PROWLARR_AUTH_FAILED", "PROWLARR_BAD_RESPONSE", "PROWLARR_UNREACHABLE", "PROWLARR_NO_MAGNET"]) {
      postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "failed", count: 0, reason: nativeCode } };
      expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["magnet"] }))
        .toMatchObject({ code: 1, data: { verified: false, check: { media: { reason: nativeCode } } } });
    }

    // 3. Merged search (no sourceIds) lazily loads authorized inventory for singleton snapshot/origin/reason.
    postReply = {
      status: "found",
      snapshotId: "prowlarr_0123456789ab",
      searches: [{ sourceId: "prowlarr", status: "found", count: 1 }],
      total: 1,
      nextOffset: null,
      candidates: [{ title: "样片 4K", channel: "magnet", origins: [{ sourceId: "prowlarr" }] }],
    };
    expect(await runCli(["search", "--admin", "--candidates"], { keyword: "样片", channels: ["magnet"] })).toMatchObject({
      code: 0,
      data: {
        status: "found",
        snapshotId: "prowlarr_0123456789ab",
        candidates: [{ channel: "magnet", origins: [{ sourceId: "prowlarr" }] }],
      },
    });

    // Pagination using the authorized singleton snapshotId succeeds.
    expect((await runCli(["search", "--admin"], { keyword: "样片", channels: ["magnet"], offset: 0, snapshotId: "prowlarr_0123456789ab" })).code).toBe(0);

    // 4. Managed UUID native service recheck & enable/disable work; singleton cannot be sent to /api/agent/sources.
    postReply = {
      ok: true,
      source: managedEntry,
      check: {
        sourceId: managedId,
        diagnostics: { authEnabled: false, pluginCount: 4, channelCount: 2, tgReachable: true },
        media: { sourceId: managedId, status: "found", count: 1, matched: ["quark"] },
      },
    };
    expect(await runCli(["recheck", "--admin"], { id: managedId, rev: 2, test: { keyword: "样片", channels: ["quark"] } }))
      .toMatchObject({ code: 0, data: { verified: true, source: { id: managedId, kind: "pansou", revision: 2 } } });

    expect(await runCli(["recheck", "--admin"], { id: "prowlarr", rev: 1, test: { keyword: "样片", channels: ["magnet"] } }))
      .toMatchObject({ code: 1, data: { error: "invalid_input" } });
    expect(await runCli(["disable", "--admin"], { id: "prowlarr", rev: 1 }))
      .toMatchObject({ code: 1, data: { error: "invalid_input" } });
  }, 30_000);

  it("rejects wrong-channel hits across verify, search, and install", async () => {
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["115", "quark", "magnet"],
      sources: [{ id: "prowlarr", kind: "prowlarr", enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } }],
    };

    // Requested quark, hit magnet -> unverified.
    postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "found", count: 1, matched: ["magnet"] } };
    expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["quark"] }))
      .toMatchObject({ code: 1, data: { verified: false } });

    // Response claims a channel outside the source's authorized capabilities -> unverified.
    postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "found", count: 1, matched: ["quark"] } };
    expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["quark"] }))
      .toMatchObject({ code: 1, data: { verified: false } });

    // Omitting target channels on a media verify -> target_required.
    postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "found", count: 1, matched: ["magnet"] } };
    expect(await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片" }))
      .toMatchObject({ code: 1, data: { verified: false, error: "target_required" } });

    // Search response containing a candidate outside requested channels fails closed.
    postReply = {
      status: "found",
      snapshotId: "prowlarr_0123456789ab",
      searches: [{ sourceId: "prowlarr", status: "found", count: 1 }],
      total: 1,
      nextOffset: null,
      candidates: [{ title: "样片", channel: "magnet", origins: [{ sourceId: "prowlarr" }] }],
    };
    expect(await runCli(["search", "--admin"], { keyword: "样片", channels: ["quark"] }))
      .toMatchObject({ code: 1, data: { error: "invalid_response" } });
  }, 30_000);

  it("rejects malicious identifiers, cross-source spoofing, and untrusted diagnostics without echoing secrets", async () => {
    const id = randomUUID();
    const prowlarrEntry = {
      id: "prowlarr",
      kind: "prowlarr",
      enabled: true,
      capabilities: { media: ["magnet"], subtitles: "none" },
    };
    const connectorEntry = {
      id,
      revision: 1,
      kind: "connector",
      enabled: true,
      capabilities: { media: ["quark"], subtitles: "none" },
    };
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["quark", "magnet"],
      sources: [prowlarrEntry, connectorEntry],
    };

    // 1. Malicious CLI stdin identifiers fail closed BEFORE hitting the network.
    for (const badKind of ["", "../pansou", secret, "PROWLARR", "__proto__", "constructor", "bad kind", "a".repeat(33)]) {
      expect(await runCli(["install", "--admin"], { kind: badKind, baseUrl: "https://index.example.invalid", test: { keyword: "样片", channels: ["quark"] } }))
        .toMatchObject({ code: 1, data: { error: "invalid_input" } });
    }
    for (const badId of ["", "../prowlarr", secret, "connector", "http-json", "composite", "__proto__", "constructor"]) {
      expect(await runCli(["verify", "--admin"], { sourceId: badId, keyword: "样片", channels: ["magnet"] }))
        .toMatchObject({ code: 1, data: { error: "invalid_input" } });
    }
    expect(await runCli(["search", "--admin"], { keyword: "样片", sourceIds: ["../evil"] }))
      .toMatchObject({ code: 1, data: { error: "invalid_input" } });
    expect(await runCli(["search", "--admin"], { keyword: "样片", offset: 1, snapshotId: "../evil_0123456789ab" }))
      .toMatchObject({ code: 1, data: { error: "invalid_input" } });
    expect(calls).toHaveLength(0);

    // 2. Malicious inventory records fail closed on doctor.
    for (const badSource of [
      { id: "evil", kind: "connector", enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
      { id: "prowlarr", kind: "prowlarr", revision: 1, enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
      { id: "connector", kind: "connector", enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
      { id: "constructor", kind: "constructor", enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
      { id: secret, kind: secret, enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
      { id, kind: "pansou", enabled: true, capabilities: { media: ["quark"], subtitles: "none" } },
    ]) {
      inventoryReply = { environment: { desktop: false, role: "standalone" }, channels: ["quark", "magnet"], sources: [badSource] };
      expect(await runCli(["doctor", "--admin"])).toMatchObject({ code: 1, data: { error: "invalid_response" } });
    }
    // Duplicate source IDs fail closed.
    inventoryReply = { environment: { desktop: false, role: "standalone" }, channels: ["magnet"], sources: [prowlarrEntry, prowlarrEntry] };
    expect(await runCli(["doctor", "--admin"])).toMatchObject({ code: 1, data: { error: "invalid_response" } });

    // Restore valid inventory for response-spoofing tests.
    inventoryReply = { environment: { desktop: false, role: "standalone" }, channels: ["quark", "magnet"], sources: [prowlarrEntry, connectorEntry] };

    // 3. Cross-source reason spoofing & arbitrary reason strings are stripped, never echoed.
    postReply = { sourceId: id, media: { sourceId: id, status: "failed", count: 0, reason: "PROWLARR_AUTH_FAILED" } };
    const spoofedReason = await runCli(["verify", "--admin"], { sourceId: id, keyword: "样片", channels: ["quark"] });
    expect(spoofedReason).toMatchObject({ code: 1, data: { verified: false } });
    expect(spoofedReason.text).not.toContain("PROWLARR_AUTH_FAILED");

    postReply = { sourceId: "prowlarr", media: { sourceId: "prowlarr", status: "failed", count: 0, reason: "PROWLARR_EVIL_INJECTION" } };
    const badSuffix = await runCli(["verify", "--admin"], { sourceId: "prowlarr", keyword: "样片", channels: ["magnet"] });
    expect(badSuffix).toMatchObject({ code: 1, data: { verified: false } });
    expect(badSuffix.text).not.toContain("PROWLARR_EVIL_INJECTION");

    // 4. Snapshot prefix not participating in searches fails closed even when singleton exists in inventory.
    postReply = {
      status: "found",
      snapshotId: "prowlarr_0123456789ab",
      searches: [{ sourceId: id, status: "found", count: 1 }],
      total: 1,
      nextOffset: null,
      candidates: [{ title: "样片", channel: "quark", origins: [{ sourceId: id }] }],
    };
    expect(await runCli(["search", "--admin"], { keyword: "样片", channels: ["quark"] }))
      .toMatchObject({ code: 1, data: { error: "invalid_response" } });

    // 5. Malicious diagnostics payloads fail closed and never echo strings/secrets.
    for (const rawPayload of [
      JSON.stringify({ sourceId: id, media: { sourceId: id, status: "found", count: 1, matched: ["quark"] }, diagnostics: { authEnabled: true, leak: secret } }),
      JSON.stringify({ sourceId: id, media: { sourceId: id, status: "found", count: 1, matched: ["quark"] }, diagnostics: { "bad-key": true } }),
      `{"sourceId":"${id}","media":{"sourceId":"${id}","status":"found","count":1,"matched":["quark"]},"diagnostics":{"__proto__":true}}`,
      JSON.stringify({ sourceId: id, media: { sourceId: id, status: "found", count: 1, matched: ["quark"] }, diagnostics: secret }),
      JSON.stringify({
        sourceId: id,
        media: { sourceId: id, status: "found", count: 1, matched: ["quark"] },
        diagnostics: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`metric${i}`, i])),
      }),
    ]) {
      postReply = rawPayload;
      expect(await runCli(["verify", "--admin"], { sourceId: id, keyword: "样片", channels: ["quark"] }))
        .toMatchObject({ code: 1, data: { error: "invalid_response" } });
    }
  }, 30_000);

  it("isolates per-channel health in doctor while preserving legacy, disabled, credential, global and partial issues", async () => {
    const id = randomUUID();
    const baseSource = {
      id,
      revision: 1,
      kind: "connector",
      enabled: true,
      capabilities: { media: ["quark", "uc", "tianyi"], subtitles: "none" },
    };

    // 1. UC fault must not poison healthy quark or unqueried tianyi; private per-channel messages stay stripped.
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["quark", "uc", "tianyi"],
      sources: [{
        ...baseSource,
        lastMedia: {
          status: "fault",
          outcome: "failed",
          matched: ["quark"],
          message: secret,
          channels: {
            quark: { status: "ok", outcome: "found", matched: true, message: secret },
            uc: { status: "fault", outcome: "failed", message: secret },
          },
        },
      }],
    };
    const isolated = await runCli(["doctor", "--admin"]);
    expect(isolated).toMatchObject({
      code: 0,
      data: {
        sources: [{
          id,
          lastMedia: "fault",
          lastQuery: {
            outcome: "failed",
            matched: ["quark"],
            channels: {
              quark: { status: "ok", outcome: "found", matched: true },
              uc: { status: "fault", outcome: "failed" },
            },
          },
        }],
        drives: [
          { channel: "quark", issues: [] },
          { channel: "uc", issues: ["fault"] },
          { channel: "tianyi", issues: [] },
        ],
      },
    });
    expect(isolated.text).not.toContain("message");

    // 2. Partial per-channel health surfaces degraded on that drive only, preserving matched evidence.
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["115", "quark", "uc", "magnet"],
      sources: [{
        ...baseSource,
        capabilities: { media: ["115", "magnet", "quark", "uc"], subtitles: "none" },
        lastMedia: {
          status: "fault",
          outcome: "failed",
          matched: ["115", "magnet", "quark"],
          channels: {
            "115": { status: "ok", outcome: "found", matched: true },
            magnet: { status: "degraded", outcome: "partial", matched: true },
            quark: { status: "ok", outcome: "found", matched: true },
            uc: { status: "fault", outcome: "failed" },
          },
        },
      }],
    };
    expect(await runCli(["doctor", "--admin"])).toMatchObject({
      code: 0,
      data: {
        drives: [
          { channel: "115", available: ["115", "magnet"], issues: ["degraded"] },
          { channel: "quark", issues: [] },
          { channel: "uc", issues: ["fault"] },
        ],
      },
    });

    // 3. Global faults (lastProbe, missing_credential, unscoped legacy lastMedia, empty channels map) and disabled still apply.
    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["quark", "uc"],
      sources: [{
        ...baseSource,
        issue: "missing_credential",
        lastProbe: "fault",
        lastMedia: {
          status: "ok",
          outcome: "found",
          matched: ["quark"],
          channels: { quark: { status: "ok", outcome: "found", matched: true } },
        },
      }],
    };
    expect(await runCli(["doctor", "--admin"])).toMatchObject({
      code: 0,
      data: {
        drives: [
          { channel: "quark", configured: [], issues: ["missing_credential", "fault"] },
          { channel: "uc", configured: [], issues: ["missing_credential", "fault"] },
        ],
      },
    });

    inventoryReply = {
      environment: { desktop: false, role: "standalone" },
      channels: ["quark", "uc"],
      sources: [{ ...baseSource, enabled: false, lastMedia: { status: "ok", outcome: "found", channels: { quark: { status: "ok", outcome: "found", matched: true } } } }],
    };
    expect(await runCli(["doctor", "--admin"])).toMatchObject({
      code: 0,
      data: { drives: [{ channel: "quark", issues: ["disabled"] }, { channel: "uc", issues: ["disabled"] }] },
    });

    for (const legacyMedia of [{ status: "fault" }, { status: "fault", outcome: "failed", channels: {} }]) {
      inventoryReply = {
        environment: { desktop: false, role: "standalone" },
        channels: ["quark", "uc"],
        sources: [{ ...baseSource, lastMedia: legacyMedia }],
      };
      expect(await runCli(["doctor", "--admin"])).toMatchObject({
        code: 0,
        data: { drives: [{ channel: "quark", issues: ["fault"] }, { channel: "uc", issues: ["fault"] }] },
      });
    }
  }, 30_000);

  it("fails closed on untrusted lastMedia.channels payloads and rejects cross-channel verification receipts", async () => {
    const id = randomUUID();
    const baseSource = {
      id,
      revision: 1,
      kind: "connector",
      enabled: true,
      capabilities: { media: ["quark", "uc"], subtitles: "none" },
    };

    for (const badPayload of [
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: secret }] }),
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: { status: "ok", channels: secret } }] }),
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: { status: "ok", channels: { [secret]: { status: "ok", outcome: "found" } } } }] }),
      `{"environment":{"desktop":false,"role":"standalone"},"channels":["quark"],"sources":[{"id":"${id}","revision":1,"kind":"connector","enabled":true,"capabilities":{"media":["quark","uc"],"subtitles":"none"},"lastMedia":{"status":"ok","channels":{"__proto__":{"status":"ok","outcome":"found"}}}}]}`,
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: { status: "ok", channels: { quark: { status: "broken", outcome: "found" } } } }] }),
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: { status: "ok", channels: { quark: { status: "ok", outcome: "skipped" } } } }] }),
      JSON.stringify({ environment: { desktop: false, role: "standalone" }, channels: ["quark"], sources: [{ ...baseSource, lastMedia: { status: "ok", channels: { quark: { status: "ok", outcome: "found", matched: "yes" } } } }] }),
    ]) {
      inventoryReply = badPayload;
      expect(await runCli(["doctor", "--admin"])).toMatchObject({ code: 1, data: { error: "invalid_response" } });
    }

    // A verify receipt whose executed channels only covered quark cannot certify a requested uc target.
    inventoryReply = { environment: { desktop: false, role: "standalone" }, channels: ["quark", "uc"], sources: [baseSource] };
    postReply = {
      sourceId: id,
      media: { sourceId: id, status: "found", count: 1, channels: ["quark"], matched: ["uc"] },
    };
    expect(await runCli(["verify", "--admin"], { sourceId: id, keyword: "样片", channels: ["uc"] }))
      .toMatchObject({ code: 1, data: { verified: false } });
  }, 30_000);
});
