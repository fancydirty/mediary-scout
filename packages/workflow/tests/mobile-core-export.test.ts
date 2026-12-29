import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import vector from "./fixtures/mobile-core-golden-vectors.json" with { type: "json" };
import rangeVectors from "./fixtures/mobile-range-plan-vectors.json" with { type: "json" };

type Sync = typeof import("../src/sync/index.js");
type DirectPlay = typeof import("../src/direct-play/index.js");
const exec = promisify(execFile);
const exporter = resolve("scripts/export-mobile-core.mjs");
const fromHex = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

// Import real files built by a separate process rather than asking Vite to
// re-bundle the export and potentially hide a broken subpath or chunk import.
const importOutput = async <T>(file: string) => await import(/* @vite-ignore */ pathToFileURL(file).href) as T;

describe("generated @mediary/core package", () => {
  let out: string;
  let temp: string;
  beforeAll(async () => {
    const staging = resolve("node_modules/.cache");
    await mkdir(staging, { recursive: true });
    temp = await mkdtemp(join(staging, "mobile-export-test-"));
    out = join(temp, "marked");
    await mkdir(out);
    await writeFile(join(out, ".mediary-core-target"), "test fixture\n");
    const result = await exec(process.execPath, [exporter, "--out", out]);
    expect(result.stdout).toMatch(/AST gate passed/);
  }, 30_000);
  afterAll(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

  it("has isolated ESM exports, reproducible bytes, and a runnable in-memory testing subpath", async () => {
    const pkg = JSON.parse(await readFile(join(out, "package.json"), "utf8"));
    expect(pkg).toMatchObject({ name: "@mediary/core", type: "module", dependencies: {},
      exports: { "./web-search": { default: "./web-search.js" }, "./sync": { default: "./sync.js" }, "./direct-play": { default: "./direct-play.js" }, "./testing": { default: "./testing.js" } },
    });
    expect((await exec(process.execPath, [exporter, "--out", out, "--check"])).stdout).toMatch(/verified.*AST gate passed/);
    const check = await exec(process.execPath, ["--input-type=module", "-e", `
      import { createInProcessSyncWorker, MEDIARY_CORE_TESTING_ONLY_SENTINEL } from './testing.js';
      import * as sync from './sync.js';
      const worker = createInProcessSyncWorker();
      try {
        const retired = ['formatMasterSyncKey', 'parseMasterSyncKey', 'parseMasterSyncKeyOrUri', 'generateMasterSyncKey',
          'formatSyncPairingUri', 'parseSyncPairingUri', 'parseCinemaLink', 'cinemaServiceId', 'deriveVaultKeys',
          'MediarySyncHttpClient', 'LINK_REQUEST_PREFIX', 'LINK_WINDOW_MS', 'cinemaExecutors'];
        if (retired.some(name => name in sync)) throw new Error("Retired API in mobile core");
        const response = await worker.transport("https://sync-test.mediaryscout.app/v1/links/collect", {method:"POST"});
        console.log(MEDIARY_CORE_TESTING_ONLY_SENTINEL, typeof sync.MediarySyncV2Client, response.status);
      } finally { worker.close(); }
    `], { cwd: out });
    expect(check.stdout.trim()).toBe("__MEDIARY_CORE_TESTING_ONLY_DO_NOT_SHIP__ function 404");
    await expect(exec(process.execPath, [exporter, "--out", join(temp, "unmarked")])).rejects.toThrow(/Refusing unmarked/);
  }, 30_000);

  it("omits host checkout and service code from every mobile chunk, declaration and testing entry", async () => {
    const files = (await readdir(out, { recursive: true })).filter(name => /\.(?:js|d\.ts)$/.test(name));
    expect(files).toEqual(expect.arrayContaining(["web-search.js", "web-search.d.ts", "sync.js", "sync.d.ts", "direct-play.js", "direct-play.d.ts", "testing.js", "testing.d.ts"]));
    const forbidden = /node:sqlite|CREATE (?:TABLE|TRIGGER)|createD1Store|D1Database|WAFFO_PRIVATE_KEY|LEASE_ED25519_PRIVATE_KEY|OTP_HMAC_KEY|SYNC_KEK|@waffo|deliverOtp|leasePublicKey|servePortal|review-tenant/;
    const leaks = [];
    for (const name of files) {
      const text = await readFile(join(out, name), "utf8");
      expect(forbidden.test(text), name).toBe(false);
      if (/checkout\/handoff|checkoutHandoff|Billing unavailable|MediarySyncV2HostClient/.test(text)) leaks.push(name);
    }
    expect(leaks).toEqual([]);
    const sync = await importOutput<Sync>(join(out, "sync.js"));
    expect(sync.MediarySyncV2Client.prototype).not.toHaveProperty("handoff");
    expect(sync.MEDIARY_CLIENT_PROTOCOL).toBe(1);
    expect(sync.SYNC_ERROR_CODES).toContain("client_upgrade_required");
  });

  it.each(["WebCrypto", "native"])("runs the emitted mobile client with %s signing against the memory transport", async kind => {
    const sync = await importOutput<Sync>(join(out, "sync.js"));
    const testing = await importOutput<typeof import("../src/mobile-testing/index.js")>(join(out, "testing.js"));
    const now = 1_800_000_000_000;
    const fixture = testing.createInProcessSyncWorker({ clock: () => now });
    try {
      const options = { transport: fixture.transport, publicKeys: await fixture.publicKeys, audience: "sync-test" } as const;
      const host = new sync.MediarySyncV2Client({ ...options, installation: await sync.createInstallationProof(), surface: "desktop" });
      const proof = await sync.createInstallationProof();
      const signedPages: string[][] = [];
      const phone = new sync.MediarySyncV2Client({ ...options, surface: "mobile", installation: kind === "WebCrypto" ? proof : {
        kind: "native", clientProof: proof.clientProof,
        async signBytes(message) {
          const fields = JSON.parse(new TextDecoder().decode(message));
          if (fields[2] === "cinema" && fields[4].startsWith("/v2/changes?")) signedPages.push(fields);
          return new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, proof.privateKey, new Uint8Array(message)));
        },
      } });
      const challenge = await host.sendOtp("login", "fixture@example.org");
      const account = await host.verifyOtp("login", challenge, fixture.state.code);
      fixture.state.passEnd = now + 86_400_000;
      const session = await host.start(account, { sharingVersion: 1, library: "local" });
      if ("existing" in session) throw new Error("Test mailbox must start empty");
      await host.ready(session);
      const ticket = await host.quickLogin(session);
      const viewer = await phone.redeem(ticket.ticket);
      expect(viewer.verifiedLease.role).toBe("viewer");
      expect(viewer.account).toMatchObject({ email: "fixture@example.org", surface: "mobile",
        rights: { mayRequestOwnDeletion: true, mayBill: false }, sessionExpiresAt: now + 30 * 86_400_000 });
      await expect(phone.me(viewer.account!)).resolves.toMatchObject({ email: "fixture@example.org" });
      const row = await sync.cinemaRecord(session.keys, "title", { logicalKey: "movie:42",
        deviceId: session.slot, hlc: sync.advanceHlcLocal(null, now, session.slot),
        deleted: false, payload: { fileId: "987654321234567891" } });
      const wire = host.data(session);
      expect((await wire.pushBatch([row])).results).toEqual([{ ok: true, rev: 1, seq: 1 }]);
      expect((await wire.pushBatch([row])).results[0]).toMatchObject({ ok: false, conflict: { rev: 1, seq: 1 } });
      const second = await sync.cinemaRecord(session.keys, "title", { logicalKey: "movie:43",
        deviceId: session.slot, hlc: sync.advanceHlcLocal(null, now, session.slot), deleted: false, payload: { title: "Next" } });
      await wire.pushBatch([second]);
      const start = fixture.routes.length, data = phone.data(viewer);
      const page = await data.changes(0, 1);
      expect(page.nextSeq).toBe(1);
      expect(await sync.openSyncRecord(viewer.keys, page.changes[0]!)).toMatchObject({ payload: { fileId: "987654321234567891" } });
      expect(sync.SYNC_READ_PAGE_LIMIT).toBe(500);
      expect(sync.SYNC_BATCH_LIMIT).toBe(200);
      const tail = await data.changes(page.nextSeq);
      expect(await sync.openSyncRecord(viewer.keys, tail.changes[0]!)).toMatchObject({ payload: { title: "Next" } });
      expect(fixture.routes.slice(start)).toEqual(["POST /v2/devices/challenge", "GET /v2/changes", "GET /v2/changes"]);
      if (kind === "native") {
        expect(signedPages.map(fields => fields.length)).toEqual([14, 14]);
        expect(signedPages.map(fields => fields[4])).toEqual(["/v2/changes?since=0&limit=1", "/v2/changes?since=1&limit=500"]);
        expect(signedPages[1]!.at(-1)).toBe(page.nextChallenge);
      }
      await expect(phone.data(viewer).pushBatch([row])).rejects.toMatchObject({ status: 403 });
    } finally { fixture.close(); }
  });

  it.each(["directory", "unowned file"])("rejects a colliding %s without writing anything", async kind => {
    const target = join(temp, kind);
    await mkdir(target);
    await writeFile(join(target, ".mediary-core-target"), "test fixture\n");
    const collision = join(target, "sync.js");
    if (kind === "directory") await mkdir(collision);
    else await writeFile(collision, "original content");
    await expect(exec(process.execPath, [exporter, "--out", target])).rejects.toThrow(/Unexpected file in mobile export target: sync.js/);
    expect((await readdir(target)).sort()).toEqual([".mediary-core-target", "sync.js"]);
    if (kind !== "directory") expect(await readFile(collision, "utf8")).toBe("original content");
  }, 30_000);

  it("leaves unrelated BUILD_INFO.json untouched even in a marked target", async () => {
    const target = join(temp, "foreign-manifest");
    await mkdir(target);
    await writeFile(join(target, ".mediary-core-target"), "test fixture\n");
    const manifest = join(target, "BUILD_INFO.json");
    const unrelated = '{"commit":"abc"}';
    await writeFile(manifest, unrelated);
    await expect(exec(process.execPath, [exporter, "--out", target])).rejects.toThrow(/Unexpected file in mobile export target: BUILD_INFO\.json/);
    expect((await readdir(target)).sort()).toEqual([".mediary-core-target", "BUILD_INFO.json"]);
    expect(await readFile(manifest, "utf8")).toBe(unrelated);
  }, 30_000);

  it("checks bytes rather than the repository commit, but requires an authentic manifest shape", async () => {
    const target = join(temp, "unrelated-commit");
    await cp(out, target, { recursive: true });
    const manifest = join(target, "BUILD_INFO.json");
    const info = JSON.parse(await readFile(manifest, "utf8"));
    expect(info).toMatchObject({ generator: "@mediary/core-exporter", schemaVersion: 1, dirty: expect.any(Boolean) });
    const check = () => exec(process.execPath, [exporter, "--out", target, "--check"]);
    await writeFile(manifest, JSON.stringify({ ...info, commit: "0".repeat(40) }));
    await expect(check()).resolves.toMatchObject({ stdout: expect.stringContaining("verified") });
    await writeFile(manifest, JSON.stringify({ ...info, files: {} }));
    await expect(check()).rejects.toThrow(/out of date: BUILD_INFO\.json/);
  }, 30_000);

  it("refuses an active publisher and recovers a stale lock only after its PID exits", async () => {
    const target = join(temp, "locked");
    await cp(out, target, { recursive: true });
    const lock = join(target, ".mediary-core-lock");
    const apply = () => exec(process.execPath, [exporter, "--out", target]);
    const token = "00000000-0000-4000-8000-000000000000";
    const active = JSON.stringify({ pid: process.pid, token });
    await writeFile(lock, active);
    await expect(apply()).rejects.toThrow(/export is locked/);
    expect(await readFile(lock, "utf8")).toBe(active);
    const expired = Number((await exec(process.execPath, ["-p", "process.pid"])).stdout);
    await writeFile(lock, JSON.stringify({ pid: expired, token }));
    // Two contenders can see the same dead owner. At least one must publish;
    // the other may succeed in sequence or encounter the live lock.
    const results = await Promise.allSettled([apply(), apply()]);
    expect(results.some(result => result.status === "fulfilled")).toBe(true);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ message: expect.stringMatching(/export is locked/) });
    expect((await readdir(target)).some(name => name.startsWith(".mediary-core-lock"))).toBe(false);
    await expect(exec(process.execPath, [exporter, "--out", target, "--check"])).resolves.toMatchObject({ stdout: expect.stringContaining("verified") });
  }, 30_000);

  it("recovers an interrupted publication without treating newer owned chunks as foreign files", async () => {
    const target = join(temp, "interrupted");
    await cp(out, target, { recursive: true });
    const pending = join(target, ".mediary-core-publication");
    await mkdir(pending);
    const intermediate = "export const partiallyPublished = true;\n";
    const owned = createHash("sha256").update(intermediate).digest("hex");
    await writeFile(join(pending, "plan.json"), JSON.stringify({ files: { "sync.js": [owned], "stale-module.js": [owned] } }));
    await writeFile(join(target, "sync.js"), intermediate);
    await writeFile(join(target, "stale-module.js"), intermediate);
    await expect(exec(process.execPath, [exporter, "--out", target])).resolves.toMatchObject({ stdout: expect.stringContaining("AST gate passed") });
    await expect(exec(process.execPath, [exporter, "--out", target, "--check"])).resolves.toMatchObject({ stdout: expect.stringContaining("verified") });
  }, 30_000);

  it("exports playback authoring and the same range contract used by native consumers", async () => {
    const sync = await importOutput<Sync>(join(out, "sync.js"));
    const direct = await importOutput<DirectPlay>(join(out, "direct-play.js"));
    expect(sync.PLAYBACK_TICKS_PER_SECOND).toBe(10_000_000);
    expect(typeof sync.authorPlaybackProgress).toBe("function");
    const input = { mediaType: "movie", tmdbId: 1, seasonNumber: 0, episodeNumber: 1, intent: "checkpoint",
      positionSeconds: 45, durationSeconds: 600, nowMs: 1000 } as const;
    expect(sync.planProgress(input, sync.advanceHlcLocal(null, input.nowMs, "phone"), null)).toMatchObject({
      seasonNumber: 1, episodeNumber: 1, positionTicks: "450000000", played: false,
    });
    expect(JSON.parse(await readFile(join(out, "fixtures/range-plan-vectors.json"), "utf8"))).toEqual(rangeVectors);
    for (const { header, totalBytes, resolved, spans } of rangeVectors.ranges) {
      const range = direct.resolveClientRange(direct.parseClientRange(header), totalBytes);
      expect(range).toEqual(resolved);
      expect(range.status === 416 ? [] : direct.upstreamSpans(range.start, range.end)).toEqual(spans);
    }
  });

  it("tests the emitted crypto/AAD, decoding, big IDs and provider vectors, not just fixture contents", async () => {
    const sync = await importOutput<Sync>(join(out, "sync.js"));
    const direct = await importOutput<DirectPlay>(join(out, "direct-play.js"));
    expect(JSON.parse(await readFile(join(out, "fixtures/golden-vectors.json"), "utf8"))).toEqual(vector);
    const master = fromHex(vector.masterKeyHex);
    const keys = await sync.deriveCinemaKeys(master);
    expect(keys.vaultId).toBe(vector.vaultId);
    expect(Object.keys(keys).sort()).toEqual(["kBlob", "kId", "kRecord", "vaultId"]);
    expect(hex(keys.kRecord)).toBe(vector.recordRootHex);
    expect(hex(keys.kBlob)).toBe(vector.blobRootHex);
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(array => {
      const bytes = array as Uint8Array;
      bytes.set(fromHex(bytes.length === 16 ? vector.nonceFixture.saltHex : vector.nonceFixture.ivHex));
      return array;
    });
    try {
      const offset = fromHex(vector.nonzeroOffsetBlob.backingHex).subarray(...vector.nonzeroOffsetBlob.subarray as [number, number]);
      for (const [blob, bytes] of [[vector.emptyBlob, new Uint8Array()], [vector.nonzeroOffsetBlob, offset]] as const) {
        expect(hex(bytes)).toBe(blob.plaintextHex);
        expect(await sync.sha256Hex(bytes)).toBe(blob.sha256);
        expect(await sync.deriveBlobId(keys.kId, blob.sha256)).toBe(blob.blobId);
        const sealed = await sync.sealSyncBlob(keys, blob.blobId, bytes);
        expect(sealed).toHaveLength(blob.envelopeBytes);
        expect(hex(sealed.subarray(29))).toBe(blob.ciphertextAndTagHex);
        expect(sync.bytesToBase64Url(sealed)).toBe(blob.envelopeBase64Url);
        await expect(sync.openSyncBlob(keys, blob.blobId, sealed, blob.sha256)).resolves.toEqual(bytes);
        await expect(sync.openSyncBlob(keys, `${blob.blobId}x`, sealed)).rejects.toMatchObject({ name: "SyncCryptoError" });
      }
      const { aad: _aad, ct, ...record } = vector.record;
      const coll = "title" as const;
      expect(await sync.deriveEntityKey(keys.kId, coll, record.logicalKey)).toBe(record.ek);
      expect(await sync.sealSyncRecord(keys, { ...record, coll })).toBe(ct);
      await expect(sync.openSyncRecord(keys, { ...record, coll, rev: record.targetRev, ct })).resolves.toMatchObject({ payload: record.payload });
      await expect(sync.openSyncRecord(keys, { ...record, coll, rev: record.targetRev + 1, ct })).rejects.toMatchObject({ name: "SyncCryptoError" });
    } finally { random.mockRestore(); }
    expect(() => direct.utf8Decode(fromHex(vector.malformedUtf8.hex), { fatal: true })).toThrow();
    expect(direct.crc32(direct.utf8Encode(vector.crc32.utf8))).toBe(vector.crc32.unsigned);
    expect(direct.signPath(vector.signPath.path, vector.signPath)).toEqual({ k: vector.signPath.k, v: vector.signPath.v });
    expect(await direct.hmacSha1HexUpper(vector.hmacSha1.key, vector.hmacSha1.message)).toBe(vector.hmacSha1.hexUpper);
    expect(hex(direct.base64DecodeLenient(vector.base64.input))).toBe(vector.base64.hex);
    expect(direct.base64EncodeStd(fromHex(vector.base64.hex))).toBe(vector.base64.standard);
    expect(hex(direct.m115Decode(vector.m115.ciphertext, fromHex(vector.m115.requestKeyHex)))).toBe(vector.m115.plaintextHex);
    for (const parse of [direct.parsePan115Json, direct.parseTianyiJson, direct.parsePan123Json]) {
      expect(parse(vector.bigId.json)).toEqual({ fileId: vector.bigId.value });
    }
    expect(() => direct.parsePan115Json('{"fid":1.2345678901234568e17}')).toThrow(/NOT_INTEGER_LITERAL/);
    const cookie = vector.quarkCookie;
    expect(direct.mergeCookies(cookie.base, direct.splitSetCookieHeader(cookie.folded))).toBe(cookie.afterFolded);
    expect(direct.mergeCookies(cookie.base, [cookie.malformedMaxAge])).toBe(cookie.base);
  });
});

it("rejects the negative AST fixtures before they can enter an export", async () => {
  const { assertPortableJavaScript } = await importOutput<{ assertPortableJavaScript: (source: string, path: string, options?: { testing: boolean }) => Set<string> }>(exporter);
  for (const [source, message] of [
    ["export const x = Buffer.from('x')", /free identifier Buffer/],
    ["export const host = global;", /free identifier global/],
    ["export * from 'node:fs'", /external/],
    ["export const x = () => import('node:fs')", /external/],
    ["export const x = AbortSignal.timeout(1)", /AbortSignal.timeout/],
    ["export const x = globalThis.AbortSignal['any']([])", /AbortSignal.any/],
    ["const { Buffer: Bytes } = globalThis; export { Bytes }", /global Buffer/],
    ["const { timeout } = AbortSignal; export { timeout }", /AbortSignal.timeout/],
    ["export const x = /(?<!x)y/", /lookbehind/],
    ["export const x = new RegExp('(?<=x)y')", /lookbehind/],
    ["export const x = import.meta.url", /import.meta/],
    ["export const x = '__MEDIARY_CORE_TESTING_ONLY_DO_NOT_SHIP__'", /sentinel/],
  ] as const) {
    expect(() => assertPortableJavaScript(source, "bad.js")).toThrow(message);
    if (!source.includes("TESTING_ONLY")) expect(() => assertPortableJavaScript(source, "testing.js", { testing: true })).toThrow(message);
  }
  expect(() => assertPortableJavaScript("process.getBuiltinModule('node:sqlite')", "testing.js", { testing: true }))
    .toThrow(/free identifier process/);
  expect(() => assertPortableJavaScript("const Buffer = 1; export const data = { Buffer, process: 'a field' }", "ok.js")).not.toThrow();
});
