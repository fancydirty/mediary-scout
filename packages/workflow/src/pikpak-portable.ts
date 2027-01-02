import { base64UrlDecodeToUtf8 } from "./portable-bytes.js";
import { DriveFileNotFoundError, type DriveDownloadLink } from "./ports.js";
import { assertSafeExternalHttpUrl } from "./safe-url.js";

export const PIKPAK_API = "https://pikpak.ai/api/v1";

export function pikPakId(id: string): string {
  if (!id.trim() || id === "." || id === "..") throw new Error("PIKPAK_INVALID_ID");
  return encodeURIComponent(id);
}

export function pikPakByteSize(raw: unknown): number | undefined {
  if (typeof raw !== "number" && !(typeof raw === "string" && /^\d+$/.test(raw))) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export const pikPakLinksPath = (fileId: string) => `/files/${pikPakId(fileId)}/links`;

export function pikPakClaims(accessToken: string): { sub?: unknown; exp?: unknown } {
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1] || !/^[\w-]+$/.test(parts[1])) return {};
  try { return JSON.parse(base64UrlDecodeToUtf8(parts[1])) ?? {}; } catch { return {}; }
}

/** Identity and expiry hints only. Binding also requires the authenticated
 * /user/profile response to agree with the subject. */
export function parsePikPakUid(accessToken: string): string | null {
  const { sub } = pikPakClaims(accessToken);
  return typeof sub === "string" && /^[\w.@+-]{1,180}$/.test(sub) ? sub : null;
}

/** Shared with the portable player. Never send the API bearer to the CDN or
 * substitute a transcoded rendition for the original file (including subs). */
export function pikPakDownloadLink(fileId: string, status: number, raw: unknown): DriveDownloadLink {
  const body = raw as { file_id?: unknown; name?: unknown; size?: unknown; error?: { code?: unknown };
    links?: Array<{ kind?: unknown; url?: unknown; expire?: unknown }> } | null;
  if (status === 404 && body?.error?.code === "not_found") throw new DriveFileNotFoundError("pikpak", fileId);
  if (status === 409) throw new Error("PIKPAK_LINK_UNAVAILABLE: 文件仍在下载或审核中，请稍后重试。");
  if (status !== 200 || !Array.isArray(body?.links) || (body.file_id !== undefined && body.file_id !== fileId)) {
    throw new Error("PIKPAK_LINK_INVALID");
  }
  for (const link of body.links) {
    if (link?.kind !== "content" || typeof link.url !== "string" || !link.url.startsWith("https://")) continue;
    const expiry = typeof link.expire === "string" ? Date.parse(link.expire) : NaN;
    const ttlMs = Number.isFinite(expiry) ? Math.min(expiry - Date.now() - 30_000, 5 * 60_000) : 60_000;
    if (ttlMs <= 0) continue;
    const fileSize = pikPakByteSize(body.size);
    return { url: assertSafeExternalHttpUrl(link.url, "PIKPAK_LINK"), headers: {}, supportsRedirect: true, ttlMs,
      ...(fileSize !== undefined && { fileSize }), ...(typeof body.name === "string" && { fileName: body.name }) };
  }
  throw new Error("PIKPAK_LINK_UNAVAILABLE: 暂无可用的原文件链接。");
}
