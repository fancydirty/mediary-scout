import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { brandOfUrl, canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey } from "../src/acquisition-v2/resource-link.js";
import { ConnectorSubtitleProvider, signConnectorSubtitleTicket, verifyConnectorSubtitleTicket } from "../src/connector-subtitle-provider.js";
import {
  ConnectorMediaReplySchema, ConnectorSubtitleReplySchema,
  type ConnectorMediaHit, type ConnectorSubtitleHit, type ShareBrand,
} from "../src/connector-protocol.js";
import { fetchDiscoveryJson, validateAndResolveDiscoveryEndpoint, type DiscoveryAddress } from "../src/discovery-endpoint.js";
import { Pan123Client, parsePan123Json, type Pan123Fetch } from "../src/pan123-client.js";
import { QUARK_QR_PROFILE, QuarkQrLoginClient, UC_QR_PROFILE } from "../src/quark-qrcode-login.js";
import { parseTianyiJson } from "../src/tianyi-client.js";

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  networkInterfaces: () => ({ test: [
    { address: "192.168.90.10", family: "IPv4" },
    { address: "fd12::90", family: "IPv6" },
  ] }),
}));

const pbt = { seed: 0x2502, numRuns: 120 };
const now = Date.UTC(2026, 0, 1);
const minId = 9_007_199_254_740_993n;
const maxId = 9_223_372_036_854_775_807n;
const int64 = fc.oneof(
  fc.bigInt({ min: minId, max: 10n ** 16n - 1n }),
  fc.bigInt({ min: 10n ** 16n, max: 10n ** 17n - 1n }),
  fc.bigInt({ min: 10n ** 17n, max: 10n ** 18n - 1n }),
  fc.bigInt({ min: 10n ** 18n, max: maxId }),
);
const decimalId = fc.oneof(fc.constantFrom(minId, maxId), int64).map(String);
const word = fc.stringMatching(/^[a-zA-Z0-9]{1,12}$/);

const mediaHit: fc.Arbitrary<ConnectorMediaHit> = fc.oneof(
  fc.record({ kind: fc.constant("share" as const), brand: fc.constantFrom("115", "quark", "uc"),
    url: word.map((id) => `https://115.com/s/${id}`), title: word, sizeBytes: fc.nat() }),
  fc.record({ kind: fc.constant("magnet" as const), infoHash: fc.stringMatching(/^[a-f0-9]{40}$/), title: word, seeders: fc.nat() }),
);
const subtitleHit: fc.Arbitrary<ConnectorSubtitleHit> = fc.record({
  ref: word, title: word, lang: fc.constantFrom("zh", "en"), voteScore: fc.nat(),
});

const connectorReplies = [
  { name: "media", schema: ConnectorMediaReplySchema, hits: mediaHit },
  { name: "subtitle", schema: ConnectorSubtitleReplySchema, hits: subtitleHit },
];

it.each(connectorReplies)("salvages valid $name hits, in order, among malformed JSON neighbours", ({ schema, hits }) => {
  // Every valid hit requires a title. Also mix in near-valid objects with bad field types.
  const malformed = fc.oneof(
    fc.jsonValue().filter((item) => item === null || typeof item !== "object" || !("title" in item)),
    hits.map((item) => ({ ...item, title: null })),
  );
  fc.assert(fc.property(fc.array(fc.tuple(hits, malformed), { minLength: 2, maxLength: 25 }), (pairs) => {
    const expected = pairs.map(([hit]) => hit);
    const results = pairs.flatMap(([hit, bad]) => [bad, { ...hit, ignoredExtension: true }]);
    for (const envelope of [{ status: "ok" }, { status: "degraded", reason: "timeout" }]) {
      expect(schema.parse({ ...envelope, results })).toEqual({ ...envelope, results: expected });
    }
  }), pbt);
});

it.each(connectorReplies)("keeps $name reply envelopes strict", ({ schema, hits }) => {
  const nonArray = fc.jsonValue().filter((value) => !Array.isArray(value));
  const invalidStatus = fc.jsonValue().filter((value) => value !== "ok" && value !== "degraded" && value !== "fault");
  fc.assert(fc.property(nonArray, invalidStatus, hits, (results, status, hit) => {
    for (const reply of [
      { status: "ok", results },
      { status: "degraded", reason: "timeout", results },
      { status: "fault", reason: "timeout", results },
      { status, results: [hit] },
      { results: [hit] },
      { status: "fault", reason: "timeout", results: [hit] },
    ]) {
      expect(schema.safeParse(reply).success).toBe(false);
    }
  }), pbt);
});

it.each([
  { name: "Tianyi", parse: parseTianyiJson, keys: ["id", "fileId", "shareId", "taskId", "targetFolderId", "parentId", "pId", "shareDirFileId"] },
  { name: "123", parse: parsePan123Json, keys: ["FileId", "fileId", "ShareId", "shareId", "file_id", "parent_file_id", "task_id", "resource_id", "id"] },
])("preserves nested $name int64 lexemes without stringifying quantities", ({ parse, keys }) => {
  fc.assert(fc.property(decimalId, fc.array(int64, { minLength: keys.length, maxLength: keys.length }),
    fc.maxSafeNat(), fc.nat(), fc.integer({ min: 0, max: 599 }), fc.constantFrom("", " ", "\r\n\t"),
    (id, related, size, total, status, ws) => {
      const fields = keys.map((key, i) => `{"${key}"${ws}:${ws}${related[i]}}`);
      const raw = `{"data":{"nested":[{"items":[{"id":${id},"size":${size}},${fields.join(",")}],"total":${total}}]},"status":${status}}`;
      const expected = { data: { nested: [{ items: [{ id, size }, ...keys.map((key, i) => ({ [key]: String(related[i]) }))], total }] }, status };
      const decoded = parse(raw);
      expect(decoded).toStrictEqual(expected);
      expect(parse(JSON.stringify(decoded))).toStrictEqual(expected);
    }), pbt);
});

it("sends bare 123 trash IDs and requires every requested echo", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(decimalId, { minLength: 1, maxLength: 6 }), fc.nat(), fc.boolean(),
      async (ids, index, padWithUnrelatedId) => {
        const omitted = ids[index % ids.length]!;
        const incomplete = ids.filter((id) => id !== omitted);
        if (padWithUnrelatedId) incomplete.push("1");
        for (const [echo, fails] of [[[...ids].reverse(), false], [incomplete, true]] as const) {
          const fetchImpl = vi.fn<Pan123Fetch>(async () => ({ status: 200,
            text: `{"code":0,"data":{"InfoList":[${echo.map((id) => `{"FileId":${id}}`).join(",")}]}}`,
          }));
          const client = new Pan123Client({ token: "test-token", fetchImpl });
          const trash = client.trash(ids.map((id, i) => ({ id, isFolder: i % 2 === 0 })));
          if (fails) await expect(trash).rejects.toThrow(`PAN123_TRASH_NOOP: file/trash answered code:0 but did not act on ${omitted} (`);
          else await expect(trash).resolves.toBeUndefined();
          expect(fetchImpl).toHaveBeenCalledTimes(1);
          const [url, request] = fetchImpl.mock.calls[0]!;
          expect(new URL(url).pathname).toMatch(/\/file\/trash$/);
          expect(request.method).toBe("POST");
          // Compare the wire lexemes, not Number values or the production codec's output.
          expect([...request.body!.matchAll(/"FileId"\s*:\s*(\d+)\s*[,}]/g)].map((match) => match[1])).toEqual(ids);
        }
      }), pbt);
  } finally {
    random.mockRestore();
    clock.mockRestore();
  }
});

const cookieKeys = ["__pus", "__puus"] as const;
const cookieEvent = fc.record({
  key: fc.constantFrom(...cookieKeys),
  kind: fc.constantFrom("set", "bare", "malformed", "future", "zero", "negative", "past"),
  value: word,
  nonEmpty: fc.boolean(),
  attributeFirst: fc.boolean(),
  malformedAge: fc.constantFrom("abc", "", "-Infinity", "-1e2", "-1=abc"),
});

it.each([QUARK_QR_PROFILE, UC_QR_PROFILE])("models $key QR cookie updates across redirect hops", async (profile) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await fc.assert(fc.asyncProperty(fc.array(fc.array(cookieEvent, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 3 }),
      async (waves) => {
        const jar = new Map<string, string>([["__uid", "123"], ["__pus", "old-pus"], ["__puus", "old-puus"]]);
        const seed = [...jar].map(([key, value]) => `${key}=${value}`);
        const expected: Map<string, string>[] = [new Map(), new Map(jar)];
        const headersByHop = [seed, ...waves.map((events) => {
          const headers = events.map(({ key, kind, value, nonEmpty, attributeFirst, malformedAge }) => {
            const attrs = { set: "", bare: "", malformed: `Max-Age=${malformedAge}`, future: "Expires=Fri, 01 Jan 2100 00:00:00 GMT",
              zero: "mAx-AgE=0", negative: "Max-Age=-1", past: "Expires=Thu, 01 Jan 1970 00:00:00 GMT" };
            const removes = kind === "zero" || kind === "negative" || kind === "past";
            const cookieValue = kind === "set" || ((kind === "future" || removes) && nonEmpty) ? value : "";
            if (removes) jar.delete(key);
            else if (cookieValue) jar.set(key, cookieValue);
            const parts = attributeFirst ? [attrs[kind], "Path=/"] : ["Path=/", attrs[kind]];
            return [`${key}=${cookieValue}`, ...parts.filter(Boolean)].join("; ");
          });
          expected.push(new Map(jar));
          return headers;
        }), ["__pus=final-pus"]]; // Observe deletion in the next request, then finish the exchange.
        let hop = 0;
        const client = new QuarkQrLoginClient({ profile,
          rawFetch: async (_url, request) => {
            const index = hop++;
            const sent = (request.headers?.["Cookie"] ?? "").split("; ").filter(Boolean);
            expect(sent.sort()).toEqual([...expected[index]!].map(([key, value]) => `${key}=${value}`).sort());
            const redirect = index < headersByHop.length - 1;
            return { status: redirect ? 302 : 200, headers: {
              getSetCookie: () => headersByHop[index]!, get: () => redirect ? `/hop-${index + 1}` : null,
            } };
          },
        });
        const result = await client.exchangeCookie("test-ticket");
        expect(hop).toBe(headersByHop.length);
        expect(result.providerUid).toBe("123");
        expect(result.cookie).toContain("__pus=final-pus");
      }), pbt);
  } finally {
    clock.mockRestore();
  }
});

const shareFixtures: ReadonlyArray<{ brand: ShareBrand; hosts: string[]; queryKey: string; lookalike: string }> = [
  { brand: "115", hosts: ["115.com", "www.115cdn.com", "anxia.com"], queryKey: "password", lookalike: "bad115.com" },
  { brand: "quark", hosts: ["pan.quark.cn"], queryKey: "passcode", lookalike: "evilpan.quark.cn" },
  { brand: "uc", hosts: ["drive.uc.cn"], queryKey: "pwd", lookalike: "evildrive.uc.cn" },
  { brand: "guangya", hosts: ["guangyapan.com", "www.guangyapan.com"], queryKey: "code", lookalike: "evilguangyapan.com" },
  { brand: "123", hosts: ["www.123pan.com", "123592.cn", "www.123684.cn", "123865.com", "123912.cn"], queryKey: "pwd", lookalike: "evil123684.cn" },
  { brand: "tianyi", hosts: ["cloud.189.cn"], queryKey: "accessCode", lookalike: "evilcloud.189.cn" },
];

it.each(shareFixtures)("canonicalizes $brand shares with stable anchored hosts and consistent passcodes", ({ brand, hosts, queryKey, lookalike }) => {
  fc.assert(fc.property(word, word, fc.nat(), fc.boolean(), fc.boolean(), (token, pwd, hostIndex, alternate, trailingSlash) => {
    const host = hosts[hostIndex % hosts.length]!;
    const id = brand === "123" || brand === "guangya" ? `${token}-a_1` : token;
    const path = brand === "tianyi" ? `/t/${id}` : `/s/${id}`;
    const tianyiQuery = brand === "tianyi" && alternate;
    const sourcePath = tianyiQuery ? "/web/share" : `${path}${trailingSlash ? "/" : ""}`;
    const query = new URLSearchParams({ tracking: "noise", ...(tianyiQuery ? { code: id } : {}) });
    const fragmentBrand = brand === "quark" || brand === "uc";
    if (!fragmentBrand || alternate) query.append(queryKey, pwd);
    const fragment = fragmentBrand ? `#pwd=${pwd}` : "#ignored";
    const raw = `http://${host}${sourcePath}?${query}${fragment}`;
    const canonical = canonicalizeShareCandidateUrl(raw, brand);
    expect(canonical).not.toBeNull();
    expect(canonicalizeShareCandidateUrl(canonical!.url, brand, canonical!.password)).toEqual(canonical);
    expect(canonical).toEqual({ url: `https://${host}${path}`, password: pwd });
    expect(brandOfUrl(canonical!.url)).toBe(brand);
    expect(canonicalizeShareCandidateUrl(raw.replace(host, lookalike), brand)).toBeNull();
    expect(brandOfUrl(`https://${lookalike}${path}`)).toBeNull();
    expect(canonicalizeShareCandidateUrl(raw, brand, `${pwd}x`)).toBeNull();
    expect(canonicalizeShareCandidateUrl(`https://${host}${sourcePath}?${query}&${queryKey}=${pwd}x${fragment}`, brand, pwd)).toBeNull();
    if (fragmentBrand) {
      expect(canonicalizeShareCandidateUrl(`${raw}&pwd=${pwd}&passcode=${pwd}`, brand)).toEqual(canonical);
      expect(canonicalizeShareCandidateUrl(raw.replace(fragment, `#${pwd}`), brand)).toEqual(canonical);
      expect(canonicalizeShareCandidateUrl(`${raw}&pwd=${pwd}x`, brand)).toBeNull();
      expect(canonicalizeShareCandidateUrl(`${raw}&passcode=${pwd}x`, brand)).toBeNull();
    }
  }), pbt);
});

it("equates hex and base32 BTIH without treating conflicts or HTTP paths as magnets", () => {
  fc.assert(fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), word, (bytes, title) => {
    const hex = Buffer.from(bytes).toString("hex");
    const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("");
    const base32 = bits.match(/.{5}/g)!.map((chunk) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[Number.parseInt(chunk, 2)]).join("");
    const magnet = (hash: string) => `magnet:?xt=urn:btih:${hash}`;
    const expected = { infoHash: hex, magnetUri: magnet(hex) };
    for (const raw of [magnet(hex.toUpperCase()), `${magnet(base32.toLowerCase())}&dn=${title}`, `${magnet(hex)}&xt=urn:btih:${base32}`]) {
      const result = canonicalizeInfoHash(raw);
      expect(result).toEqual(expected);
      expect(canonicalizeInfoHash(result!.magnetUri)).toEqual(result);
      expect(resourceLinkKey(raw)).toBe(`magnet:${hex}`);
    }
    const otherHash = `${hex[0] === "0" ? "1" : "0"}${hex.slice(1)}`;
    const conflict = `${magnet(base32)}&xt=urn:btih:${otherHash}`;
    expect(canonicalizeInfoHash(conflict)).toBeNull();
    expect(resourceLinkKey(conflict)).toBeNull();
    const web = `https://example.test/${title}/btih:${hex}`;
    expect(canonicalizeInfoHash(web)).toBeNull();
    expect(brandOfUrl(web)).toBeNull();
    expect(resourceLinkKey(web)).toBeNull();
  }), pbt);
});

const ip4 = (address: string): DiscoveryAddress => ({ address, family: 4 });
const ip6 = (address: string): DiscoveryAddress => ({ address, family: 6 });
const octet = fc.integer({ min: 1, max: 254 });
const publicAddresses = fc.tuple(octet.map((n) => ip4(`8.8.4.${n}`)), octet.map((n) => ip6(`2606:4700::${n.toString(16)}`)));
const privateAddresses = fc.tuple(
  fc.oneof(octet.map((n) => ip4(`10.50.54.${n}`)), octet.map((n) => ip4(`192.168.54.${n}`)),
    fc.tuple(fc.integer({ min: 16, max: 31 }), octet).map(([block, n]) => ip4(`172.${block}.54.${n}`))),
  octet.map((n) => ip6(`fd12:1::${n.toString(16)}`)),
);

it("rejects every mixed, blocked, own-port or differently pinned DNS set", async () => {
  vi.stubEnv("PORT", "32119");
  try {
    await fc.assert(fc.asyncProperty(publicAddresses, privateAddresses, octet, octet, fc.boolean(), async (pub, priv, b, c, reverse) => {
      const ordered = (addresses: DiscoveryAddress[]) => reverse ? [...addresses].reverse() : addresses;
      const check = (addresses: DiscoveryAddress[], expectedNetworkClass?: "public" | "private", ownPort = false) =>
        validateAndResolveDiscoveryEndpoint(`https://discovery.test:${ownPort ? 32119 : 32120}/base`, {
          lookupImpl: async () => ordered(addresses), ...(expectedNetworkClass ? { expectedNetworkClass } : {}),
        });
      for (const [actual, pinned, addresses] of [["public", "private", pub], ["private", "public", priv]] as const) {
        for (const pin of [undefined, actual]) {
          await expect(check(addresses, pin)).resolves.toMatchObject({ networkClass: actual, addresses: ordered(addresses) });
        }
        await expect(check(addresses, pinned)).rejects.toMatchObject({ reason: "ssrf_blocked" });
      }
      const blocked = [ip4(`169.254.${b}.${c}`), ip4("100.100.100.200"), ip6("fd00:ec2::254"), ip6("fd00:ec2::23")];
      for (const pin of [undefined, "public", "private"] as const) {
        await expect(check([...pub, ...priv], pin)).rejects.toMatchObject({ reason: "ssrf_blocked" });
        for (const address of blocked) {
          await expect(check([address], pin)).rejects.toMatchObject({ reason: "ssrf_blocked" });
          await expect(check([...pub, address], pin)).rejects.toMatchObject({ reason: "ssrf_blocked" });
        }
      }
      for (const local of [ip4(`127.${b}.${c}.1`), ip6("::1"), ip4("192.168.90.10"), ip6("fd12::90")]) {
        await expect(check([...priv, local], "private")).resolves.toMatchObject({ networkClass: "private" });
        await expect(check([...priv, local], "private", true)).rejects.toMatchObject({ reason: "ssrf_blocked" });
      }
    }), pbt);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("isolates both credential headers by origin and TLS at the discovery and subtitle boundaries", async () => {
  await fc.assert(fc.asyncProperty(publicAddresses, privateAddresses, word, word, fc.integer({ min: 20000, max: 29999 }),
    async (pub, priv, host, token, port) => {
      for (const [networkClass, addresses] of [["public", pub], ["private", priv]] as const) {
        for (const protocol of ["http:", "https:"]) {
          const origin = `${protocol}//${host.toLowerCase()}.test:${port}`;
          for (const expectedOrigin of [origin, `${protocol}//other-${host.toLowerCase()}.test:${port}`, `${protocol}//${host.toLowerCase()}.test:${port + 1}`, undefined]) {
            const expectedCredentials = expectedOrigin === origin && (protocol === "https:" || networkClass === "private");
            const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results: [{ ref: "ref", title: "Title", lang: "en" }] }));
            const options = { bearerToken: token, authHeader: { name: "X-Connector-Key", value: token }, fetchImpl,
              lookupImpl: async () => addresses, expectedNetworkClass: networkClass, ...(expectedOrigin ? { expectedOrigin } : {}) };
            await fetchDiscoveryJson(`${origin}/base/subtitles/search`, { ...options, maxBytes: 1024, timeoutMs: 10_000 });
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            const verifyHeaders = (call: Parameters<typeof fetch>, allowed: boolean) => {
              expect(new URL(String(call[0])).origin).toBe(origin);
              const headers = new Headers(call[1]?.headers);
              expect(headers.get("authorization")).toBe(allowed ? `Bearer ${token}` : null);
              expect(headers.get("x-connector-key")).toBe(allowed ? token : null);
            };
            verifyHeaders(fetchImpl.mock.calls[0]!, expectedCredentials);
            fetchImpl.mockClear();
            const provider = new ConnectorSubtitleProvider({ ...options, baseUrl: `${origin}/base`, connectorId: "c", configRev: 1 });
            await expect(provider.search("title")).resolves.toHaveLength(1);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            // Unset expectedOrigin at the provider means pin to its configured base URL.
            verifyHeaders(fetchImpl.mock.calls[0]!, expectedCredentials || (!expectedOrigin && (protocol === "https:" || networkClass === "private")));
          }
          const blockedFetch = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results: [] }));
          const options = { baseUrl: origin, connectorId: "c", configRev: 1, expectedOrigin: origin, bearerToken: token,
            lookupImpl: async () => addresses, fetchImpl: blockedFetch,
            expectedNetworkClass: networkClass === "public" ? "private" as const : "public" as const };
          await expect(fetchDiscoveryJson(origin, { ...options, maxBytes: 1024, timeoutMs: 10_000 }))
            .rejects.toMatchObject({ reason: "ssrf_blocked" });
          await expect(new ConnectorSubtitleProvider(options).search("title")).resolves.toEqual([]);
          expect(blockedFetch).not.toHaveBeenCalled();
        }
      }
    }), pbt);
});

it("rejects single-character ticket mutations and enforces scope and expiration", () => {
  const mutateChar = (value: string, index: number, replacements: readonly [string, string]) => {
    const at = index % value.length;
    return value.slice(0, at) + (value[at] === replacements[0] ? replacements[1] : replacements[0]) + value.slice(at + 1);
  };
  fc.assert(fc.property(word, word, fc.oneof(word, fc.integer({ min: 1, max: 999_999 })), word, word, fc.nat(),
    (accountId, connectorId, configRev, ref, secret, index) => {
      const scope = { accountId, connectorId, configRev };
      const signed = signConnectorSubtitleTicket({ ...scope, ref }, secret, now);
      const genuine = verifyConnectorSubtitleTicket(signed, secret, scope, now)!;
      expect(genuine).toEqual({ ...scope, ref, v: 1, exp: now / 1000 + 1800 });
      expect(verifyConnectorSubtitleTicket(signed, secret, scope, genuine.exp * 1000 - 1)).toEqual(genuine);
      expect(verifyConnectorSubtitleTicket(signed, secret, scope, genuine.exp * 1000)).toBeNull();
      const [payload, tag] = signed.split(".") as [string, string];
      const changed = {
        accountId: mutateChar(accountId, index, ["A", "B"]),
        connectorId: mutateChar(connectorId, index, ["A", "B"]),
        configRev: typeof configRev === "number" ? Number(mutateChar(String(configRev), index, ["1", "2"])) : mutateChar(configRev, index, ["A", "B"]),
        ref: mutateChar(ref, index, ["A", "B"]),
        exp: Number(mutateChar(String(genuine.exp), index, ["2", "3"])),
      };
      for (const field of ["accountId", "connectorId", "configRev", "ref", "exp"] as const) {
        const modified = Buffer.from(JSON.stringify({ ...genuine, [field]: changed[field] })).toString("base64url");
        const modifiedScope = field in scope ? { ...scope, [field]: changed[field] } : scope;
        // Use matching scope and a time before either expiration so only the HMAC can reject.
        expect(verifyConnectorSubtitleTicket(`${modified}.${tag}`, secret, modifiedScope, 0)).toBeNull();
      }
      for (const field of ["accountId", "connectorId", "configRev"] as const) {
        expect(verifyConnectorSubtitleTicket(signed, secret, { ...scope, [field]: changed[field] }, now)).toBeNull();
      }
      expect(verifyConnectorSubtitleTicket(`${payload}.${mutateChar(tag, index, ["A", "B"])}`, secret, scope, now)).toBeNull();
    }), pbt);
});

it("handles massive Quark/UC fragment param lists without exceeding JS call-stack spread limits", () => {
  const repeatedSame = Array.from({ length: 70_000 }, () => "pwd=a1b2").join("&");
  expect(canonicalizeShareCandidateUrl(`https://pan.quark.cn/s/abc123def#${repeatedSame}`, "quark")).toEqual({
    url: "https://pan.quark.cn/s/abc123def",
    password: "a1b2",
  });
  const conflicting = `${repeatedSame}&pwd=z9y8`;
  expect(canonicalizeShareCandidateUrl(`https://pan.quark.cn/s/abc123def#${conflicting}`, "quark")).toBeNull();
});
