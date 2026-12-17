import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CONNECTOR_CHANNELS,
  ExternalConnectorProvider,
  type ConnectorChannel,
} from "../src/index.js";

const baseUrl = "http://127.0.0.1:8321/pansou";
const health = {
  status: "ok",
  auth_enabled: false,
  plugins_enabled: true,
  channels_count: 3,
  plugin_count: 4,
};

const rareLinks: Record<Exclude<ConnectorChannel, "quark">, string> = {
  "115": "https://115.com/s/LateChannel115",
  uc: "https://drive.uc.cn/s/LateChannelUc",
  guangya: "https://www.guangyapan.com/s/990000000000000000_LateGy",
  "123": "https://www.123912.com/s/Late-123",
  tianyi: "https://cloud.189.cn/t/LateTianyi",
  magnet: "magnet:?xt=urn:btih:" + "b".repeat(40),
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps polling within the 4-attempt budget when >500 items or total>rows arrive first, captures late rare channels fairly, and stays partial", async () => {
  const rareArb = fc.constantFrom<Exclude<ConnectorChannel, "quark">>(
    "115", "uc", "guangya", "123", "tianyi", "magnet",
  );
  await fc.assert(fc.asyncProperty(
    rareArb,
    fc.integer({ min: 2, max: 4 }),
    fc.constantFrom("overflow_501", "total_gt_rows"),
    fc.boolean(),
    async (rareChannel, arriveAtPoll, mode, workerRun) => {
      let polls = 0;
      const provider = new ExternalConnectorProvider({
        driver: "pansou",
        connectorId: "ps-late",
        baseUrl,
        channels: ["quark", rareChannel],
        fetchImpl: async url => {
          if (new URL(String(url)).pathname.endsWith("/api/health")) return Response.json(health);
          polls++;
          if (mode === "overflow_501") {
            const links = Array.from({ length: 501 }, (_, i) => ({
              url: "https://pan.quark.cn/s/Bulk" + i,
              type: "quark",
            }));
            if (polls >= arriveAtPoll) links.push({ url: rareLinks[rareChannel], type: rareChannel });
            return Response.json({ code: 0, data: { total: 1, results: [{ title: "样片", links }] } });
          }
          const results: unknown[] = [
            { title: "样片", links: [{ url: "https://pan.quark.cn/s/FirstOnly", type: "quark" }] },
          ];
          if (polls >= arriveAtPoll) {
            results.push({ title: "样片 稀有盘", links: [{ url: rareLinks[rareChannel], type: rareChannel }] });
          }
          return Response.json({ code: 0, data: { total: 10, results } });
        },
      });
      const pending = provider.search({
        keyword: "样片",
        ...(workerRun ? { workflowRunId: "run-late" } : {}),
      });
      await vi.advanceTimersByTimeAsync(20_000);
      const snapshot = await pending;
      expect(polls).toBeGreaterThanOrEqual(arriveAtPoll);
      expect(polls).toBeLessThanOrEqual(4);
      expect(snapshot.candidates.length).toBeLessThanOrEqual(500);
      expect(snapshot.candidates.some(c => c.type === rareChannel)).toBe(true);
      expect(snapshot.candidates.some(c => c.type === "quark")).toBe(true);
      expect(snapshot.searches?.[0]).toMatchObject({
        status: "partial",
        reason: "truncated",
      });
      expect(snapshot.searches?.[0]?.matched).toEqual(
        CONNECTOR_CHANNELS.filter(c => c === "quark" || c === rareChannel),
      );
    },
  ), { numRuns: 18, examples: [["115", 2, "overflow_501", false], ["115", 3, "total_gt_rows", true]] });
});

it("never downgrades PanSou auth or hard protocol errors and never masks format pollution behind truncated", async () => {
  for (const [reply, expectedReason] of [
    [{ code: 401, message: "denied" }, "auth"],
    [{ code: 403, message: "forbidden" }, "auth"],
    [{ code: 429, message: "slow down" }, "rate_limited"],
    [{ code: "bad" }, "protocol"],
  ] as const) {
    let polls = 0;
    const provider = new ExternalConnectorProvider({
      driver: "pansou",
      connectorId: "ps-err",
      baseUrl,
      channels: ["quark", "115"],
      fetchImpl: async url => {
        if (new URL(String(url)).pathname.endsWith("/api/health")) return Response.json(health);
        polls++;
        return Response.json(reply);
      },
    });
    const pending = provider.search({ keyword: "样片" });
    await vi.advanceTimersByTimeAsync(20_000);
    const snapshot = await pending;
    expect(polls).toBe(1);
    expect(snapshot.searches?.[0]).toMatchObject({ status: "failed", reason: expectedReason });
  }

  // Format pollution next to truncated pagination must report invalid_hits, never clean truncated.
  const polluted = await new ExternalConnectorProvider({
    baseUrl: "http://127.0.0.1:8321/v1",
    connectorId: "v1-polluted",
    channels: ["quark"],
    fetchImpl: async () => Response.json({
      status: "degraded",
      reason: "truncated",
      results: [null, { kind: "share", brand: "quark", title: "样片", url: "https://pan.quark.cn/s/Good1" }],
    }),
  }).search({ keyword: "样片" });
  expect(polluted.searches?.[0]).toMatchObject({
    status: "partial",
    reason: "invalid_hits",
    matched: ["quark"],
  });

  // Credential reflection next to truncated must report protocol, never truncated.
  const secret = "super-secret-token-99";
  const tainted = await new ExternalConnectorProvider({
    baseUrl: "http://127.0.0.1:8321/v1",
    connectorId: "v1-tainted",
    bearerToken: secret,
    channels: ["quark"],
    fetchImpl: async () => Response.json({
      status: "degraded",
      reason: "truncated",
      results: [
        { kind: "share", brand: "quark", title: "leak " + secret, url: "https://pan.quark.cn/s/Leak1" },
        { kind: "share", brand: "quark", title: "clean", url: "https://pan.quark.cn/s/Clean1" },
      ],
    }),
  }).search({ keyword: "样片" });
  expect(tainted.searches?.[0]).toMatchObject({
    status: "partial",
    reason: "protocol",
    matched: ["quark"],
  });
  expect(JSON.stringify(tainted)).not.toContain(secret);
});

it("produces identical snapshots regardless of titled/untitled duplicate order within a PanSou reply while still rejecting orphan untitled rows", async () => {
  const channelLinks: Record<ConnectorChannel, string> = {
    quark: "https://pan.quark.cn/s/SameLink",
    ...rareLinks,
  };
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<ConnectorChannel>(...CONNECTOR_CHANNELS),
    fc.constantFrom("results_pair", "cross_merged", "results_with_two_untitled"),
    fc.constantFrom("ABC9", "xY12"),
    fc.boolean(),
    async (channel, placement, password, workerRun) => {
      const url = channelLinks[channel];
      const pwdField = channel === "magnet" ? {} : { password };
      const runBatch = async (data: Record<string, unknown>) => {
        const provider = new ExternalConnectorProvider({
          driver: "pansou",
          connectorId: "ps-order",
          baseUrl,
          channels: [channel],
          fetchImpl: async target => {
            if (new URL(String(target)).pathname.endsWith("/api/health")) return Response.json(health);
            return Response.json({ code: 0, data });
          },
        });
        const pending = provider.search({
          keyword: "样片",
          ...(workerRun ? { workflowRunId: "run-order" } : {}),
        });
        await vi.advanceTimersByTimeAsync(20_000);
        return pending;
      };

      const good = { title: "样片", channel: "a", links: [{ type: channel, url }] };
      const noTitle = { channel: "b", links: [{ type: channel, url, ...pwdField }] };
      const noTitleDated = { channel: "c", datetime: "2026-10-15T12:00:00Z", links: [{ type: channel, url }] };

      let first: Record<string, unknown>;
      let second: Record<string, unknown>;
      let expectedCredits = 2;
      if (placement === "results_pair") {
        first = { total: 2, results: [good, noTitle] };
        second = { total: 2, results: [noTitle, good] };
      } else if (placement === "cross_merged") {
        first = {
          total: 1,
          results: [good],
          merged_by_type: { [channel]: [{ url, source: "tg:b", ...pwdField }] },
        };
        second = {
          total: 1,
          results: [noTitle],
          merged_by_type: { [channel]: [{ url, note: "样片", source: "tg:a" }] },
        };
      } else {
        expectedCredits = 3;
        first = { total: 3, results: [good, noTitle, noTitleDated] };
        second = { total: 3, results: [noTitle, noTitleDated, good] };
      }

      const [a, b] = await Promise.all([runBatch(first), runBatch(second)]);
      expect(a.id).toBe(b.id);
      expect(a.searches?.[0]).toMatchObject({ status: "found", count: 1 });
      expect(a.searches?.[0]?.reason).toBeUndefined();
      expect(b.searches?.[0]).toMatchObject({ status: "found", count: 1 });
      expect(b.searches?.[0]?.reason).toBeUndefined();
      expect(a.candidates).toHaveLength(1);
      expect(a.candidates[0]?.title).toBe("样片");
      expect(a.candidates[0]?.origins).toHaveLength(expectedCredits);
      if (channel !== "magnet") {
        expect(a.candidates[0]?.providerPayload["password"]).toBe(password);
        expect(b.candidates[0]?.providerPayload["password"]).toBe(password);
      }
      if (placement === "results_with_two_untitled") {
        expect(a.candidates[0]?.providerPayload["postedAt"]).toBe("2026-10-15T12:00:00Z");
      }
    },
  ), {
    numRuns: 18,
    examples: [
      ["quark", "results_pair", "ABC9", false],
      ["quark", "results_pair", "ABC9", true],
      ["quark", "cross_merged", "ABC9", false],
    ],
  });

  // Orphan untitled rows and malformed untitled duplicates must still report protocol faults.
  const query = async (results: unknown[]) => {
    const provider = new ExternalConnectorProvider({
      driver: "pansou",
      connectorId: "ps-orphan",
      baseUrl,
      channels: ["quark"],
      fetchImpl: async target => {
        if (new URL(String(target)).pathname.endsWith("/api/health")) return Response.json(health);
        return Response.json({ code: 0, data: { total: results.length, results } });
      },
    });
    const pending = provider.search({ keyword: "样片" });
    await vi.advanceTimersByTimeAsync(20_000);
    return pending;
  };
  const orphan = await query([{ channel: "b", links: [{ type: "quark", url: "https://pan.quark.cn/s/OrphanOnly" }] }]);
  expect(orphan.searches?.[0]).toMatchObject({ status: "failed", reason: "protocol", count: 0 });
  const badPwd = await query([
    { channel: "b", links: [{ type: "quark", url: "https://pan.quark.cn/s/SameLink", password: 1234 }] },
    { title: "样片", channel: "a", links: [{ type: "quark", url: "https://pan.quark.cn/s/SameLink" }] },
  ]);
  expect(badPwd.searches?.[0]).toMatchObject({ status: "partial", reason: "protocol", count: 1 });
  expect(badPwd.candidates[0]?.providerPayload["password"]).toBeUndefined();
});

it("never masks PanSou protocol or auth faults behind truncated across credit trimming, byte caps, or later polls", async () => {
  const modeArb = fc.constantFrom(
    "credit_overflow_501",
    "byte_cap_with_protocol",
    "compact_fallback_after_protocol",
    "late_body_too_large_after_protocol",
    "late_auth_with_501_credits",
    "late_transient_after_protocol",
  );
  await fc.assert(fc.asyncProperty(
    modeArb,
    fc.integer({ min: 501, max: 505 }),
    fc.boolean(),
    async (mode, bulkCount, workerRun) => {
      let searchCalls = 0;
      const bulkLinks = Array.from({ length: bulkCount }, (_, i) => ({
        type: "quark",
        url: "https://pan.quark.cn/s/BulkMask" + i,
      }));
      const malformed = { title: "样片", channel: "x", links: [{ type: "quark", url: "https://invalid.test/example" }] };
      const good = { title: "样片", channel: "a", links: [{ type: "quark", url: "https://pan.quark.cn/s/CleanKeep" }] };
      const tooLarge = () => new Response(null, { headers: { "content-length": String(2 * 1024 * 1024 + 1) } });

      const provider = new ExternalConnectorProvider({
        driver: "pansou",
        connectorId: "ps-mask",
        baseUrl,
        channels: ["quark"],
        fetchImpl: async target => {
          if (new URL(String(target)).pathname.endsWith("/api/health")) return Response.json(health);
          searchCalls++;
          if (mode === "credit_overflow_501") {
            return Response.json({
              code: 0,
              data: {
                total: 3,
                results: [
                  { title: "样片", channel: "a", links: bulkLinks },
                  { title: "样片", channel: "b", links: [bulkLinks[0]!] },
                  malformed,
                ],
              },
            });
          }
          if (mode === "byte_cap_with_protocol") {
            const largeLinks = Array.from({ length: 300 }, (_, i) => ({
              type: "quark",
              url: "https://pan.quark.cn/s/HugeTitle" + i,
            }));
            return Response.json({
              code: 0,
              data: {
                total: 2,
                results: [
                  { title: "长标题".repeat(1100), channel: "a", links: largeLinks },
                  malformed,
                ],
              },
            });
          }
          if (mode === "compact_fallback_after_protocol") {
            if (searchCalls === 1) return Response.json({ code: 0, data: { total: 2, results: [good, malformed] } });
            if (searchCalls === 2) return tooLarge();
            return Response.json({
              code: 0,
              data: { total: 1, merged_by_type: { quark: [{ url: "https://pan.quark.cn/s/CleanKeep", note: "样片" }] } },
            });
          }
          if (mode === "late_body_too_large_after_protocol") {
            if (searchCalls === 1) return Response.json({ code: 0, data: { total: 2, results: [good, malformed] } });
            return tooLarge();
          }
          if (mode === "late_auth_with_501_credits") {
            if (searchCalls === 1) {
              return Response.json({
                code: 0,
                data: {
                  total: 2,
                  results: [
                    { title: "样片", channel: "a", links: bulkLinks },
                    { title: "样片", channel: "b", links: [bulkLinks[0]!] },
                  ],
                },
              });
            }
            return Response.json({ code: 403, message: "forbidden" });
          }
          // late_transient_after_protocol
          if (searchCalls === 1) return Response.json({ code: 0, data: { total: 2, results: [good, malformed] } });
          return Response.json({ code: 429, message: "slow down" });
        },
      });

      const pending = provider.search({
        keyword: "样片",
        ...(workerRun ? { workflowRunId: "run-mask" } : {}),
      });
      await vi.advanceTimersByTimeAsync(20_000);
      const snapshot = await pending;
      const expectedReason = mode === "late_auth_with_501_credits" ? "auth" : "protocol";
      expect(snapshot.searches?.[0]).toMatchObject({
        status: "partial",
        reason: expectedReason,
      });
      expect(snapshot.candidates.length).toBeGreaterThan(0);
      expect(snapshot.candidates.length).toBeLessThanOrEqual(500);
      if (mode === "credit_overflow_501" || mode === "late_auth_with_501_credits") {
        expect(snapshot.candidates).toHaveLength(500);
      }
      if (mode === "byte_cap_with_protocol") {
        expect(Buffer.byteLength(JSON.stringify(snapshot.candidates.map(c => c.title)))).toBeLessThan(2 * 1024 * 1024);
      }
      expect(searchCalls).toBeLessThanOrEqual(5);
    },
  ), {
    numRuns: 18,
    examples: [
      ["credit_overflow_501", 501, false],
      ["byte_cap_with_protocol", 501, false],
      ["compact_fallback_after_protocol", 501, false],
      ["late_body_too_large_after_protocol", 501, false],
      ["late_auth_with_501_credits", 501, false],
      ["late_transient_after_protocol", 501, false],
    ],
  });
});
