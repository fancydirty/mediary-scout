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

const MAX_DECODE_LENGTH = 64 * 1024;
const LARGE_WINDOW_LENGTH = 32 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const NON_ASCII_RE = /[^\x00-\x7F]/;
const INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const COMMON_SHORT_TAG_RE =
  /^(?:\.[A-Za-z0-9]{3}|\d{3}[pi]|[xh]26[45]|8bit|s\d{2}e|s\de\d|ep\d{2}|(?:ddp|aac|dts)\d|avc1|av01|vp09)$/i;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", colon: ":",
  plus: "+", equals: "=", period: ".", hyphen: "-", dash: "-", lowbar: "_", nbsp: " ",
};

function normalizeForScan(input: string): string {
  return NON_ASCII_RE.test(input) ? input.normalize("NFKC").replace(INVISIBLE_RE, "") : input;
}

function decodeOnce(input: string): string {
  let out = input;
  if (out.includes("%")) {
    out = out.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      const bytes = new Uint8Array(run.length / 3);
      for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
      try { return utf8Decoder.decode(bytes); } catch {
        let fallback = "";
        for (const byte of bytes) fallback += String.fromCharCode(byte);
        return fallback;
      }
    });
  }
  if (out.includes("&")) {
    out = out.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,10}));/g, (full, dec, hex, named) => {
      const code = dec !== undefined ? Number.parseInt(dec, 10) : hex !== undefined ? Number.parseInt(hex, 16) : -1;
      if (code >= 0) return code <= 0x10ffff ? String.fromCodePoint(code) : full;
      return HTML_ENTITIES[String(named).toLowerCase()] ?? full;
    });
  }
  if (out.includes("\\")) {
    out = out.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\\"'/nrt]))/g, (full, uBrace, u4, x2, simple) => {
      if (uBrace !== undefined) {
        const code = Number.parseInt(uBrace, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : full;
      }
      if (u4 !== undefined || x2 !== undefined) return String.fromCharCode(Number.parseInt(u4 ?? x2, 16));
      return simple === "n" ? "\n" : simple === "r" ? "\r" : simple === "t" ? "\t" : (simple ?? full);
    });
  }
  return out;
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function hasBoundaryMatch(haystack: string, needle: string): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const after = at + needle.length;
    if ((at === 0 || !isAsciiAlphaNum(haystack.charCodeAt(at - 1))) &&
        (after === haystack.length || !isAsciiAlphaNum(haystack.charCodeAt(after)))) return true;
  }
  return false;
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
  return !/^[A-Z][a-z]{3}$/.test(value) && !COMMON_SHORT_TAG_RE.test(value);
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
  const hexNeedles = new Set<string>();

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

  const addSecret = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    for (const value of trimmed && trimmed !== raw ? [raw, trimmed] : [raw]) {
      if (!value) continue;
      if (value.length < 5) {
        exactSecrets.add(value);
        if (isDistinctShortSecret(value)) {
          boundaryNeedles.add(value);
          const norm = normalizeForScan(value);
          if (isDistinctShortSecret(norm)) boundaryNeedles.add(norm);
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
      addBase64Forms(`${spec.panSouAccount.username}:${pass}`);
    }
    // Keep short usernames (< 6 chars) from wiping out normal titles or tags.
    if (user.length >= 8) {
      addLongNeedle(user, 8, true);
    } else if (user.length >= 6) {
      boundaryNeedles.add(user);
      const norm = normalizeForScan(user);
      if (norm.length >= 6) boundaryNeedles.add(norm);
      addBase64Forms(user);
    }
  }

  const exactList = [...exactSecrets];
  const subList = [...substringNeedles];
  const boundaryList = [...boundaryNeedles];
  const hexList = [...hexNeedles];
  const hexUpperList = hexList.map((hex) => hex.toUpperCase());

  if (!exactList.length && !subList.length && !boundaryList.length && !hexList.length) return NOOP_GUARD;

  const hasSpaceNeedle = subList.some((n) => n.includes(" ")) || boundaryList.some((n) => n.includes(" "));

  const matchDirect = (view: string): boolean =>
    subList.some((n) => view.includes(n)) ||
    boundaryList.some((n) => hasBoundaryMatch(view, n)) ||
    hexList.some((h, i) => view.includes(h) || view.includes(hexUpperList[i]!));

  const matchNormalizedAndHex = (view: string): boolean => {
    const norm = normalizeForScan(view);
    if (norm !== view && matchDirect(norm)) return true;
    if (!hexList.length) return false;
    const lower = norm.toLowerCase();
    return hexList.some((h) => lower.includes(h));
  };

  const matchView = (view: string): boolean => matchDirect(view) || matchNormalizedAndHex(view);

  const matchesValue = (value: unknown): boolean => {
    if (typeof value !== "string" || value.length === 0) return false;
    if (exactList.length) {
      const trimmed = value.length <= MAX_DECODE_LENGTH ? value.trim() : undefined;
      if (exactList.some((exact) => value === exact || trimmed === exact)) return true;
    }
    if (matchDirect(value)) return true;

    const segments = value.length <= MAX_DECODE_LENGTH
      ? [value]
      : [value.slice(0, LARGE_WINDOW_LENGTH), value.slice(-LARGE_WINDOW_LENGTH)];

    for (const segment of segments) {
      if (matchNormalizedAndHex(segment)) return true;
      const d1 = decodeOnce(segment);
      if (d1 !== segment) {
        if (matchView(d1)) return true;
        const d2 = decodeOnce(d1);
        if (d2 !== d1 && matchView(d2)) return true;
      }
      if (hasSpaceNeedle && segment.includes("+")) {
        const spaced = segment.replace(/\+/g, " ");
        if (matchView(spaced)) return true;
        const dSpaced = decodeOnce(spaced);
        if (dSpaced !== spaced && matchView(dSpaced)) return true;
      }
    }
    return false;
  };

  const matchesUrl = (url: unknown): boolean => typeof url === "string" && url.length > 0 && matchesValue(untrustedUrlPart(url));
  const matchesUpstream = (upstream: unknown): boolean =>
    typeof upstream === "string" && upstream.length > 0 && matchesValue(upstream.replace(/^(?:tg|plugin)[.:]/, ""));
  const matchesAny = (values: readonly unknown[]): boolean => values.some(matchesValue);

  return { active: true, matchesValue, matchesUrl, matchesUpstream, matchesAny };
}
