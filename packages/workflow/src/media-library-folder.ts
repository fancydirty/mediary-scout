import type { StorageExecutor } from "./ports.js";

const CLOUD_FOLDER_CHAR_MAP: Record<string, string> = {
  "/": "／",
  "\\": "＼",
  "*": "＊",
  "?": "？",
  ":": "：",
  "\"": "＂",
  "<": "＜",
  ">": "＞",
  "|": "｜",
};

/**
 * Replace cloud-drive / Windows illegal directory characters (`/ \ * ? : " < > |` and control chars)
 * with visually equivalent fullwidth glyphs so Quark/UC (`code=14012 bad file name`), 123, Tianyi,
 * and SMB mounts accept titles like `雷霆特攻队*`, `Re:从零`, or `Fate/stay night`.
 */
export function sanitizeCloudFolderTitle(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\*?:"><|]/g, (ch) => CLOUD_FOLDER_CHAR_MAP[ch] ?? " ")
    .trim();
  return cleaned || "未命名作品";
}

function folderYear(year: number | string | null | undefined): string {
  if (year === null || year === undefined || year === "" || year === 0 || year === "0") {
    return "—";
  }
  return String(year);
}

/** Canonical cloud folder name for a title root under Movies/TV/Anime. */
export function mediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): string {
  return `${sanitizeCloudFolderTitle(input.title)} (${folderYear(input.year)}) {tmdb-${input.tmdbId}}`;
}

/** The `{tmdb-N}` suffix of a new-style folder, or null for a legacy name. */
export function tmdbIdFromMediaLibraryFolderName(name: string): number | null {
  const match = /\{tmdb-(\d+)\}$/.exec(name.trim());
  if (!match?.[1]) return null;
  const tmdbId = Number(match[1]);
  return Number.isSafeInteger(tmdbId) ? tmdbId : null;
}

/** Pre-tmdb-suffix name. Kept so existing pan folders are reused, not duplicated. */
export function legacyMediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
}): string {
  return `${sanitizeCloudFolderTitle(input.title)} (${folderYear(input.year)})`;
}

/** A recovery may move or discard files. Unlike a read-only directory
 * lookup it must not infer ownership solely from a matching TMDB suffix. */
export function matchesMediaLibraryFolderName(
  folderName: string,
  input: { title: string; year: number | string | null | undefined; tmdbId: number },
): boolean {
  const trimmed = folderName.trim();
  const suffix = ` {tmdb-${input.tmdbId}}`;
  const name = trimmed.endsWith(suffix) ? trimmed.slice(0, -suffix.length) : trimmed;
  const year = folderYear(input.year);
  return (
    name === legacyMediaLibraryFolderName(input) ||
    name === `${input.title.trim()} (${year})`
  );
}

/**
 * Find-or-create the title root under a category parent.
 * Prefer the new `{tmdb-N}` name (or any existing folder carrying `{tmdb-N}`); if only the legacy
 * `Title (Year)` (sanitized or pre-sanitization) exists, reuse it without duplicating.
 */
export async function findExistingMediaLibraryDirectory(input: {
  executor: Pick<StorageExecutor, "listChildDirectories">;
  parentId: string;
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<string | null> {
  const preferred = mediaLibraryFolderName({
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  const legacy = legacyMediaLibraryFolderName({ title: input.title, year: input.year });
  const rawLegacy = `${input.title.trim()} (${folderYear(input.year)})`;

  const children = await input.executor.listChildDirectories(input.parentId);
  const hitPreferred = children.find((child) => child.name === preferred);
  if (hitPreferred) return hitPreferred.id;
  const hitByTmdbId = children.find((child) => tmdbIdFromMediaLibraryFolderName(child.name) === input.tmdbId);
  if (hitByTmdbId) return hitByTmdbId.id;
  const hitLegacy = children.find((child) => child.name === legacy || child.name === rawLegacy);
  if (hitLegacy) return hitLegacy.id;
  return null;
}

export async function ensureMediaLibraryDirectory(input: {
  executor: Pick<StorageExecutor, "createDirectory" | "listChildDirectories">;
  parentId: string;
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<string> {
  const existing = await findExistingMediaLibraryDirectory(input);
  if (existing) return existing;
  const preferred = mediaLibraryFolderName({
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  return input.executor.createDirectory({ name: preferred, parentId: input.parentId }, { nameCheckedAbsent: true });
}
