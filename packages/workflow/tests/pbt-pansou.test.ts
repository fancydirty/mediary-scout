import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExternalConnectorProvider, type ConnectorChannel } from "../src/index.js";

const baseUrl = "http://127.0.0.1:8320/index";
const health = { status: "ok", auth_enabled: false, plugins_enabled: true, plugin_count: 1, channels_count: 4 };
const examples = [
  ["quark", "https://pan.quark.cn/s/Test01"],
  ["uc", "https://drive.uc.cn/s/Test02"],
  ["115", "https://115.com/s/Test03"],
  ["guangya", "https://www.guangyapan.com/s/990000000000000000_Test04"],
  ["123", "https://www.123912.com/s/Test-05"],
  ["tianyi", "https://cloud.189.cn/t/Test06"],
  ["magnet", "magnet:?xt=urn:btih:" + "a".repeat(40)],
] as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

async function run(batches: unknown[], channels?: readonly ConnectorChannel[]) {
  let searches = 0;
  const provider = new ExternalConnectorProvider({
    driver: "pansou", baseUrl, ...(channels ? { channels } : {}),
    fetchImpl: async url => {
      if (url === baseUrl + "/api/health") return Response.json(health);
      return Response.json({ code: 0, data: batches[Math.min(searches++, batches.length - 1)] });
    },
  });
  const pending = provider.search({ keyword: "样片" });
  await vi.advanceTimersByTimeAsync(20_000);
  return pending;
}

it("accepts an honest omitted zero but never equates missing non-zero groups or malformed collections with zero", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(undefined, null, []), fc.constantFrom(undefined, null, {}),
    fc.integer({ min: 1, max: 1_000 }), async (results, merged_by_type, total) => {
      const data = { total: 0, results, merged_by_type };
      const empty = await run([data]);
      expect(empty.searches?.[0]?.status).toBe("empty");
      expect((await run([{ ...data, total }])).searches?.[0]?.status).toBe("failed");
      expect((await run([{ ...data, results: "not an array" }])).searches?.[0]?.status).toBe("failed");
    }), { numRuns: 12, examples: [[undefined, undefined, 1]] });
});

it("classifies actual links across all seven channels even when their upstream type or group label is wrong", async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray([...examples], { minLength: 1 }), fc.boolean(), async (subset, merged) => {
    const rows = examples.map(([, url]) => ({ url, type: "115", note: "单独标题" }));
    const batch = merged
      ? { total: 0, merged_by_type: { other: rows } }
      : { total: 1, results: [{ title: "样片", links: rows }] };
    const snapshot = await run([batch], subset.map(([channel]) => channel));
    expect(snapshot.searches).toMatchObject([{ status: "found", count: subset.length }]);
    expect(snapshot.candidates.map(hit => hit.type).sort()).toEqual(subset.map(([channel]) => channel).sort());
  }), { numRuns: 21, examples: [[examples.slice(), false], [examples.slice(), true]] });
});

it("keeps the union across equally-sized polls and retains a later access code on a duplicate share", async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 9999 }), { minLength: 2, maxLength: 2 }),
    async ([a, b]) => {
      const link = (id: number) => "https://pan.quark.cn/s/Film" + id;
      const group = (id: number, password = "") => ({ total: 1, results: [
        { channel: "alpha", title: "样片", links: [{ url: link(id), password }] },
      ] });
      const snapshot = await run([group(a!), group(b!), group(a!, "A123")]);
      expect(snapshot.candidates).toHaveLength(2);
      expect(snapshot.candidates.map(c => c.providerPayload)).toEqual(expect.arrayContaining([
        { url: link(a!), password: "A123" }, { url: link(b!) },
      ]));
    }), { numRuns: 12 });
});

it("keeps public page IDs and row identities stable across randomized map order and volatile internal credits", async () => {
  const rows = Array.from({ length: 32 }, (_, i) => ({ note: "片名 " + i, url: "https://pan.quark.cn/s/" + i,
    datetime: i < 10 ? "2025-01-01" : "2025-04-01", source: "plugin:first" }));
  const item = { note: "另一集", url: "https://drive.uc.cn/s/Synthetic" };
  const first = await run([{ total: 0, merged_by_type: { quark: rows, uc: [item] } }]);
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray(rows, { minLength: rows.length }), fc.boolean(), async (shuffled, addSource) => {
    const changed = shuffled.map(row => ({ ...row, source: "plugin:other" }));
    if (addSource) changed.push(rows[0]!);
    const next = await run([{ total: 0, merged_by_type: { uc: [item], quark: changed } }]);
    expect(next.id).toBe(first.id);
    expect(next.candidates.map(c => [c.id, c.providerPayload])).toEqual(first.candidates.map(c => [c.id, c.providerPayload]));
    expect(next.candidates.find(c => c.title === rows[0]!.note)?.origins).toHaveLength(addSource ? 2 : 1);
  }), { numRuns: 12, examples: [[rows.slice().reverse(), true]] });
  const changed = await run([{ total: 0, merged_by_type: { quark: rows, uc: [{ ...item, password: "updated" }] } }]);
  expect(changed.id).not.toBe(first.id);
});

it("never decodes a damaged message loosely or reuses any field before a clean compact response", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0x80, max: 0xff }), fc.boolean(), async (byte, breakCompact) => {
    const damaged = (value: unknown) => {
      const bytes = Buffer.from(JSON.stringify(value));
      const offset = bytes.indexOf("!");
      expect(offset).toBeGreaterThan(0);
      bytes[offset] = byte;
      return new Response(bytes);
    };
    const raw = { code: 0, data: { total: 1, results: [{
      channel: "other", title: "discard", content: "fragment!", links: [{ url: "https://115.com/s/DiscardMe" }],
    }] } };
    const compact = { code: 0, data: { total: 1, merged_by_type: { "115": [
      { url: "https://115.com/s/Clean", note: "verified!" },
    ] } } };
    const provider = new ExternalConnectorProvider({ driver: "pansou", baseUrl, channels: ["115"],
      fetchImpl: async (url, init) => {
        if (url === baseUrl + "/api/health") return Response.json(health);
        if (JSON.parse(String(init?.body)).res === "all") return damaged(raw);
        return breakCompact ? damaged(compact) : Response.json(compact);
      },
    });
    const pending = provider.search({ keyword: "样片" });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(result.candidates.map(c => c.title)).toEqual(breakCompact ? [] : ["verified!"]);
    expect(result.searches?.[0]?.status).toBe(breakCompact ? "failed" : "partial");
  }), { numRuns: 16, examples: [[0xe4, false], [0xff, true]] });
});

it("treats explicit null links like an empty array without masking missing fields, bad types or linkless totals", async () => {
  const meta = {
    message_id: "m1", unique_id: "tg-1", channel: "alpha", datetime: "2026-10-20T00:00:00Z", title: "通知", content: "无链",
  };
  const badGroups = [
    meta, { ...meta, links: "https://115.com/s/Test03" }, { ...meta, links: {} }, { ...meta, links: 1 },
    { ...meta, links: true }, { ...meta, links: [null] }, null, "raw", 123, [],
  ];
  await fc.assert(fc.asyncProperty(
    fc.shuffledSubarray([...examples], { minLength: 1, maxLength: 4 }),
    fc.integer({ min: 1, max: 3 }),
    fc.integer({ min: 0, max: 3 }),
    fc.constantFrom(...badGroups),
    async (picked, nullCount, insertAt, badGroup) => {
      const valid = picked.map(([, url], i) => ({ ...meta, message_id: "v" + i, title: "样片 " + i, links: [{ url }] }));
      const build = (links: null | []) => {
        const results: unknown[] = [...valid];
        results.splice(Math.min(insertAt, results.length), 0, ...Array.from({ length: nullCount }, (_, i) => ({
          ...meta, message_id: "n" + i, links,
        })));
        return { total: results.length, results };
      };
      const channels = picked.map(([channel]) => channel);
      const withNull = build(null);
      const fromNull = await run([withNull], channels);
      const fromEmpty = await run([build([])], channels);
      expect(fromNull.searches).toMatchObject([{ status: "found", count: picked.length }]);
      expect({ id: fromNull.id, searches: fromNull.searches, candidates: fromNull.candidates })
        .toEqual({ id: fromEmpty.id, searches: fromEmpty.searches, candidates: fromEmpty.candidates });
      expect((await run([{ ...withNull, total: withNull.total - 1 }], channels)).searches).toMatchObject([{ status: "partial", reason: "protocol" }]);
      expect((await run([{ ...withNull, total: withNull.total + 1 }], channels)).searches).toMatchObject([{ status: "partial", reason: "truncated" }]);
      const onlyNull = await run([{ total: nullCount, results: Array.from({ length: nullCount }, () => ({ ...meta, links: null })) }], channels);
      expect(onlyNull.searches?.[0]?.status).toBe("failed");
      expect(onlyNull.sourceHealth?.status).toBe("protocol_error");
      const mixedBad = await run([{ total: valid.length + 1, results: [...valid, badGroup] }], channels);
      expect(mixedBad.searches).toMatchObject([{ status: "partial", reason: "protocol", count: picked.length }]);
      expect((await run([{ total: 1, results: [badGroup] }], channels)).sourceHealth?.status).toBe("protocol_error");
    },
  ), { numRuns: 20, examples: [[examples.slice(2, 3), 1, 0, meta], [examples.slice(0, 2), 2, 1, null]] });
});
