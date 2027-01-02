import type { ShareBrand } from "../connector-protocol.js";
import type { ResourceType } from "../domain.js";
import { parseGuangYaShareUrl } from "../guangya-client.js";
import { isPan123ShareHost, parsePan123ShareUrl } from "../pan123-storage-executor.js";
import { cloudFamilyFragmentPasscode, parseQuarkShareUrl, parseUcShareUrl } from "../quark-storage-executor.js";
import { parsePan115ShareUrl } from "../storage-115-executor.js";
import type { StorageProvider } from "../storage-brands.js";
import { parseTianyiShareUrl } from "../tianyi-storage-executor.js";
import { deadLinkKey } from "./dead-links.js";

/**
 * Derive a candidate's resource channel / drive brand from its share or magnet URL.
 * Uses the exact same URL parsers as the storage executors so classification and
 * transfer execution can never drift apart.
 */
export function brandOfUrl(url: string): Exclude<ResourceType, "manual"> | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^magnet:/i.test(trimmed)) return "magnet";
  if (parsePan115ShareUrl(trimmed) !== null) return "115";
  if (parseQuarkShareUrl(trimmed) !== null) return "quark";
  if (parseUcShareUrl(trimmed) !== null) return "uc";
  if (parsePan123ShareUrl(trimmed) !== null) return "123";
  if (parseTianyiShareUrl(trimmed) !== null) return "tianyi";
  if (parseGuangYaShareUrl(trimmed) !== null) return "guangya";
  if (isPikPakShareUrl(trimmed)) return "pikpak";
  return null;
}

/** A manually supplied HTTP(S) file can use PikPak cloud download. Never
 * reinterpret another brand's share or an arbitrary search result as a file. */
export function transferChannel(url: string, type?: ResourceType) {
  return brandOfUrl(url) ?? ((type === "manual" || type === "pikpak") && /^https?:\/\//i.test(url.trim()) ? "pikpak" : null);
}

/**
 * Map a candidate resource type ("115" | "quark" | "uc" | "123" | "tianyi" | "guangya" | "pikpak")
 * to its storage provider key, or null for protocol-level channels ("magnet" / "manual")
 * that can be served by multiple drive brands.
 */
export function storageProviderForResourceType(type: ResourceType | string | undefined): StorageProvider | null {
  switch (type) {
    case "115":
    case "pan115":
      return "pan115";
    case "quark":
      return "quark";
    case "uc":
      return "uc";
    case "123":
    case "pan123":
      return "pan123";
    case "tianyi":
      return "tianyi";
    case "guangya":
      return "guangya";
    case "pikpak":
      return "pikpak";
    default:
      return null;
  }
}

/** Short agent-facing Chinese label for a candidate's resource type or drive brand. */
export function candidateDriveLabel(type: ResourceType | string | undefined): string | undefined {
  switch (type) {
    case "115":
    case "pan115":
      return "115";
    case "quark":
      return "夸克";
    case "uc":
      return "UC";
    case "123":
    case "pan123":
      return "123";
    case "tianyi":
      return "天翼";
    case "guangya":
      return "光鸭";
    case "pikpak":
      return "PikPak";
    case "magnet":
      return "磁力";
    default:
      return undefined;
  }
}

/**
 * A resource's link identity for the user's rejections and the recorded episode sources:
 * every link a drive transfers by. deadLinkKey's (115 share, magnet, 光鸭 share) plus the
 * 夸克 / 123 / 天翼 share links — dead-link tracking leaves those out on purpose (its death
 * rules are 115 / magnet / 光鸭 ones), but a rejection must follow them, or on those drives
 * no rejected copy is ever refused by its link. The executors' own parsers, so a passcode or
 * fragment never makes the same share look like another.
 */
export function resourceLinkKey(url: string): string | null {
  if (/^magnet:/i.test(url.trim())) {
    const magnet = canonicalizeInfoHash(url);
    return magnet ? `magnet:${magnet.infoHash}` : deadLinkKey(url)?.key ?? null;
  }
  // A tracking parameter on a share must not be mistaken for its BTIH.
  const known = deadLinkKey(url.split(/[?#]/, 1)[0] ?? "");
  if (known) return known.key;
  const quark = parseQuarkShareUrl(url);
  if (quark) return `quark:${quark.pwdId}`;
  const uc = parseUcShareUrl(url);
  if (uc) return `uc:${uc.pwdId}`;
  const pan123 = parsePan123ShareUrl(url);
  if (pan123) return `pan123:${pan123.shareKey}`;
  const tianyi = parseTianyiShareUrl(url);
  if (tianyi) return `tianyi:${tianyi.shareCode}`;
  return null;
}

/** Recognize these to explain the unavailable share grant, never to
 * submit a share landing page as an HTTP file download. */
export function isPikPakShareUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return /^(?:https?):$/.test(url.protocol) && /(?:^|\.)(?:mypikpak\.com|pikpak\.ai|pikpak\.me)$/.test(url.hostname) &&
    /^\/(?:drive\/)?(?:s|share)(?:\/|$)/i.test(url.pathname);
}

const shareHosts: Record<Exclude<ShareBrand, "123">, RegExp> = {
  "115": /^(?:www\.)?(?:115\.com|115cdn\.com|anxia\.com)$/,
  quark: /^pan\.quark\.cn$/,
  uc: /^drive\.uc\.cn$/,
  guangya: /^(?:www\.)?guangyapan\.com$/,
  tianyi: /^cloud\.189\.cn$/,
};

/** For an unparseable link the host can rule out an unrelated channel.
 * A matching host alone never authorizes transfer or proves a valid hit. */
export function shareBrandOfHost(hostname: string): ShareBrand | undefined {
  if (isPan123ShareHost(hostname)) return "123";
  for (const key of Object.keys(shareHosts) as (keyof typeof shareHosts)[]) {
    if (shareHosts[key].test(hostname)) return key;
  }
  return undefined;
}

const passwordKeys: Record<ShareBrand, readonly string[]> = {
  "115": ["password"],
  quark: ["passcode", "pwd"],
  uc: ["passcode", "pwd"],
  guangya: ["pwd", "code", "password"],
  "123": ["pwd", "password"],
  tianyi: ["accessCode", "pwd"],
};

/** Only persist the share identity and separately validated access code. */
export function canonicalizeShareCandidateUrl(
  rawUrl: string,
  expectedBrand: ShareBrand,
  explicitPassword?: string,
): { url: string; password?: string } | null {
  const value = rawUrl.trim();
  const raw = /^https?:\/\/([^/?#]+)(\/[^?#]*)/i.exec(value);
  if (!raw || raw[1]!.includes("@") || /[\\\p{Cc}]/u.test(value)) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  const knownHost = expectedBrand === "123" ? isPan123ShareHost(parsed.hostname) : shareHosts[expectedBrand]?.test(parsed.hostname);
  if (!knownHost || parsed.port || raw[2] !== parsed.pathname) return null;

  let path: string;
  if (expectedBrand === "tianyi") {
    if (parsed.pathname === "/web/share") {
      const codes = parsed.searchParams.getAll("code");
      if (codes.length !== 1 || !/^[0-9A-Za-z]+$/.test(codes[0]!)) return null;
      path = `/t/${codes[0]}`;
    } else {
      if (!/^\/t\/[0-9A-Za-z]+\/?$/.test(parsed.pathname)) return null;
      path = parsed.pathname.replace(/\/$/, "");
    }
  } else {
    const allowsPunctuation = expectedBrand === "123" || expectedBrand === "guangya";
    const pattern = allowsPunctuation ? /^\/s\/[0-9A-Za-z_-]+\/?$/ : /^\/s\/[0-9A-Za-z]+\/?$/;
    if (!pattern.test(parsed.pathname)) return null;
    path = parsed.pathname.replace(/\/$/, "");
  }

  const keys = passwordKeys[expectedBrand];
  let fragmentPasswords: Array<string | undefined> = [];
  if (expectedBrand === "quark" || expectedBrand === "uc") {
    const fragment = parsed.hash.slice(1);
    const fragmentParams = new URLSearchParams(fragment);
    fragmentPasswords = keys.flatMap((key) => fragmentParams.getAll(key));
    if (fragmentPasswords.length === 0) fragmentPasswords = [cloudFamilyFragmentPasscode(fragment)];
  }
  const passwords = new Set([...keys.flatMap((key) => parsed.searchParams.getAll(key)), ...fragmentPasswords, explicitPassword]
    .map((password) => password?.trim()).filter((password): password is string => Boolean(password)));
  if (passwords.size > 1) return null;
  const password = passwords.values().next().value;
  if (password && /[\p{Cc}\p{Bidi_Control}]/u.test(password)) return null;
  const url = `https://${parsed.hostname}${path}`;
  if (brandOfUrl(url) !== expectedBrand || resourceLinkKey(url) === null) return null;
  return { url, ...(password ? { password } : {}) };
}

function decodeInfoHash(value: string): string | null {
  if (/^[0-9a-f]{40}$/i.test(value)) return value.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(value)) return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = Buffer.alloc(20);
  let bits = 0;
  let accumulator = 0;
  let offset = 0;
  for (const char of value.toUpperCase()) {
    accumulator = (accumulator << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = (accumulator >>> bits) & 0xff;
    }
  }
  return bytes.toString("hex");
}

/** Convert RFC4648 base32/hex hashes or magnet URIs into tracker-free magnets. */
export function canonicalizeInfoHash(rawHashOrMagnet: string): { infoHash: string; magnetUri: string } | null {
  const value = rawHashOrMagnet.trim();
  let infoHash: string | null = null;
  if (/^magnet:\?/i.test(value)) {
    const params = new URLSearchParams(value.slice("magnet:?".length).split("#", 1)[0]);
    for (const xt of params.getAll("xt")) {
      if (!/^urn:btih:/i.test(xt)) continue;
      const hash = decodeInfoHash(xt.slice("urn:btih:".length));
      if (!hash || (infoHash && hash !== infoHash)) return null;
      infoHash = hash;
    }
  } else {
    infoHash = decodeInfoHash(value);
  }
  return infoHash ? { infoHash, magnetUri: `magnet:?xt=urn:btih:${infoHash}` } : null;
}
