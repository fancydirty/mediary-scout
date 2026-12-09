export const MAX_UPSTREAM_SPAN = 16 * 1024 * 1024;
const MAX_UPSTREAM_SPAN_COUNT = 65_536;
export const DISCOVERY_RANGE = "bytes=0-255";

export type ClientRange =
  | { kind: "none" }
  | { kind: "from"; start: number }
  | { kind: "closed"; start: number; end: number }
  | { kind: "suffix"; length: number }
  | { kind: "invalid" };
export type ResolvedClientRange =
  | { status: 200 | 206; start: number; end: number; contentLength: number; contentRange: string | null }
  | { status: 416; contentRange: string };
export interface UpstreamSpan { start: number; end: number; header: string; length: number }

const isByteIndex = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Parse exactly one byte-range-spec or suffix-range (RFC 9110 §14). */
export function parseClientRange(header: string | null | undefined): ClientRange {
  if (header === null || header === undefined) return { kind: "none" };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match) return { kind: "invalid" };
  const [, first, last] = match;
  if (!first) {
    const length = Number(last);
    return isByteIndex(length) && length > 0 ? { kind: "suffix", length } : { kind: "invalid" };
  }
  const start = Number(first);
  if (!isByteIndex(start)) return { kind: "invalid" };
  if (!last) return { kind: "from", start };
  const end = Number(last);
  return isByteIndex(end) && end >= start ? { kind: "closed", start, end } : { kind: "invalid" };
}

export function resolveClientRange(range: ClientRange, totalBytes: number): ResolvedClientRange {
  if (!isByteIndex(totalBytes)) throw new RangeError("Invalid representation size");
  const eof = totalBytes - 1;
  if (range.kind === "none") return { status: 200, start: 0, end: eof, contentLength: totalBytes, contentRange: null };
  const unsatisfiable = () => ({ status: 416 as const, contentRange: `bytes */${totalBytes}` });
  if (totalBytes === 0 || range.kind === "invalid") return unsatisfiable();
  let start: number;
  let end = eof;
  if (range.kind === "suffix") {
    if (!isByteIndex(range.length) || range.length === 0) return unsatisfiable();
    start = Math.max(0, totalBytes - range.length);
  } else {
    start = range.start;
    if (!isByteIndex(start) || start >= totalBytes) return unsatisfiable();
    if (range.kind === "closed") {
      if (!isByteIndex(range.end) || range.end < start) return unsatisfiable();
      end = Math.min(range.end, eof);
    }
  }
  return { status: 206, start, end, contentLength: end - start + 1, contentRange: `bytes ${start}-${end}/${totalBytes}` };
}

/** Plan closed upstream requests only. An override can tighten, never raise, the cap. */
export function upstreamSpans(start: number, end: number, maxSpan = MAX_UPSTREAM_SPAN): UpstreamSpan[] {
  if (!isByteIndex(maxSpan) || maxSpan === 0) throw new RangeError("Invalid upstream span size");
  if (start === 0 && end === -1) return [];
  if (!isByteIndex(start) || !isByteIndex(end) || end < start) throw new RangeError("Invalid upstream span bounds");
  const limit = Math.min(maxSpan, MAX_UPSTREAM_SPAN);
  if (end - start >= limit * MAX_UPSTREAM_SPAN_COUNT) throw new RangeError("Too many upstream spans");
  const spans: UpstreamSpan[] = [];
  for (let cursor = start;;) {
    // Bound the delta before adding so offsets stay safe even at MAX_SAFE_INTEGER.
    const last = cursor + Math.min(end - cursor, limit - 1);
    spans.push({ start: cursor, end: last, header: `bytes=${cursor}-${last}`, length: last - cursor + 1 });
    if (last === end) return spans;
    cursor = last + 1;
  }
}

/** Accept a concrete satisfiable 206 Content-Range, not unknown totals or 416 forms. */
export function parseUpstreamContentRange(header: string | null | undefined): { start: number; end: number; total: number } | null {
  if (header === null || header === undefined) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  return isByteIndex(start) && isByteIndex(end) && isByteIndex(total) && start <= end && end < total ? { start, end, total } : null;
}
