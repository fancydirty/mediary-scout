import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_CHANNELS,
  ExternalConnectorProvider,
  JsonSourceDefinitionSchema,
  mergePostedAt,
  normalizePostedAt,
  PANSOU_MANIFEST,
  ProwlarrResourceProvider,
  probePanSou,
  validPostedAtMs,
  type ConnectorChannel,
  type ShareBrand,
} from "../src/index.js";
import { fetchJsonSource } from "../src/json-source.js";

const baseUrl = "http://127.0.0.1:8417/disc";
const healthyPanSou = {
  status: "ok",
  auth_enabled: true,
  plugins_enabled: true,
  plugin_count: 2,
  channels_count: 1,
};
const sessionJwt = "fixture.session.jwtonly";
const pbt = { seed: 0x1217, numRuns: 24 };

const jsonSourceDef = JsonSourceDefinitionSchema.parse({
  protocol: "mediary-source",
  schemaVersion: 1,
  id: "local_guarded",
  version: "1.0.0",
  name: "本地索引",
  channels: ["quark"],
  auth: "x-api-key",
  request: { method: "POST", path: "/v1/search", fields: { keyword: "q" } },
  response: {
    results: "data.items",
    success: { path: "code", equals: 0 },
    total: "data.total",
    fields: { title: "title", url: "url", password: "pwd", postedAt: "date", sizeBytes: "size" },
  },
});

const shareHosts: Record<ShareBrand, readonly string[]> = {
  "115": ["https://115.com/s/", "https://anxia.com/s/"],
  quark: ["https://pan.quark.cn/s/"],
  uc: ["https://drive.uc.cn/s/"],
  guangya: ["https://guangyapan.com/s/", "https://www.guangyapan.com/s/"],
  "123": ["https://www.123pan.com/s/", "https://www.123912.com/s/"],
  tianyi: ["https://cloud.189.cn/t/"],
};

function encodeVariant(secret: string, mode: string): string {
  switch (mode) {
    case "raw":
      return secret;
    case "url":
      return encodeURIComponent(secret).replace(/[a-zA-Z]/, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    case "double_url":
      return encodeURIComponent(encodeURIComponent(secret).replace(/[a-zA-Z]/, c => `%${c.charCodeAt(0).toString(16)}`));
    case "html":
      return `&#x${secret.charCodeAt(0).toString(16)};${secret.slice(1)}`;
    case "unicode_escape":
      return `\\u${secret.charCodeAt(0).toString(16).padStart(4, "0")}${secret.slice(1)}`;
    case "base64":
      return Buffer.from(secret, "utf8").toString("base64");
    case "base64url":
      return Buffer.from(secret, "utf8").toString("base64url");
    case "hex":
      return Buffer.from(secret, "utf8").toString("hex");
    case "zerowidth":
      return `${secret.slice(0, 3)}\u200b${secret.slice(3)}`;
    default:
      return secret;
  }
}

const secretTokenArb = fc.stringMatching(/^[A-Za-z0-9._-]{8,24}$/);
const encodingModeArb = fc.constantFrom(
  "raw", "url", "double_url", "html", "unicode_escape", "base64", "base64url", "hex", "zerowidth",
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

async function runSearch(provider: { search: ExternalConnectorProvider["search"] }, input: Parameters<ExternalConnectorProvider["search"]>[0]) {
  const pending = provider.search(input);
  await vi.advanceTimersByTimeAsync(20_000);
  return pending;
}

describe("1. Credential reflection guard across PanSou, generic connector, JSON source, and Prowlarr", () => {
  it("filters direct bearer, account username/password, and session JWT echoes (including encoded forms) in PanSou without false empty", async () => {
    await fc.assert(fc.asyncProperty(
      secretTokenArb,
      secretTokenArb,
      encodingModeArb,
      fc.boolean(),
      async (token, password, mode, includeValid) => {
        const username = `user_${token.slice(0, 10)}`;
        const cases = [
          {
            label: "bearer",
            opts: { bearerToken: token },
            leaked: token,
            sensitive: [token],
          },
          {
            label: "account_password",
            opts: { panSouAccount: { username, password } },
            leaked: password,
            sensitive: [username, password, sessionJwt],
          },
          {
            label: "account_username",
            opts: { panSouAccount: { username, password } },
            leaked: username,
            sensitive: [username, password, sessionJwt],
          },
          {
            label: "session_jwt",
            opts: { panSouAccount: { username, password } },
            leaked: sessionJwt,
            sensitive: [username, password, sessionJwt],
          },
        ] as const;

        for (const testCase of cases) {
          const encoded = encodeVariant(testCase.leaked, mode);
          const rows: unknown[] = [
            {
              title: `100% 样片 ${encoded}`,
              channel: "credit",
              links: [{ type: "quark", url: "https://pan.quark.cn/s/Tainted01" }],
            },
          ];
          if (includeValid) {
            rows.push({
              title: "valid clean release",
              channel: "clean_chan",
              links: [{ type: "quark", url: "https://pan.quark.cn/s/Clean001" }],
            });
          }
          const fetchImpl: typeof fetch = async (url) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/api/health")) return Response.json(healthyPanSou);
            if (path.endsWith("/api/auth/login")) {
              return Response.json({ username, token: sessionJwt, expires_at: 4_000_000_000 });
            }
            if (path.endsWith("/api/search")) {
              return Response.json({ code: 0, data: { total: rows.length, results: rows } });
            }
            throw new Error(`unexpected path: ${path}`);
          };
          const provider = new ExternalConnectorProvider({
            baseUrl,
            driver: "pansou",
            connectorId: "ps-guard",
            revision: 1,
            channels: ["quark"],
            fetchImpl,
            ...testCase.opts,
          });
          const snapshot = await runSearch(provider, { keyword: "样片" });
          const serialized = JSON.stringify(snapshot);
          for (const secret of testCase.sensitive) {
            expect(serialized).not.toContain(secret);
          }
          expect(serialized).not.toContain(encoded);
          if (includeValid) {
            expect(snapshot.candidates).toHaveLength(1);
            expect(snapshot.candidates[0]?.title).toBe("valid clean release");
            expect(snapshot.searches?.[0]?.status).toBe("partial");
            expect(snapshot.sourceHealth?.status).toBe("degraded");
          } else {
            expect(snapshot.candidates).toEqual([]);
            expect(snapshot.searches?.[0]?.status).toBe("failed");
            expect(snapshot.searches?.[0]?.status).not.toBe("empty");
          }
        }
      },
    ), { ...pbt, numRuns: 12 });
  });

  it("filters echoed credentials in generic v1 connector, JSON source, and Prowlarr while preserving clean hits and avoiding false empty", async () => {
    await fc.assert(fc.asyncProperty(
      secretTokenArb,
      encodingModeArb,
      fc.boolean(),
      async (secret, mode, includeValid) => {
        const encoded = encodeVariant(secret, mode);
        // Generic v1 connector (echo in title and in upstream)
        const v1Results: unknown[] = [
          { kind: "share", brand: "quark", title: `100% 样片 ${encoded}`, url: "https://pan.quark.cn/s/BadV1" },
          { kind: "share", brand: "quark", title: "Clean title bad upstream", upstream: `u_${secret}`, url: "https://pan.quark.cn/s/BadV2" },
        ];
        if (includeValid) {
          v1Results.push({ kind: "share", brand: "quark", title: "valid", url: "https://pan.quark.cn/s/GoodV1" });
        }
        const v1 = await new ExternalConnectorProvider({
          baseUrl,
          connectorId: "generic-v1",
          bearerToken: secret,
          channels: ["quark"],
          fetchImpl: async () => Response.json({ status: "ok", results: v1Results }),
        }).search({ keyword: "样片" });
        expect(JSON.stringify(v1)).not.toContain(secret);
        expect(JSON.stringify(v1)).not.toContain(encoded);
        if (includeValid) {
          expect(v1.candidates.map(c => c.title)).toEqual(["valid"]);
          expect(v1.searches?.[0]?.status).toBe("partial");
        } else {
          expect(v1.candidates).toEqual([]);
          expect(v1.searches?.[0]?.status).toBe("failed");
        }

        // JSON source (both via ExternalConnectorProvider and direct fetchJsonSource)
        const jsonItems: unknown[] = [
          { title: `样片 ${encoded}`, url: "https://pan.quark.cn/s/BadJ1" },
        ];
        if (includeValid) {
          jsonItems.push({ title: "valid", url: "https://pan.quark.cn/s/GoodJ1" });
        }
        const jsonFetch: typeof fetch = async () => Response.json({ code: 0, data: { total: jsonItems.length, items: jsonItems } });
        const directJs = await fetchJsonSource(jsonSourceDef, { keyword: "样片" }, {
          baseUrl,
          bearerToken: secret,
          fetchImpl: jsonFetch,
        });
        expect(JSON.stringify(directJs)).not.toContain(secret);
        expect(JSON.stringify(directJs)).not.toContain(encoded);
        expect(directJs.status).toBe(includeValid ? "degraded" : "fault");

        const js = await new ExternalConnectorProvider({
          baseUrl,
          connectorId: "json-src",
          definition: jsonSourceDef,
          bearerToken: secret,
          channels: ["quark"],
          fetchImpl: jsonFetch,
        }).search({ keyword: "样片" });
        expect(JSON.stringify(js)).not.toContain(secret);
        expect(JSON.stringify(js)).not.toContain(encoded);
        if (includeValid) {
          expect(js.candidates.map(c => c.title)).toEqual(["valid"]);
          expect(js.searches?.[0]?.status).toBe("partial");
        } else {
          expect(js.candidates).toEqual([]);
          expect(js.searches?.[0]?.status).toBe("failed");
        }

        // Prowlarr (echo in title and indexer; legitimate downloadUrl containing apikey must NOT drop clean hits)
        const prowlarrRows: unknown[] = [
          { protocol: "torrent", infoHash: "1".repeat(40), title: `样片 ${encoded}`, indexer: `provider${secret}` },
          { protocol: "torrent", infoHash: "3".repeat(40), title: "clean title", indexer: `idx_${secret}` },
        ];
        if (includeValid) {
          prowlarrRows.push({
            protocol: "torrent",
            infoHash: "2".repeat(40),
            title: "valid",
            indexer: "A",
            downloadUrl: `http://127.0.0.1:9696/1/download?apikey=${encodeURIComponent(secret)}`,
          });
        }
        const pr = await new ProwlarrResourceProvider({
          baseURL: baseUrl,
          apiKey: secret,
          fetchJson: async url => url.endsWith("/indexerstatus") ? [] : prowlarrRows,
        }).search({ keyword: "样片" });
        expect(JSON.stringify(pr)).not.toContain(secret);
        expect(JSON.stringify(pr)).not.toContain(encoded);
        if (includeValid) {
          expect(pr.candidates.map(c => c.title)).toEqual(["valid"]);
          expect(pr.searches?.[0]?.status).toBe("partial");
          expect(pr.sourceHealth?.status).toBe("degraded");
        } else {
          expect(pr.candidates).toEqual([]);
          expect(pr.searches?.[0]?.status).toBe("failed");
          expect(pr.sourceHealth?.status).toBe("protocol_error");
        }
      },
    ), { ...pbt, numRuns: 18 });
  });

  it("never lets short usernames falsely delete legitimate candidates", async () => {
    const shortUserArb = fc.oneof(
      fc.constantFrom("a", "1", "s", "pan", "tv", "hd", "4k", "1080", "2026", "user", "test", "admin", "valid", "样片"),
      fc.stringMatching(/^[a-zA-Z0-9]{1,5}$/),
    );
    await fc.assert(fc.asyncProperty(shortUserArb, async (shortUser) => {
      const rows = [
        { title: "样片 2026 4K 1080p S01E01 valid admin test user", channel: "pan_tv", links: [{ type: "quark", url: "https://pan.quark.cn/s/Clean01" }] },
        { title: "Avatar 2024 HDR", channel: "hd_chan", links: [{ type: "115", url: "https://115.com/s/Clean02" }] },
      ];
      const fetchImpl: typeof fetch = async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/api/health")) return Response.json(healthyPanSou);
        if (path.endsWith("/api/auth/login")) {
          return Response.json({ username: shortUser, token: sessionJwt, expires_at: 4_000_000_000 });
        }
        return Response.json({ code: 0, data: { total: rows.length, results: rows } });
      };
      const snapshot = await runSearch(new ExternalConnectorProvider({
        baseUrl,
        driver: "pansou",
        connectorId: "short-user",
        panSouAccount: { username: shortUser, password: "strong-fixture-password" },
        fetchImpl,
      }), { keyword: "样片" });
      expect(snapshot.candidates).toHaveLength(2);
      expect(snapshot.searches?.[0]?.status).toBe("found");
    }), pbt);
  });
});

describe("2. Order-independent deterministic deduplication and metadata merge", () => {
  it("produces identical snapshot ID, title, date, access code, and credits regardless of duplicate arrival order in PanSou, generic connector, and Prowlarr", async () => {
    const brandArb = fc.constantFrom<ShareBrand>("115", "quark", "uc", "guangya", "123", "tianyi");
    const rowVariantArb = fc.record({
      title: fc.constantFrom("样片 2024", "样片 2023", "样片 2024 4K HDR", "样片"),
      datetime: fc.constantFrom(undefined, "2026-01-01", "2026-01-02", "2026-01-02T12:30:00Z", "0001-01-01T00:00:00Z"),
      password: fc.constantFrom(undefined, "xY12", "abcd"),
      sizeBytes: fc.constantFrom(undefined, 1024, 4096),
      seeders: fc.constantFrom(undefined, 0, 12),
      channel: fc.constantFrom("chanA", "chanB", "chanC"),
      aliasIdx: fc.integer({ min: 0, max: 1 }),
    });

    await fc.assert(fc.asyncProperty(
      brandArb,
      fc.array(rowVariantArb, { minLength: 2, maxLength: 6 }),
      fc.nat(),
      async (brand, variants, shuffleSeed) => {
        const hosts = shareHosts[brand];
        const code = brand === "123" || brand === "guangya" ? "Shared-01_a" : "Shared01";
        const buildRows = (list: typeof variants) => list.map(v => ({
          title: v.title,
          channel: v.channel,
          links: [{
            type: brand,
            url: hosts[v.aliasIdx % hosts.length]! + code,
            ...(v.password ? { password: v.password } : {}),
            ...(v.datetime ? { datetime: v.datetime } : {}),
          }],
        }));

        const reversed = [...variants].reverse();
        const rotated = variants.slice(shuffleSeed % variants.length).concat(variants.slice(0, shuffleSeed % variants.length));
        const runPanSou = async (list: typeof variants) => {
          const rows = buildRows(list);
          const fetchImpl: typeof fetch = async (url) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/api/health")) return Response.json({ ...healthyPanSou, auth_enabled: false });
            return Response.json({ code: 0, data: { total: rows.length, results: rows } });
          };
          return runSearch(new ExternalConnectorProvider({
            baseUrl,
            driver: "pansou",
            connectorId: "dedup-ps",
            revision: 1,
            channels: [brand],
            fetchImpl,
          }), { keyword: "样片" });
        };

        const [s1, s2, s3] = await Promise.all([runPanSou(variants), runPanSou(reversed), runPanSou(rotated)]);
        expect(s1.candidates).toHaveLength(1);
        expect(s2.id).toBe(s1.id);
        expect(s3.id).toBe(s1.id);
        expect(s2.candidates[0]).toEqual(s1.candidates[0]);
        expect(s3.candidates[0]).toEqual(s1.candidates[0]);

        // Must retain a valid access code whenever any duplicate had one
        const anyPwd = variants.some(v => Boolean(v.password));
        if (anyPwd) {
          expect(typeof s1.candidates[0]?.providerPayload.password).toBe("string");
          expect(String(s1.candidates[0]?.providerPayload.password).length).toBeGreaterThan(0);
        }
        // Must retain all distinct credits
        const expectedCredits = [...new Set(variants.map(v => `tg.${v.channel}`))].sort();
        expect(s1.candidates[0]?.origins?.map(o => o.upstream).sort()).toEqual(expectedCredits);
        // Posted date must always be valid and witnessed by a row carrying the chosen title
        const psPosted = typeof s1.candidates[0]?.providerPayload.postedAt === "string"
          ? s1.candidates[0].providerPayload.postedAt
          : undefined;
        if (psPosted !== undefined) {
          expect(validPostedAtMs(psPosted)).not.toBeNull();
          expect(variants.some(v => v.title === s1.candidates[0]?.title && normalizePostedAt(v.datetime) === psPosted)).toBe(true);
        } else {
          expect(variants.every(v => v.title !== s1.candidates[0]?.title || normalizePostedAt(v.datetime) === undefined)).toBe(true);
        }

        // Generic v1 connector with same duplicate variants (plus sizeBytes)
        const buildV1 = (list: typeof variants) => list.map(v => ({
          kind: "share" as const,
          brand,
          title: v.title,
          url: hosts[v.aliasIdx % hosts.length]! + code,
          ...(v.password ? { password: v.password } : {}),
          ...(v.datetime ? { postedAt: v.datetime } : {}),
          ...(v.sizeBytes !== undefined ? { sizeBytes: v.sizeBytes } : {}),
          upstream: `tg.${v.channel}`,
        }));
        const runV1 = async (list: typeof variants) => new ExternalConnectorProvider({
          baseUrl,
          connectorId: "dedup-v1",
          revision: 1,
          channels: [brand],
          fetchImpl: async () => Response.json({ status: "ok", results: buildV1(list) }),
        }).search({ keyword: "样片" });

        const [v1a, v1b, v1c] = await Promise.all([runV1(variants), runV1(reversed), runV1(rotated)]);
        expect(v1a.candidates).toHaveLength(1);
        expect(v1b.id).toBe(v1a.id);
        expect(v1c.id).toBe(v1a.id);
        expect(v1b.candidates[0]).toEqual(v1a.candidates[0]);
        expect(v1c.candidates[0]).toEqual(v1a.candidates[0]);
        const v1Posted = typeof v1a.candidates[0]?.providerPayload.postedAt === "string"
          ? v1a.candidates[0].providerPayload.postedAt
          : undefined;
        if (v1Posted !== undefined) {
          expect(validPostedAtMs(v1Posted)).not.toBeNull();
          expect(variants.some(v => v.title === v1a.candidates[0]?.title && normalizePostedAt(v.datetime) === v1Posted)).toBe(true);
        } else {
          expect(variants.every(v => v.title !== v1a.candidates[0]?.title || normalizePostedAt(v.datetime) === undefined)).toBe(true);
        }

        // Prowlarr duplicate infoHash with varying metadata across indexers
        const buildProwlarr = (list: typeof variants) => list.map(v => ({
          protocol: "torrent",
          infoHash: "a".repeat(40),
          title: v.title,
          indexer: v.channel,
          ...(v.sizeBytes !== undefined ? { size: v.sizeBytes } : {}),
          ...(v.seeders !== undefined ? { seeders: v.seeders } : {}),
        }));
        const runProwlarr = async (list: typeof variants) => new ProwlarrResourceProvider({
          baseURL: baseUrl,
          apiKey: "fixture-only-access",
          fetchJson: async url => url.endsWith("/indexerstatus") ? [] : buildProwlarr(list),
        }).search({ keyword: "样片" });

        const [p1, p2] = await Promise.all([runProwlarr(variants), runProwlarr(reversed)]);
        expect(p1.candidates).toHaveLength(1);
        expect(p2.id).toBe(p1.id);
        expect(p2.candidates[0]).toEqual(p1.candidates[0]);
      },
    ), pbt);
  });

  it("preserves deliberate distinct-link arrival order during acquisition runs across all six share drives and magnet", async () => {
    const distinct: Array<{ channel: ConnectorChannel; url: string; title: string }> = [
      { channel: "tianyi", url: "https://cloud.189.cn/t/Ord01", title: "第一部" },
      { channel: "115", url: "https://115.com/s/Ord02", title: "第二部" },
      { channel: "quark", url: "https://pan.quark.cn/s/Ord03", title: "第三部" },
      { channel: "uc", url: "https://drive.uc.cn/s/Ord04", title: "第四部" },
      { channel: "guangya", url: "https://www.guangyapan.com/s/Ord_05", title: "第五部" },
      { channel: "123", url: "https://www.123912.com/s/Ord-06", title: "第六部" },
      { channel: "magnet", url: `magnet:?xt=urn:btih:${"b".repeat(40)}`, title: "第七部" },
    ];
    const fetchImpl: typeof fetch = async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/api/health")) return Response.json({ ...healthyPanSou, auth_enabled: false });
      return Response.json({
        code: 0,
        data: {
          total: distinct.length,
          results: distinct.map(d => ({ title: d.title, channel: "c", links: [{ type: d.channel, url: d.url }] })),
        },
      });
    };
    const snap = await runSearch(new ExternalConnectorProvider({
      baseUrl,
      driver: "pansou",
      channels: [...CONNECTOR_CHANNELS],
      fetchImpl,
    }), { keyword: "样片", workflowRunId: "acq-order-run" });
    expect(snap.candidates.map(c => c.type)).toEqual(distinct.map(d => d.channel));
  });

  it("binds postedAt to the chosen title on title disagreement, keeps same-title complements, and omits invalid dates", async () => {
    const brandArb = fc.constantFrom<ShareBrand>("115", "quark", "uc", "guangya", "123", "tianyi");
    const winnerDateArb = fc.constantFrom(
      "2026-12-15",
      undefined,
      "0001-01-01T00:00:00Z",
      "1970-01-01T00:00:00Z",
      "2026-02-30",
      "not-a-date",
      "2026-12-15 (yesterday)",
    );
    await fc.assert(fc.asyncProperty(
      brandArb,
      winnerDateArb,
      fc.boolean(),
      fc.boolean(),
      async (brand, winnerDate, splitSameTitle, includeUntitledDated) => {
        const url = shareHosts[brand][0]! + (brand === "123" || brand === "guangya" ? "Coherent-01_a" : "Coherent01");
        const expectedDate = normalizePostedAt(winnerDate);

        // Generic v1 connector rows: S01E01 wins via password; S01E02 carries a newer date that must NOT migrate onto S01E01.
        const v1Rows: Array<Record<string, unknown>> = splitSameTitle
          ? [
              { kind: "share", brand, title: "剧集 S01E01", url, password: "ABCD", upstream: "tg.a" },
              { kind: "share", brand, title: "剧集 S01E02", url, postedAt: "2026-12-16", upstream: "tg.b" },
              { kind: "share", brand, title: "剧集 S01E01", url, ...(winnerDate ? { postedAt: winnerDate } : {}), upstream: "tg.c" },
            ]
          : [
              { kind: "share", brand, title: "剧集 S01E01", url, password: "ABCD", ...(winnerDate ? { postedAt: winnerDate } : {}), upstream: "tg.a" },
              { kind: "share", brand, title: "剧集 S01E02", url, postedAt: "2026-12-16", upstream: "tg.b" },
            ];
        const runV1 = (results: typeof v1Rows) => new ExternalConnectorProvider({
          baseUrl,
          connectorId: "coherent-v1",
          channels: [brand],
          fetchImpl: async () => Response.json({ status: "ok", results }),
        }).search({ keyword: "剧集" });
        const [vFwd, vRev] = await Promise.all([runV1(v1Rows), runV1([...v1Rows].reverse())]);
        expect(vFwd.id).toBe(vRev.id);
        expect(vFwd.candidates).toHaveLength(1);
        expect(vFwd.candidates[0]).toEqual(vRev.candidates[0]);
        expect(vFwd.candidates[0]?.title).toBe("剧集 S01E01");
        expect(vFwd.candidates[0]?.providerPayload.password).toBe("ABCD");
        expect(vFwd.candidates[0]?.providerPayload.postedAt).toBe(expectedDate);

        // PanSou rows with the same disagreement plus optional untitled dated row (must not contaminate conflicting titles).
        const psRows: Array<Record<string, unknown>> = splitSameTitle
          ? [
              { title: "剧集 S01E01", channel: "a", links: [{ type: brand, url, password: "ABCD" }] },
              { title: "剧集 S01E02", channel: "b", datetime: "2026-12-16", links: [{ type: brand, url }] },
              { title: "剧集 S01E01", channel: "c", ...(winnerDate ? { datetime: winnerDate } : {}), links: [{ type: brand, url }] },
            ]
          : [
              { title: "剧集 S01E01", channel: "a", ...(winnerDate ? { datetime: winnerDate } : {}), links: [{ type: brand, url, password: "ABCD" }] },
              { title: "剧集 S01E02", channel: "b", datetime: "2026-12-16", links: [{ type: brand, url }] },
            ];
        if (includeUntitledDated) {
          psRows.push({ channel: "d", datetime: "2026-12-17", links: [{ type: brand, url }] });
        }
        const runPs = (results: typeof psRows) => runSearch(new ExternalConnectorProvider({
          baseUrl,
          driver: "pansou",
          connectorId: "coherent-ps",
          channels: [brand],
          fetchImpl: async target => {
            if (new URL(String(target)).pathname.endsWith("/api/health")) {
              return Response.json({ ...healthyPanSou, auth_enabled: false });
            }
            return Response.json({ code: 0, data: { total: results.length, results } });
          },
        }), { keyword: "剧集" });
        const [pFwd, pRev] = await Promise.all([runPs(psRows), runPs([...psRows].reverse())]);
        expect(pFwd.id).toBe(pRev.id);
        expect(pFwd.candidates).toHaveLength(1);
        expect(pFwd.candidates[0]).toEqual(pRev.candidates[0]);
        expect(pFwd.candidates[0]?.title).toBe("剧集 S01E01");
        expect(pFwd.candidates[0]?.providerPayload.password).toBe("ABCD");
        expect(pFwd.candidates[0]?.providerPayload.postedAt).toBe(expectedDate);
      },
    ), {
      ...pbt,
      numRuns: 18,
      examples: [
        ["quark", "2026-12-15", false, false],
        ["quark", undefined, false, true],
        ["quark", "2026-12-15", true, true],
        ["115", "2026-02-30", false, false],
        ["123", "not-a-date", true, false],
      ],
    });

    // Invalid dates must never be chosen by fallback comparison or published in payloads.
    for (const [a, b] of [
      ["not-a-date", "also-bad"],
      ["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z"],
      ["2026-02-30", "2026-06-01 (today)"],
      ["   ", "2026-99-99"],
    ] as const) {
      expect(mergePostedAt(a, b)).toBeUndefined();
      expect(mergePostedAt(b, a)).toBeUndefined();
    }
    const invalidOnly = await new ExternalConnectorProvider({
      baseUrl,
      connectorId: "invalid-date-v1",
      channels: ["quark"],
      fetchImpl: async () => Response.json({
        status: "ok",
        results: [
          { kind: "share", brand: "quark", title: "样片", url: "https://pan.quark.cn/s/Inv01", postedAt: "not-a-date" },
          { kind: "share", brand: "quark", title: "样片", url: "https://pan.quark.cn/s/Inv01", postedAt: "2026-02-30" },
        ],
      }),
    }).search({ keyword: "样片" });
    expect(invalidOnly.candidates).toHaveLength(1);
    expect(invalidOnly.candidates[0]?.providerPayload.postedAt).toBeUndefined();
  });
});

describe("3. probePanSou rejects explicit zero channels and zero plugins without equating unknown stats to zero", () => {
  it("fails probePanSou and marks search skipped/no_source whenever both channelCount and pluginCount are explicitly 0", async () => {
    const zeroChannelArb = fc.constantFrom(
      { channels_count: 0 },
      { channels: [] as string[] },
      { channels_count: 0, channels: [] as string[] },
    );
    const zeroPluginArb = fc.constantFrom(
      { plugins_enabled: false },
      { plugins_enabled: false, plugin_count: 5 },
      { plugins_enabled: true, plugin_count: 0 },
      { plugins_enabled: true, plugins: [] as string[] },
      { plugin_count: 0 },
    );

    await fc.assert(fc.asyncProperty(
      zeroChannelArb,
      zeroPluginArb,
      fc.boolean(),
      async (chPart, plPart, authEnabled) => {
        const health = { status: "ok", auth_enabled: authEnabled, ...chPart, ...plPart };
        const fetchImpl: typeof fetch = async (url) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/api/health")) return Response.json(health);
          if (path.endsWith("/api/auth/verify")) return Response.json({ valid: true });
          if (path.endsWith("/api/search")) return Response.json({ code: 0, data: { total: 0, results: [] } });
          throw new Error(`unexpected: ${path}`);
        };
        const opts = { fetchImpl, ...(authEnabled ? { bearerToken: "fixture-only-access" } : {}) };
        const probe = await probePanSou(baseUrl, opts);
        expect(probe.ok).toBe(false);
        if (!probe.ok) {
          expect(probe.reason).toBe("invalid_manifest");
        }
        if (authEnabled) {
          const unauth = await probePanSou(baseUrl, { fetchImpl });
          expect(unauth).toMatchObject({ ok: false, reason: "auth_failed" });
        }
        const search = await runSearch(new ExternalConnectorProvider({
          baseUrl,
          driver: "pansou",
          channels: ["quark"],
          ...opts,
        }), { keyword: "样片" });
        expect(search.searches?.[0]).toMatchObject({ status: "skipped", reason: "no_source", count: 0 });
      },
    ), pbt);
  });

  it("keeps probePanSou ok and distinguishes real empty searches when stats are unknown or at least one source exists", async () => {
    const usableHealthArb = fc.oneof(
      // Unknown plugin count with 0 channels
      fc.constant({ status: "ok", auth_enabled: false, channels_count: 0 }),
      fc.constant({ status: "ok", auth_enabled: false, channels_count: 0, plugins_enabled: true }),
      // Unknown channel count with 0/disabled plugins
      fc.constant({ status: "ok", auth_enabled: false, plugins_enabled: false }),
      fc.constant({ status: "ok", auth_enabled: false, plugins_enabled: true }),
      // Positive channel count with 0 plugins
      fc.integer({ min: 1, max: 20 }).map(c => ({ status: "ok", auth_enabled: false, channels_count: c, plugin_count: 0 })),
      // Positive plugin count with 0 channels
      fc.integer({ min: 1, max: 20 }).map(p => ({ status: "ok", auth_enabled: false, channels_count: 0, plugins_enabled: true, plugin_count: p })),
    );

    await fc.assert(fc.asyncProperty(usableHealthArb, async (health) => {
      const fetchImpl: typeof fetch = async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/api/health")) return Response.json(health);
        if (path.endsWith("/api/search")) return Response.json({ code: 0, data: { total: 0, results: [] } });
        throw new Error(`unexpected: ${path}`);
      };
      const probe = await probePanSou(baseUrl, { fetchImpl });
      expect(probe).toMatchObject({ ok: true, manifest: PANSOU_MANIFEST });

      const emptySearch = await runSearch(new ExternalConnectorProvider({
        baseUrl,
        driver: "pansou",
        channels: ["quark"],
        fetchImpl,
      }), { keyword: "样片" });
      expect(emptySearch.searches?.[0]?.status).toBe("empty");
    }), pbt);
  });
});
