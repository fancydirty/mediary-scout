import { createHmac } from "node:crypto";
import { crc32 as nodeCrc32 } from "node:zlib";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { base64DecodeLenient, base64EncodeStd, base64UrlDecodeToUtf8, crc32, hmacSha1HexUpper, randomBytes, utf8Decode, utf8Encode } from "../src/portable-bytes.js";

const checks = { numRuns: 150, seed: 420_123 };

describe("portable bytes against Node oracles", () => {
  it("encodes and decodes byte views, including the leading BOM and malformed UTF-8", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 900 }), fc.string({ unit: "binary", maxLength: 180 }), (raw, text) => {
      const bytes = Uint8Array.of(0xa1, ...raw, 0xb1).subarray(1, raw.length + 1);
      const expected = Buffer.from(raw);
      expect(base64EncodeStd(bytes)).toBe(expected.toString("base64"));
      expect(base64DecodeLenient(` \t${expected.toString("base64url")}\r\n`)).toEqual(raw);
      expect(crc32(bytes)).toBe(nodeCrc32(expected));
      expect(utf8Decode(bytes)).toBe(expected.toString("utf8"));
      expect(base64UrlDecodeToUtf8(expected.toString("base64url"))).toBe(expected.toString("utf8"));
      expect(utf8Encode(text)).toEqual(Uint8Array.from(Buffer.from(text, "utf8")));
    }), checks);
    expect(utf8Decode(Uint8Array.of(0xef, 0xbb, 0xbf, 0x41))).toBe("\ufeffA");
    expect(() => utf8Decode(Uint8Array.of(0xc0, 0xaf), { fatal: true })).toThrow();
  });

  it("preserves legacy low bytes with mixed alphabets, malformed padding and non-ASCII noise", () => {
    // Node 22.24 (nbytes 0.1.5) ignores code units above 0xff. The portable
    // transport retains the legacy low byte, including its padding sentinel.
    expect(base64DecodeLenient("Ł+")).toEqual(Uint8Array.of(3));
    expect(base64DecodeLenient("QQĽ/")).toEqual(Uint8Array.of(65));
    const chars = fc.constantFrom(..."+/=-_\t\n\r\v TQabcdef019!?🄰ŁĀĽ😀");
    fc.assert(fc.property(fc.array(chars, { maxLength: 200 }), parts => {
      const text = parts.join("");
      const legacyBytes = Buffer.from(text, "latin1").toString("latin1");
      expect(base64DecodeLenient(text)).toEqual(Uint8Array.from(Buffer.from(legacyBytes, "base64")));
    }), checks);
  });

  it("matches HMAC SHA-1 with byte offsets, Unicode, empty and long keys", async () => {
    const binary = fc.uint8Array({ maxLength: 200 }).map(b => Uint8Array.of(0xdd, ...b, 0xee).subarray(1, b.length + 1));
    const data = fc.oneof(binary, fc.string({ unit: "binary", maxLength: 180 }), fc.constant(""));
    await fc.assert(fc.asyncProperty(data, data, async (key, text) => {
      const expected = createHmac("sha1", key).update(text).digest("hex").toUpperCase();
      expect(await hmacSha1HexUpper(key, text)).toBe(expected);
    }), checks);
  });

  it("enforces the native random quota using views into a single output", () => {
    const impl = crypto.getRandomValues.bind(crypto);
    const random = vi.spyOn(crypto, "getRandomValues");
    try {
      random.mockImplementation(array => impl(array));
      expect(randomBytes(0)).toHaveLength(0);
      const bytes = randomBytes(131_073);
      const calls = random.mock.calls.map(([array]) => array as Uint8Array);
      expect(calls.map(chunk => chunk.byteLength)).toEqual([65_536, 65_536, 1]);
      expect(calls.every(chunk => chunk.buffer === bytes.buffer)).toBe(true);
      expect(calls.map(chunk => chunk.byteOffset)).toEqual([0, 65_536, 131_072]);
    } finally { random.mockRestore(); }
  });
});
