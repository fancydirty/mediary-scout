import { testOrigin, testWire } from "./fixtures/v2-wire.js";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  advanceHlcLocal, appendWorkspaceAncestor, base64UrlToBytes, bytesToBase64Url, canonicalJsonStringify, compareHlc, copyLogicalKey,
  deriveBlobId, deriveEntityKey, deriveCinemaKeys, detectWorkspaceConflict, driveLogicalKey, episodeLogicalKey,
  createInstallationProof, installationNonce, hashSyncEnvelope, maxDecimalIntStrings, signInstallation, type NativeInstallationSigner,
  MediarySyncV2Client, mergeSyncEnvelope, mergeWorkspacePayload, openSyncBlob, openSyncRecord,
  progressLogicalKey, receiveHlcRemote, releaseLease,
  runSyncCycle, sanitizeCredentialForSync, sealSyncBlob, sealSyncRecord, seasonLogicalKey, sha256Hex,
  sourceLogicalKey, subtitleLogicalKey, SYNC_COLLECTIONS, SyncCryptoError, SyncHttpError, SyncVaultResetError, toMediaNamespace,
  tryAcquireOrRenewLease, type CopyPayload, type DrivePayload, type EpisodePayload, type LocalSyncRecord,
  type MessagePayload, type ProgressPayload, type SeasonPayload, type SubtitlePayload, type SyncApplyBatch, type SyncBatchWrite,
  type SyncCheckpoint, type SyncCollection, type SyncEnvelope, type SyncPayloads, type SyncStorageAdapter,
  type SyncChange, type SyncPushReceipt, type SyncWriteResult, type TitlePayload, type CinemaKeys,
  type WorkspaceConflict, type WorkspacePayload,
} from "../src/sync/index.js";

const options = { numRuns: 150, seed: 0x5137b };
const master = Uint8Array.from({ length: 32 }, (_, i) => i);
const h = (ms: number, device = "alice") => advanceHlcLocal(null, ms, device);
function env<T>(payload: T | null, ms: number, device = "alice", logicalKey = "entity", deleted = false): SyncEnvelope<T> {
  return { logicalKey, hlc: h(ms, device), deviceId: device, payload, deleted };
}
const playback = (positionTicks: string, extra: Partial<ProgressPayload> = {}): ProgressPayload =>
  ({ positionTicks, durationTicks: "999999999999999999", played: false, playCount: 1, ...extra });
const note = (hash: string, baseHash?: string): WorkspacePayload =>
  ({ path: "memories/cue.md", content: `content ${hash}`, contentHash: hash, ...(baseHash ? { baseHash } : {}) });
const drive = (extra: Partial<DrivePayload> = {}): DrivePayload => ({ provider: "tianyi", providerUid: "abc", label: "drive",
  rootCid: null, moviesCid: null, tvCid: null, animeCid: null, createdAt: "2026-01-01", credentialEpoch: 0, ...extra });
const utf8 = new TextEncoder();
let keys: CinemaKeys;
beforeAll(async () => { keys = await deriveCinemaKeys(master); });

describe("V2 installation signing", () => {
  it.each(["sync", "sync-test"] as const)("signs the same exact %s message through WebCrypto and the native adapter", async audience => {
    const proof = await createInstallationProof();
    expect(proof.privateKey.extractable).toBe(false);
    const key = await crypto.subtle.importKey("raw", base64UrlToBytes(proof.clientProof), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    const origin = audience === "sync" ? "https://sync.mediaryscout.app" : testOrigin;
    const challengeId = 'challenge/影院+"';
    const expected = utf8.encode(JSON.stringify(["mediary-sync-v2", origin, "otp/verify", "login", challengeId, "012345"]));
    class Signer implements NativeInstallationSigner {
      readonly kind = "native";
      readonly clientProof = proof.clientProof;
      readonly messages: Uint8Array[] = [];
      async signBytes(message: Uint8Array) {
        this.messages.push(message);
        return new Uint8Array(await crypto.subtle.sign(algorithm, proof.privateKey, new Uint8Array(message)));
      }
    }
    const native = new Signer();
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(origin + "/v2/otp/verify");
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Mediary-Client-Proof")).toBe(proof.clientProof);
      const signature = base64UrlToBytes(headers.get("X-Mediary-Signature")!);
      expect(signature).toHaveLength(64);
      expect(await crypto.subtle.verify(algorithm, key, signature, expected)).toBe(true);
      return Response.json({ surface: "mobile" });
    });
    for (const installation of [proof, native]) {
      const client = new MediarySyncV2Client({ installation, audience, publicKeys: {}, transport, surface: "mobile" });
      await client.verifyOtp("login", { challengeId, expiresAt: 1, resendAt: 0 }, "012345");
    }
    expect(native.messages).toEqual([expected]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("keeps the WebCrypto private, non-extractable P-256 key checks", async () => {
    const proof = await createInstallationProof();
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, false, ["sign", "verify"]);
    for (const privateKey of [pair.privateKey, pair.publicKey, other.privateKey]) {
      await expect(signInstallation({ ...proof, privateKey }, testOrigin, "logout", "challenge")).rejects.toThrow("Invalid installation key");
    }
  });

  it("rejects malformed native public keys before even an unsigned login request", async () => {
    const { clientProof } = await createInstallationProof();
    const signBytes = vi.fn(), transport = vi.fn<typeof fetch>();
    for (const invalid of ["", clientProof.slice(1), clientProof + "=", clientProof.slice(0, -1) + "B",
      clientProof.slice(0, -1) + "+", bytesToBase64Url(new Uint8Array(65)), null, [clientProof]]) {
      const installation = { kind: "native" as const, clientProof: invalid as string, signBytes };
      expect(() => new MediarySyncV2Client({ installation, audience: "sync-test", surface: "mobile", publicKeys: {}, transport })).toThrow(TypeError);
    }
    expect(signBytes).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects an off-curve native P-256 point (04 || 00*64) before sending an unsigned OTP request", async () => {
    const signBytes = vi.fn(), transport = vi.fn<typeof fetch>();
    const offCurve = bytesToBase64Url(Uint8Array.of(4, ...new Uint8Array(64)));
    const installation: NativeInstallationSigner = { kind: "native", clientProof: offCurve, signBytes };
    const client = new MediarySyncV2Client({ installation, audience: "sync-test", surface: "mobile", publicKeys: {}, transport });
    await expect(client.sendOtp("login", "fixture@example.org")).rejects.toThrow("Invalid installation proof");
    await expect(client.verifyOtp("login", { challengeId: "id", expiresAt: 1, resendAt: 0 }, "012345")).rejects.toThrow("Invalid installation proof");
    expect(signBytes).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it("snapshots the WebCrypto private key when binding an installation", async () => {
    const proof = await createInstallationProof();
    const replacement = await createInstallationProof();
    const originalPublic = await crypto.subtle.importKey("raw", base64UrlToBytes(proof.clientProof),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const expected = utf8.encode(JSON.stringify(["mediary-sync-v2", testOrigin, "otp/verify", "login", "id", "012345"]));
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Mediary-Client-Proof")).toBe(proof.clientProof);
      const signature = base64UrlToBytes(headers.get("X-Mediary-Signature")!);
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, originalPublic, signature, expected)).toBe(true);
      return Response.json({ surface: "mobile" });
    });
    const client = new MediarySyncV2Client({ installation: proof, audience: "sync-test", surface: "mobile", publicKeys: {}, transport });
    proof.privateKey = replacement.privateKey;
    await client.verifyOtp("login", { challengeId: "id", expiresAt: 1, resendAt: 0 }, "012345");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("rejects non-byte arrays and any native signature other than raw 64-byte r||s before transport", async () => {
    const { clientProof } = await createInstallationProof();
    const transport = vi.fn<typeof fetch>();
    const reject = async (result: unknown) => {
      const installation: NativeInstallationSigner = { kind: "native", clientProof, signBytes: async () => result as Uint8Array };
      const client = new MediarySyncV2Client({ installation, audience: "sync-test", surface: "mobile", publicKeys: {}, transport });
      await expect(client.verifyOtp("login", { challengeId: "id", expiresAt: 1, resendAt: 0 }, "012345")).rejects.toThrow("Invalid installation signature");
    };
    for (const invalid of [null, Array(64).fill(0), new Uint16Array(32), new Uint8ClampedArray(64), new Uint8Array(64).buffer,
      new Uint8Array(63), new Uint8Array(65), new Uint8Array(72)]) await reject(invalid);
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 128 }).filter(bytes => bytes.length !== 64), reject), options);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("portable key and identity wire contract", () => {
  it("matches independent SHA-256, HKDF and HMAC golden vectors", async () => {
    expect(keys.vaultId).toBe("b2m5nx36z6v041z6tzk2vs5m2r");
    expect(keys).not.toHaveProperty("authToken");
    expect(keys).not.toHaveProperty("authHash");
    const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    expect(hex(keys.kRecord)).toBe("b2ae8cec26776a247edfded7c9138e041e23137e642a3cad50df0bcc737d6fd8");
    expect(hex(keys.kBlob)).toBe("70d0fd4013ad1d2bf51832281e93436c74e10c4de2aae2ec5f81e4cf0f35077a");
    expect(await deriveEntityKey(keys.kId, "season", "tv:9:s1:uc:abc")).toBe("C1bMlA5Zg2jGeSi3VIVOewZNjerHdT5J-yPt2Qr6vdw");
    expect(await deriveBlobId(keys.kId, "0".repeat(64))).toBe("Um2tpDTM2PPNmvumHz5KCdAdfGuT0x3Mhr4NTV5FLWI");
    expect(base64UrlToBytes(installationNonce())).toHaveLength(32);
  });

  it("only accepts a complete, 32-byte cinema root", async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 64 }), async bytes => {
      if (bytes.length !== 32) await expect(deriveCinemaKeys(bytes)).rejects.toThrow("32 bytes");
      else expect((await deriveCinemaKeys(bytes)).kBlob).toHaveLength(32);
      const encoded = bytesToBase64Url(bytes);
      expect(base64UrlToBytes(encoded)).toEqual(bytes);
      expect(() => base64UrlToBytes(encoded + "=")).toThrow();
    }), options);
    expect(() => base64UrlToBytes("Zh")).toThrow();
  });

  it("rejects pair URIs, keys, short values and custom endpoints before connecting", async () => {
    const transport = vi.fn<typeof fetch>();
    const installation = await createInstallationProof();
    const options = { audience: "sync-test" as const, installation, transport, publicKeys: {}, surface: "desktop" as const };
    const client = new MediarySyncV2Client(options);
    for (const invalid of ["mediary-sync://pair?v=1&k=abc", "MS1-" + "0".repeat(52), "https://example.org", "A".repeat(42)]) {
      expect(() => client.redeem(invalid)).toThrow();
    }
    expect(() => new MediarySyncV2Client({ ...options, audience: "http://example.org" as "sync" })).toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it("fixes the origin and disallows ambient credentials and redirects on every call", async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ exists: true }));
    await testWire(keys, transport).status();
    expect(transport).toHaveBeenCalledExactlyOnceWith(testOrigin + "/v2/status", expect.objectContaining({
      credentials: "omit", redirect: "error",
    }));
  });

  it("can pull subtitle bytes on a fetch runtime without Response.bytes", async () => {
    const expected = Uint8Array.of(0, 49, 255);
    const response = new Response(expected);
    Object.defineProperty(response, "bytes", { value: undefined });
    const client = testWire(keys, async () => response);
    await expect(client.getBlob("b".repeat(43))).resolves.toEqual(expected);
  });

  it("canonically encodes arbitrary bytes in unpadded base64url", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 128 }), bytes => {
      const text = bytesToBase64Url(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(text.length).toBe(Math.ceil(bytes.length * 8 / 6));
      expect(base64UrlToBytes(text)).toEqual(bytes);
    }), options);
  });

  it("separates physical drives but shares viewer progress and TV/anime namespaces", async () => {
    expect(SYNC_COLLECTIONS).toEqual(["title", "season", "episode", "copy", "progress", "subtitle", "workspace", "muse_msg", "muse_thread", "muse_space", "memory", "user_memory", "rejected", "source", "dead_link", "msg", "connector", "connector_secret", "drive", "setting", "lease", "device"]);
    const ns = toMediaNamespace("anime");
    expect(ns).toBe("tv");
    const a = driveLogicalKey(" uc ", " 123 "), b = driveLogicalKey("quark", "123");
    expect(a).toBe("uc:123");
    expect(seasonLogicalKey(ns, 10, 1, a)).toBe("tv:10:s1:uc:123");
    expect(episodeLogicalKey(ns, 10, 1, b)).toBe("tv:10:s1:quark:123");
    expect(copyLogicalKey(ns, 10, 1, a, "E01")).toBe("tv:10:s1:uc:123:E01");
    expect(progressLogicalKey(ns, 10, 1, 2)).toBe("tv:10:s1:e2");
    expect(subtitleLogicalKey("movie", 10, 1, "E01", "c".repeat(64))).toBe(`movie:10:s0:MOVIE:${"c".repeat(64)}`);
    expect(sourceLogicalKey("", "tv:10", "E01")).toBe("unbound:tv:10:E01");
    expect(() => driveLogicalKey("uc", " ")).toThrow();
    const season = seasonLogicalKey(ns, 10, 1, a);
    expect(await deriveEntityKey(keys.kId, "season", season)).not.toBe(await deriveEntityKey(keys.kId, "episode", season));
    expect(await deriveEntityKey(keys.kId, "season", season)).not.toBe(await deriveEntityKey(keys.kId, "season", seasonLogicalKey(ns, 10, 1, b)));
  });

  it("advances past both local and remote clocks including an exhausted counter", () => {
    fc.assert(fc.property(fc.nat(1_000_000), fc.nat(1_000_000), fc.integer({ min: 0, max: 0xffff }), (wall, skew, counter) => {
      const remote = `${String(wall).padStart(15, "0")}-${counter.toString(16).padStart(4, "0")}-zzzzzzzz`;
      const local = h(skew);
      const result = receiveHlcRemote(local, remote, Math.min(wall, skew), "bob");
      expect(result).toMatch(/^\d{15}-[0-9a-f]{4}-[0-9a-z]{8}$/);
      expect(compareHlc(result, local)).toBe(1);
      expect(compareHlc(result, remote)).toBe(1);
      expect(advanceHlcLocal(result, 0, "bob") > result).toBe(true);
    }), options);
    expect(advanceHlcLocal("000000000000009-ffff-zzzzzzzz", 1, "bob")).toBe("000000000000010-0000-bob00000");
    expect(receiveHlcRemote(h(1), "000000000000009-ffff-zzzzzzzz", 1, "bob")).toBe("000000000000010-0000-bob00000");
  });
});

async function recordFixture(coll: SyncCollection, ek: string, deleted: boolean, inner: unknown) {
  const salt = new Uint8Array(16).fill(7), iv = new Uint8Array(12).fill(21);
  const ikm = await crypto.subtle.importKey("raw", new Uint8Array(keys.kRecord), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt,
    info: utf8.encode("mediary-sync/v1/record-seal") }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv,
    additionalData: utf8.encode(`mediary-sync/v1/record|${keys.vaultId}|${coll}|${ek}|4|${Number(deleted)}`), tagLength: 128 },
  key, utf8.encode(JSON.stringify(inner))));
  return { coll, ek, rev: 4, deleted, ct: bytesToBase64Url(Uint8Array.of(1, ...salt, ...iv, ...ct)) };
}

describe("authenticated record and blob framing", () => {
  it("sorts recursively, omits object undefined, and forbids non-finite or rounded integers", () => {
    expect(canonicalJsonStringify({ z: [undefined, { z: 1, a: 2 }], y: undefined, "2": "b", "10": "a" }))
      .toBe('{"10":"a","2":"b","z":[null,{"a":2,"z":1}]}');
    for (const n of [NaN, Infinity, -Infinity, 100_000_000_000_000_001, -Number.MAX_SAFE_INTEGER - 1]) {
      expect(() => canonicalJsonStringify({ value: [n] })).toThrow();
    }
    expect(canonicalJsonStringify({ id: "900719925474099312" })).toBe('{"id":"900719925474099312"}');
  });

  it("seals each int64 ID losslessly and authenticates target revision and tombstone AAD", async () => {
    const logicalKey = "tv:100:s2:uc:888:E07";
    const ek = await deriveEntityKey(keys.kId, "copy", logicalKey);
    await fc.assert(fc.asyncProperty(fc.bigInt({ min: 100_000_000_000_000_001n, max: 999_999_999_999_999_999n }), fc.integer({ min: 1, max: 50_000 }), async (id, rev) => {
      const payload: CopyPayload = { fileIds: [id.toString()] };
      const inner = env(payload, 8, "alice", logicalKey);
      const ct = await sealSyncRecord(keys, { ...inner, coll: "copy", ek, targetRev: rev });
      const wire = { coll: "copy" as const, ek, rev, deleted: false, ct };
      expect(await openSyncRecord(keys, wire)).toEqual({ ...inner, coll: "copy", v: 1 });
      await expect(openSyncRecord(keys, { ...wire, rev: rev + 1 })).rejects.toBeInstanceOf(SyncCryptoError);
      await expect(openSyncRecord(keys, { ...wire, deleted: true })).rejects.toBeInstanceOf(SyncCryptoError);
    }), options);
  });

  it("opens known AES fixture and rejects a forged logical identity even with valid AEAD", async () => {
    const coll = "title" as const;
    const logicalKey = "tv:7";
    const ek = await deriveEntityKey(keys.kId, coll, logicalKey);
    const fixture = (inner: unknown) => recordFixture(coll, ek, false, inner);
    const inner = { v: 1, coll, ...env({ title: "one" }, 3, "alice", logicalKey) };
    expect(await openSyncRecord(keys, await fixture(inner))).toEqual(inner);
    for (const wrongInner of [{ ...inner, logicalKey: "tv:8" }, { ...inner, coll: "season" },
      { ...inner, v: 2 }, { ...inner, deleted: true }, { ...inner, payload: { id: 90071992547409930 } }]) {
      await expect(openSyncRecord(keys, await fixture(wrongInner))).rejects.toBeInstanceOf(SyncCryptoError);
    }
    await expect(openSyncRecord(keys, { ...await fixture(inner), hlc: h(400) })).rejects.toBeInstanceOf(SyncCryptoError);
    await expect(openSyncRecord(keys, { ...await fixture(inner), device: "bob" })).rejects.toBeInstanceOf(SyncCryptoError);
    const sealInput = { ...inner, coll, ek, targetRev: 4 };
    const two = await Promise.all([sealSyncRecord(keys, sealInput), sealSyncRecord(keys, sealInput)]);
    expect(base64UrlToBytes(two[0]!).slice(1, 17)).not.toEqual(base64UrlToBytes(two[1]!).slice(1, 17));
    expect(base64UrlToBytes(two[0]!).slice(17, 29)).not.toEqual(base64UrlToBytes(two[1]!).slice(17, 29));
  });

  it("validates tombstones and merge evidence symmetrically, before drive sanitization", async () => {
    const live = env({ title: "primary" }, 8);
    const version = { payload: { title: "old" }, hlc: h(4), deviceId: "alice", deleted: false };
    const tombstone = { ...version, payload: null, deleted: true };
    const invalid = [
      { coll: "title", envelope: { ...live, payload: null }, wire: null },
      { coll: "title", envelope: { ...live, payload: undefined }, wire: undefined },
      { coll: "title", envelope: { ...live, deleted: true }, wire: version.payload },
      { coll: "drive", envelope: { ...live, deleted: true, payload: drive() }, wire: drive() },
      { coll: "title", envelope: { ...live, payload: null, deleted: true, mergeState: [version, tombstone] }, wire: { $mediarySyncV1: [version, tombstone] } },
      { coll: "lease", envelope: { ...live, mergeState: [version, tombstone] }, wire: { $mediarySyncV1: [version, tombstone] } },
      { coll: "title", envelope: { ...live, mergeState: [version, { ...tombstone, payload: {} }] }, wire: { $mediarySyncV1: [version, { ...tombstone, payload: {} }] } },
      { coll: "title", envelope: { ...live, mergeState: [version, { ...version, payload: null }] }, wire: { $mediarySyncV1: [version, { ...version, payload: null }] } },
      { coll: "title", envelope: { ...live, mergeState: [version, { ...version, payload: { $mediarySyncV1: [] } }] },
        wire: { $mediarySyncV1: [version, { ...version, payload: { $mediarySyncV1: [] } }] } },
      { coll: "title", envelope: { ...live, mergeState: { length: 2 } }, wire: { $mediarySyncV1: { length: 2 } } },
      { coll: "title", envelope: { ...live, mergeState: [version] }, wire: { $mediarySyncV1: [version] } },
    ] as const;
    for (const { coll, envelope, wire } of invalid) {
      const ek = await deriveEntityKey(keys.kId, coll, live.logicalKey);
      const { mergeState: _state, ...rest } = envelope as SyncEnvelope;
      await expect(sealSyncRecord(keys, { ...(envelope as SyncEnvelope), coll, ek, targetRev: 4 })).rejects.toBeInstanceOf(SyncCryptoError);
      const fixture = await recordFixture(coll, ek, rest.deleted, { ...rest, v: 1, coll, payload: wire });
      await expect(openSyncRecord(keys, fixture)).rejects.toBeInstanceOf(SyncCryptoError);
    }
    const coll = "title", ek = await deriveEntityKey(keys.kId, coll, live.logicalKey);
    const merged = { ...live, mergeState: [version, tombstone] };
    const ct = await sealSyncRecord(keys, { ...merged, coll, ek, targetRev: 4 });
    expect(await openSyncRecord(keys, { coll, ek, rev: 4, deleted: false, ct })).toEqual({ ...merged, coll, v: 1 });
    const unframed = await recordFixture(coll, ek, true, { ...live, v: 1, coll, deleted: true, payload: null, mergeState: [version, tombstone] });
    await expect(openSyncRecord(keys, unframed)).rejects.toBeInstanceOf(SyncCryptoError);
  });

  it("authenticates binary blob identity, length and optional plaintext digest", async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 300 }), async bytes => {
      const digest = await sha256Hex(bytes);
      const id = await deriveBlobId(keys.kId, digest);
      const ct = await sealSyncBlob(keys, id, bytes);
      expect(ct[0]).toBe(1);
      expect(ct.length).toBe(bytes.length + 45);
      expect(await openSyncBlob(keys, id, ct, digest)).toEqual(bytes);
      await expect(openSyncBlob(keys, "x".repeat(43), ct)).rejects.toBeInstanceOf(SyncCryptoError);
      await expect(openSyncBlob(keys, id, ct.subarray(1))).rejects.toBeInstanceOf(SyncCryptoError);
      await expect(openSyncBlob(keys, id, ct, "f".repeat(64))).rejects.toBeInstanceOf(SyncCryptoError);
      ct[ct.length - 1] = ct[ct.length - 1]! ^ 1;
      await expect(openSyncBlob(keys, id, ct)).rejects.toBeInstanceOf(SyncCryptoError);
    }), options);
  });
});

function assertLaws<C extends SyncCollection>(collection: C, payload: fc.Arbitrary<SyncPayloads[C]>): void {
  it(`${collection}: commutative, associative and idempotent including clocks, ties and tombstones`, () => {
    const item = fc.record({ payload, ms: fc.nat(6), device: fc.constantFrom("alice", "bob"), deleted: fc.oneof(fc.constant(false), fc.constant(false), fc.constant(true)) })
      .map(v => env(v.deleted ? null : v.payload, v.ms, v.device, "entity", v.deleted));
    fc.assert(fc.property(item, item, item, (a, b, c) => {
      const merge = (x: typeof a, y: typeof a) => mergeSyncEnvelope(collection, x, y);
      expect(merge(a, a)).toEqual(a);
      expect(merge(a, b)).toEqual(merge(b, a));
      expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
      expect(merge(merge(a, b), a)).toEqual(merge(a, b));
    }), options);
  });
}

describe("typed joins", () => {
  const files = fc.uniqueArray(fc.constantFrom("900719925474099313", "900719925474099312", "999999999999999999"), { maxLength: 3 });
  const text = fc.constantFrom(null, "", "art", "新作", "other");
  const copies: fc.Arbitrary<CopyPayload> = fc.record({ fileIds: files, fileStatus: fc.constantFrom("present", "missing_on_drive", null),
    verifiedAt: fc.constantFrom(null, "0010", "0020"), recordedAt: fc.constantFrom(null, "0000", "0015") });
  assertLaws("title", fc.record({ title: text, poster: text, aliases: fc.array(fc.string({ maxLength: 3 }), { maxLength: 3 }) }));
  assertLaws("season", fc.record({ latestAiredEpisode: fc.oneof(fc.nat(6), fc.constant(null)), totalEpisodes: fc.nat(10), status: text,
    broadcastStatus: fc.constantFrom("ongoing" as const, "ended" as const),
    qualityPreference: text, latestAiredSource: text, storageDirectoryId: text, directoryEpoch: fc.constantFrom("001", "002") }, { requiredKeys: ["totalEpisodes"] }));
  assertLaws("episode", fc.dictionary(fc.constantFrom("E01", "E02", "E03"), fc.record({
    status: fc.constantFrom("obtained" as const, "pending" as const, "missing" as const, "failed" as const), verifiedFileIds: files,
    copyEpoch: fc.nat(3), resetAt: fc.nat(5).map(n => h(n)), deleted: fc.boolean(),
  })).map(episodes => ({ episodes })));
  assertLaws("copy", copies);
  assertLaws("progress", fc.record({ durationTicks: fc.bigInt({ min: 0n, max: 9_223_372_036_854_775_807n }).map(String),
    positionTicks: fc.bigInt({ min: 0n, max: 9_223_372_036_854_775_807n }).map(String), playCount: fc.nat(3), played: fc.boolean(),
    resetAt: fc.oneof(fc.constant(null), fc.nat(8).map(n => h(n))),
  }));
  // Independent concurrent edits share a base. Generate causal edits together below,
  // so their clocks and transitive ancestry agree.
  assertLaws("workspace", fc.constantFrom("a", "b", "c").map(hash => note(hash, "base")));
  assertLaws("drive", fc.record({ rootCid: text, moviesCid: text, tvCid: text, animeCid: text, credentialEpoch: fc.nat(4), credential: text })
    .map(c => drive({ ...c, provider: "115" })));
  assertLaws("msg", fc.record({ status: fc.constantFrom("pending" as const, "processed" as const), content: text }));
  assertLaws("subtitle", fc.record({ sha256: fc.constantFrom("a".repeat(64), "b".repeat(64)), language: text }));
  assertLaws("setting", fc.record({ value: text }));

  it("does not borrow an invalidated directory from old or concurrent episodes of metadata", () => {
    fc.assert(fc.property(fc.nat(15), fc.stringMatching(/^[a-z]{2,9}$/), (n, folder) => {
      const borrowed = env<SeasonPayload>({storageDirectoryId:folder, totalEpisodes:16}, n);
      const clear = env<SeasonPayload>({storageDirectoryId:"",directoryEpoch:"001",totalEpisodes:12}, 5);
      const merged = mergeSyncEnvelope("season",clear,borrowed);
      expect(merged.payload).toMatchObject({storageDirectoryId:"",totalEpisodes:16});
      const later = env<SeasonPayload>({storageDirectoryId:"real",directoryEpoch:"002"}, 18);
      expect(mergeSyncEnvelope("season",merged,later).payload?.storageDirectoryId).toBe("real");
    }), options);
  });

  it("preserves a growing season across legacy peer edits until a newer confirmed end or untrack", () => {
    const ongoing = env<SeasonPayload>({ totalEpisodes: 5, broadcastStatus: "ongoing", status: "active" }, 1);
    const legacy = env<SeasonPayload>({ totalEpisodes: 5, status: "completed", storageDirectoryId: "drive" }, 2);
    const result = mergeSyncEnvelope("season", ongoing, legacy);
    expect(result.payload).toMatchObject({ broadcastStatus: "ongoing", status: "active", storageDirectoryId: "drive" });
    const ended = env<SeasonPayload>({ totalEpisodes: 6, broadcastStatus: "ended", status: "completed" }, 3);
    expect(mergeSyncEnvelope("season", result, ended).payload).toMatchObject({ broadcastStatus: "ended", status: "completed" });
    expect(mergeSyncEnvelope("season", result, { ...ended, deleted: true, payload: null }).deleted).toBe(true);
  });

  it("keeps title facets and season maxima while resolving independently stamped scalars", () => {
    const a = env<TitlePayload>({ title: "original", poster: "art", aliases: ["b", "a", "a"] }, 1);
    const b = env<TitlePayload>({ title: "", poster: null, aliases: ["c"] }, 3);
    const c = env<TitlePayload>({ title: "newer-name", aliases: ["d"] }, 2);
    expect(mergeSyncEnvelope("title", mergeSyncEnvelope("title", a, b), c).payload)
      .toEqual({ title: "newer-name", poster: "art", aliases: ["a", "b", "c", "d"] });
    const seasonA = env<SeasonPayload>({ latestAiredEpisode: 14, totalEpisodes: 22, status: "paused", storageDirectoryId: "900719925474099313" }, 1);
    const seasonB = env<SeasonPayload>({ latestAiredEpisode: 1, totalEpisodes: 12, status: "tracking", storageDirectoryId: "" }, 2);
    const merged = mergeSyncEnvelope("season", seasonA, seasonB);
    expect(merged.payload).toEqual({ latestAiredEpisode: 1, totalEpisodes: 22, status: "tracking", storageDirectoryId: "900719925474099313" });
    expect(mergeSyncEnvelope("season", merged, env<SeasonPayload>({ latestAiredEpisode: null, status: "latest" }, 3)).payload)
      .toMatchObject({ latestAiredEpisode: 1, totalEpisodes: 22, status: "latest" });
    const corrected = env<SeasonPayload>({ ...seasonA.payload, latestAiredEpisode: 1 }, 2);
    expect(mergeSyncEnvelope("season", corrected, seasonA)).toEqual(corrected);
    for (const [coll, live] of [["title", b], ["season", seasonB]] as const) {
      expect(mergeSyncEnvelope(coll, live, { ...live, deleted: true, payload: null }).deleted).toBe(false);
      expect(mergeSyncEnvelope(coll, live, { ...live, hlc: h(4), deleted: true, payload: null }).deleted).toBe(true);
    }
  });

  it("makes obtained and processed monotonic unless explicitly reset, without crossing copy epochs", () => {
    const obtained = env<EpisodePayload>({ episodes: { E01: { status: "obtained", copyEpoch: 7, verifiedFileIds: ["900719925474099313"] } } }, 2);
    const pending = env<EpisodePayload>({ episodes: { E01: { status: "pending", copyEpoch: 7, verifiedFileIds: ["900719925474099312"] } } }, 4);
    const merged = mergeSyncEnvelope("episode", obtained, pending);
    expect(merged.payload?.episodes.E01).toEqual({ status: "obtained", copyEpoch: 7, verifiedFileIds: ["900719925474099312", "900719925474099313"] });
    const epoch = env<EpisodePayload>({ episodes: { E01: { status: "failed", copyEpoch: 3, verifiedFileIds: [] } } }, 5);
    expect(mergeSyncEnvelope("episode", merged, epoch).payload?.episodes.E01).toEqual(epoch.payload?.episodes.E01);
    const reset = env<EpisodePayload>({ episodes: { E01: { status: "missing", deleted: true } } }, 6);
    expect(mergeSyncEnvelope("episode", merged, reset).payload?.episodes.E01).toMatchObject({ deleted: true, status: "missing", verifiedFileIds: [] });
    const a = env<MessagePayload>({ status: "processed" }, 2), b = env<MessagePayload>({ status: "pending" }, 3);
    expect(mergeSyncEnvelope("msg", a, b).payload?.status).toBe("processed");
  });

  it("keeps non-empty copies and does not clear missing-on-drive without greater verification", () => {
    const fileIds = ["900719925474099313"];
    const missing = env<CopyPayload>({ fileIds, fileStatus: "missing_on_drive", verifiedAt: "2026-02-01" }, 1);
    const empty = env<CopyPayload>({ fileIds: [], fileStatus: "present", verifiedAt: "2026-02-10" }, 4);
    const tie = env<CopyPayload>({ fileIds, fileStatus: "present", verifiedAt: "2026-02-01" }, 3);
    const newer = env<CopyPayload>({ fileIds, fileStatus: "present", verifiedAt: "2026-02-02" }, 2);
    expect(mergeSyncEnvelope("copy", missing, empty).payload).toEqual(missing.payload);
    expect(mergeSyncEnvelope("copy", missing, tie).payload?.fileStatus).toBe("missing_on_drive");
    expect(mergeSyncEnvelope("copy", mergeSyncEnvelope("copy", missing, tie), newer).payload?.fileStatus).toBe("present");
    expect(mergeSyncEnvelope("copy", newer, missing).payload?.fileIds).toEqual(fileIds);
  });

  it("keeps large progress when clocks disagree, then supersedes only pre-reset events", async () => {
    const a = env(playback("900719925474099313", { played: true, playCount: 5 }), 1);
    const b = env(playback("900719925474099312"), 5);
    const reset = env(playback("0", { resetAt: h(3) }), 3);
    const merged = mergeSyncEnvelope("progress", a, b);
    expect(merged.payload).toMatchObject({ positionTicks: "900719925474099313", played: true, playCount: 5 });
    const ek = await deriveEntityKey(keys.kId, "progress", merged.logicalKey);
    const ct = await sealSyncRecord(keys, { ...merged, coll: "progress", ek, targetRev: 9 });
    const { v: _v, coll: _coll, ...decoded } = await openSyncRecord<ProgressPayload>(keys, { coll: "progress", ek, ct, rev: 9, deleted: false });
    expect(decoded).toEqual(merged);
    expect(mergeSyncEnvelope("progress", decoded, reset).payload).toMatchObject({ positionTicks: "900719925474099312", played: false, playCount: 5 });
    expect(mergeSyncEnvelope("progress", a, reset).payload).toMatchObject({ positionTicks: "0", played: false });
    expect(maxDecimalIntStrings("99", "000100")).toBe("100");
  });

  it("fast-forwards workspace content and identifies the losing divergent copy", () => {
    const a = env(note("A"), 5, "alice");
    const b = env(note("B", "A"), 1, "bob");
    const c = env(note("C", "A"), 3, "carol");
    expect(mergeWorkspacePayload(a, b)).toEqual(b.payload);
    expect(detectWorkspaceConflict(b, a)).toBeNull();
    expect(mergeWorkspacePayload(b, c)).toEqual(c.payload);
    expect(detectWorkspaceConflict(b, c)).toEqual({ conflictCopyPath: "memories/cue-conflict-bob00000.md",
      losingContent: "content B", losingHlc: b.hlc, losingDeviceId: "bob" });
    expect(mergeSyncEnvelope("workspace", mergeSyncEnvelope("workspace", a, b), c).payload).toEqual(c.payload);
    expect(mergeSyncEnvelope("workspace", a, mergeSyncEnvelope("workspace", b, c)).payload).toEqual(c.payload);
  });

  it("keeps just the heads of concurrent workspace branches across regrouping and reconciliation", () => {
    fc.assert(fc.property(fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 5, maxLength: 5 }), hashes => {
      const [root, child, tip, fork, resolution] = hashes as [string, string, string, string, string];
      const a = env(note(root), 1);
      const b = env(appendWorkspaceAncestor(a.payload, child, child), 2);
      const c = env(appendWorkspaceAncestor(b.payload, tip, tip), 3);
      const d = env(appendWorkspaceAncestor(a.payload, fork, fork), 4, "bob");
      const join = (x: typeof a, y: typeof a) => mergeSyncEnvelope("workspace", x, y);
      expect(join(join(a, b), c)).toEqual(join(a, join(b, c)));
      expect(join(a, c)).toEqual(c);
      expect(detectWorkspaceConflict(a, c)).toBeNull();
      const concurrent = join(join(d, a), join(b, c));
      expect(join(join(d, join(a, b)), c)).toEqual(concurrent);
      expect(concurrent.mergeState?.map(v => v.payload?.contentHash)).toEqual([fork, tip]);
      expect(detectWorkspaceConflict(c, d)?.losingContent).toBe(tip);
      const reconciled = env({ ...appendWorkspaceAncestor(d.payload, "merged content", resolution),
        ancestors: [fork, tip, child, root] }, 5);
      expect(join(concurrent, reconciled)).toEqual(reconciled);
    }), options);
  });

  it("compacts 60 successive 4 KiB workspace edits to less than 12 KiB ciphertext and bounds distinct ancestry", async () => {
    const logicalKey = "memories/cue.md";
    const ek = await deriveEntityKey(keys.kId, "workspace", logicalKey);
    let head = env({ ...appendWorkspaceAncestor(null, "", await sha256Hex("")), path: logicalKey }, 0, "alice", logicalKey);
    for (let i = 1; i <= 60; i++) {
      const content = String(i).padStart(4096, "x");
      const authored = env(appendWorkspaceAncestor(head.payload, content, await sha256Hex(content)), i, "alice", logicalKey);
      head = mergeSyncEnvelope("workspace", head, authored);
      expect(head.mergeState).toBeUndefined();
      expect((await sealSyncRecord(keys, { ...head, coll: "workspace", ek, targetRev: i })).length).toBeLessThan(12 * 1024);
    }
    const prev = { ...head.payload!, ancestors: ["earliest", "earliest", ...Array.from({ length: 70 }, (_, i) => String(i))] };
    const next = appendWorkspaceAncestor(prev, "new", "new-hash");
    expect(next).toMatchObject({ path: logicalKey, baseHash: prev.contentHash });
    expect(next.ancestors).toEqual([prev.contentHash, "earliest", ...Array.from({ length: 62 }, (_, i) => String(i))]);
    expect(appendWorkspaceAncestor(next, next.content, next.contentHash)).toEqual(next);
  });

  it("joins drive credential epochs separately from CIDs, and sanitizes all seven providers", () => {
    const a = env(drive({ credentialEpoch: 9, credential: '{"accessToken":"durable"}', rootCid: "900719925474099313" }), 1);
    const b = env(drive({ credentialEpoch: 8, credential: null, rootCid: "", tvCid: "900719925474099312" }), 2);
    expect(mergeSyncEnvelope("drive", a, b).payload).toMatchObject({ credentialEpoch: 9, credential: a.payload?.credential,
      rootCid: a.payload?.rootCid, tvCid: b.payload?.tvCid });
    for (const provider of ["quark", "uc"] as const) {
      expect(sanitizeCredentialForSync(provider, "__puus=x; __pus=y; __kps=a; __uid=b; __puus =c")).toBe("__pus=y; __kps=a; __uid=b");
      const connectedAt = "2026-04-01T01:02:03.000Z";
      const upstream = JSON.stringify({ cookie: "__uid=1; __puus=2", Authorization: "private-bearer", token: "private-token",
        streamHeaders: { Cookie: "stream" }, meta: { download_headers: { Cookie: "cdn" }, token: "nested", connectedAt, credentialEpoch: 42 } });
      expect(JSON.parse(sanitizeCredentialForSync(provider, upstream)))
        .toEqual({ cookie: "__uid=1", meta: { connectedAt, credentialEpoch: 42 } });
      for (const invalid of ['{"Authorization":"Bearer secret"}', "Authorization: Bearer secret", "Cookie: __uid=1\nAuthorization: Bearer secret"]) {
        expect(() => sanitizeCredentialForSync(provider, invalid)).toThrow(TypeError);
      }
    }
    expect(JSON.parse(sanitizeCredentialForSync("tianyi", '{"sessionKey":"ip","sessionSecret":"secret","familySessionKey":"family","familySessionSecret":"familySecret","accessToken":"a","refreshToken":"r","sson":"s","meta":{"loginName":"n"},"sessions":[{"FamilySessionSECRET":"nested-secret","keep":true}]}')))
      .toEqual({ accessToken: "a", refreshToken: "r", sson: "s", meta: { loginName: "n" }, sessions: [{ keep: true }] });
    expect(() => sanitizeCredentialForSync("tianyi", "sessionKey=unstructured")).toThrow();
    const tuple = '{ "accessToken": "a", "refreshToken": "b", "deviceId": "did" }';
    expect(sanitizeCredentialForSync("guangya", tuple)).toBe(tuple);
    expect(JSON.parse(sanitizeCredentialForSync("pikpak",
      '{"accessToken":"a","refreshToken":"r","id_token":"private","deviceCode":"private","meta":{"credentialEpoch":2,"private":"value"}}')))
      .toEqual({ accessToken: "a", refreshToken: "r", meta: { credentialEpoch: 2 } });
    expect(sanitizeCredentialForSync("115", "UID=1_A; CID=xyz")).toBe("UID=1_A; CID=xyz");
    expect(sanitizeCredentialForSync("123", '{"token":"b"}')).toBe('{"token":"b"}');
  });
});

/** Blind mailbox: the mock never opens data, and CAS comparison/update is synchronous. */
class Mailbox {
  now = 50_000;
  private nextSeq = 0;
  private incarnation: string | null = crypto.randomUUID();
  private session = installationNonce();
  reset(recreate = false) {
    this.records.clear();
    this.blobs.clear();
    this.nextSeq = 0;
    this.incarnation = recreate ? crypto.randomUUID() : null;
  }
  private get exists() { return this.incarnation !== null; }
  records = new Map<string, SyncChange>();
  blobs = new Map<string, Uint8Array>();
  operations: string[] = [];
  writeSizes: number[] = [];
  beforeBatch: (() => Promise<void>) | undefined;
  beforeLeaseWrite: (() => Promise<void>) | undefined;
  maxBlobBytes = 20_971_584;
  failBlobDelete = false;
  subtitleBlobId: string | undefined;

  current(coll: SyncCollection, ek: string) { return this.records.get(`${coll}/${ek}`); }
  cas({ coll, ek, expectedRev, deleted, hlc, device, ct }: SyncBatchWrite): SyncWriteResult {
    const current = this.current(coll, ek);
    if ((current?.rev ?? 0) !== expectedRev) {
      if (!current) return { ok: false, conflict: null };
      const { coll: _coll, ek: _ek, ...conflict } = current;
      return { ok: false, conflict };
    }
    this.incarnation ??= crypto.randomUUID();
    const rev = expectedRev + 1;
    const seq = ++this.nextSeq;
    this.records.set(`${coll}/${ek}`, { coll, ek, rev, seq, deleted, hlc, device, ct });
    return { ok: true, rev, seq };
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe(testOrigin);
    expect(request.redirect).toBe("error");
    const serverTime = this.now;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const err = (status: number) => new Response(null, { status });
    const { method } = request;
    const { pathname } = url;
    if (request.headers.get("authorization") !== "Bearer " + this.session) return err(401);
    expect(request.headers.has("X-Mediary-Signature")).toBe(true);
    const prefix = "/v2";
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return err(404);
    const path = pathname.slice(prefix.length);
    this.operations.push(`${method} ${path}${url.search}`);
    if (path === "/status" && method === "GET") return json({ exists: this.exists, incarnation: this.incarnation, serverTime, nextSeq: this.nextSeq,
      recordCount: this.records.size, blobBytes: [...this.blobs.values()].reduce((sum, blob) => sum + blob.length, 0),
      quota: { maxRecords: 50000, maxBlobBytes: 536870912 } });
    if (path === "/changes" && method === "GET") {
      const since = Number(url.searchParams.get("since") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 200);
      if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) return err(400);
      const found = [...this.records.values()].filter(r => r.seq > since).sort((a, b) => a.seq - b.seq).slice(0, limit + 1);
      const changes = found.slice(0, limit);
      return json({ exists: this.exists, device: "live", incarnation: this.incarnation, changes,
        nextSeq: this.exists ? changes.at(-1)?.seq ?? Math.max(since, this.nextSeq) : 0,
        hasMore: found.length > limit, serverTime });
    }
    if (path === "/records:batch" && method === "POST") {
      const { items } = await request.json() as { items: SyncBatchWrite[] };
      if (!Array.isArray(items) || items.length < 1 || items.length > 200 ||
          new Set(items.map(item => `${item.coll}/${item.ek}`)).size !== items.length) return err(400);
      if (items.some(item => item.ct.length > 262_144)) return err(413);
      if (this.subtitleBlobId && items.some(item => item.coll === "subtitle" && !item.deleted) && !this.blobs.has(this.subtitleBlobId)) return err(422);
      this.writeSizes.push(items.length);
      await this.beforeBatch?.();
      this.incarnation ??= crypto.randomUUID();
      return json({ serverTime, incarnation: this.incarnation, results: items.map(item => this.cas(item)) });
    }
    const record = /^\/records\/([^/]+)\/([A-Za-z0-9_-]{43})$/.exec(path);
    if (record && (method === "PUT" || method === "DELETE")) {
      const [, coll, ek] = record;
      if (!(SYNC_COLLECTIONS as readonly string[]).includes(coll!)) return err(400);
      const { expectedIncarnation, ...input } = await request.json() as Omit<SyncBatchWrite, "coll" | "ek"> & { expectedIncarnation?: string };
      if (Object.hasOwn(input, "coll") || Object.hasOwn(input, "ek") || (method === "DELETE" && Object.hasOwn(input, "deleted"))) return err(400);
      if (coll === "lease") await this.beforeLeaseWrite?.();
      if (expectedIncarnation && expectedIncarnation !== this.incarnation) return json({ ok: false, conflict: null, serverTime }, 409);
      this.incarnation ??= crypto.randomUUID();
      const result = this.cas({ ...input, coll: coll as SyncCollection, ek: ek!, deleted: method === "DELETE" || input.deleted });
      return json({ ...result, serverTime, ...(coll === "lease" ? { incarnation: this.incarnation } : {}) }, result.ok ? 200 : 409);
    }
    const blob = /^\/blobs\/([A-Za-z0-9_-]{43})$/.exec(path);
    if (blob) {
      const id = blob[1]!;
      if (method === "PUT") {
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (!bytes.length) return err(400);
        if (bytes.length > this.maxBlobBytes) return err(413);
        this.incarnation ??= crypto.randomUUID();
        if (!this.blobs.has(id)) this.blobs.set(id, bytes);
        return json({ ok: true, sizeBytes: this.blobs.get(id)!.length, serverTime });
      }
      if (!this.exists) return err(401);
      if (method === "DELETE") return this.failBlobDelete ? err(503) : json({ ok: true, deleted: this.blobs.delete(id), serverTime });
      const found = this.blobs.get(id);
      return found ? new Response(method === "HEAD" ? null : new Uint8Array(found)) : err(404);
    }
    return err(404);
  };
  client(id = "alice") { return testWire(keys, this.fetch, id, this.session, this.incarnation ?? "missing"); }
}

class Replica implements SyncStorageAdapter {
  checkpoint: SyncCheckpoint = { cursor: 0, hlc: null };
  records = new Map<string, LocalSyncRecord>();
  blobs = new Map<string, Uint8Array>();
  conflictCopies = new Map<string, WorkspaceConflict>();
  rejectNextPage = false;
  get(coll: SyncCollection, logicalKey: string) { return this.records.get(`${coll}/${logicalKey}`) ?? null; }
  async edit<C extends SyncCollection>(coll: C, envelope: SyncEnvelope<SyncPayloads[C]>, revision?: number) {
    const prior = this.get(coll, envelope.logicalKey);
    this.records.set(`${coll}/${envelope.logicalKey}`, { coll, envelope,
      remoteRev: revision ?? prior?.remoteRev ?? 0, pushedHash: prior?.pushedHash ?? null, localHash: await hashSyncEnvelope(envelope) });
  }
  async loadCheckpoint() { return { ...this.checkpoint }; }
  async getLocalRecord(coll: SyncCollection, logicalKey: string) { return this.get(coll, logicalKey); }
  async hasBlob(sha256: string) {
    const bytes = this.blobs.get(sha256);
    return bytes !== undefined && await sha256Hex(bytes) === sha256;
  }
  async readBlob(sha256: string) { return this.blobs.get(sha256) ?? null; }
  async isBlobReferenced(sha256: string) {
    return [...this.records.values()].some(r => r.coll === "subtitle" && !r.envelope.deleted &&
      (r.envelope.payload as { sha256: string } | null)?.sha256 === sha256);
  }
  async listDirtyRecords() { return [...this.records.values()].filter(r => r.localHash !== r.pushedHash); }
  async applyRemoteBatch(batch: SyncApplyBatch) {
    if (this.rejectNextPage && batch.records.length) throw new Error("transaction rejected");
    for (const record of batch.records) {
      const current = this.get(record.coll, record.envelope.logicalKey);
      if ((current?.localHash ?? null) !== record.expectedLocalHash) throw new Error("concurrent local edit");
    }
    for (const { expectedLocalHash: _expected, ...record } of batch.records) this.records.set(`${record.coll}/${record.envelope.logicalKey}`, record);
    for (const blob of batch.blobs) this.blobs.set(blob.sha256, blob.bytes);
    for (const copy of batch.workspaceConflicts) this.conflictCopies.set(copy.conflictCopyPath, copy);
    this.checkpoint = batch.checkpoint;
  }
  async markPushed({ coll, logicalKey, remoteRev, pushedHash }: SyncPushReceipt) {
    const current = this.get(coll, logicalKey);
    if (current) this.records.set(`${coll}/${logicalKey}`, { ...current, remoteRev, pushedHash });
  }
}

const sync = (relay: Mailbox, adapter: Replica, deviceId: string, pageSize?: number) =>
  runSyncCycle({ client: relay.client(deviceId), adapter, deviceId, keys, ...(pageSize === undefined ? {} : { pageSize }) });
function raceFirstBatches(mailbox: Mailbox): void {
  let count = 0;
  let unlock!: () => void;
  const bothArrived = new Promise<void>(resolve => { unlock = resolve; });
  mailbox.beforeBatch = async () => {
    if (++count === 2) unlock();
    await bothArrived;
  };
}

describe("engine against the exact Worker HTTP contract", () => {
  it("converges multi-device CAS races without losing or rounding the high position", async () => {
    const ticks = fc.bigInt({ min: 100_000_000_000_000_001n, max: 999_999_999_999_999_999n });
    await fc.assert(fc.asyncProperty(ticks, ticks, fc.boolean(), async (aTicks, bTicks, reverse) => {
      const relay = new Mailbox(), a = new Replica(), b = new Replica();
      await Promise.all([a.edit("progress", env(playback(String(aTicks), { played: true }), 1, "alice")),
        b.edit("progress", env(playback(String(bTicks), { playCount: 2 }), 2, "bob"))]);
      raceFirstBatches(relay);
      if (reverse) await Promise.all([sync(relay, b, "bob", 1), sync(relay, a, "alice", 1)]);
      else await Promise.all([sync(relay, a, "alice", 1), sync(relay, b, "bob", 1)]);
      await sync(relay, a, "alice", 1);
      await sync(relay, b, "bob", 1);
      const expected = { positionTicks: String(aTicks > bTicks ? aTicks : bTicks), played: true, playCount: 2 };
      expect(a.get("progress", "entity")?.envelope.payload).toMatchObject(expected);
      expect(b.get("progress", "entity")?.envelope).toEqual(a.get("progress", "entity")?.envelope);
      expect(await a.listDirtyRecords()).toEqual([]);
      expect(await b.listDirtyRecords()).toEqual([]);
      expect(relay.writeSizes).toEqual([1, 1, 1]);
    }), options);
  }, 30_000);

  it("splits 201 uploads at the Worker limit and persists each page only after atomic apply", async () => {
    const relay = new Mailbox(), a = new Replica(), b = new Replica();
    for (let i = 0; i < 201; i++) await a.edit("setting", env({ i }, i, "alice", `setting-${i}`));
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 201, cursor: 0 });
    expect(relay.writeSizes).toEqual([200, 1]);
    b.rejectNextPage = true;
    await expect(sync(relay, b, "bob", 50)).rejects.toThrow("transaction rejected");
    expect(b.checkpoint).toEqual({ cursor: 0, hlc: null });
    expect(b.records.size).toBe(0);
    b.rejectNextPage = false;
    expect(await sync(relay, b, "bob", 50)).toMatchObject({ pulled: 201, cursor: 201, pushed: 0 });
    expect(b.records.size).toBe(201);
    expect(relay.operations).toContain("GET /changes?since=200&limit=50");
    expect(compareHlc(b.checkpoint.hlc!, h(relay.now))).toBe(1);
  });

  it("handles absent CAS rows, including GC'd tombstones, without sealing at stale revisions", async () => {
    const relay = new Mailbox(), a = new Replica();
    await a.edit("setting", env({ value: "new" }, 5, "alice", "present"), 8);
    await a.edit("setting", env(null, 6, "alice", "gone", true), 7);
    const result = await sync(relay, a, "alice");
    expect(result).toMatchObject({ pushed: 2, remainingConflicts: 0 });
    expect(a.get("setting", "gone")?.remoteRev).toBe(1);
    const deletedKey = await deriveEntityKey(keys.kId, "setting", "gone");
    expect(await openSyncRecord(keys, relay.current("setting", deletedKey)!)).toMatchObject({ deleted: true, payload: null });
    const ek = await deriveEntityKey(keys.kId, "setting", "present");
    const record = relay.current("setting", ek)!;
    expect(record.rev).toBe(1);
    expect((await openSyncRecord(keys, record)).payload).toEqual({ value: "new" });
    expect(await a.listDirtyRecords()).toEqual([]);
  });

  it.each(["lost write access", "missing incarnation", "changed incarnation", "unpinned tombstone"] as const)(
    "refuses to acknowledge an ambiguous batch: %s", async scenario => {
      const replica = new Replica();
      const unpinned = scenario === "unpinned tombstone";
      const incarnation = "pinned";
      const remoteRev = unpinned ? 7 : 0;
      await replica.edit("setting", env(null, 50, "alice", "gone", true), remoteRev);
      let writes = 0;
      const client = testWire(keys, async input => {
        const json = (body: unknown) => Response.json(body);
        if (String(input).includes("/changes?")) return json({ exists: true, device: "live", changes: [], nextSeq: 0, hasMore: false, serverTime: 100,
          ...(unpinned ? {} : { incarnation }) });
        writes++;
        const missing = scenario === "missing incarnation";
        return json({ serverTime: 100, ...(unpinned || missing ? {} : { incarnation: scenario === "changed incarnation" ? "other" : incarnation }),
          results: [missing ? { ok: true, rev: 1, seq: 1 } : { ok: false, conflict: null }] });
      });
      await expect(runSyncCycle({ client, adapter: replica, deviceId: "alice", keys })).rejects.toBeInstanceOf(SyncVaultResetError);
      expect(writes).toBe(1);
      expect(await replica.listDirtyRecords()).toMatchObject([{ remoteRev, pushedHash: null }]);
    });

  it("bounds CAS retries to three additional rounds and leaves unresolved edits dirty", async () => {
    const relay = new Mailbox(), a = new Replica();
    const coll = "setting";
    const remote = env({ value: "remote" }, 1);
    const ek = await deriveEntityKey(keys.kId, coll, remote.logicalKey);
    relay.beforeBatch = async () => {
      const expectedRev = relay.current(coll, ek)?.rev ?? 0;
      const ct = await sealSyncRecord(keys, { ...remote, coll, ek, targetRev: expectedRev + 1 });
      relay.cas({ expectedRev, coll, ek, deleted: false, ct, hlc: remote.hlc, device: remote.deviceId });
    };
    await a.edit(coll, env({ value: "local" }, 5));
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 0, remainingConflicts: 1 });
    expect(relay.writeSizes).toEqual([1, 1, 1, 1]);
    expect(await a.listDirtyRecords()).toHaveLength(1);
    relay.beforeBatch = undefined;
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 1, remainingConflicts: 0 });
  });

  it("keeps local edits made during an upload dirty", async () => {
    const relay = new Mailbox(), a = new Replica();
    await a.edit("setting", env({ value: "sent" }, 1));
    relay.beforeBatch = async () => {
      relay.beforeBatch = undefined;
      await a.edit("setting", env({ value: "racing edit" }, 2));
    };
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 1 });
    expect(await a.listDirtyRecords()).toHaveLength(1);
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 1 });
    expect(await a.listDirtyRecords()).toHaveLength(0);
  });

  it.each(["with", "without"])("validates subtitle bytes before applying, %s an adapter cache probe", async cache => {
    const relay = new Mailbox(), a = new Replica(), b = new Replica(), c = new Replica();
    if (cache === "without") {
      Object.defineProperty(b, "hasBlob", { value: undefined });
      Object.defineProperty(c, "hasBlob", { value: undefined });
    }
    const bytes = utf8.encode("字幕\nhello");
    const sha256 = await sha256Hex(bytes);
    const blobId = await deriveBlobId(keys.kId, sha256);
    relay.subtitleBlobId = blobId;
    a.blobs.set(sha256, bytes);
    const logicalKey = subtitleLogicalKey("tv", 4, 1, "S01E01", sha256);
    await a.edit("subtitle", env({ sha256, language: "zh" }, 1, "alice", logicalKey));
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 1 });
    expect(relay.operations.indexOf(`PUT /blobs/${blobId}`)).toBeLessThan(relay.operations.indexOf("POST /records:batch"));
    expect(relay.blobs.get(blobId)).not.toEqual(bytes);
    b.blobs.set(sha256, utf8.encode("corrupt local cache"));
    expect(await sync(relay, b, "bob")).toMatchObject({ pulled: 1 });
    expect(b.blobs.get(sha256)).toEqual(bytes);
    expect(b.get("subtitle", logicalKey)?.envelope.payload).toEqual({ sha256, language: "zh" });
    relay.blobs.set(blobId, await sealSyncBlob(keys, blobId, utf8.encode("not the same subtitle")));
    await expect(sync(relay, c, "carol")).rejects.toBeInstanceOf(SyncCryptoError);
    expect(c.checkpoint.cursor).toBe(0);
    expect(c.records.size).toBe(0);
  });

  it.each(["record", "blob", "server 413", "configured record", "configured blob", "advertised-over-v1 record"])("isolates an oversized %s from sibling writes", async kind => {
    const relay = new Mailbox(), a = new Replica();
    const tooLarge = "oversized";
    await a.edit("setting", env({ value: 1 }, 1, "alice", "first"));
    if (kind.endsWith("record")) {
      const length = kind === "configured record" ? 1_024 : 262_144;
      await a.edit("setting", env({ value: "x".repeat(length) }, 2, "alice", tooLarge));
    } else {
      const bytes = new Uint8Array(kind === "blob" ? 20 * 1024 * 1024 + 64 : 32);
      const sha256 = await sha256Hex(bytes);
      a.blobs.set(sha256, bytes);
      await a.edit("subtitle", env({ sha256 }, 2, "alice", tooLarge));
      if (kind === "server 413") relay.maxBlobBytes = bytes.length; // Sealing makes it too large for this server.
    }
    await a.edit("setting", env({ value: 2 }, 3, "alice", "last"));
    const opts = { client: relay.client(), adapter: a, deviceId: "alice", keys,
      ...(kind === "configured record" ? { maxRecordBytes: 1_024 } : {}),
      ...(kind === "advertised-over-v1 record" ? { maxRecordBytes: 4 * 1024 * 1024 } : {}),
      ...(kind === "configured blob" ? { maxBlobBytes: 32 } : {}) };
    expect(await runSyncCycle(opts)).toMatchObject({ pushed: 2, skippedOversized: 1, remainingConflicts: 0 });
    expect(await a.listDirtyRecords()).toMatchObject([{ envelope: { logicalKey: tooLarge } }]);
    expect(await runSyncCycle(opts)).toMatchObject({ pushed: 0, skippedOversized: 1, remainingConflicts: 0 });
    expect(relay.writeSizes).toEqual([2]); // No empty batch when all remaining items are oversized.
    expect(relay.blobs.size).toBe(0);
    expect(relay.operations.filter(op => op.startsWith("PUT /blobs/"))).toHaveLength(kind === "server 413" ? 2 : 0);
  });

  it.each(["unreferenced", "referenced", "delete failed"])("reclaims a subtitle after a successful tombstone push: %s", async mode => {
    const relay = new Mailbox(), a = new Replica();
    const bytes = utf8.encode("shared subtitle");
    const sha256 = await sha256Hex(bytes);
    const id = await deriveBlobId(keys.kId, sha256);
    a.blobs.set(sha256, bytes);
    await a.edit("subtitle", env({ sha256 }, 1));
    if (mode === "referenced") await a.edit("subtitle", env({ sha256 }, 2, "alice", "another-episode"));
    await sync(relay, a, "alice");
    await sync(relay, a, "alice");
    await a.edit("subtitle", env<SubtitlePayload>(null, 3, "alice", "entity", true));
    a.get("subtitle", "entity")!.reclaimBlobSha256 = sha256;
    relay.failBlobDelete = mode === "delete failed";
    expect(await sync(relay, a, "alice")).toMatchObject({ pushed: 1, skippedOversized: 0 });
    expect(await a.listDirtyRecords()).toEqual([]);
    expect(relay.blobs.has(id)).toBe(mode !== "unreferenced");
    const deleteAt = relay.operations.indexOf(`DELETE /blobs/${id}`);
    if (mode === "referenced") expect(deleteAt).toBe(-1);
    else expect(deleteAt).toBeGreaterThan(relay.operations.lastIndexOf("POST /records:batch"));
    const ek = await deriveEntityKey(keys.kId, "subtitle", "entity");
    const decrypted = await openSyncRecord(keys, relay.current("subtitle", ek)!);
    expect(decrypted).toMatchObject({ deleted: true, payload: null });
    expect(decrypted).not.toHaveProperty("reclaimBlobSha256");
  });

  it.each(["wiped", "recreated", "legacy cursor", "incarnation without cursor"])("stops before applying changes to a reset vault: %s", async mode => {
    const relay = new Mailbox(), a = new Replica();
    const client = relay.client();
    await a.edit("setting", env({ value: "keep local" }, 1));
    await sync(relay, a, "alice");
    await sync(relay, a, "alice");
    expect(a.checkpoint).toMatchObject({ cursor: 1, incarnation: (await client.status()).incarnation });
    if (mode === "legacy cursor") delete a.checkpoint.incarnation;
    if (mode === "incarnation without cursor") a.checkpoint.cursor = 0;
    const before = { ...a.checkpoint };
    relay.reset(mode === "recreated");
    if (mode === "recreated") {
      const b = new Replica();
      await b.edit("setting", env({ value: "replacement" }, 2));
      await sync(relay, b, "bob");
      expect(await client.status()).toMatchObject({ nextSeq: before.cursor });
    }
    await expect(sync(relay, a, "alice")).rejects.toThrow(new SyncVaultResetError("Remote sync vault was wiped or recreated"));
    await expect(sync(relay, a, "alice")).rejects.toBeInstanceOf(SyncVaultResetError);
    expect(a.checkpoint).toEqual(before);
    expect(a.get("setting", "entity")?.envelope.payload).toEqual({ value: "keep local" });
  });

  it("makes a non-destructive workspace conflict copy on CAS reconciliation", async () => {
    const relay = new Mailbox(), a = new Replica(), b = new Replica();
    await a.edit("workspace", env(note("A", "base"), 5, "alice"));
    await b.edit("workspace", env(note("B", "base"), 6, "bob"));
    raceFirstBatches(relay);
    await Promise.all([sync(relay, b, "bob"), sync(relay, a, "alice")]);
    await sync(relay, a, "alice");
    await sync(relay, b, "bob");
    const path = "memories/cue-conflict-alice000.md";
    const losing = a.conflictCopies.get(path) ?? b.conflictCopies.get(path);
    expect(losing).toMatchObject({ losingContent: "content A", losingDeviceId: "alice" });
    expect(a.get("workspace", "entity")?.envelope.payload).toEqual(note("B", "base"));
    expect(b.get("workspace", "entity")?.envelope.payload).toEqual(note("B", "base"));
  });

  it("strips local-only drive fields and IP-bound credentials before upload", async () => {
    const relay = new Mailbox(), a = new Replica(), b = new Replica();
    await a.edit("drive", env({ ...drive({ credential: '{"sessionKey":"ephemeral","accessToken":"durable"}' }),
      status: "frozen", frozenReason: "local only", frozenAt: "today" }, 3));
    await sync(relay, a, "alice");
    await sync(relay, b, "bob");
    expect(b.get("drive", "entity")?.envelope.payload).toEqual(drive({ credential: '{"accessToken":"durable"}' }));
  });

  it("authenticates all scoped endpoints and round-trips single record tombstones and vault destruction", async () => {
    const relay = new Mailbox();
    const client = relay.client();
    expect(client).not.toHaveProperty("destroyVault");
    expect(await client.status()).toMatchObject({ exists: true, nextSeq: 0 });
    const other = testWire(keys, relay.fetch);
    await expect(other.status()).rejects.toBeInstanceOf(SyncHttpError);
    const coll = "setting";
    const live = env({ value: true }, 1);
    const ek = await deriveEntityKey(keys.kId, coll, live.logicalKey);
    const ct = await sealSyncRecord(keys, { ...live, coll, ek, targetRev: 1 });
    expect(await client.putRecord(coll, ek, { expectedRev: 0, deleted: false, hlc: live.hlc, device: live.deviceId, ct })).toMatchObject({ rev: 1, seq: 1 });
    const deleted = env(null, 2, "alice", live.logicalKey, true);
    const tombstone = await sealSyncRecord(keys, { ...deleted, coll, ek, targetRev: 2 });
    expect(await client.deleteRecord(coll, ek, { expectedRev: 1, hlc: deleted.hlc, device: deleted.deviceId, ct: tombstone })).toMatchObject({ rev: 2, seq: 2 });
    const { changes } = await client.changes(0, 1);
    expect(changes).toHaveLength(1);
    expect(await openSyncRecord(keys, changes[0]!)).toMatchObject({ deleted: true, payload: null });
    const id = await deriveBlobId(keys.kId, "0".repeat(64));
    expect(await client.headBlob(id)).toBe(false);
    await client.putBlob(id, Uint8Array.of(1));
    expect(await client.getBlob(id)).toEqual(Uint8Array.of(1));
    expect(await client.deleteBlob(id)).toMatchObject({ deleted: true });
    relay.reset();
    expect(await client.status()).toMatchObject({ exists: false, nextSeq: 0 });
  });

  it.each([false, true])("fences an old lease at the same revision after recreation (race: %s)", async race => {
    const relay = new Mailbox();
    const a = { client: relay.client(), keys, purpose: "patrol", deviceId: "alice", ttlMs: 100 };
    const b = { ...a, deviceId: "bob" };
    const oldGrant = (await tryAcquireOrRenewLease(a))!;
    expect(oldGrant.incarnation).toBe((await a.client.status()).incarnation);
    const recreate = async () => {
      relay.beforeLeaseWrite = undefined;
      relay.reset(true);
      if (!race) expect(await releaseLease(a, oldGrant)).toBe(false);
      const currentGrant = (await tryAcquireOrRenewLease(b))!;
      expect(currentGrant.rev).toBe(oldGrant.rev);
      expect(currentGrant.incarnation).not.toBe(oldGrant.incarnation);
    };
    if (race) relay.beforeLeaseWrite = recreate;
    else await recreate();
    expect(await releaseLease(a, oldGrant)).toBe(false);
    expect(await tryAcquireOrRenewLease(a)).toBeNull();
  });

  it("elects exactly one lease holder and gates renew/takeover/release on Worker time and CAS", async () => {
    const relay = new Mailbox();
    const a = { client: relay.client(), keys, purpose: "patrol", deviceId: "alice", ttlMs: 100 };
    const b = { ...a, client: relay.client(), deviceId: "bob" };
    const [left, right] = await Promise.all([tryAcquireOrRenewLease(a), tryAcquireOrRenewLease(b)]);
    expect([left, right].filter(Boolean)).toHaveLength(1);
    const winner = left ? a : b;
    const loser = left ? b : a;
    const initial = (left ?? right)!;
    expect(initial.payload).toEqual({ holderDeviceId: winner.deviceId, expiresAt: relay.now + 100 });
    expect(await tryAcquireOrRenewLease(loser)).toBeNull();
    relay.now += 50;
    const renewed = (await tryAcquireOrRenewLease(winner))!;
    expect(renewed.rev).toBeGreaterThan(initial.rev);
    expect(await releaseLease(winner, initial)).toBe(false);
    expect(await releaseLease(loser, renewed)).toBe(false);
    relay.now = renewed.payload.expiresAt;
    const takeover = (await tryAcquireOrRenewLease(loser))!;
    expect(takeover.payload.holderDeviceId).toBe(loser.deviceId);
    expect(await releaseLease(winner, renewed)).toBe(false);
    expect(await releaseLease(loser, takeover)).toBe(true);
    expect(await tryAcquireOrRenewLease(winner)).toMatchObject({ payload: { holderDeviceId: winner.deviceId } });
  });
});
