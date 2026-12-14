import {
  AssrtSubtitleProvider,
  deleteLocalSubtitleFileAndRecord,
  ingestAssrtSubtitlePackage,
  ingestUploadedSubtitlePayload,
  type MediaType,
  type WorkflowRepository,
} from "@media-track/workflow";
import { serializeLocalSubtitle, type LocalSubtitleClientItem } from "../subtitle-api-auth";
import { getAccountScopedSettings, getAssrtToken, getWorkflowRepository } from "../workflow-runtime";
import { assertWritable, fail, ok, parsePositiveIntId, type ServiceResult } from "./types";

const SUBTITLE_ID_RE = /^lsub_[a-f0-9]{16,64}$/i;
const MAX_TEXT_SUBTITLE_BYTES = 2 * 1024 * 1024; // 2 MiB decoded

function isMediaType(value: unknown): value is MediaType {
  return value === "movie" || value === "tv" || value === "anime";
}

function parseNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Resolve the canonical `MediaType` stored for subtitles (`movie` | `tv` | `anime`).
 * Checks tracked titles in `repo` first so `"anime"` is preserved accurately even when
 * the caller passes `"tv"`. Keeps TMDB's movie vs tv/anime namespace separation intact.
 */
export async function resolveCanonicalSubtitleMediaType(
  repo: Pick<WorkflowRepository, "listTrackedSeasonStates">,
  accountId: string,
  tmdbId: number,
  fallback: MediaType = "tv",
): Promise<MediaType> {
  const states = await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null });
  if (fallback === "movie") {
    const movie = states.find((s) => s.title.tmdbId === tmdbId && s.title.type === "movie");
    return movie ? movie.title.type : "movie";
  }
  const series = states.find((s) => s.title.tmdbId === tmdbId && s.title.type !== "movie");
  if (series) {
    return series.title.type;
  }
  return fallback;
}

export type SearchSubtitlesInput =
  | {
      source: "assrt";
      query: string;
    }
  | {
      source: "local";
      tmdbId: number;
      mediaType?: MediaType;
      seasonNumber?: number;
    };

export async function searchSubtitlesService(
  accountId: string,
  input: SearchSubtitlesInput,
): Promise<ServiceResult<Record<string, unknown>>> {
  if (input.source === "local") {
    const tmdbId = parsePositiveIntId(input.tmdbId);
    if (!tmdbId) {
      return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
    }
    const fallbackType: MediaType = input.mediaType ?? "tv";
    if (!isMediaType(fallbackType)) {
      return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
    }
    const seasonNumber =
      input.seasonNumber !== undefined ? parseNonNegativeInt(input.seasonNumber) : undefined;
    if (input.seasonNumber !== undefined && seasonNumber === null) {
      return fail("VALIDATION_ERROR", "seasonNumber 必须是非负整数。");
    }

    const repo = getWorkflowRepository();
    const canonicalType = await resolveCanonicalSubtitleMediaType(repo, accountId, tmdbId, fallbackType);
    const rows = repo.listLocalSubtitles
      ? await repo.listLocalSubtitles({
          accountId,
          tmdbId,
          mediaType: canonicalType,
          ...(seasonNumber !== null && seasonNumber !== undefined ? { seasonNumber } : {}),
        })
      : [];
    const subtitles = rows.map(serializeLocalSubtitle);
    return ok(
      {
        source: "local",
        tmdbId,
        mediaType: canonicalType,
        count: subtitles.length,
        subtitles,
      },
      `本地共找到 ${subtitles.length} 条外挂字幕（${canonicalType} #${tmdbId}）。`,
    );
  }

  if (input.source === "assrt") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query || query.length > 120) {
      return fail("VALIDATION_ERROR", "query 必须为 1 到 120 个字符。");
    }
    const token = await getAssrtToken(getAccountScopedSettings(accountId));
    if (!token) {
      return fail("ASSRT_NOT_CONFIGURED", "尚未配置 assrt.net 字幕 Token。", {
        remediation: "请先在设置 → 字幕来源配置 assrt.net Token。",
      });
    }
    const provider = new AssrtSubtitleProvider({ token });
    const candidates = await provider.search(query);
    return ok(
      {
        source: "assrt",
        query,
        count: candidates.length,
        candidates,
      },
      candidates.length === 0
        ? `assrt.net 未搜到「${query}」相关字幕。`
        : `assrt.net 为「${query}」找到 ${candidates.length} 个字幕候选。`,
    );
  }

  return fail("VALIDATION_ERROR", `不支持的字幕搜索源：${String((input as { source?: unknown }).source)}`);
}

export type InstallSubtitleInput =
  | {
      source: "assrt";
      candidateId: number;
      tmdbId: number;
      mediaType: MediaType;
      seasonNumber?: number;
      allowedSeasons?: number[];
      episodeCode?: string;
    }
  | {
      source: "text";
      tmdbId: number;
      mediaType: MediaType;
      fileName: string;
      contentText?: string;
      contentBase64?: string;
      seasonNumber?: number;
      allowedSeasons?: number[];
      episodeCode?: string;
    };

export interface InstallSubtitleResult {
  source: "assrt" | "text";
  tmdbId: number;
  mediaType: MediaType;
  landedCount: number;
  deduplicatedCount: number;
  skippedCount: number;
  episodes: string[];
  warning?: string;
  subtitles?: LocalSubtitleClientItem[];
}

export async function installSubtitleService(
  accountId: string,
  input: InstallSubtitleInput,
): Promise<ServiceResult<InstallSubtitleResult>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const tmdbId = parsePositiveIntId(input.tmdbId);
  if (!tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  if (!isMediaType(input.mediaType)) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }

  const seasonNumber =
    input.seasonNumber !== undefined ? parseNonNegativeInt(input.seasonNumber) : undefined;
  if (input.seasonNumber !== undefined && seasonNumber === null) {
    return fail("VALIDATION_ERROR", "seasonNumber 必须是非负整数。");
  }

  let allowedSeasons: number[] | undefined;
  if (input.allowedSeasons !== undefined) {
    if (!Array.isArray(input.allowedSeasons)) {
      return fail("VALIDATION_ERROR", "allowedSeasons 必须是整数数组。");
    }
    const parsed = input.allowedSeasons.map((s) => parseNonNegativeInt(s));
    if (parsed.some((s) => s === null)) {
      return fail("VALIDATION_ERROR", "allowedSeasons 包含无效季号。");
    }
    const unique = [...new Set(parsed as number[])].sort((a, b) => a - b);
    if (unique.length > 0) allowedSeasons = unique;
  }

  const rawEpisodeCode = typeof input.episodeCode === "string" ? input.episodeCode.trim() : "";
  const targetEpisodeCode = rawEpisodeCode && rawEpisodeCode !== "auto" ? rawEpisodeCode : undefined;

  const repo = getWorkflowRepository();
  const canonicalType = await resolveCanonicalSubtitleMediaType(repo, accountId, tmdbId, input.mediaType);

  let result: Awaited<ReturnType<typeof ingestAssrtSubtitlePackage>>;

  if (input.source === "assrt") {
    const candidateId = parsePositiveIntId(input.candidateId);
    if (!candidateId) {
      return fail("VALIDATION_ERROR", "candidateId 必须是正整数。");
    }
    const token = await getAssrtToken(getAccountScopedSettings(accountId));
    if (!token) {
      return fail("ASSRT_NOT_CONFIGURED", "尚未配置 assrt.net 字幕 Token。", {
        remediation: "请先在设置 → 字幕来源配置 assrt.net Token。",
      });
    }
    try {
      const provider = new AssrtSubtitleProvider({ token });
      const files = await provider.detail(candidateId);
      if (files.length === 0) {
        return fail("NOT_FOUND", "该字幕包详情为空或暂时不可用，请换一个候选。");
      }
      result = await ingestAssrtSubtitlePackage({
        repository: repo,
        accountId,
        tmdbId,
        mediaType: canonicalType,
        candidateId,
        files,
        refreshFiles: () => provider.detail(candidateId),
        ...(allowedSeasons ? { allowedSeasons } : {}),
        ...(seasonNumber !== null && seasonNumber !== undefined
          ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber }
          : {}),
        ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
      });
    } catch (error) {
      return fail("INTERNAL_ERROR", `导入字幕失败：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (input.source === "text") {
    if ("url" in input && (input as { url?: unknown }).url !== undefined) {
      return fail("VALIDATION_ERROR", "不允许通过任意 URL 拉取字幕，请使用 assrt 源或直接提供字幕文本/base64 内容。");
    }
    const fileName = typeof input.fileName === "string" ? input.fileName.trim() : "";
    if (!fileName) {
      return fail("VALIDATION_ERROR", "fileName 不能为空。");
    }
    const hasText = input.contentText !== undefined;
    const hasBase64 = input.contentBase64 !== undefined;
    if (hasText === hasBase64) {
      return fail("VALIDATION_ERROR", "请二选一提供 contentText 或 contentBase64。");
    }

    let data: Buffer;
    if (hasText) {
      if (typeof input.contentText !== "string") {
        return fail("VALIDATION_ERROR", "contentText 必须是 UTF-8 字符串。");
      }
      const byteLength = Buffer.byteLength(input.contentText, "utf8");
      if (byteLength === 0) {
        return fail("VALIDATION_ERROR", "字幕内容不能为空。");
      }
      if (byteLength > MAX_TEXT_SUBTITLE_BYTES) {
        return fail("VALIDATION_ERROR", "字幕内容超过 2 MiB 限制。");
      }
      data = Buffer.from(input.contentText, "utf8");
    } else {
      if (typeof input.contentBase64 !== "string") {
        return fail("VALIDATION_ERROR", "contentBase64 必须是有效的 Base64 字符串。");
      }
      const compact = input.contentBase64.replace(/\s+/g, "");
      if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
        return fail("VALIDATION_ERROR", "contentBase64 格式无效。");
      }
      data = Buffer.from(compact, "base64");
      if (data.byteLength === 0) {
        return fail("VALIDATION_ERROR", "字幕内容不能为空。");
      }
      if (data.byteLength > MAX_TEXT_SUBTITLE_BYTES) {
        return fail("VALIDATION_ERROR", "解码后的字幕内容超过 2 MiB 限制。");
      }
    }

    try {
      result = await ingestUploadedSubtitlePayload({
        repository: repo,
        accountId,
        tmdbId,
        mediaType: canonicalType,
        fileName,
        data,
        ...(allowedSeasons ? { allowedSeasons } : {}),
        ...(seasonNumber !== null && seasonNumber !== undefined
          ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber }
          : {}),
        ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
      });
    } catch (error) {
      return fail("INTERNAL_ERROR", `上传字幕失败：${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    return fail("VALIDATION_ERROR", `不支持的字幕安装源：${String((input as { source?: unknown }).source)}`);
  }

  if (result.status !== "succeeded") {
    return fail("VALIDATION_ERROR", result.error ?? "导入字幕失败。", {
      details: {
        landedCount: result.landedCount,
        deduplicatedCount: result.deduplicatedCount,
        skippedCount: result.skippedCount,
        episodes: result.episodes,
      },
    });
  }

  let subtitles: LocalSubtitleClientItem[] | undefined;
  try {
    const rows = repo.listLocalSubtitles
      ? await repo.listLocalSubtitles({ accountId, tmdbId, mediaType: canonicalType })
      : [];
    subtitles = rows.map(serializeLocalSubtitle);
  } catch {
    subtitles = undefined;
  }

  return ok(
    {
      source: input.source,
      tmdbId,
      mediaType: canonicalType,
      landedCount: result.landedCount,
      deduplicatedCount: result.deduplicatedCount,
      skippedCount: result.skippedCount,
      episodes: result.episodes,
      ...(result.warning ? { warning: result.warning } : {}),
      ...(subtitles !== undefined ? { subtitles } : {}),
    },
    `已导入 ${result.landedCount} 个字幕文件（去重 ${result.deduplicatedCount}，跳过 ${result.skippedCount}）。`,
  );
}

export async function deleteSubtitleService(
  accountId: string,
  input: { subtitleId: string },
): Promise<ServiceResult<{ id: string }>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const subtitleId = typeof input.subtitleId === "string" ? input.subtitleId.trim() : "";
  if (!subtitleId || !SUBTITLE_ID_RE.test(subtitleId)) {
    return fail("VALIDATION_ERROR", "无效的字幕 ID（应为 lsub_<hex>）。");
  }

  const repo = getWorkflowRepository();
  const deleted = await deleteLocalSubtitleFileAndRecord({
    repository: repo,
    accountId,
    id: subtitleId,
  });
  if (!deleted) {
    return fail("NOT_FOUND", "字幕不存在或已被删除。");
  }
  return ok({ id: deleted.id }, `已删除外挂字幕 ${deleted.id}（${deleted.fileName}）。`);
}
