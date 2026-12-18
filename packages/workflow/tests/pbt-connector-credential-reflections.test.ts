import { createHash } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_SYNTHETIC_MAX_ID,
  CONNECTOR_SYNTHETIC_MIN_ID,
  ConnectorSubtitleProvider,
  ExternalConnectorProvider,
  JsonSourceDefinitionSchema,
  ProwlarrResourceProvider,
  signConnectorSubtitleTicket,
} from "../src/index.js";
import { createDiscoveryCredentialGuard } from "../src/discovery-credentials.js";

const baseUrl = "http://127.0.0.1:8427/disc";
const scope = { accountId: "acct-guard", connectorId: "sub-guard", configRev: 3 } as const;
const ticketSecret = "fixture-subtitle-hmac-key";
const fixedNow = 1_700_000_000_000;
const pbt = { seed: 0x20261217, numRuns: 20 };

const healthyPanSou = {
  status: "ok",
  auth_enabled: true,
  plugins_enabled: true,
  plugin_count: 2,
  channels_count: 1,
};

const jsonSourceDef = JsonSourceDefinitionSchema.parse({
  protocol: "mediary-source",
  schemaVersion: 1,
  id: "short_cred_json",
  version: "1.0.0",
  name: "本地索引",
  channels: ["quark"],
  auth: "bearer",
  request: { method: "POST", path: "/v1/search", fields: { keyword: "q" } },
  response: {
    results: "data.items",
    success: { path: "code", equals: 0 },
    total: "data.total",
    fields: { title: "title", url: "url", password: "pwd" },
  },
});

function syntheticIdForRef(ref: string): number {
  const hash = createHash("sha256")
    .update(JSON.stringify([scope.accountId, scope.connectorId, ref]))
    .digest();
  return CONNECTOR_SYNTHETIC_MIN_ID + (hash.readUInt32BE(0) % (CONNECTOR_SYNTHETIC_MAX_ID - CONNECTOR_SYNTHETIC_MIN_ID + 1));
}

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
      return `${secret.slice(0, 2)}\u200b${secret.slice(2)}`;
    default:
      return secret;
  }
}

const longBearerArb = fc.stringMatching(/^[A-Za-z0-9_-]{8,24}$/);
const shortMixedSecretArb = fc.oneof(
  fc.constant("A2a1"),
  fc.tuple(
    fc.stringMatching(/^[A-Z]$/),
    fc.stringMatching(/^[0-9]$/),
    fc.stringMatching(/^[a-z]$/),
    fc.stringMatching(/^[0-9]$/),
  ).map(([a, b, c, d]) => `${a}${b}${c}${d}`).filter((value) => !/^s\de\d$/i.test(value)),
  fc.tuple(
    fc.stringMatching(/^[a-z]$/),
    fc.stringMatching(/^[0-9]$/),
    fc.constantFrom("_", "-", "!", "@"),
    fc.stringMatching(/^[a-zA-Z]$/),
  ).map(([a, b, c, d]) => `${a}${b}${c}${d}`),
);
const encodingModeArb = fc.constantFrom(
  "raw", "url", "double_url", "html", "unicode_escape", "base64", "base64url", "hex", "zerowidth",
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

async function runPanSouSearch(
  provider: ExternalConnectorProvider,
  input: Parameters<ExternalConnectorProvider["search"]>[0],
) {
  const pending = provider.search(input);
  await vi.advanceTimersByTimeAsync(20_000);
  return pending;
}

describe("1. ConnectorSubtitleProvider credential reflection isolation", () => {
  it("blocks bearer reflections across title, lang, releaseSite, and ref before signing, caching, or replay", async () => {
    await fc.assert(fc.asyncProperty(
      longBearerArb,
      encodingModeArb,
      fc.constantFrom("title", "lang", "releaseSite", "ref"),
      fc.boolean(),
      async (bearer, mode, field, includeClean) => {
        const encoded = field === "ref"
          ? (mode === "base64url" || mode === "hex" ? encodeVariant(bearer, mode) : bearer)
          : encodeVariant(bearer, mode);
        const taintedRef = field === "ref" ? encoded : "tainted_ref_01";
        const taintedRow = {
          ref: taintedRef,
          title: field === "title" ? `样片 ${encoded}` : "样片",
          lang: field === "lang" ? `zh-${encoded}` : "zh",
          releaseSite: field === "releaseSite" ? `Site ${encoded}` : "CleanSite",
        };
        const results = includeClean
          ? [taintedRow, { ref: "clean_ref_02", title: "干净样片", lang: "zh", releaseSite: "CleanSite" }]
          : [taintedRow];

        const observations: Array<{ stage: string; status: string; reason?: string; count: number }> = [];
        const fetchCalls: string[] = [];
        const fetchImpl: typeof fetch = async (url) => {
          const path = new URL(String(url)).pathname;
          fetchCalls.push(path);
          if (path.endsWith("/subtitles/search")) {
            return Response.json({ status: "ok", results });
          }
          if (path.endsWith("/subtitles/fetch")) {
            return Response.json({
              filename: "Clean.srt",
              text: "1\n00:00:01,000 --> 00:00:03,000\n干净字幕\n",
            });
          }
          throw new Error(`unexpected path: ${path}`);
        };

        const provider = new ConnectorSubtitleProvider({
          baseUrl,
          ...scope,
          ticketSecret,
          bearerToken: bearer,
          now: () => fixedNow,
          onObservation: (stage, obs) => {
            observations.push({ stage, status: obs.status, ...(obs.reason ? { reason: obs.reason } : {}), count: obs.count });
          },
          fetchImpl,
        });

        let incompleteCalls = 0;
        const candidates = await provider.search("样片", () => { incompleteCalls++; });

        // Zero leakage in candidates, decoded externalId ticket payloads, and observations
        const serializedCandidates = JSON.stringify(candidates);
        const serializedObs = JSON.stringify(observations);
        expect(serializedCandidates).not.toContain(bearer);
        expect(serializedCandidates).not.toContain(encoded);
        expect(serializedObs).not.toContain(bearer);
        expect(serializedObs).not.toContain(encoded);
        for (const c of candidates) {
          if (c.externalId) {
            const payloadText = Buffer.from(c.externalId.split(".")[0]!, "base64url").toString("utf8");
            expect(payloadText).not.toContain(bearer);
            expect(payloadText).not.toContain(encoded);
          }
        }

        expect(incompleteCalls).toBe(1);
        if (includeClean) {
          expect(candidates).toHaveLength(1);
          expect(candidates[0]?.title).toBe("干净样片");
          expect(observations).toEqual([{ stage: "search", status: "partial", reason: "protocol", count: 1 }]);
        } else {
          expect(candidates).toEqual([]);
          expect(observations).toEqual([{ stage: "search", status: "failed", reason: "protocol", count: 0 }]);
        }

        // Tainted ref must never enter the in-memory refs map (detail must not call /subtitles/fetch)
        const taintedId = syntheticIdForRef(taintedRef);
        expect(await provider.detail(taintedId)).toEqual([]);
        expect(fetchCalls).toEqual(["/disc/subtitles/search"]);

        // Pre-signed ticket with tainted ref must be rejected from acceptsTicket & detailByCandidate replay
        const forgedRef = bearer;
        const forgedId = syntheticIdForRef(forgedRef);
        const forgedTicket = signConnectorSubtitleTicket({ ...scope, ref: forgedRef }, ticketSecret, fixedNow);
        expect(provider.acceptsTicket({ id: forgedId, externalId: forgedTicket })).toBe(false);
        expect(await provider.detailByCandidate({ id: forgedId, externalId: forgedTicket })).toEqual([]);
        expect(fetchCalls).toEqual(["/disc/subtitles/search"]);
      },
    ), pbt);
  });

  it("blocks bearer reflections in fetched subtitle filename and inlineText while keeping clean files", async () => {
    await fc.assert(fc.asyncProperty(
      longBearerArb,
      fc.constantFrom("raw", "url", "html", "unicode_escape", "base64", "base64url", "hex", "zerowidth"),
      fc.constantFrom("filename", "inlineText"),
      async (bearer, mode, target) => {
        const encoded = target === "filename"
          ? (mode === "base64url" || mode === "hex" || mode === "raw" ? encodeVariant(bearer, mode) : bearer)
          : encodeVariant(bearer, mode);
        const observations: Array<{ stage: string; status: string; reason?: string; count: number }> = [];
        const fetchImpl: typeof fetch = async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/subtitles/search")) {
            return Response.json({
              status: "ok",
              results: [
                { ref: "tainted_file", title: "坏字幕", lang: "zh" },
                { ref: "clean_file", title: "好字幕", lang: "zh" },
              ],
            });
          }
          const reqBody = JSON.parse(String(init?.body)) as { ref: string };
          if (reqBody.ref === "tainted_file") {
            return Response.json({
              filename: target === "filename" ? `sub_${encoded}.srt` : "demo.srt",
              text: target === "inlineText"
                ? `1\n00:00:00,000 --> 00:00:02,000\n对白 ${encoded}\n`
                : "1\n00:00:00,000 --> 00:00:02,000\n正常对白\n",
            });
          }
          return Response.json({
            filename: "clean.srt",
            text: "1\n00:00:00,000 --> 00:00:02,000\n干净对白\n",
          });
        };

        const provider = new ConnectorSubtitleProvider({
          baseUrl,
          ...scope,
          ticketSecret,
          bearerToken: bearer,
          now: () => fixedNow,
          onObservation: (stage, obs) => {
            observations.push({ stage, status: obs.status, ...(obs.reason ? { reason: obs.reason } : {}), count: obs.count });
          },
          fetchImpl,
        });

        const hits = await provider.search("样片");
        expect(hits).toHaveLength(2);

        const taintedFiles = await provider.detail(hits[0]!.id);
        expect(taintedFiles).toEqual([]);
        expect(JSON.stringify(observations)).not.toContain(bearer);
        expect(JSON.stringify(observations)).not.toContain(encoded);

        const cleanFiles = await provider.detail(hits[1]!.id);
        expect(cleanFiles).toEqual([{
          filename: "clean.srt",
          url: "",
          inlineText: "1\n00:00:00,000 --> 00:00:02,000\n干净对白\n",
        }]);
        expect(observations).toEqual([
          { stage: "search", status: "found", count: 2 },
          { stage: "fetch", status: "failed", reason: "protocol", count: 0 },
          { stage: "fetch", status: "found", count: 1 },
        ]);
      },
    ), pbt);
  });

  it("handles large (~2 MB) subtitles with escape/unicode noise in bounded time while still catching mid-file reflections", async () => {
    const bearer = "large-sub-bearer-9911";
    const noisyLine = "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8\\pos(640,50)}100% 字幕 &amp; 对白 \\N 下一行\n";
    const half = noisyLine.repeat(10_000); // ~1.0 MB per half
    const header = "[Script Info]\nTitle: BigSub\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n";
    const cleanLargeAss = `${header}${half}${half}`;
    const taintedLargeAss = `${header}${half}Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,leaked=${bearer}\n${half}`;

    const observations: Array<[string, string, string | undefined]> = [];
    let currentText = cleanLargeAss;
    const provider = new ConnectorSubtitleProvider({
      baseUrl,
      ...scope,
      ticketSecret,
      bearerToken: bearer,
      now: () => fixedNow,
      onObservation: (stage, obs) => { observations.push([stage, obs.status, obs.reason]); },
      fetchImpl: async (url) => {
        if (new URL(String(url)).pathname.endsWith("/subtitles/search")) {
          return Response.json({ status: "ok", results: [{ ref: "big_ass", title: "大字幕", lang: "zh" }] });
        }
        return Response.json({ filename: "Big.ass", text: currentText });
      },
    });

    const [hit] = await provider.search("大字幕");
    expect(hit).toBeDefined();

    const t0 = performance.now();
    const cleanResult = await provider.detail(hit!.id);
    const cleanMs = performance.now() - t0;
    expect(cleanResult).toHaveLength(1);
    expect(cleanMs).toBeLessThan(1_000);

    currentText = taintedLargeAss;
    const t1 = performance.now();
    const taintedResult = await provider.detail(hit!.id);
    const taintedMs = performance.now() - t1;
    expect(taintedResult).toEqual([]);
    expect(taintedMs).toBeLessThan(1_000);

    expect(observations).toEqual([
      ["search", "found", undefined],
      ["fetch", "found", undefined],
      ["fetch", "failed", "protocol"],
    ]);
  });

  it("catches encoded, entity, zero-width, and boundary-straddling reflections past 64 KiB while enforcing the 4 MiB cap", async () => {
    const midFileModeArb = fc.constantFrom(
      "url", "double_url", "html", "unicode_escape", "zerowidth", "hex_mixed", "fullwidth",
    );
    const encodeLargeVariant = (secret: string, mode: string): string => {
      if (mode === "hex_mixed") {
        const hex = Buffer.from(secret, "utf8").toString("hex");
        return [...hex].map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch)).join("");
      }
      if (mode === "fullwidth") {
        return String.fromCharCode(secret.charCodeAt(0) + 0xfee0) + secret.slice(1);
      }
      return encodeVariant(secret, mode);
    };

    await fc.assert(fc.asyncProperty(
      longBearerArb,
      midFileModeArb,
      fc.constantFrom(65_530, 66_000, 131_066, 196_600),
      async (bearer, mode, offset) => {
        const encoded = encodeLargeVariant(bearer, mode);
        const header = "1\n00:00:01,000 --> 00:00:03,000\n";
        const padBefore = "z".repeat(Math.max(1, offset - header.length));
        const padAfter = "z".repeat(70_000);
        const body = `${header}${padBefore}\n${encoded}\n${padAfter}\n`;
        const observations: Array<[string, string, string | undefined]> = [];
        const provider = new ConnectorSubtitleProvider({
          baseUrl,
          ...scope,
          ticketSecret,
          bearerToken: bearer,
          now: () => fixedNow,
          onObservation: (stage, obs) => { observations.push([stage, obs.status, obs.reason]); },
          fetchImpl: async (url) => {
            if (new URL(String(url)).pathname.endsWith("/subtitles/search")) {
              return Response.json({ status: "ok", results: [{ ref: "mid_ref", title: "长字幕", lang: "zh" }] });
            }
            return Response.json({ filename: "mid.srt", text: body });
          },
        });

        const [hit] = await provider.search("长字幕");
        expect(hit).toBeDefined();
        expect(await provider.detail(hit!.id)).toEqual([]);
        expect(observations).toEqual([
          ["search", "found", undefined],
          ["fetch", "failed", "protocol"],
        ]);
      },
    ), {
      ...pbt,
      numRuns: 14,
      examples: [
        ["fixture-test-Ab12", "url", 66_000],
        ["fixture-test-Ab12", "html", 65_530],
        ["fixture-test-Ab12", "zerowidth", 131_066],
      ],
    });

    // Preserve the 4 MiB upper bound: exact 4 MiB clean content passes, > 4 MiB fails closed when active.
    const guard = createDiscoveryCredentialGuard({ bearerToken: "fixture-test-Ab12" });
    const fourMiB = 4 * 1024 * 1024;
    expect(guard.matchesValue("z".repeat(fourMiB))).toBe(false);
    expect(guard.matchesValue("z".repeat(fourMiB + 1))).toBe(true);
  });

  it("blocks post-sanitization control-char reflections and short-secret ref/filename/replay echoes", async () => {
    // Control-char collapse: "sec\nret-123" sanitizes to "sec ret-123"
    const spacedBearer = "sec ret-123";
    const spacedObs: string[] = [];
    const spacedProvider = new ConnectorSubtitleProvider({
      baseUrl,
      ...scope,
      ticketSecret,
      bearerToken: spacedBearer,
      now: () => fixedNow,
      onObservation: (stage, obs) => { spacedObs.push(`${stage}:${obs.status}:${obs.reason ?? ""}`); },
      fetchImpl: async () => Response.json({
        status: "ok",
        results: [
          { ref: "r_ctrl", title: "样片 sec\nret-123", lang: "zh" },
          { ref: "r_ok", title: "干净样片", lang: "zh" },
        ],
      }),
    });
    const spacedHits = await spacedProvider.search("样片");
    expect(spacedHits.map(h => h.title)).toEqual(["干净样片"]);
    expect(spacedObs).toEqual(["search:partial:protocol"]);

    // Short 4-char bearer reflected via ref, encoded title, and pre-signed ticket replay
    const shortBearer = "A2a1";
    const shortFetchPaths: string[] = [];
    const shortProvider = new ConnectorSubtitleProvider({
      baseUrl,
      ...scope,
      ticketSecret,
      bearerToken: shortBearer,
      now: () => fixedNow,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        shortFetchPaths.push(path);
        if (path.endsWith("/subtitles/search")) {
          return Response.json({
            status: "ok",
            results: [
              { ref: `sub_${shortBearer}`, title: "普通标题", lang: "zh" },
              { ref: "sub_enc", title: "样片 key=%412a1", lang: "zh" },
              { ref: "sub_zw", title: "样片 key=A2\u200ba1", lang: "zh" },
              { ref: "sub_clean", title: "干净字幕", lang: "zh" },
            ],
          });
        }
        return Response.json({ filename: `${shortBearer}.srt`, text: "1\n00:00:00,000 --> 00:00:01,000\n干净\n" });
      },
    });
    const shortHits = await shortProvider.search("样片");
    expect(shortHits.map(h => h.title)).toEqual(["干净字幕"]);
    for (const hit of shortHits) {
      const payload = Buffer.from(hit.externalId!.split(".")[0]!, "base64url").toString("utf8");
      expect(payload).not.toContain(shortBearer);
    }
    const forgedRef = `sub_${shortBearer}`;
    const forgedTicket = signConnectorSubtitleTicket({ ...scope, ref: forgedRef }, ticketSecret, fixedNow);
    const forgedId = syntheticIdForRef(forgedRef);
    expect(shortProvider.acceptsTicket({ id: forgedId, externalId: forgedTicket })).toBe(false);
    expect(await shortProvider.detailByCandidate({ id: forgedId, externalId: forgedTicket })).toEqual([]);
    expect(shortFetchPaths).toEqual(["/disc/subtitles/search"]);
    // Filename containing boundary-delimited short bearer is rejected on fetch
    expect(await shortProvider.detail(shortHits[0]!.id)).toEqual([]);
  });
});

describe("2. Short-secret boundary echo guard without common-title/structural false positives", () => {
  it("blocks boundary-delimited echoes of 4-char secrets across connectors, PanSou, JSON source, Prowlarr, and subtitles", async () => {
    const prefixArb = fc.constantFrom("样片 api key=", "样片 ", "样片:", "样片/", "样片(", "样片[", "样片_");
    await fc.assert(fc.asyncProperty(
      shortMixedSecretArb,
      prefixArb,
      fc.boolean(),
      async (secret, prefix, includeClean) => {
        const suffix = prefix.endsWith("(") ? ")" : prefix.endsWith("[") ? "]" : "";
        const taintedTitle = `${prefix}${secret}${suffix}`;
        const cleanTitle = `干净样片 x${secret}y`; // embedded inside alphanumeric word -> must NOT false-positive

        // 1. Generic v1 connector
        const cleanUrl = /^[A-Za-z0-9]+$/.test(secret)
          ? `https://pan.quark.cn/s/Clean${secret}01`
          : "https://pan.quark.cn/s/Clean01";
        const v1Rows = includeClean
          ? [
              { kind: "share", brand: "quark", title: taintedTitle, url: "https://pan.quark.cn/s/Taint01" },
              { kind: "share", brand: "quark", title: cleanTitle, url: cleanUrl },
            ]
          : [{ kind: "share", brand: "quark", title: taintedTitle, url: "https://pan.quark.cn/s/Taint01" }];
        const v1 = await new ExternalConnectorProvider({
          baseUrl,
          connectorId: "short-v1",
          bearerToken: secret,
          channels: ["quark"],
          fetchImpl: async () => Response.json({ status: "ok", results: v1Rows }),
        }).search({ keyword: "样片" });
        if (includeClean) {
          expect(v1.candidates.map(c => c.title)).toEqual([cleanTitle]);
          expect(v1.searches?.[0]?.status).toBe("partial");
        } else {
          expect(v1.candidates).toEqual([]);
          expect(v1.searches?.[0]?.status).toBe("failed");
        }

        // 2. PanSou short password
        const psRows = [
          { title: taintedTitle, channel: "c1", links: [{ type: "quark", url: "https://pan.quark.cn/s/TaintPs1" }] },
          ...(includeClean
            ? [{ title: cleanTitle, channel: "c2", links: [{ type: "quark", url: "https://pan.quark.cn/s/CleanPs1" }] }]
            : []),
        ];
        const ps = await runPanSouSearch(new ExternalConnectorProvider({
          baseUrl,
          driver: "pansou",
          connectorId: "short-ps",
          panSouAccount: { username: "usr", password: secret },
          channels: ["quark"],
          fetchImpl: async (url) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/api/health")) return Response.json(healthyPanSou);
            if (path.endsWith("/api/auth/login")) return Response.json({ username: "usr", token: "session.jwt.token", expires_at: 4_000_000_000 });
            return Response.json({ code: 0, data: { total: psRows.length, results: psRows } });
          },
        }), { keyword: "样片" });
        if (includeClean) {
          expect(ps.candidates.map(c => c.title)).toEqual([cleanTitle]);
          expect(ps.searches?.[0]?.status).toBe("partial");
        } else {
          expect(ps.candidates).toEqual([]);
          expect(ps.searches?.[0]?.status).toBe("failed");
        }

        // 3. JSON source
        const jsItems = [
          { title: taintedTitle, url: "https://pan.quark.cn/s/TaintJs1" },
          ...(includeClean ? [{ title: cleanTitle, url: "https://pan.quark.cn/s/CleanJs1" }] : []),
        ];
        const js = await new ExternalConnectorProvider({
          baseUrl,
          connectorId: "short-js",
          definition: jsonSourceDef,
          bearerToken: secret,
          channels: ["quark"],
          fetchImpl: async () => Response.json({ code: 0, data: { total: jsItems.length, items: jsItems } }),
        }).search({ keyword: "样片" });
        expect(js.candidates.map(c => c.title)).toEqual(includeClean ? [cleanTitle] : []);
        expect(js.searches?.[0]?.status).toBe(includeClean ? "partial" : "failed");

        // 4. Prowlarr
        const prRows = [
          { protocol: "torrent", infoHash: "1".repeat(40), title: taintedTitle, indexer: "Idx" },
          ...(includeClean ? [{ protocol: "torrent", infoHash: "2".repeat(40), title: cleanTitle, indexer: "Idx" }] : []),
        ];
        const pr = await new ProwlarrResourceProvider({
          baseURL: baseUrl,
          apiKey: secret,
          fetchJson: async url => url.endsWith("/indexerstatus") ? [] : prRows,
        }).search({ keyword: "样片" });
        expect(pr.candidates.map(c => c.title)).toEqual(includeClean ? [cleanTitle] : []);
        expect(pr.searches?.[0]?.status).toBe(includeClean ? "partial" : "failed");

        // 5. Subtitle provider
        const subObs: string[] = [];
        const subProvider = new ConnectorSubtitleProvider({
          baseUrl,
          ...scope,
          ticketSecret,
          bearerToken: secret,
          now: () => fixedNow,
          onObservation: (stage, obs) => { subObs.push(`${stage}:${obs.status}`); },
          fetchImpl: async (url) => {
            if (new URL(String(url)).pathname.endsWith("/subtitles/search")) {
              return Response.json({
                status: "ok",
                results: [
                  { ref: "bad_sub", title: taintedTitle, lang: "zh" },
                  ...(includeClean ? [{ ref: "ok_sub", title: cleanTitle, lang: "zh" }] : []),
                ],
              });
            }
            return Response.json({
              filename: "demo.srt",
              text: `1\n00:00:00,000 --> 00:00:01,000\n${taintedTitle}\n`,
            });
          },
        });
        const subHits = await subProvider.search("样片");
        expect(subHits.map(h => h.title)).toEqual(includeClean ? [cleanTitle] : []);
        if (includeClean) {
          expect(await subProvider.detail(subHits[0]!.id)).toEqual([]);
          expect(subObs).toEqual(["search:partial", "fetch:failed"]);
        } else {
          expect(subObs).toEqual(["search:failed"]);
        }
      },
    ), { ...pbt, numRuns: 10 });
  });

  it("never causes false positives on single-character secrets, short usernames, or common movie-title/structural tokens", () => {
    const safeSampleTitles = [
      "样片 2026 4K 1080p 720p x264 H265 HEVC HDR HDR10 IMAX DDP5.1 8bit 10bit S01E01 S1e2 EP01 Part 1",
      "测试 1080p 中文字幕 cool 484452 film WEB-DL BluRay Remux H.264 H.265 1080i 1440p",
      "Dark Star Wars Dune Film Demo Test 2024 2160p AVC1 AV01 VP09 AAC2.0",
      "Avatar (2024) [01] a clean movie http json html demo.srt Big.ass Movie.vtt",
      "1\n00:00:01,000 --> 00:00:03,000\nThis is a good film from 2026 with中文双语.\n",
    ];

    const nonBlockingSecretsArb = fc.constantFrom(
      // Single characters
      "a", "1", "x", "-", "/", ".",
      // Two-char common tokens
      "4K", "HD", "zh", "en", "01", "v1", "F1", "T2",
      // Three-char common media/structural tokens
      "HDR", "MP4", "MKV", "SRT", "ASS", "VTT", "S01", "E01", "A24", "115", "123", "The", "-->",
      // Four-char years, resolutions, single-case/TitleCase words, media tags, structures
      "2024", "2026", "1080", "2160", "720p", "x264", "x265", "H264", "H265", "HEVC", "IMAX",
      "DDP5", "AVC1", "AV01", "VP09", "8bit", "S01E", "S1e2", "EP01", "demo", "test", "film", "http",
      "json", "html", "this", "that", "with", "from", "Film", "Demo", "Part", "Dark", "Star",
      "Wars", "Dune", ".srt", ".ass", ".vtt", "00:0", "00,0", "[01]", "样片", "中文",
      // Five-to-six-char common media tags (resolution, codec, season-episode, release tags)
      "1080p", "2160p", "1080i", "1440p", "10bit", "HDR10", "H.264", "H.265",
      "S01E01", "WEB-DL", "BluRay", "Remux", "DDP5.1", "AAC2.0",
    );

    fc.assert(fc.property(nonBlockingSecretsArb, (token) => {
      const guard = createDiscoveryCredentialGuard({
        bearerToken: token,
        panSouAccount: { username: token.slice(0, 6), password: token },
      });
      for (const sample of safeSampleTitles) {
        expect(guard.matchesValue(sample)).toBe(false);
      }
      // Exact whole-field echo must still be blocked for bearer/password
      expect(guard.matchesValue(token)).toBe(true);
    }), { seed: pbt.seed, numRuns: 80 });
  });

  it("protects common media-tag secrets in whole-field and explicit credential assignments without breaking normal titles or long secrets", async () => {
    const commonTagSecretArb = fc.constantFrom(
      "1080p", "2160p", "720p", "10bit", "HDR", "HDR10", "S1e2", "S01E01", "WEB-DL", "BluRay",
    );
    const assignmentPrefixArb = fc.constantFrom(
      "api key=",
      "样片 api key=",
      "api_key: ",
      "X-Api-Key: ",
      "Bearer ",
      "Authorization: Bearer ",
      "token=",
      "password=",
      "secret: ",
      "key=",
      '{"api_key":"',
    );

    await fc.assert(fc.asyncProperty(
      commonTagSecretArb,
      assignmentPrefixArb,
      fc.constantFrom("raw", "url", "html", "zerowidth"),
      async (secret, prefix, mode) => {
        const guard = createDiscoveryCredentialGuard({ bearerToken: secret });
        const suffix = prefix.includes('{"') ? '"}' : "";
        const encoded = encodeVariant(secret, mode);

        // Ordinary media title containing the tag (and hex digits like 484452 for HDR) must pass
        const normalTitle = `测试 ${secret} 中文字幕 2026 cool 484452 film`;
        expect(guard.matchesValue(normalTitle)).toBe(false);

        // Whole-field echo (raw, padded, or encoded) and explicit credential assignment must be blocked
        expect(guard.matchesValue(secret)).toBe(true);
        expect(guard.matchesValue(`  ${secret}  `)).toBe(true);
        expect(guard.matchesValue(encoded)).toBe(true);
        expect(guard.matchesValue(`${prefix}${secret}${suffix}`)).toBe(true);
        expect(guard.matchesValue(`${prefix}${encoded}${suffix}`)).toBe(true);

        // End-to-end connector search keeps normal media titles while filtering explicit echoes
        const search = await new ExternalConnectorProvider({
          baseUrl,
          connectorId: "tag-cred",
          bearerToken: secret,
          channels: ["quark"],
          fetchImpl: async () => Response.json({
            status: "ok",
            results: [
              { kind: "share", brand: "quark", title: `${prefix}${secret}${suffix}`, url: "https://pan.quark.cn/s/TaintTag1" },
              { kind: "share", brand: "quark", title: secret, url: "https://pan.quark.cn/s/TaintTag2" },
              { kind: "share", brand: "quark", title: normalTitle, url: "https://pan.quark.cn/s/CleanTag1" },
            ],
          }),
        }).search({ keyword: "测试" });
        expect(search.candidates.map(c => c.title)).toEqual([normalTitle]);
        expect(search.searches?.[0]?.status).toBe("partial");
      },
    ), {
      ...pbt,
      numRuns: 16,
      examples: [
        ["1080p", "api key=", "raw"],
        ["2160p", "Authorization: Bearer ", "url"],
        ["S1e2", "样片 api key=", "zerowidth"],
        ["HDR", "token=", "html"],
      ],
    });

    // Long secrets containing common media tags must NOT be downgraded.
    fc.assert(fc.property(
      fc.stringMatching(/^[A-Za-z]{3,8}$/),
      fc.constantFrom("1080p", "2160p", "HDR", "S1e2"),
      fc.stringMatching(/^[A-Za-z0-9]{3,8}$/),
      encodingModeArb,
      (head, tag, tail, mode) => {
        const longSecret = `${head}-${tag}-${tail}`;
        const guard = createDiscoveryCredentialGuard({ bearerToken: longSecret });
        const encoded = encodeVariant(longSecret, mode);
        expect(guard.matchesValue(`样片 prefix_${encoded}_suffix`)).toBe(true);
      },
    ), { seed: pbt.seed, numRuns: 20 });
  });

  it("avoids false boundaries across 64 KiB window edges and encoded alnum neighbors while keeping real echoes blocked", () => {
    const windowLen = 64 * 1024;
    const step = windowLen - 4 * 1024; // 61_440 for short secrets
    const rightTailArb = fc.constantFrom(
      { tail: "B", blocked: false },
      { tail: "%42", blocked: false },
      { tail: "%2542", blocked: false },
      { tail: "&#x42;", blocked: false },
      { tail: "\\u0042", blocked: false },
      { tail: "\u200bB", blocked: false },
      { tail: " ", blocked: true },
      { tail: "%20", blocked: true },
      { tail: "%2520", blocked: true },
      { tail: "%20" + "z".repeat(8_000), blocked: true },
    );
    const leftLeadArb = fc.constantFrom(
      { lead: "x", blocked: false },
      { lead: "&#x42;", blocked: false },
      { lead: "\\u{42}", blocked: false },
      { lead: "B\u200b", blocked: false },
      { lead: " ", blocked: true },
      { lead: "%20", blocked: true },
    );

    // 1. Right-edge cuts (exact end of window 1, plus mid-escape cuts) & short encoded neighbors
    fc.assert(fc.property(
      shortMixedSecretArb,
      rightTailArb,
      fc.constantFrom(0, 1, 2),
      (secret, { tail, blocked }, shift) => {
        const guard = createDiscoveryCredentialGuard({ bearerToken: secret });
        expect(guard.matchesValue(` ${secret}${tail}`)).toBe(blocked);

        const prefix = "%20 ";
        const padLen = windowLen - prefix.length - secret.length - shift;
        const payload = `${"z".repeat(padLen)}${prefix}${secret}${tail}`;
        expect(guard.matchesValue(payload)).toBe(blocked);
      },
    ), {
      seed: pbt.seed,
      numRuns: 30,
      examples: [
        ["A2a1", { tail: "B", blocked: false }, 0],
        ["A2a1", { tail: "%42", blocked: false }, 0],
        ["A2a1", { tail: "%42", blocked: false }, 1],
        ["A2a1", { tail: " ", blocked: true }, 0],
        ["A2a1", { tail: "%20", blocked: true }, 0],
        ["A2a1", { tail: "%20" + "z".repeat(8_000), blocked: true }, 1],
      ],
    });

    // 2. Left-edge cuts at window 2 start (61_440), including mid-escape cuts
    fc.assert(fc.property(
      shortMixedSecretArb,
      leftLeadArb,
      fc.constantFrom(0, 1),
      (secret, { lead, blocked }, shift) => {
        const guard = createDiscoveryCredentialGuard({ bearerToken: secret });
        const padLen = step - lead.length + (lead.length > 1 ? shift : 0);
        const payload = `${"z".repeat(padLen)}${lead}${secret} %20${"z".repeat(8_000)}`;
        expect(guard.matchesValue(payload)).toBe(blocked);
      },
    ), {
      seed: pbt.seed,
      numRuns: 24,
      examples: [
        ["A2a1", { lead: "x", blocked: false }, 0],
        ["A2a1", { lead: "&#x42;", blocked: false }, 1],
        ["A2a1", { lead: "\\u{42}", blocked: false }, 1],
        ["A2a1", { lead: " ", blocked: true }, 0],
      ],
    });

    // 3. Cross-boundary encoded echo, straddling secret, and assignment-needle edge symmetry
    const a2Guard = createDiscoveryCredentialGuard({ bearerToken: "A2a1" });
    expect(a2Guard.matchesValue(`${"z".repeat(windowLen - 3)} A2a1`)).toBe(true);
    expect(a2Guard.matchesValue(`${"z".repeat(windowLen - 6)}%20 %412a1 ${"z".repeat(8_000)}`)).toBe(true);
    expect(a2Guard.matchesValue(`${"z".repeat(70_000)} key=A2a1 ${"z".repeat(5_000)}`)).toBe(true);

    const tagGuard = createDiscoveryCredentialGuard({ bearerToken: "1080p" });
    expect(tagGuard.matchesValue(`${"z".repeat(step - 1)}xapi_key=1080p %20${"z".repeat(8_000)}`)).toBe(false);
    expect(tagGuard.matchesValue(`${"z".repeat(step - 1)}xtoken=1080p %20${"z".repeat(8_000)}`)).toBe(false);
    expect(tagGuard.matchesValue(`${"z".repeat(windowLen - 17)}%20 api key=1080pB`)).toBe(false);
    expect(tagGuard.matchesValue(`${"z".repeat(windowLen - 17)}%20 api key=1080p%42`)).toBe(false);
    expect(tagGuard.matchesValue(`${"z".repeat(windowLen - 17)}%20 api key=1080p%20`)).toBe(true);
    expect(tagGuard.matchesValue(`${"z".repeat(step - 1)} api_key=1080p %20${"z".repeat(8_000)}`)).toBe(true);
  });
});
