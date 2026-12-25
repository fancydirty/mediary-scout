import {
  ingestUploadedSubtitlePayload, MAX_LOCAL_SUBTITLES_PER_EPISODE, MAX_ZIP_TOTAL_EXTRACTED_BYTES,
  normalizeSubtitleScopeKey, prepareLocalSubtitleFile, type LocalSubtitle, type LocalSubtitleWrite,
  type WorkflowRepository,
} from "@media-track/workflow";
import type { SubtitleTarget } from "@media-track/workflow/sync";

export const MAX_SESSION_SUBTITLES = 120;

export class SubtitleSessionQuotaError extends Error {
  override name = "SubtitleSessionQuotaError";
  constructor(message = "临时字幕已满，请先移除不用的字幕。") {
    super(message);
  }
}

type Title = Pick<LocalSubtitle, "accountId" | "mediaType" | "tmdbId">;
type Track = { record: LocalSubtitle; bytes: Buffer };
const matches = (a: Title, b: Title) => a.accountId === b.accountId && a.mediaType === b.mediaType && a.tmdbId === b.tmdbId;
const scope = (s: LocalSubtitle) => normalizeSubtitleScopeKey(s.seasonNumber, s.episodeCode);

export function ingestViewerFile(repository: WorkflowRepository, accountId: string,
  target: SubtitleTarget, fileName: string, data: Buffer, saveFile: typeof import("@media-track/workflow").saveLocalSubtitleFile) {
  const { tmdbId, mediaType, seasonNumber, episodeCode } = target;
  return ingestUploadedSubtitlePayload({
    repository, accountId, tmdbId, mediaType, fileName, data, saveFile,
    allowedSeasons: [seasonNumber], defaultSeasonNumber: seasonNumber, matchEpisodeCodes: [episodeCode],
    ...(!/\.zip$/i.test(fileName) ? { targetSeasonNumber: seasonNumber, targetEpisodeCode: episodeCode } : {}),
  });
}

/** One instance per ManagedCinema, destroyed on its media generation boundary.
 * The normal lsub_ shape also passes mpv's existing local URL allowlist. */
export class SubtitleSession {
  private readonly tracks = new Map<string, Track>();
  private readonly defaults = new Set<string>();
  private total = 0;

  get(accountId: string, id: string) {
    const item = this.tracks.get(id);
    return item?.record.accountId === accountId ? item : undefined;
  }

  list(title: Title) {
    return [...this.tracks.values()].map(t => t.record).filter(r => matches(title, r));
  }

  preferences(title: Title) {
    return Object.fromEntries(this.list(title).filter(r => this.defaults.has(r.id)).map(r => [scope(r), r.id]));
  }

  setDefault(title: Title, scopeKey: string, id?: string) {
    for (const r of this.list(title)) {
      if (scope(r) === scopeKey) this.defaults.delete(r.id);
    }
    if (id && this.get(title.accountId, id)) this.defaults.add(id);
  }

  remove(accountId: string, id: string) {
    const item = this.get(accountId, id);
    if (!item) return false;
    this.total -= item.bytes.length;
    this.defaults.delete(id);
    this.tracks.delete(id);
    item.bytes.fill(0);
    return true;
  }

  clear() {
    for (const { record } of this.tracks.values()) this.remove(record.accountId, record.id);
  }

  async attach(repo: WorkflowRepository, accountId: string, target: SubtitleTarget,
    fileName: string, data: Buffer, signal: AbortSignal) {
    let quotaExceeded = false;
    const save = async (input: LocalSubtitleWrite) => {
      signal.throwIfAborted();
      const { record, normalized } = prepareLocalSubtitleFile(input);
      const existing = this.list(record).filter(r => scope(r) === scope(record));
      const duplicate = existing.find(r => r.sha256 === record.sha256);
      if (duplicate) return { subtitle: duplicate, deduplicated: true };
      if (existing.length >= MAX_LOCAL_SUBTITLES_PER_EPISODE || this.tracks.size >= MAX_SESSION_SUBTITLES ||
          this.total + normalized.length > MAX_ZIP_TOTAL_EXTRACTED_BYTES) {
        quotaExceeded = true;
        throw new SubtitleSessionQuotaError();
      }
      this.tracks.set(record.id, { record, bytes: normalized });
      this.total += normalized.length;
      return { subtitle: record, deduplicated: false };
    };
    const result = await ingestViewerFile(repo, accountId, target, fileName, data, save);
    if (result.status !== "succeeded" && quotaExceeded) {
      throw new SubtitleSessionQuotaError();
    }
    return quotaExceeded ? { ...result, quotaExceeded: true } : result;
  }
}
