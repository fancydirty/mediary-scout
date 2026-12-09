import fc from "fast-check";
import { expect, it } from "vitest";
import {
  DISCOVERY_RANGE, MAX_UPSTREAM_SPAN, parseClientRange, parseUpstreamContentRange, resolveClientRange, upstreamSpans,
} from "../src/direct-play/index.js";
import vectors from "./fixtures/mobile-range-plan-vectors.json" with { type: "json" };

const fiveGiB = 5_368_709_120;
const maxOffset = Number.MAX_SAFE_INTEGER;

it("matches the native-consumable golden vectors", () => {
  expect(DISCOVERY_RANGE).toBe(vectors.discoveryRange);
  expect(MAX_UPSTREAM_SPAN).toBe(vectors.maxUpstreamSpan);
  for (const { name, header, totalBytes, parsed, resolved, spans } of vectors.ranges) {
    const range = parseClientRange(header);
    expect(range, name).toEqual(parsed);
    const response = resolveClientRange(range, totalBytes);
    expect(response, name).toEqual(resolved);
    expect(response.status === 416 ? [] : upstreamSpans(response.start, response.end), name).toEqual(spans);
  }
  for (const { header, parsed } of vectors.upstreamContentRanges) expect(parseUpstreamContentRange(header), String(header)).toEqual(parsed);
});

it("partitions full, open, closed and suffix requests into contiguous bounded closed spans", () => {
  // Keep full-file cases small enough to materialize; closed and suffix ranges
  // also exercise offsets near the largest safe integer without huge arrays.
  const size = fc.integer({ min: 1, max: fiveGiB });
  const length = fc.integer({ min: 1, max: 3 * 16_777_216 });
  const file = fc.oneof(
    size.map(total => ({ header: null, total, start: 0, end: total - 1 })),
    fc.tuple(size, length).map(([total, tail]) => {
      const start = Math.max(0, total - tail);
      return { header: `bytes=${start}-`, total, start, end: total - 1 };
    }),
    fc.tuple(fc.integer({ min: 1, max: maxOffset }), length).map(([total, suffix]) =>
      ({ header: `bytes=-${suffix}`, total, start: Math.max(0, total - suffix), end: total - 1 })),
    fc.tuple(fc.integer({ min: 0, max: maxOffset - 4 * 16_777_216 }), length, fc.integer({ min: 0, max: 1024 }))
      .map(([start, span, overrun]) => ({ header: `bytes=${start}-${start + span - 1 + overrun}`, total: start + span, start, end: start + span - 1 })),
  );
  fc.assert(fc.property(file, ({ header, total, start, end }) => {
    const expectedStatus = header === null ? 200 : 206;
    const range = resolveClientRange(parseClientRange(header), total);
    expect(range).toEqual({ status: expectedStatus, start, end, contentLength: end - start + 1,
      contentRange: header === null ? null : `bytes ${start}-${end}/${total}` });
    if (range.status === 416) throw new Error("Expected satisfiable range");
    const spans = upstreamSpans(range.start, range.end);
    let next = start;
    let bytes = 0;
    for (const span of spans) {
      expect(span.start).toBe(next);
      expect(span.end).toBeLessThanOrEqual(end);
      expect(span.header).toBe(`bytes=${span.start}-${span.end}`);
      expect(span.header).toMatch(/^bytes=\d+-\d+$/);
      expect(span.length).toBe(span.end - span.start + 1);
      expect(span.length).toBeGreaterThanOrEqual(1);
      expect(span.length).toBeLessThanOrEqual(16_777_216);
      next = span.end + 1;
      bytes += span.length;
    }
    expect(bytes).toBe(end - start + 1);
    expect(next).toBe(end + 1);
  }), { seed: 19762, numRuns: 200, examples: [[{
    header: "bytes=-16777217", total: fiveGiB, start: fiveGiB - 16_777_217, end: fiveGiB - 1,
  }]] });
});

it("allows tightening the span cap, but cannot raise it; keeps arithmetic exact at the maximum offset", () => {
  expect(upstreamSpans(maxOffset - 9, maxOffset, 4)).toEqual([
    { start: maxOffset - 9, end: maxOffset - 6, length: 4, header: `bytes=${maxOffset - 9}-${maxOffset - 6}` },
    { start: maxOffset - 5, end: maxOffset - 2, length: 4, header: `bytes=${maxOffset - 5}-${maxOffset - 2}` },
    { start: maxOffset - 1, end: maxOffset, length: 2, header: `bytes=${maxOffset - 1}-${maxOffset}` },
  ]);
  expect(upstreamSpans(maxOffset - 16_777_216, maxOffset, maxOffset).map(span => span.length)).toEqual([16_777_216, 1]);
  for (const cap of [0, -1, 0.5, Infinity, NaN, maxOffset + 1]) expect(() => upstreamSpans(0, 127, cap)).toThrow(RangeError);
  for (const size of [-1, 0.5, Infinity, NaN, maxOffset + 1]) expect(() => resolveClientRange({ kind: "none" }, size)).toThrow(RangeError);
  expect(() => upstreamSpans(-1, 10)).toThrow(RangeError);
  expect(() => upstreamSpans(0, maxOffset + 1)).toThrow(RangeError);
});

it("validates the cap even for empty input and rejects reversal or an oversized materialized plan", () => {
  expect(upstreamSpans(0, -1)).toEqual([]);
  expect(() => upstreamSpans(0, -1, 0)).toThrow(RangeError);
  for (const [start, end] of [[1, 0], [1, -1], [-1, -2], [Infinity, -1], [0, NaN]] as const) {
    expect(() => upstreamSpans(start, end)).toThrow(RangeError);
  }
  expect(upstreamSpans(0, 65_535, 1)).toHaveLength(65_536);
  // The old implementation can materialize this counterexample without OOM.
  expect(() => upstreamSpans(0, 65_536, 1)).toThrow(RangeError);
  expect(() => upstreamSpans(0, 65_536 * MAX_UPSTREAM_SPAN)).toThrow(RangeError);
});

it("fails closed on smuggled whitespace, malformed decimals and unsupported units", () => {
  expect(parseClientRange(undefined)).toEqual({ kind: "none" });
  expect(parseClientRange("bytes=0001-0002")).toEqual({ kind: "closed", start: 1, end: 2 });
  for (const header of ["", "bytes=-0", "bytes=-", "bytes=--1", "bytes=NaN-", "bytes=1e1-", "bytes=1-+2", "bytes=1-2.5", "items=0-1", "bytes=-9007199254740992"]) {
    expect(parseClientRange(header), header).toEqual({ kind: "invalid" });
  }
  fc.assert(fc.property(fc.constantFrom(" ", "\t", "\r", "\n", "\u00a0", "\u200b"), fc.integer({ min: 0, max: 11 }), (ws, index) => {
    const header = "bytes=10-20";
    expect(parseClientRange(header.slice(0, index) + ws + header.slice(index))).toEqual({ kind: "invalid" });
  }), { seed: 19762 });
});

it("parses only concrete satisfiable upstream ranges, including 64-bit offsets", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: maxOffset }), fc.nat(16_777_216), fc.nat(1024), (total, span, shrink) => {
    const end = Math.max(0, total - 1 - shrink);
    const start = Math.max(0, end - span);
    expect(parseUpstreamContentRange(`bytes ${start}-${end}/${total}`)).toEqual({ start, end, total });
    expect(parseUpstreamContentRange(`bytes ${start}-${total}/${total}`)).toBeNull();
  }), { seed: 19762 });
});
