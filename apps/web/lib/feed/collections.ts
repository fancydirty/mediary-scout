import { randomBytes } from "node:crypto";
import type { MuseSpaceRecord, WorkflowRepository } from "@media-track/workflow";
import { z } from "zod";
import { isCinemaEntryPlayable, type CinemaPosterEntry } from "../cinema-library";
import type { CollectionItemV3, CollectionSpecV3 } from "../cue/shared";
import { feedTitleKey, indexBackdrops, readFeedEnrichment, tmdbArtworkPath } from "./artwork";

export type { CollectionItemV3, CollectionSpecV3 };

export const VALID_COLLECTION_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const RESERVED_SLUGS = new Set(["tonight", "schedule", "health"]);

export const CollectionItemV3Schema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  title: z.string().trim().min(1).max(160),
  year: z.number().int().nullable().optional(),
  posterPath: z.string().trim().max(320).nullable().optional(),
  backdropPath: z.string().trim().max(320).nullable().optional(),
  note: z.string().trim().max(240).optional(),
});

export const CollectionSpecV3Schema = z.object({
  version: z.literal(3),
  kind: z.literal("collection"),
  description: z.string().trim().max(300).default(""),
  items: z.array(CollectionItemV3Schema).min(1).max(24),
});

export interface StoredCollection {
  id: string;
  slug: string;
  title: string;
  description: string;
  items: CollectionItemV3[];
  pinned: boolean;
  updatedAt: string;
}

export type CollectionItemLiveStatus = "playable" | "acquiring" | "unowned";

export interface CollectionItemWithStatus extends CollectionItemV3 {
  liveStatus: CollectionItemLiveStatus;
}

export interface CollectionView {
  id: string;
  slug: string;
  title: string;
  description: string;
  items: CollectionItemWithStatus[];
  playableCount: number;
  acquiringCount: number;
  unownedCount: number;
  totalCount: number;
  pinned: boolean;
  updatedAt: string;
}

function normalizeCollectionItems(items: readonly CollectionItemV3[]): CollectionItemV3[] {
  const seen = new Set<string>();
  const out: CollectionItemV3[] = [];
  for (const raw of items) {
    const key = feedTitleKey(raw.mediaType, raw.tmdbId);
    if (seen.has(key)) continue;
    seen.add(key);
    const cleanYear =
      typeof raw.year === "number" && Number.isInteger(raw.year) && raw.year >= 1870 && raw.year <= 2100
        ? raw.year
        : null;
    const cleanPoster =
      typeof raw.posterPath === "string" && raw.posterPath.trim().startsWith("/")
        ? raw.posterPath.trim().slice(0, 300)
        : null;
    const cleanNote = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim().slice(0, 240) : undefined;
    out.push({
      tmdbId: raw.tmdbId,
      mediaType: raw.mediaType,
      title: raw.title.trim().slice(0, 160),
      year: cleanYear,
      posterPath: cleanPoster,
      ...(raw.backdropPath !== undefined ? { backdropPath: tmdbArtworkPath(raw.backdropPath) } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
    });
    if (out.length >= 24) break;
  }
  return out;
}

export function parseStoredCollectionRecord(record: MuseSpaceRecord): StoredCollection | null {
  if (record.kind !== "collection" || record.status !== "active") {
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(record.specJson);
  } catch {
    return null;
  }
  const parsed = CollectionSpecV3Schema.safeParse(rawJson);
  if (!parsed.success) {
    return null;
  }
  const normalizedItems = normalizeCollectionItems(parsed.data.items);
  if (normalizedItems.length === 0) {
    return null;
  }
  return {
    id: record.id,
    slug: record.slug,
    title: record.title,
    description: parsed.data.description,
    items: normalizedItems,
    pinned: record.pinned,
    updatedAt: record.updatedAt,
  };
}

export async function listCollections(
  repo: Pick<WorkflowRepository, "listMuseSpaces">,
  accountId: string,
): Promise<StoredCollection[]> {
  if (!accountId || accountId === "acct_unauthenticated" || !repo.listMuseSpaces) {
    return [];
  }
  const rows = await repo.listMuseSpaces(accountId);
  const collections: StoredCollection[] = [];
  for (const row of rows) {
    const parsed = parseStoredCollectionRecord(row);
    if (parsed) {
      collections.push(parsed);
    }
  }
  collections.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
  return collections;
}

function generateUniqueSlug(existingSlugs: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `col_${randomBytes(4).toString("hex")}`;
    if (!existingSlugs.has(candidate) && !RESERVED_SLUGS.has(candidate)) {
      return candidate;
    }
  }
  return `col_${Date.now().toString(36)}`;
}

export interface UpsertCollectionInput {
  slug?: string | undefined;
  title: string;
  description?: string | undefined;
  items: readonly CollectionItemV3[];
  pinned?: boolean | undefined;
}

export async function upsertCollection(
  repo: Pick<WorkflowRepository, "listMuseSpaces" | "upsertMuseSpace" | "listTrackedSeasonStates" | "listTmdbEnrichments">,
  accountId: string,
  input: UpsertCollectionInput,
  nowIso: string = new Date().toISOString(),
): Promise<StoredCollection> {
  if (!accountId || accountId === "acct_unauthenticated") {
    throw new Error("请先登录");
  }
  if (!repo.upsertMuseSpace || !repo.listMuseSpaces) {
    throw new Error("当前存储不支持活体片单");
  }

  const cleanTitle = input.title.trim().slice(0, 60);
  if (!cleanTitle) {
    throw new Error("片单标题不能为空");
  }
  const cleanDescription = (input.description ?? "").trim().slice(0, 300);
  const normalizedItems = normalizeCollectionItems(input.items);
  if (normalizedItems.length === 0) {
    throw new Error("片单至少需要包含 1 部影视作品");
  }

  const existingSpaces = await repo.listMuseSpaces(accountId);
  const existingSlugs = new Set(existingSpaces.map((s) => s.slug.toLowerCase()));

  let targetSlug: string;
  let existingRow: MuseSpaceRecord | undefined;
  if (input.slug && input.slug.trim()) {
    const candidate = input.slug.trim();
    if (!VALID_COLLECTION_SLUG_RE.test(candidate) || RESERVED_SLUGS.has(candidate.toLowerCase())) {
      throw new Error("片单标识格式无效");
    }
    existingRow = existingSpaces.find((s) => s.slug === candidate);
    if (existingRow && existingRow.kind !== "collection") {
      throw new Error("片单标识与系统保留项冲突");
    }
    targetSlug = candidate;
  } else {
    targetSlug = generateUniqueSlug(existingSlugs);
  }

  const missingArtwork = normalizedItems.filter(item => !item.backdropPath);
  const previous = new Map((existingRow ? parseStoredCollectionRecord(existingRow)?.items ?? [] : []).map(item =>
    [feedTitleKey(item.mediaType, item.tmdbId), item.backdropPath]));
  const [tracked, cache] = missingArtwork.length ? await Promise.all([
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    readFeedEnrichment(repo, missingArtwork).catch(() => []),
  ]) : [[], []];
  const known = indexBackdrops(tracked, cache);
  const spec: CollectionSpecV3 = {
    version: 3,
    kind: "collection",
    description: cleanDescription,
    items: normalizedItems.map(item => {
      const key = feedTitleKey(item.mediaType, item.tmdbId);
      const backdropPath = item.backdropPath ?? known.get(key) ?? previous.get(key);
      return backdropPath ? { ...item, backdropPath } : item;
    }),
  };
  const validated = CollectionSpecV3Schema.parse(spec);

  const record: MuseSpaceRecord = {
    id: existingRow?.id ?? `mspace_${accountId}_${targetSlug}`,
    accountId,
    slug: targetSlug,
    title: cleanTitle,
    kind: "collection",
    specJson: JSON.stringify(validated),
    pinned: input.pinned !== undefined ? input.pinned : (existingRow?.pinned ?? false),
    status: "active",
    updatedAt: nowIso,
  };

  await repo.upsertMuseSpace(record);
  return {
    id: record.id,
    slug: record.slug,
    title: record.title,
    description: validated.description,
    items: validated.items,
    pinned: record.pinned,
    updatedAt: record.updatedAt,
  };
}

export async function deleteCollection(
  repo: Pick<WorkflowRepository, "listMuseSpaces" | "deleteMuseSpace">,
  accountId: string,
  slug: string,
): Promise<boolean> {
  if (!accountId || accountId === "acct_unauthenticated") {
    throw new Error("请先登录");
  }
  const cleanSlug = slug.trim();
  if (!VALID_COLLECTION_SLUG_RE.test(cleanSlug) || RESERVED_SLUGS.has(cleanSlug.toLowerCase())) {
    return false;
  }
  if (!repo.listMuseSpaces || !repo.deleteMuseSpace) {
    return false;
  }
  const rows = await repo.listMuseSpaces(accountId);
  const target = rows.find((s) => s.slug === cleanSlug && s.kind === "collection");
  if (!target) {
    return false;
  }
  await repo.deleteMuseSpace(accountId, cleanSlug);
  return true;
}

type CollectionLibraryEntry = Pick<CinemaPosterEntry, "tmdbId" | "type" | "state" | "airing" | "obtainedEpisodes" | "posterPath" | "year"> &
  Partial<Pick<CinemaPosterEntry, "backdropPath">>;

export function resolveCollectionLiveStatus(
  collections: readonly StoredCollection[],
  libraryEntries: readonly CollectionLibraryEntry[],
  activeRunTmdbKeys: ReadonlySet<string> = new Set(),
): CollectionView[] {
  const entryByKey = new Map(libraryEntries.map(entry => [feedTitleKey(entry.type, entry.tmdbId), entry]));

  return collections.map((col) => {
    let playableCount = 0;
    let acquiringCount = 0;
    let unownedCount = 0;

    const itemsWithStatus: CollectionItemWithStatus[] = col.items.map((item) => {
      const key = feedTitleKey(item.mediaType, item.tmdbId);
      const entry = entryByKey.get(key);
      let liveStatus: CollectionItemLiveStatus;
      if (entry && isCinemaEntryPlayable(entry)) {
        liveStatus = "playable";
        playableCount += 1;
      } else if (
        activeRunTmdbKeys.has(key) ||
        (entry && (entry.airing || entry.state === "reserved"))
      ) {
        liveStatus = "acquiring";
        acquiringCount += 1;
      } else {
        liveStatus = "unowned";
        unownedCount += 1;
      }

      return {
        ...item,
        mediaType: entry?.type === "anime" && item.mediaType === "tv" ? "anime" : item.mediaType,
        posterPath: item.posterPath ?? entry?.posterPath ?? null,
        ...(entry?.backdropPath && !item.backdropPath ? { backdropPath: entry.backdropPath } : {}),
        year: item.year ?? entry?.year ?? null,
        liveStatus,
      };
    });

    return {
      id: col.id,
      slug: col.slug,
      title: col.title,
      description: col.description,
      items: itemsWithStatus,
      playableCount,
      acquiringCount,
      unownedCount,
      totalCount: itemsWithStatus.length,
      pinned: col.pinned,
      updatedAt: col.updatedAt,
    };
  });
}
