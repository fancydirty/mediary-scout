export interface DiscoveryCredentialSpec {
  bearerToken?: string | undefined;
  apiKey?: string | undefined;
  sessionToken?: string | undefined;
  panSouAccount?: { username: string; password: string } | undefined;
}

export interface DiscoveryCredentialGuard {
  readonly active: boolean;
  matchesValue(value: unknown): boolean;
  matchesUrl(url: unknown): boolean;
  matchesUpstream(upstream: unknown): boolean;
  matchesAny(values: readonly unknown[]): boolean;
}

const MAX_SCAN_LENGTH = 4 * 1024 * 1024;
const SCAN_WINDOW_LENGTH = 64 * 1024;
const MIN_SCAN_OVERLAP = 4 * 1024;
const MAX_SCAN_OVERLAP = 16 * 1024;
const ASSIGNMENT_PREFIX_LOOKBACK = 48;
const EDGE_ESCAPE_MARGIN = 32;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const NON_ASCII_RE = /[^\x00-\x7F]/;
const COMBINING_MARK_RE = /[\u0300-\u036F]/;
const INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const COMMON_MEDIA_TAG_RE =
  /^(?:\.[a-z0-9]{2,4}|\d{3,4}[pi]|\d{1,2}bit|[xh]\.?26[45]|s\d{1,2}e\d{0,3}|ep\d{2,3}|(?:ddp?|aac|dts|ac)\d(?:\.\d)?|hdr\d{0,2}\+?|hevc|avc1|av01|vp09|web[-.]?dl|bluray|remux)$/i;
const CREDENTIAL_ASSIGNMENT_PREFIX_RE =
  /(?:^|[^A-Za-z0-9_])(?:(?:(?:x[-_])?api[-_+\s]?key|(?:(?:access|auth|bearer|session|refresh|api)[-_+\s]?)?token|authorization|password|passwd|pwd|(?:client[-_+\s]?)?secret|credential|auth[-_+\s]?key)["']?\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?|key["']?\s*=\s*|bearer\s+)["']?$/i;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", colon: ":",
  plus: "+", equals: "=", period: ".", hyphen: "-", dash: "-", lowbar: "_", nbsp: " ",
};

function normalizeForScan(input: string): string {
  return NON_ASCII_RE.test(input) ? input.normalize("NFKC").replace(INVISIBLE_RE, "") : input;
}

interface DecodeStep {
  text: string;
  changed: boolean;
  needsNormalize: boolean;
}

function decodeOnce(input: string): DecodeStep {
  let out = input;
  let changed = false;
  let introducedNonAscii = false;
  if (out.includes("%")) {
    out = out.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      const bytes = new Uint8Array(run.length / 3);
      for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
      let decoded: string;
      try {
        decoded = utf8Decoder.decode(bytes);
      } catch {
        decoded = "";
        for (const byte of bytes) decoded += String.fromCharCode(byte);
      }
      changed = true;
      if (!introducedNonAscii && NON_ASCII_RE.test(decoded)) introducedNonAscii = true;
      return decoded;
    });
  }
  if (out.includes("&")) {
    out = out.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,10}));/g, (full, dec, hex, named) => {
      const code = dec !== undefined ? Number.parseInt(dec, 10) : hex !== undefined ? Number.parseInt(hex, 16) : -1;
      if (code >= 0) {
        if (code > 0x10ffff) return full;
        changed = true;
        if (code > 0x7f) introducedNonAscii = true;
        return String.fromCodePoint(code);
      }
      const mapped = HTML_ENTITIES[String(named).toLowerCase()];
      if (mapped === undefined) return full;
      changed = true;
      return mapped;
    });
  }
  if (out.includes("\\")) {
    out = out.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\\"'/nrt]))/g, (full, uBrace, u4, x2, simple) => {
      if (uBrace !== undefined) {
        const code = Number.parseInt(uBrace, 16);
        if (code > 0x10ffff) return full;
        changed = true;
        if (code > 0x7f) introducedNonAscii = true;
        return String.fromCodePoint(code);
      }
      if (u4 !== undefined || x2 !== undefined) {
        const code = Number.parseInt(u4 ?? x2, 16);
        changed = true;
        if (code > 0x7f) introducedNonAscii = true;
        return String.fromCharCode(code);
      }
      changed = true;
      return simple === "n" ? "\n" : simple === "r" ? "\r" : simple === "t" ? "\t" : (simple ?? full);
    });
  }
  return {
    text: out,
    changed,
    needsNormalize: changed && (introducedNonAscii || COMBINING_MARK_RE.test(out)),
  };
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isUnresolvedByteOrSurrogate(code: number): boolean {
  return (code >= 0x80 && code <= 0xff) || (code >= 0xd800 && code <= 0xdfff);
}

function isLeftBoundary(haystack: string, at: number, hasLeftEdge: boolean): boolean {
  if (at === 0) return !hasLeftEdge;
  const code = haystack.charCodeAt(at - 1);
  if (isAsciiAlphaNum(code)) return false;
  if (
    hasLeftEdge &&
    at <= EDGE_ESCAPE_MARGIN &&
    (code === 59 || code === 125 || isUnresolvedByteOrSurrogate(code))
  ) {
    return false;
  }
  return true;
}

function isRightBoundary(haystack: string, after: number, hasRightEdge: boolean): boolean {
  if (after === haystack.length) return !hasRightEdge;
  const code = haystack.charCodeAt(after);
  if (isAsciiAlphaNum(code)) return false;
  if (
    hasRightEdge &&
    haystack.length - after <= EDGE_ESCAPE_MARGIN &&
    (code === 37 || code === 38 || code === 92 || isUnresolvedByteOrSurrogate(code))
  ) {
    return false;
  }
  return true;
}

function hasBoundaryMatch(
  haystack: string,
  needle: string,
  hasLeftEdge = false,
  hasRightEdge = false,
): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (isLeftBoundary(haystack, at, hasLeftEdge) && isRightBoundary(haystack, at + needle.length, hasRightEdge)) {
      return true;
    }
  }
  return false;
}

function isAssignmentDelimiter(code: number): boolean {
  return (
    code === 61 || code === 58 || code === 34 || code === 39 ||
    code === 32 || code === 9 || code === 10 || code === 13
  );
}

function hasCredentialAssignmentMatch(
  haystack: string,
  needle: string,
  hasLeftEdge = false,
  hasRightEdge = false,
): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (at === 0 || !isAssignmentDelimiter(haystack.charCodeAt(at - 1))) continue;
    if (!isRightBoundary(haystack, at + needle.length, hasRightEdge)) continue;
    const prefixStart = Math.max(0, at - ASSIGNMENT_PREFIX_LOOKBACK);
    const prefix = haystack.slice(prefixStart, at);
    const matched = CREDENTIAL_ASSIGNMENT_PREFIX_RE.exec(prefix);
    if (!matched) continue;
    const boundaryPos = prefixStart + matched.index + (isAsciiAlphaNum(prefix.charCodeAt(matched.index)) ? 0 : 1);
    if (isLeftBoundary(haystack, boundaryPos, hasLeftEdge)) return true;
  }
  return false;
}

function isCommonMediaTag(value: string): boolean {
  return value.length <= 7 && COMMON_MEDIA_TAG_RE.test(value);
}

/**
 * Allows boundary-delimited matching for short secrets (3-4 chars, e.g. "A2a1")
 * while refusing single chars, 2-char tags, single-class words/years, TitleCase
 * words, timestamps/brackets, and common media tags that appear in normal titles.
 */
function isDistinctShortSecret(value: string): boolean {
  if (value.length < 3 || value.length >= 5 || !/[A-Za-z0-9]/.test(value) || /^[\d:.,\-/()[\]\s]+$/.test(value)) {
    return false;
  }
  const classes =
    Number(/[a-z]/.test(value)) + Number(/[A-Z]/.test(value)) +
    Number(/[0-9]/.test(value)) + Number(/[^A-Za-z0-9]/.test(value));
  if (classes < (value.length === 3 ? 3 : 2)) return false;
  return !/^[A-Z][a-z]{3}$/.test(value) && !COMMON_MEDIA_TAG_RE.test(value);
}

function untrustedUrlPart(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === "magnet:" ? "" : parsed.pathname) + parsed.search + parsed.hash;
  } catch {
    return rawUrl;
  }
}

const NOOP_GUARD: DiscoveryCredentialGuard = {
  active: false,
  matchesValue: () => false,
  matchesUrl: () => false,
  matchesUpstream: () => false,
  matchesAny: () => false,
};

/**
 * Deterministic trust-boundary filter for configured discovery credentials.
 * Checks direct, boundary-delimited short-secret, and bounded encoded/escaped
 * reflections without false positives on short usernames, single characters,
 * or common title/structural tokens.
 */
export function createDiscoveryCredentialGuard(spec: DiscoveryCredentialSpec): DiscoveryCredentialGuard {
  const exactSecrets = new Set<string>();
  const substringNeedles = new Set<string>();
  const boundaryNeedles = new Set<string>();
  const assignmentNeedles = new Set<string>();
  const hexNeedles = new Set<string>();
  let maxSecretLen = 0;

  const addBase64Forms = (value: string) => {
    const buf = Buffer.from(value, "utf8");
    const b64 = buf.toString("base64");
    for (const form of [b64, b64.replace(/=+$/, ""), buf.toString("base64url")]) {
      if (form) substringNeedles.add(form);
    }
  };

  const addLongNeedle = (value: string, minNormLen: number, includeHex: boolean) => {
    substringNeedles.add(value);
    const norm = normalizeForScan(value);
    if (norm.length >= minNormLen) substringNeedles.add(norm);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) substringNeedles.add(encoded);
    addBase64Forms(value);
    if (includeHex) hexNeedles.add(Buffer.from(value, "utf8").toString("hex"));
  };

  const addAssignmentNeedle = (value: string, norm: string) => {
    if (value.trim().length >= 2) assignmentNeedles.add(value);
    if (norm.trim().length >= 2) assignmentNeedles.add(norm);
  };

  const addSecret = (raw: string | undefined) => {
    if (!raw) return;
    maxSecretLen = Math.max(maxSecretLen, raw.length);
    const trimmed = raw.trim();
    for (const value of trimmed && trimmed !== raw ? [raw, trimmed] : [raw]) {
      if (!value) continue;
      const norm = normalizeForScan(value);
      if (value.length < 5 || isCommonMediaTag(value) || isCommonMediaTag(norm)) {
        exactSecrets.add(value);
        if (norm) exactSecrets.add(norm);
        if (value.length < 5 && isDistinctShortSecret(value)) {
          boundaryNeedles.add(value);
          if (isDistinctShortSecret(norm)) boundaryNeedles.add(norm);
        } else {
          addAssignmentNeedle(value, norm);
        }
        continue;
      }
      addLongNeedle(value, 5, value.length >= 6);
    }
  };

  addSecret(spec.bearerToken);
  addSecret(spec.apiKey);
  addSecret(spec.sessionToken);
  addSecret(spec.panSouAccount?.password);

  if (spec.panSouAccount) {
    const user = spec.panSouAccount.username.trim();
    const pass = spec.panSouAccount.password;
    if (user && pass && user.length + pass.length + 1 >= 6) {
      const pair = `${spec.panSouAccount.username}:${pass}`;
      maxSecretLen = Math.max(maxSecretLen, pair.length);
      addBase64Forms(pair);
    }
    // Keep short usernames (< 6 chars) or common media tags from wiping out normal titles.
    const normUser = normalizeForScan(user);
    if (user.length >= 8) {
      maxSecretLen = Math.max(maxSecretLen, user.length);
      addLongNeedle(user, 8, true);
    } else if (user.length >= 6 && !isCommonMediaTag(user) && !isCommonMediaTag(normUser)) {
      maxSecretLen = Math.max(maxSecretLen, user.length);
      boundaryNeedles.add(user);
      if (normUser.length >= 6) boundaryNeedles.add(normUser);
      addBase64Forms(user);
    }
  }

  const exactList = [...exactSecrets];
  const subList = [...substringNeedles];
  const boundaryList = [...boundaryNeedles];
  const assignmentList = [...assignmentNeedles];
  const hexList = [...hexNeedles];
  const hexUpperList = hexList.map((hex) => hex.toUpperCase());
  const hexCandidateRe = hexList.length
    ? new RegExp(`[0-9a-fA-F]{${Math.min(...hexList.map((hex) => hex.length))}}`)
    : undefined;

  if (!exactList.length && !subList.length && !boundaryList.length && !assignmentList.length && !hexList.length) {
    return NOOP_GUARD;
  }

  const hasSpaceNeedle =
    subList.some((n) => n.includes(" ")) ||
    boundaryList.some((n) => n.includes(" ")) ||
    assignmentList.some((n) => n.includes(" ")) ||
    exactList.some((n) => n.includes(" "));
  const scanOverlap = Math.min(
    MAX_SCAN_OVERLAP,
    Math.max(MIN_SCAN_OVERLAP, maxSecretLen * 12 + ASSIGNMENT_PREFIX_LOOKBACK),
  );
  const scanStep = SCAN_WINDOW_LENGTH - scanOverlap;

  const isRawVolatile = (needle: string): boolean => normalizeForScan(needle) !== needle || decodeOnce(needle).changed;
  const rawBoundaryList = boundaryList.filter(isRawVolatile);
  const rawAssignmentList = assignmentList.filter(isRawVolatile);

  const matchExact = (view: string): boolean => {
    if (!exactList.length) return false;
    const trimmed = view.trim();
    return exactList.some((exact) => view === exact || trimmed === exact);
  };

  const matchSubstrings = (view: string): boolean =>
    subList.some((n) => view.includes(n)) ||
    hexList.some((h, i) => view.includes(h) || view.includes(hexUpperList[i]!));

  const matchHexInsensitive = (view: string): boolean => {
    if (!hexCandidateRe || !hexCandidateRe.test(view)) return false;
    const lower = view.toLowerCase();
    return hexList.some((h) => lower.includes(h));
  };

  const matchStep = (
    view: string,
    isWholeValue: boolean,
    hasLeftEdge: boolean,
    hasRightEdge: boolean,
    checkAllBounded: boolean,
  ): boolean => {
    const boundaries = checkAllBounded ? boundaryList : rawBoundaryList;
    const assignments = checkAllBounded ? assignmentList : rawAssignmentList;
    return (
      (isWholeValue && matchExact(view)) ||
      matchSubstrings(view) ||
      matchHexInsensitive(view) ||
      boundaries.some((n) => hasBoundaryMatch(view, n, hasLeftEdge, hasRightEdge)) ||
      assignments.some((n) => hasCredentialAssignmentMatch(view, n, hasLeftEdge, hasRightEdge))
    );
  };

  const scanDecodedPipeline = (
    base: string,
    isWholeValue: boolean,
    hasLeftEdge: boolean,
    hasRightEdge: boolean,
  ): boolean => {
    let cur = base;
    for (let depth = 0; depth < 2; depth++) {
      const step = decodeOnce(cur);
      if (!step.changed) {
        return matchStep(cur, isWholeValue, hasLeftEdge, hasRightEdge, true);
      }
      if (matchStep(cur, isWholeValue, hasLeftEdge, hasRightEdge, false)) return true;
      const next = step.needsNormalize ? normalizeForScan(step.text) : step.text;
      if (next !== step.text && matchStep(step.text, isWholeValue, hasLeftEdge, hasRightEdge, false)) {
        return true;
      }
      cur = next;
    }
    return matchStep(cur, isWholeValue, hasLeftEdge, hasRightEdge, true);
  };

  const scanSegment = (
    segment: string,
    isWholeValue: boolean,
    hasLeftEdge: boolean,
    hasRightEdge: boolean,
  ): boolean => {
    const s0 = normalizeForScan(segment);
    if (s0 !== segment && matchStep(segment, isWholeValue, hasLeftEdge, hasRightEdge, false)) {
      return true;
    }
    if (scanDecodedPipeline(s0, isWholeValue, hasLeftEdge, hasRightEdge)) return true;
    if (hasSpaceNeedle && s0.includes("+")) {
      return scanDecodedPipeline(s0.replace(/\+/g, " "), isWholeValue, hasLeftEdge, hasRightEdge);
    }
    return false;
  };

  const matchesValue = (value: unknown): boolean => {
    if (typeof value !== "string" || value.length === 0) return false;
    if (value.length > MAX_SCAN_LENGTH) return true;
    if (matchExact(value) || matchSubstrings(value)) return true;

    if (value.length <= SCAN_WINDOW_LENGTH) {
      return scanSegment(value, true, false, false);
    }

    if (exactList.length) {
      const trimmed = value.trim();
      if (trimmed.length <= SCAN_WINDOW_LENGTH && trimmed.length < value.length) {
        return scanSegment(trimmed, true, false, false);
      }
    }

    for (let start = 0; start < value.length; start += scanStep) {
      const end = Math.min(value.length, start + SCAN_WINDOW_LENGTH);
      if (scanSegment(value.slice(start, end), false, start > 0, end < value.length)) return true;
      if (end === value.length) break;
    }
    return false;
  };

  const matchesUrl = (url: unknown): boolean => typeof url === "string" && url.length > 0 && matchesValue(untrustedUrlPart(url));
  const matchesUpstream = (upstream: unknown): boolean =>
    typeof upstream === "string" && upstream.length > 0 && matchesValue(upstream.replace(/^(?:tg|plugin)[.:]/, ""));
  const matchesAny = (values: readonly unknown[]): boolean => values.some(matchesValue);

  return { active: true, matchesValue, matchesUrl, matchesUpstream, matchesAny };
}
