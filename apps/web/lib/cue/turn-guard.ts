import { z } from "zod";
import type { CueLookupResult } from "@media-track/workflow/sync";
import type { checkCueMovieResources } from "./resource-check";
import { summarizeCueToolResult } from "./tool-step-blocks";

export const CUE_MAX_STEPS = 10;
export const CUE_VERIFIED_MEDIA_PART = "data-cue-verified-media";
export const CUE_FOCUSED_MEDIA_PART = "data-cue-focused-media";

const VerifiedCueLookupSchema = z.object({
  tmdbId: z.number().int().positive(), mediaType: z.enum(["tv", "anime"]),
  seasonNumber: z.number().int().positive(), episodeNumber: z.number().int().positive(),
  status: z.enum(["found", "empty", "inconclusive", "unavailable", "unconfigured", "offline", "unknown_episode"]),
  count: z.number().int().nonnegative(), checkedAt: z.number().int().positive(),
  obtained: z.boolean(), playable: z.boolean(), busy: z.boolean(), aired: z.boolean(),
  partial: z.boolean().optional(),
}).transform(({ partial, ...lookup }): Omit<CueLookupResult, "driveKey"> => ({
  ...lookup,
  ...(partial === true && lookup.status === "found" && lookup.count > 0 ? { partial: true as const } : {}),
}));

export const VerifiedCueMediaSchema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  title: z.string().min(1).optional(),
  originalTitle: z.string().trim().min(1).max(256).optional(),
  year: z.number().int().nullish(),
  posterPath: z.string().nullish(),
  backdropPath: z.string().nullish(),
  candidateId: z.string().optional(),
  seasonNumber: z.number().int().positive().optional(),
  episodeNumber: z.number().int().positive().optional(),
  runtimeMinutes: z.number().int().positive().max(1440).nullish(),
  presentedRank: z.number().int().min(1).max(4).optional(),
  lookup: VerifiedCueLookupSchema.optional(),
});
export type VerifiedCueMedia = z.infer<typeof VerifiedCueMediaSchema>;

type MovieLookup = Extract<Awaited<ReturnType<typeof checkCueMovieResources>>, { checkedAt: number }>;
type FreshCueLookupProof = CueLookupResult | (MovieLookup & { year: number | null });

function stripPrivateLookupFields(media: VerifiedCueMedia): VerifiedCueMedia {
  return media.lookup ? { ...media, lookup: VerifiedCueLookupSchema.parse(media.lookup) } : media;
}

export function cueMediaKey({ tmdbId, mediaType }: Pick<VerifiedCueMedia, "tmdbId" | "mediaType">): string {
  // TV and anime share the same TMDB namespace, distinct from movies.
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export function presentedCueMedia(items: readonly VerifiedCueMedia[]) {
  const sorted = items.filter((item): item is VerifiedCueMedia & { title: string; presentedRank: number } =>
    !!item.title?.trim() && item.presentedRank != null).sort((a, b) => a.presentedRank - b.presentedRank);
  return sorted.every((t, i) => t.presentedRank === i + 1) && new Set(sorted.map(cueMediaKey)).size === sorted.length ? sorted : [];
}

export function parseCueMediaList(value: unknown): VerifiedCueMedia[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const parsed = VerifiedCueMediaSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

type ReadTool = "queryLibrary" | "searchTmdb" | "checkEpisodeResources" | "checkMovieResources" | "searchPastConversations" | "webSearchMedia" |
  "readWebPage" | "inspectDrivesAndQueue"; // Workspace views are live reads, never memoize a stale token.

export function cueMediaFromReadResult(name: string, output: unknown): VerifiedCueMedia[] {
  if (!output || typeof output !== "object") return [];
  const out = output as Record<string, unknown>;
  if (name === "searchTmdb") return parseCueMediaList(out.results);
  if (name === "queryLibrary") return [...parseCueMediaList(out.continueWatching), ...parseCueMediaList(out.matches)];
  return [];
}

/** Use only server-owned message parts here. A model's calls, cards and selections aren't evidence. */
export function cueMediaFromStoredParts(role: string, parts: readonly unknown[]): VerifiedCueMedia[] {
  return parts.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const { type, state, data, output } = part as Record<string, unknown>;
    if (role === "user" && type === CUE_FOCUSED_MEDIA_PART) return parseCueMediaList([data]);
    if (role !== "assistant") return [];
    if (type === CUE_VERIFIED_MEDIA_PART) return parseCueMediaList(data);
    if (state !== "output-available" || typeof type !== "string" || !type.startsWith("tool-")) return [];
    return cueMediaFromReadResult(type.slice(5), output);
  });
}

function readKey(name: ReadTool, input: Record<string, unknown>): string {
  const text = (value: unknown) => typeof value === "string"
    ? value.trim().replace(/\s+/g, " ").toLowerCase() : "";
  switch (name) {
    case "queryLibrary":
      return JSON.stringify([name, text(input.keyword), input.mediaType ?? "all", input.onlyUnwatched ?? false, input.limit ?? 10]);
    case "inspectDrivesAndQueue":
      return name;
    case "checkMovieResources":
      return JSON.stringify([name, input.tmdbId]);
    case "checkEpisodeResources":
      return JSON.stringify([name, input.tmdbId, input.seasonNumber, input.episodeNumber ?? "latest"]);
    case "readWebPage": {
      const rawUrl = String(input.url).trim();
      try {
        const url = new URL(rawUrl);
        url.hash = ""; // Fragments do not change the fetched document.
        return JSON.stringify([name, url.href]);
      } catch {
        return JSON.stringify([name, rawUrl]);
      }
    }
    default:
      return JSON.stringify([name, text(input.query)]);
  }
}

export function cueMediaFromMutationInput(name: string, input: unknown): VerifiedCueMedia | undefined {
  if (name !== "acquireMovie" && name !== "acquireSeries" && name !== "replaceSource" &&
      name !== "fetchSubtitles" && name !== "mountUploadedSubtitle") return;
  const parsed = VerifiedCueMediaSchema.safeParse(name === "acquireMovie" && input && typeof input === "object"
    ? { ...input, mediaType: "movie" } : input);
  return parsed.success ? parsed.data : undefined;
}

export function canonicalCueMutationInput<T extends {
  tmdbId: number; title: string; year?: number | undefined; posterPath?: string | null | undefined; candidateId?: string | undefined;
}>(input: T, media: VerifiedCueMedia): T {
  const movie = media.mediaType === "movie";
  const baseCandidate = `tmdb_${movie ? "movie" : "tv"}_${media.tmdbId}`;
  const candidate = input.candidateId;
  const sameCandidate = candidate === baseCandidate || (!movie && candidate?.startsWith(`${baseCandidate}_s`) &&
    /^\d+$/.test(candidate.slice(baseCandidate.length + 2)));
  return {
    ...input,
    title: media.title ?? input.title,
    year: media.year !== undefined ? media.year ?? undefined : input.year,
    posterPath: media.posterPath !== undefined ? media.posterPath : input.posterPath,
    // Do not let a model smuggle a different ID into the acquisition layer through candidateId.
    candidateId: sameCandidate ? candidate : media.candidateId,
  };
}

export function createCueTurnGuard(options?: {
  verifiedMedia?: readonly VerifiedCueMedia[] | undefined;
  loadTrackedMedia?: (() => Promise<VerifiedCueMedia[]>) | undefined;
}) {
  const reads = new Map<string, Promise<unknown>>();
  const verified = new Map<string, VerifiedCueMedia>();
  const freshMedia = new Map<string, VerifiedCueMedia>();
  const approvalMedia = new Map<string, VerifiedCueMedia>();
  // Server-only in-memory lookup proof for same-turn conditional verification
  // (holds driveKey for workspace binding; never exported to history, SSE, or prompts).
  let lastFreshLookup: FreshCueLookupProof | undefined;
  let tracked: Promise<Map<string, VerifiedCueMedia>> | undefined;
  let duplicateCalls = 0;
  let tainted = false;
  let needsConfirmation = false;
  const conditionalTargets = new Set<string>();
  const directAbort = new AbortController();
  function rememberFreshLookup(proof: FreshCueLookupProof) {
    lastFreshLookup = { ...proof };
  }
  function rememberMedia(items: readonly VerifiedCueMedia[], fresh = false) {
    for (const raw of items) {
      if (fresh && raw.lookup) rememberFreshLookup(raw.lookup);
      const item = stripPrivateLookupFields(raw);
      const key = cueMediaKey(item);
      const previous = verified.get(key);
      const merged = {
        ...item,
        title: item.title ?? previous?.title,
        originalTitle: item.originalTitle ?? previous?.originalTitle,
        year: item.year !== undefined ? item.year : previous?.year,
        posterPath: item.posterPath !== undefined ? item.posterPath : previous?.posterPath,
        backdropPath: item.backdropPath ?? previous?.backdropPath,
        runtimeMinutes: item.runtimeMinutes ?? previous?.runtimeMinutes,
        candidateId: item.candidateId ?? previous?.candidateId,
      };
      verified.set(key, merged);
      if (fresh) freshMedia.set(key, merged);
    }
  }
  // A prior rank belongs only to the reply that displayed it. Referencing
  // the same title for approval later must not resurrect that earlier list.
  rememberMedia((options?.verifiedMedia ?? []).map(({ presentedRank: _rank, ...media }) => media));
  return {
    rememberMedia,
    rememberFreshLookup,
    getLastFreshLookup: () => lastFreshLookup,
    get tainted() { return tainted; },
    taint() { tainted = true; directAbort.abort(); },
    get directSignal() { return directAbort.signal; },
    requireConfirmation() { needsConfirmation = true; },
    get needsConfirmation() { return needsConfirmation; },
    markConditionalTarget(baseKey: string) { conditionalTargets.add(baseKey); },
    isConditionalTarget(baseKey: string) { return conditionalTargets.has(baseKey); },
    getFreshMedia: () => [...freshMedia.values()],
    getVerifiedMedia: () => [...verified.values()],
    rememberApprovalMedia(media: VerifiedCueMedia) {
      const clean = stripPrivateLookupFields(media);
      const key = cueMediaKey(clean);
      approvalMedia.set(key, { ...approvalMedia.get(key), ...clean });
    },
    getApprovalMedia: () => [...approvalMedia.values()],
    async verifyMedia(input: Pick<VerifiedCueMedia, "tmdbId" | "mediaType">) {
      const key = cueMediaKey(input);
      const known = verified.get(key);
      if (known?.title || !options?.loadTrackedMedia) return known;
      tracked ??= options.loadTrackedMedia()
        .then((items) => new Map(items.map((item) => [cueMediaKey(item), item])))
        .catch(() => new Map<string, VerifiedCueMedia>());
      const library = await tracked;
      return verified.get(key)?.title ? verified.get(key) : library.get(key) ?? verified.get(key);
    },
    async read<T>(name: ReadTool, input: Record<string, unknown>, run: () => Promise<T>) {
      const key = readKey(name, input);
      const previous = reads.get(key);
      if (previous) {
        duplicateCalls += 1;
        const previousSummary = await previous.then(
          (output) => summarizeCueToolResult(name, output) ?? "已核对",
          () => "上次调用失败",
        );
        return {
          duplicate: true as const,
          previousSummary,
          note: "本轮已用相同参数调用该工具。请直接回答用户，或换一个查询词/参数；不要再次重复调用。",
        };
      }
      // Cache the pending work as well, so parallel duplicates cannot both execute.
      const result = Promise.resolve().then(run);
      reads.set(key, result);
      return (await result) as T;
    },
    prepareStep({ stepNumber }: { stepNumber: number }) {
      if (stepNumber >= CUE_MAX_STEPS - 1 || duplicateCalls >= 2) return { toolChoice: "none" as const };
    },
  };
}
