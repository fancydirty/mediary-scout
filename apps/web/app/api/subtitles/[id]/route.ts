import { getCinemaRole } from "../../../../lib/sync/access";
import { subtitleError } from "../../../../lib/subtitle-service";
import { managedFor, mediaSignal, subtitleRoot, wakeProgressSync } from "../../../../lib/sync/v2-access";
import { allowsTailnetMedia } from "../../../../lib/tailnet-media";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  convertSubtitleToWebVtt,
  decodeDriveSubtitleId,
  decodeSubtitleBytes,
  deleteLocalSubtitleFileAndRecord,
  discoverCopyDirectoryMetadata,
  getSubtitleFormatSpec,
  normalizeSubtitleScopeKey,
  resolveDriveSubtitleForWebPlayer,
  parseSubtitleDefaultsMap,
  readLocalSubtitleFile,
  sanitizeAssForBrowser,
  subtitleDefaultsSettingKey,
  type ConnectedStorage,
  type EpisodeCopy,
  type VirtualEmbyContext,
} from "@media-track/workflow";
import { SUBTITLE_NO_STORE, requireSubtitleApiAuth, subtitleDenial, subtitleRequestFailure } from "../../../../lib/subtitle-api-auth";
import { getWorkflowRepository, isRemoteRequest } from "../../../../lib/workflow-runtime";
import {
  getDownloadLinkCache,
  getVirtualEmbyCatalogCache,
  listCachedDriveDirectoryTree,
  resolveCachedDriveDownloadLink,
  streamProxiedSubtitle,
} from "../../../../lib/virtual-emby-proxy";

const ALLOWED_FORMATS = new Set(["", "vtt", "ass"]);
const SUBTITLE_ID_RE = /^lsub_[a-f0-9]{16,64}$/i;
const DRIVE_SUBTITLE_ID_RE = /^dsub_[A-Za-z0-9_-]{16,512}$/;
const SUBTITLE_TRANSFORM_ETAG_VERSION = "v2";
const subtitleDefaultsLocks = new Map<string, Promise<unknown>>();

function driveSubtitleScope(itemId: string): { mediaType: "movie" | "tv" | "anime"; tmdbId: number; seasonNumber: number; episodeCode: string } | null {
  const movie = /^mov_(\d+)$/.exec(itemId);
  if (movie) return { mediaType: "movie", tmdbId: Number(movie[1]), seasonNumber: 0, episodeCode: "MOVIE" };
  const episode = /^ep_(tv|an)_(\d+)_(\d+)_(\d+)$/.exec(itemId);
  if (!episode) return null;
  const seasonNumber = Number(episode[3]); const episodeNumber = Number(episode[4]);
  return { mediaType: episode[1] === "an" ? "anime" : "tv", tmdbId: Number(episode[2]), seasonNumber, episodeCode: `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}` };
}

async function serializeSubtitleDefaultsWrite<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = subtitleDefaultsLocks.get(lockKey) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  subtitleDefaultsLocks.set(lockKey, tail);
  try {
    return await run;
  } finally {
    if (subtitleDefaultsLocks.get(lockKey) === tail) {
      subtitleDefaultsLocks.delete(lockKey);
    }
  }
}

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const normalizedTarget = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((candidate) => {
    const token = candidate.trim().replace(/^W\//i, "");
    return token === normalizedTarget;
  });
}

function safeAsciiFilename(raw: string, ext: string): string {
  const cleaned = raw.replace(/[\r\n"\\]/g, "_").trim();
  return cleaned || `subtitle.${ext}`;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { allowBearerRead: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = managedFor(repository)?.signal;

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || (!SUBTITLE_ID_RE.test(trimmed) && !DRIVE_SUBTITLE_ID_RE.test(trimmed))) {
    return NextResponse.json(
      { error: "无效的字幕 ID" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const format = (request.nextUrl.searchParams.get("format") ?? "").trim().toLowerCase();
  if (!ALLOWED_FORMATS.has(format)) {
    return NextResponse.json(
      { error: "不支持的字幕输出格式" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  if (trimmed.startsWith("dsub_")) {
    const token = decodeDriveSubtitleId(trimmed);
    if (!token) {
      return NextResponse.json({ error: "无效的字幕 ID" }, { status: 400, headers: SUBTITLE_NO_STORE });
    }
    const ctx: VirtualEmbyContext = {
      repository,
      resolveDownloadLink: (link: { storage: ConnectedStorage; fileId: string }) =>
        resolveCachedDriveDownloadLink({ repository, ...link, signal: mediaSignal(getWorkflowRepository(), request.signal), cache: getDownloadLinkCache() }),
      listDirectoryTree: ({ storage, directoryId, cacheOnly }) =>
        listCachedDriveDirectoryTree({
          storage,
          directoryId,
          ...(cacheOnly !== undefined ? { cacheOnly } : {}),
          signal: mediaSignal(getWorkflowRepository(), request.signal),
        }),
      catalogCache: getVirtualEmbyCatalogCache(),
    };
    const resolved = await resolveDriveSubtitleForWebPlayer({
      accountId: auth.accountId,
      itemId: token.i,
      storageId: token.s,
      videoFileId: token.m,
      subFileId: token.f,
      ctx,
      allowProxyStreams: !isRemoteRequest(request.headers) || allowsTailnetMedia(request.headers),
    });
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status, headers: SUBTITLE_NO_STORE });
    }
    const spec = getSubtitleFormatSpec(resolved.ext)!;
    const upstream = await streamProxiedSubtitle({
      method: "GET",
      signal: mediaSignal(getWorkflowRepository(), request.signal),
      link: resolved.link,
      storageId: token.s,
      fileId: token.f,
      fileName: resolved.fileName,
      isText: spec.isText,
      contentType: spec.contentType,
      resolveFreshLink: (signal) =>
        resolveCachedDriveDownloadLink({
          repository, storage: resolved.storage,
          fileId: token.f,
          signal,
          cache: getDownloadLinkCache(),
        }),
    });
    if (!upstream.ok) {
      return NextResponse.json(
        { error: "无法读取网盘字幕" },
        { status: upstream.status, headers: SUBTITLE_NO_STORE },
      );
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (signal?.aborted) {
      return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
    }
    if (bytes.byteLength > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
      return NextResponse.json(
        { error: "字幕文件超过 20 MiB 限制" },
        { status: 502, headers: SUBTITLE_NO_STORE },
      );
    }
    const etag = `"drive-v1-${Buffer.from(`${token.s}:${token.m}:${token.f}`).toString("base64url")}-${format || resolved.ext}"`;
    const commonDriveHeaders = {
      ETag: etag,
      "Cache-Control": managedFor(repository)?.attached ? "private, no-store" : "private, max-age=300",
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
    };
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
      return new NextResponse(null, { status: 304, headers: commonDriveHeaders });
    }
    if (format === "vtt") {
      if (!spec.isText) {
        return NextResponse.json(
          { error: "图像字幕（PGS/SUP）暂不支持网页渲染，请使用外部或桌面播放器" },
          { status: 415, headers: SUBTITLE_NO_STORE },
        );
      }
      const text = decodeSubtitleBytes(bytes, resolved.fileName);
      let vtt: string;
      try {
        vtt = convertSubtitleToWebVtt(text, resolved.ext);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("SUBTITLE_ASS_INVALID")) {
          return NextResponse.json(
            { error: "字幕文件损坏或格式不受支持，暂无法转换" },
            { status: 422, headers: SUBTITLE_NO_STORE },
          );
        }
        throw err;
      }
      return new NextResponse(vtt, {
        status: 200,
        headers: { ...commonDriveHeaders, "Content-Type": "text/vtt; charset=utf-8" },
      });
    }
    if (format === "ass") {
      if (resolved.ext !== "ass" && resolved.ext !== "ssa") {
        return NextResponse.json(
          { error: "该字幕不是 ASS/SSA 特效字幕格式" },
          { status: 415, headers: SUBTITLE_NO_STORE },
        );
      }
      return new NextResponse(sanitizeAssForBrowser(decodeSubtitleBytes(bytes, resolved.fileName)), {
        status: 200,
        headers: { ...commonDriveHeaders, "Content-Type": "text/x-ssa; charset=utf-8" },
      });
    }
    let driveBody: BodyInit;
    if (spec.isText && (resolved.ext === "ass" || resolved.ext === "ssa")) {
      driveBody = Buffer.from(sanitizeAssForBrowser(decodeSubtitleBytes(bytes, resolved.fileName)), "utf8");
    } else if (spec.isText) {
      driveBody = Buffer.from(decodeSubtitleBytes(bytes, resolved.fileName), "utf8");
    } else {
      driveBody = new Uint8Array(bytes);
    }
    return new NextResponse(driveBody, {
      status: 200,
      headers: {
        ...commonDriveHeaders,
        "Content-Type": spec.contentType,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(safeAsciiFilename(resolved.fileName, resolved.ext))}`,
      },
    });
  }
  const temporary = managedFor(repository)?.subtitleSession?.get(auth.accountId, trimmed);
  const record = temporary?.record ?? (repository.getLocalSubtitleById
    ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
    : null);
  if (!record) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  // Read & validate backing file BEFORE honoring If-None-Match (304) so missing/removed
  // or oversized subtitle files always return 404 instead of stale 304 responses.
  const cinema = managedFor(repository);
  let bytes: Uint8Array | Buffer | null;
  try {
    bytes = temporary?.bytes ?? (cinema?.activeDirectory
      ? await cinema.ensureLocalSubtitleFile(record)
      : await readLocalSubtitleFile({ ...subtitleRoot(repository), storageKey: record.storageKey }));
  } catch {
    if (signal?.aborted || (cinema && !cinema.activeDirectory)) {
      return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
    }
    return NextResponse.json(
      { error: "字幕暂时不可用，请稍后重试" },
      { status: 503, headers: SUBTITLE_NO_STORE },
    );
  }
  if (signal?.aborted || (cinema?.attached && !cinema.activeDirectory)) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
  }
  if (!bytes) {
    return NextResponse.json(
      { error: "字幕文件已丢失" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const etag = `"${SUBTITLE_TRANSFORM_ETAG_VERSION}-${record.sha256}-${format || record.ext}"`;
  const commonHeaders = {
    ETag: etag,
    "Cache-Control": managedFor(repository)?.attached ? "private, no-store" : "private, max-age=300",
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  };
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: commonHeaders,
    });
  }

  if (format === "vtt") {
    if (record.ext === "sup") {
      return NextResponse.json(
        { error: "图像字幕（PGS/SUP）暂不支持网页渲染，请使用外部或桌面播放器" },
        { status: 415, headers: SUBTITLE_NO_STORE },
      );
    }
    const text = decodeSubtitleBytes(bytes, record.fileName);
    let vtt: string;
    try {
      vtt = convertSubtitleToWebVtt(text, record.ext);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("SUBTITLE_ASS_INVALID")) {
        return NextResponse.json(
          { error: "字幕文件损坏或格式不受支持，暂无法转换" },
          { status: 422, headers: SUBTITLE_NO_STORE },
        );
      }
      throw err;
    }
    return new NextResponse(vtt, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Type": "text/vtt; charset=utf-8",
      },
    });
  }

  if (format === "ass") {
    if (record.ext !== "ass" && record.ext !== "ssa") {
      return NextResponse.json(
        { error: "该字幕不是 ASS/SSA 特效字幕格式" },
        { status: 415, headers: SUBTITLE_NO_STORE },
      );
    }
    const text = decodeSubtitleBytes(bytes, record.fileName);
    const sanitized = sanitizeAssForBrowser(text);
    return new NextResponse(sanitized, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Type": "text/x-ssa; charset=utf-8",
      },
    });
  }

  const spec = getSubtitleFormatSpec(`sub.${record.ext}`);
  const contentType = spec?.contentType ?? "application/octet-stream";
  const fileName = safeAsciiFilename(record.fileName, record.ext);
  let body: BodyInit;
  if (spec?.isText && (record.ext === "ass" || record.ext === "ssa")) {
    body = Buffer.from(sanitizeAssForBrowser(decodeSubtitleBytes(bytes, record.fileName)), "utf8");
  } else if (spec?.isText) {
    body = Buffer.from(decodeSubtitleBytes(bytes, record.fileName), "utf8");
  } else {
    body = new Uint8Array(bytes);
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      ...commonHeaders,
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  });
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = managedFor(repository)?.signal;

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType && !contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json(
      { error: "请求必须使用 JSON 格式" },
      { status: 415, headers: SUBTITLE_NO_STORE },
    );
  }

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || (!SUBTITLE_ID_RE.test(trimmed) && !DRIVE_SUBTITLE_ID_RE.test(trimmed))) {
    return NextResponse.json({ error: "无效的字幕 ID" }, { status: 400, headers: SUBTITLE_NO_STORE });
  }

  let isDefault = true;
  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { error: "请求参数格式无效" },
        { status: 400, headers: SUBTITLE_NO_STORE },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: "请求参数格式无效" },
        { status: 400, headers: SUBTITLE_NO_STORE },
      );
    }
    const rawIsDefault = (parsed as { isDefault?: unknown }).isDefault;
    if (rawIsDefault !== undefined) {
      if (typeof rawIsDefault !== "boolean") {
        return NextResponse.json(
          { error: "isDefault 必须为布尔值" },
          { status: 400, headers: SUBTITLE_NO_STORE },
        );
      }
      isDefault = rawIsDefault;
    }
  }

  const session = managedFor(repository)?.subtitleSession;
  const temporary = session?.get(auth.accountId, trimmed);
  if (signal?.aborted) return subtitleError("partition_changed");
  if (session && temporary) {
    const { record } = temporary;
    const settingKey = subtitleDefaultsSettingKey(record.mediaType, record.tmdbId);
    const lockKey = `${auth.accountId}::${settingKey}`;
    const result = await serializeSubtitleDefaultsWrite(lockKey, async () => {
      if (signal?.aborted) return "aborted" as const;
      const current = session.get(auth.accountId, trimmed);
      if (!current) return "missing" as const;
      const key = normalizeSubtitleScopeKey(current.record.seasonNumber, current.record.episodeCode);
      if (isDefault || session.preferences(current.record)[key] === trimmed) {
        session.setDefault(current.record, key, isDefault ? trimmed : undefined);
      }
      return "ok" as const;
    });
    if (result === "aborted") return subtitleError("partition_changed");
    if (result === "missing") return NextResponse.json({ error: "字幕不存在" }, { status: 404, headers: SUBTITLE_NO_STORE });
    return NextResponse.json({ ok: true, id: trimmed, isDefault }, { headers: SUBTITLE_NO_STORE });
  }

  if (trimmed.startsWith("dsub_")) {
    const token = decodeDriveSubtitleId(trimmed);
    if (!token) {
      return NextResponse.json({ error: "无效的字幕 ID" }, { status: 400, headers: SUBTITLE_NO_STORE });
    }
    const scope = driveSubtitleScope(token.i);
    if (!scope) {
      return NextResponse.json({ error: "无效的播放项目" }, { status: 400, headers: SUBTITLE_NO_STORE });
    }
    if (
      typeof repository.getAccountSetting !== "function" ||
      typeof repository.setAccountSetting !== "function"
    ) {
      return NextResponse.json(
        { error: "当前存储不支持设置默认字幕" },
        { status: 501, headers: SUBTITLE_NO_STORE },
      );
    }

    const verifyDriveSubtitleOwnership = async (): Promise<boolean> => {
      const [storages, allStates] = await Promise.all([
        typeof repository.listConnectedStorages === "function"
          ? repository.listConnectedStorages(auth.accountId)
          : Promise.resolve([]),
        typeof repository.listTrackedSeasonStates === "function"
          ? repository.listTrackedSeasonStates({ accountId: auth.accountId, connectedStorageId: null })
          : Promise.resolve([]),
      ]);
      const storage = storages.find((s) => s.id === token.s);
      if (!storage) return false;
      const matchingStates = allStates.filter(
        (st) =>
          st.title.tmdbId === scope.tmdbId &&
          st.title.type === scope.mediaType &&
          (scope.mediaType === "movie" || st.season.seasonNumber === scope.seasonNumber),
      );
      if (matchingStates.length === 0) return false;

      const seasonIds = [...new Set(matchingStates.map((st) => st.season.id))];
      const copies: EpisodeCopy[] = repository.listEpisodeCopiesForSeasons
        ? await repository.listEpisodeCopiesForSeasons(seasonIds)
        : repository.listEpisodeCopies
          ? (await Promise.all(seasonIds.map((sid) => repository.listEpisodeCopies!(sid)))).flat()
          : [];
      const matchingCopy = copies.find(
        (entry) =>
          entry.fileStatus !== "missing_on_drive" &&
          entry.storageId === token.s &&
          entry.fileIds.includes(token.m) &&
          (scope.mediaType === "movie" || entry.episodeCode === scope.episodeCode),
      );
      if (!matchingCopy) return false;
      if ((matchingCopy.subtitleFiles ?? []).some((subtitle) => subtitle.fileId === token.f)) {
        return true;
      }

      const dirState =
        matchingStates.find(
          (st) =>
            st.season.id === matchingCopy.trackedSeasonId &&
            st.connectedStorageId === token.s &&
            st.season.storageDirectoryId.trim().length > 0,
        ) ??
        matchingStates.find(
          (st) => st.connectedStorageId === token.s && st.season.storageDirectoryId.trim().length > 0,
        );
      if (!dirState || storage.status !== "active") return false;
      try {
        const tree = await listCachedDriveDirectoryTree({
          storage,
          directoryId: dirState.season.storageDirectoryId.trim(),
          signal: mediaSignal(getWorkflowRepository(), request.signal),
        });
        if (!tree || tree.length === 0) return false;
        const discovered = discoverCopyDirectoryMetadata({
          tree,
          videoFileId: token.m,
          kind: scope.mediaType === "movie" ? "movie" : "episode",
          ...(scope.mediaType !== "movie"
            ? { seasonNumber: scope.seasonNumber, episodeCode: matchingCopy.episodeCode }
            : {}),
          boundSubtitleFileIds: matchingCopy.subtitleFiles?.map((f) => f.fileId) ?? [],
          bindingSource: matchingCopy.bindingSource ?? null,
        });
        return discovered.subtitles.some((s) => s.fileId === token.f);
      } catch {
        return false;
      }
    };

    if (!(await verifyDriveSubtitleOwnership())) {
      return NextResponse.json({ error: "字幕不存在" }, { status: 404, headers: SUBTITLE_NO_STORE });
    }

    const settingKey = subtitleDefaultsSettingKey(scope.mediaType, scope.tmdbId);
    const lockKey = `${auth.accountId}::${settingKey}`;
    const updated = await serializeSubtitleDefaultsWrite(lockKey, async () => {
      if (signal?.aborted) return false;
      if (!(await verifyDriveSubtitleOwnership())) return false;
      if (signal?.aborted) return false;
      const defaults = parseSubtitleDefaultsMap(await repository.getAccountSetting(auth.accountId, settingKey));
      const scopeKey = normalizeSubtitleScopeKey(scope.seasonNumber, scope.episodeCode);
      if (isDefault) defaults[scopeKey] = trimmed;
      else if (defaults[scopeKey] === trimmed) delete defaults[scopeKey];
      if (signal?.aborted) return false;
      await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(defaults));
      if (isDefault && !signal?.aborted) session?.setDefault({ accountId: auth.accountId, ...scope }, scopeKey);
      return true;
    });
    return updated
      ? NextResponse.json({ ok: true, id: trimmed, isDefault }, { status: 200, headers: SUBTITLE_NO_STORE })
      : NextResponse.json({ error: "字幕不存在" }, { status: 404, headers: SUBTITLE_NO_STORE });
  }
  if (
    typeof repository.getAccountSetting !== "function" ||
    typeof repository.setAccountSetting !== "function"
  ) {
    return NextResponse.json(
      { error: "当前存储不支持设置默认字幕" },
      { status: 501, headers: SUBTITLE_NO_STORE },
    );
  }
  const reqSignal = mediaSignal(repository, request.signal);
  const record = repository.getLocalSubtitleById
    ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
    : null;
  if (reqSignal.aborted) return subtitleError("partition_changed");
  if (!record) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const cinema = managedFor(repository);
  if (cinema?.attached) {
    try {
      if (reqSignal.aborted) return subtitleError("partition_changed");
      if (!await cinema.preferSubtitle(record, isDefault, reqSignal)) return subtitleError("unavailable");
      if (signal?.aborted || reqSignal.aborted) return subtitleError("partition_changed");
      const scopeKey = normalizeSubtitleScopeKey(record.seasonNumber, record.episodeCode);
      if (isDefault) {
        session?.setDefault(record, scopeKey);
      } else {
        const settingKey = subtitleDefaultsSettingKey(record.mediaType, record.tmdbId);
        const lockKey = `${auth.accountId}::${settingKey}`;
        await serializeSubtitleDefaultsWrite(lockKey, async () => {
          if (reqSignal.aborted) return;
          const currentRaw = await repository.getAccountSetting(auth.accountId, settingKey);
          const nextMap = parseSubtitleDefaultsMap(currentRaw);
          if (nextMap[scopeKey] === record.id) {
            delete nextMap[scopeKey];
            if (!reqSignal.aborted) {
              await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(nextMap));
            }
          }
        }).catch(() => undefined);
      }
      return NextResponse.json({ ok: true, id: record.id, isDefault, scope: "cinema" }, { headers: SUBTITLE_NO_STORE });
    } catch (error) { return subtitleError(subtitleRequestFailure(error)); }
  }
  const settingKey = subtitleDefaultsSettingKey(record.mediaType, record.tmdbId);
  const lockKey = `${auth.accountId}::${settingKey}`;
  const updated = await serializeSubtitleDefaultsWrite(lockKey, async () => {
    if (signal?.aborted) return false;
    const currentRaw = await repository.getAccountSetting(auth.accountId, settingKey);
    const stillExists = repository.getLocalSubtitleById
      ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
      : null;
    if (!stillExists) {
      return false;
    }
    const nextMap = parseSubtitleDefaultsMap(currentRaw);
    const scopeKey = normalizeSubtitleScopeKey(stillExists.seasonNumber, stillExists.episodeCode);
    if (isDefault) {
      nextMap[scopeKey] = stillExists.id;
    } else if (nextMap[scopeKey] === stillExists.id) {
      delete nextMap[scopeKey];
    }
    if (signal?.aborted) return false;
    await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(nextMap));
    if (isDefault && !signal?.aborted) session?.setDefault(stillExists, scopeKey);
    return true;
  });

  if (!updated) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  return NextResponse.json(
    { ok: true, id: record.id, isDefault },
    { status: 200, headers: SUBTITLE_NO_STORE },
  );
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = managedFor(repository)?.signal;

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || (!SUBTITLE_ID_RE.test(trimmed) && !DRIVE_SUBTITLE_ID_RE.test(trimmed))) {
    return NextResponse.json({ error: "无效的字幕 ID" }, { status: 400, headers: SUBTITLE_NO_STORE });
  }
  if (trimmed.startsWith("dsub_")) {
    if (!decodeDriveSubtitleId(trimmed)) return NextResponse.json({ error: "无效的字幕 ID" }, { status: 400, headers: SUBTITLE_NO_STORE });
    return NextResponse.json({ error: "网盘随片字幕请在网盘中管理" }, { status: 409, headers: SUBTITLE_NO_STORE });
  }

  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
  }
  const temporary = managedFor(repository)?.subtitleSession;
  if (temporary?.remove(auth.accountId, trimmed)) {
    return NextResponse.json({ ok: true, id: trimmed }, { headers: SUBTITLE_NO_STORE });
  }
  const role = await getCinemaRole(auth.accountId, repository);
  if (role !== "host" && role !== "standalone") return subtitleError("restricted");
  if (signal?.aborted) return subtitleError("partition_changed");
  const deleted = await deleteLocalSubtitleFileAndRecord({
    ...subtitleRoot(repository), repository, signal,
    accountId: auth.accountId,
    id: trimmed,
  });
  if (!deleted) {
    return NextResponse.json(
      { error: "字幕不存在或已被删除" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  if (
    typeof repository.getAccountSetting === "function" &&
    typeof repository.setAccountSetting === "function"
  ) {
    const settingKey = subtitleDefaultsSettingKey(deleted.mediaType, deleted.tmdbId);
    const lockKey = `${auth.accountId}::${settingKey}`;
    await serializeSubtitleDefaultsWrite(lockKey, async () => {
      const nextMap = parseSubtitleDefaultsMap(
        await repository.getAccountSetting(auth.accountId, settingKey),
      );
      const scopeKey = normalizeSubtitleScopeKey(deleted.seasonNumber, deleted.episodeCode);
      if (nextMap[scopeKey] === deleted.id) {
        delete nextMap[scopeKey];
        await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(nextMap));
      }
    });
  }

  if (signal?.aborted) return subtitleError("partition_changed");
  wakeProgressSync(repository, auth.accountId);
  return NextResponse.json({ ok: true, id: deleted.id }, { headers: SUBTITLE_NO_STORE });
}
