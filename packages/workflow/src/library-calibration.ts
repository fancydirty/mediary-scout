import type { ConnectedStorage } from "./account-credentials.js";
import { INDEXED_VIDEO_RUN_ID, knownCopyQuality, resolveCopyQualityFromVideos, sameFileIdSet } from "./copy-resolution.js";
import { episodeCode, isMultipartBinding, supersedesLegacyFiles, type EpisodeCopy, type PackageTreeFile } from "./domain.js";
import { drivePacer } from "./drive-pacer.js";
import { protectedDirectoryIdsFor } from "./library-cleanup.js";
import { legacyMediaLibraryFolderName, tmdbIdFromMediaLibraryFolderName } from "./media-library-folder.js";
import {
  limitMapper,
  verifyPlaybackIndexMappings,
  type PlaybackIndexDirectoryMapper,
  type PlaybackIndexMapperInput,
} from "./playback-index-mapper.js";
import type { StorageExecutor } from "./ports.js";
import type { TrackedSeasonState } from "./repository.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";
import { getStorageBrand, isRegisteredStorageProvider } from "./storage-brands.js";
import type { VirtualEmbyBackfillScope } from "./virtual-emby-backfill.js";
import {
  getSubtitleFormatSpec,
  inferVideoContainerFromPath,
  isExtraOrTrailerPath,
  isSiblingOrSubtitleSubdir,
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  videoStemMatchSuffix,
} from "./virtual-emby-subtitles.js";

export interface CalibrationReader extends Pick<StorageExecutor, "listChildDirectories" | "listTree"> {
  probeInventoryFile?(input: { fileId: string; signal?: AbortSignal }): Promise<"present" | "missing" | "unknown">;
}

export interface CalibrationUpdate {
  seasonId: string;
  storageId: string;
  directoryId?: string;
  copies: EpisodeCopy[];
}

export interface CalibrationSummary {
  checked: number;
  folders: number;
  correctedFolders: number;
  indexed: number;
  removedFiles: number;
  reassigned: number;
  unresolved: number;
  uncertain: number;
  notes: string[];
}

export interface CalibrationInput {
  accountId: string;
  states: readonly TrackedSeasonState[];
  storages: readonly ConnectedStorage[];
  copies: readonly EpisodeCopy[];
  createReader: (drive: ConnectedStorage) => CalibrationReader;
  aliases?: (tmdbId: number) => Promise<Map<string, string>>;
  mapper?: PlaybackIndexDirectoryMapper | null;
  scope?: VirtualEmbyBackfillScope;
  rotation?: { day: number; limit: number };
  /** Max directory-visible Tianyi files probed per sweep for blacklist convergence (oldest verified first). */
  visibleProbeLimitPerDrive?: number;
  busy?: ReadonlySet<string>;
  signal?: AbortSignal;
  now: string;
  delayMs?: number;
  onProgress?: (checked: number, total: number) => void;
}

type Group = TrackedSeasonState[];
type Folder = { id: string; files: PackageTreeFile[] };
type Source = {
  storage: ConnectedStorage;
  locate(group: Group): Promise<Folder | null>;
  probe(id: string): Promise<"present" | "missing" | "unknown">;
};
const uniq = <T>(items: T[]) => [...new Set(items)];
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const movieCode = "S01E01";

export function selectCalibrationGroups(
  states: readonly TrackedSeasonState[],
  rotation?: CalibrationInput["rotation"],
) {
  const grouped = new Map<string, Group>();
  for (const row of states) {
    const group = grouped.get(row.season.id) ?? [];
    group.push(row);
    grouped.set(row.season.id, group);
  }
  const groups = [...grouped.values()]
    .filter((group) => history(group).size > 0)
    .sort((a, b) => a[0]!.season.id.localeCompare(b[0]!.season.id));
  if (!rotation || groups.length <= rotation.limit) return groups;
  const ongoing: Group[] = [],
    library: Group[] = [];
  for (const group of groups) {
    (group.some((s) => s.season.status === "active") ? ongoing : library).push(group);
  }
  const { day } = rotation;
  const budget = Math.max(2, rotation.limit);
  const current = Math.min(ongoing.length, Math.max(budget - library.length, Math.ceil(budget / 2)));
  function rotate(list: Group[], count: number) {
    return Array.from({ length: count }, (_, i) => list[(day * count + i) % list.length]!);
  }
  return [...rotate(ongoing, current), ...rotate(library, budget - current)];
}

function history(group: Group) {
  const known = new Set(group.flatMap((s) => s.episodes.filter((ep) => ep.obtained).map((ep) => ep.episodeCode)));
  if (group[0]!.title.type === "movie" && group.some((s) => s.season.status === "completed")) known.add(movieCode);
  return known;
}

function sourcesFor(input: CalibrationInput, storage: ConnectedStorage, titles: Map<string, Set<number>>): Source {
  const { rootCid, moviesCid, tvCid, animeCid, provider } = storage;
  const provisionRootId = isRegisteredStorageProvider(provider) ? getStorageBrand(provider).provisionRootId : "";
  const protectedIds = protectedDirectoryIdsFor({
    ...storage,
    provisionRootId,
    driveLabel: provider,
    storageId: storage.id,
  });
  const pace = drivePacer(provider);
  const memo = new Map<string, Promise<Array<{ id: string; name: string }>>>();
  let reader: CalibrationReader | undefined;
  let offline = false;
  let probes = 0;
  let previous = 0;
  async function read<T>(operation: (r: CalibrationReader) => Promise<T>) {
    if (offline) throw new Error("offline");
    const delay = (input.delayMs ?? 250) - (Date.now() - previous);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      return await pace(() => {
        input.signal?.throwIfAborted();
        previous = Date.now();
        reader ??= input.createReader(storage);
        return operation(reader);
      });
    } catch (err) {
      if (!reader || isBrandStorageAuthError(err)) offline = true;
      throw err;
    }
  }
  function children(id: string) {
    if (!memo.has(id))
      memo.set(
        id,
        read((r) => r.listChildDirectories(id)),
      );
    return memo.get(id)!;
  }
  function safeLeaf(id: string) {
    if (!id.trim() || protectedIds.has(id.trim()) || id.trim() === "-1") throw new Error("unsafe");
  }
  return {
    storage,
    async locate(group) {
      const { season, title } = group[0]!;
      const movie = title.type === "movie";
      const shelves = uniq((movie ? [moviesCid] : [tvCid, animeCid]).filter((v): v is string => !!v));
      if (!shelves.length) throw new Error("missing shelf");
      const legacy = legacyMediaLibraryFolderName(title);
      const matches: string[] = [];
      const parents = new Set<string>();
      for (const root of shelves) {
        if (!root.trim() || [rootCid, provisionRootId, "0", "-1", "-11"].includes(root.trim()))
          throw new Error("unsafe");
        for (const folder of await children(root)) {
          const tmdb = tmdbIdFromMediaLibraryFolderName(folder.name);
          if (tmdb !== title.tmdbId && (tmdb !== null || folder.name !== legacy)) continue;
          if (!tmdb && titles.get((movie ? "m" : "s") + legacy)?.size !== 1) throw new Error("ambiguous");
          safeLeaf(folder.id);
          parents.add(folder.id);
          if (parents.size > 1) throw new Error("ambiguous");
          if (movie) matches.push(folder.id);
          else {
            const seasonFolder = "Season " + String(season.seasonNumber).padStart(2, "0");
            for (const child of await children(folder.id)) {
              if (child.name !== seasonFolder) continue;
              safeLeaf(child.id);
              if (child.id === folder.id) throw new Error("unsafe");
              matches.push(child.id);
            }
          }
        }
      }
      const dirs = uniq(matches);
      if (dirs.length > 1) throw new Error("ambiguous");
      if (!dirs[0]) return null;
      const id = dirs[0];
      return { id, files: await read((r) => r.listTree({ directoryId: id, maxDepth: 6 })) };
    },
    async probe(fileId) {
      // A bad listing must not fan out into thousands of metadata requests.
      if (++probes > 32) return "unknown";
      return read(
        (r) =>
          r.probeInventoryFile?.({ fileId, ...(input.signal && { signal: input.signal }) }) ??
          Promise.resolve("unknown" as const),
      );
    },
  };
}

// Only a single explicit SxxEyy field is a machine-readable episode number.
// Free-form names go to the existing semantic mapper, never to a numeric guess.
function explicit(path: string) {
  const numbers = [...basename(path).matchAll(/(?:^|[^a-z0-9])S(\d{1,3})E(\d{1,4})(?=$|[^a-z0-9])/gi)];
  if (!numbers.length) return null;
  if (/S\d{1,3}E\d{1,4}(?:\s*[-~+&]\s*E?\d|[. _]E\d)/i.test(basename(path))) return "";
  if (numbers.length !== 1 || !Number(numbers[0]![1]) || !Number(numbers[0]![2])) return "";
  return episodeCode(Number(numbers[0]![1]), Number(numbers[0]![2]));
}

type Decision = { code: string; files: string[]; via: "explicit_name" | "directory_mapper" | "legacy" };
type Judge = {
  aliases(id: number): Promise<Map<string, string>>;
  map: PlaybackIndexDirectoryMapper;
};

function subtitleMatches(files: PackageTreeFile[], ids: string[], taken: Set<string>) {
  return files.filter(
    (f) =>
      !taken.has(f.providerFileId) &&
      f.sizeBytes <= MAX_VIRTUAL_EMBY_SUBTITLE_BYTES &&
      !!getSubtitleFormatSpec(f.path)?.isText &&
      !isExtraOrTrailerPath(f.path) &&
      ids.some((id) => {
        const video = files.find((v) => v.providerFileId === id);
        return (
          video &&
          isSiblingOrSubtitleSubdir(parent(video.path), parent(f.path)) &&
          videoStemMatchSuffix(basename(f.path), basename(video.path)) !== null
        );
      }),
  );
}

/** Resolve only gaps in previously acquired episodes. Never claim an unrelated
 * title or a future release just because it happens to be in a managed folder. */
async function attribute(input: {
  state: TrackedSeasonState;
  files: PackageTreeFile[];
  eligible: Set<string>;
  existing: EpisodeCopy[];
  protectedFiles: Set<string>;
  judge: Judge;
  signal?: AbortSignal;
}): Promise<Decision[]> {
  const { files, state, eligible, existing, judge, protectedFiles } = input;
  const mediaType = state.title.type;
  const episodes = new Map(existing.map((c) => [c.episodeCode, c]));
  const prior = new Map(existing.flatMap((c) => c.fileIds.map((id) => [id, c] as const)));
  const videos = files.filter(
    (f) =>
      f.providerFileId &&
      f.sizeBytes > 0 &&
      inferVideoContainerFromPath(f.path) &&
      (mediaType === "movie" || !isExtraOrTrailerPath(f.path)) &&
      !protectedFiles.has(f.providerFileId),
  );
  const targets = new Set(
    [...eligible].filter(
      (code) => !episodes.get(code)?.fileIds.length || episodes.get(code)?.fileStatus === "missing_on_drive",
    ),
  );
  if (!targets.size) return [];
  const assignments = new Map<string, Decision>();
  const accept = (code: string, id: string, via: Decision["via"]) => {
    if (!targets.has(code)) return;
    const d = assignments.get(code) ?? { code, files: [], via };
    if (!d.files.includes(id)) d.files.push(id);
    assignments.set(code, d);
  };
  const free: PackageTreeFile[] = [];
  const split = new Map<string, string>();
  const legacy = new Map(
    state.episodes.flatMap((ep) =>
      ep.obtained && !episodes.get(ep.episodeCode)?.fileIds.length
        ? ep.verifiedFileIds.map((id) => [id, ep.episodeCode] as const)
        : [],
    ),
  );
  let needsAliases = false;
  for (const f of videos) {
    const id = f.providerFileId;
    const owner = prior.get(id);
    if (mediaType === "movie") {
      if (!owner) free.push(f);
      continue;
    }
    const code = explicit(f.path);
    if (owner) {
      // Only split a legacy multi-file binding if a different, unequivocal
      // same-episode file stays in place. Never dislodge a user's chosen copy.
      if (
        owner.fileStatus === "missing_on_drive" ||
        owner.bindingSource === "agent" ||
        owner.bindingSource === "directory_mapper" ||
        owner.subtitleFiles?.length ||
        owner.fileIds.length < 2 ||
        code === owner.episodeCode
      )
        continue;
      if (
        !videos.some(
          (v) =>
            v.providerFileId !== id &&
            owner.fileIds.includes(v.providerFileId) &&
            explicit(v.path) === owner.episodeCode,
        )
      )
        continue;
      split.set(id, owner.episodeCode);
      needsAliases = true;
    }
    if (code && targets.has(code) && !owner) accept(code, id, "explicit_name");
    else if (code === null && legacy.has(id) && !owner) accept(legacy.get(id)!, id, "legacy");
    else if (
      code === null ||
      (code && !code.startsWith("S" + String(state.season.seasonNumber).padStart(2, "0") + "E"))
    ) {
      if (code) needsAliases = true;
      free.push(f);
    }
  }
  if (!free.length || targets.size === assignments.size) return [...assignments.values()];
  const aliases = needsAliases ? await judge.aliases(state.title.tmdbId) : new Map<string, string>();
  const remaining = new Set([...targets].filter((code) => !assignments.has(code)));
  const choices = new Map([...aliases].filter(([, code]) => remaining.has(code)));
  const candidates: PackageTreeFile[] = [];
  for (const f of free) {
    const code = mediaType === "movie" ? null : explicit(f.path);
    if (code) {
      const canonical = choices.get(code);
      if (canonical) accept(canonical, f.providerFileId, "explicit_name");
    } else if (!split.has(f.providerFileId) || choices.size) candidates.push(f);
  }
  const allowed = [...remaining].filter((code) => !assignments.has(code));
  if (!allowed.length || !candidates.length) return [...assignments.values()];

  const mapping: PlaybackIndexMapperInput = {
    title: state.title.title,
    year: state.title.year,
    originalTitle: state.title.originalTitle,
    mediaType,
    seasonNumber: state.season.seasonNumber,
    episodeCount: state.season.totalEpisodes,
    targetEpisodeCodes: [
      ...allowed,
      ...[...choices].filter(([, code]) => allowed.includes(code)).map(([alias]) => alias),
    ],
    episodeAliases: Object.fromEntries(choices),
    files: candidates.map((f) => ({
      id: f.providerFileId,
      name: basename(f.path).slice(0, 160),
      sizeBytes: f.sizeBytes,
      kind: "video",
    })),
  };
  const mapped = await judge.map(mapping, input.signal);
  for (const match of verifyPlaybackIndexMappings(mapping, mapped).accepted) {
    const canonical = choices.get(match.episodeCode) ?? match.episodeCode;
    for (const id of match.videoFileIds) {
      if (split.has(id) && !choices.has(match.episodeCode)) continue;
      accept(canonical, id, "directory_mapper");
    }
  }
  return [...assignments.values()];
}

function receipt(
  state: TrackedSeasonState,
  storageId: string,
  code: string,
  copies: EpisodeCopy[],
  now: string,
): EpisodeCopy {
  const other = copies.find((c) => c.episodeCode === code);
  return {
    trackedSeasonId: state.season.id,
    episodeCode: code,
    storageId,
    fileIds: [],
    quality: null,
    sizeBytes: null,
    runId: other?.runId || "library_calibration",
    recordedAt: other?.recordedAt || now,
  };
}

async function inspect(input: {
  source: Source;
  group: Group;
  local: TrackedSeasonState | undefined;
  folder: Folder | null;
  copies: EpisodeCopy[];
  eligible: Set<string>;
  protectedFiles: Set<string>;
  lost: Set<string>;
  visibleProbeTargets?: Set<string>;
  judge: Judge;
  now: string;
  signal?: AbortSignal;
  warn: (reason: string) => void;
}) {
  const { source, group, local, folder, copies, now, warn } = input;
  const storageId = source.storage.id;
  const state = local ?? { ...group[0]!, connectedStorageId: storageId, episodes: [] };
  const existing = copies.filter((c) => c.storageId === storageId);
  const next = new Map<string, EpisodeCopy>();
  const files = folder?.files ?? [];
  const found = new Map(files.map((f) => [f.providerFileId, f]));
  const original = new Map(existing.map((c) => [c.episodeCode, c]));
  const held = new Map(existing.flatMap((c) => c.fileIds.map((id) => [id, c.episodeCode] as const)));
  const listedSubs = new Set(existing.flatMap((c) => (c.subtitleFiles ?? []).map((f) => f.fileId)));
  let verified = false,
    removedFiles = 0,
    reassigned = 0;
  const update = (current: EpisodeCopy, ids: string[], extra: Partial<EpisodeCopy> = {}) => {
    const distinct = uniq(ids);
    const present = distinct.length > 0;
    const sizeBytes =
      present && distinct.every((id) => found.get(id)?.sizeBytes)
        ? distinct.reduce((sum, id) => sum + found.get(id)!.sizeBytes, 0)
        : current.sizeBytes;
    next.set(current.episodeCode, {
      ...current,
      ...extra,
      ...(present && current.runId === "virtual_emby_backfill" && extra.quality !== undefined
        ? { runId: INDEXED_VIDEO_RUN_ID } : {}),
      fileIds: present ? distinct : current.fileIds,
      sizeBytes,
      fileStatus: present ? "present" : "missing_on_drive",
      verifiedAt: now,
    });
  };
  const qualityFor = (ids: readonly string[]) =>
    resolveCopyQualityFromVideos(ids.map((id) => ({ path: found.get(id)?.path })));
  const owned = new Map(original);
  for (const ep of state.episodes) {
    if (!ep.obtained || !ep.verifiedFileIds.length) continue;
    const c = owned.get(ep.episodeCode);
    if (c && supersedesLegacyFiles(c)) continue;
    const additional = ep.verifiedFileIds.filter((id) => !!id && !held.has(id) && !input.protectedFiles.has(id));
    if (additional.length)
      owned.set(ep.episodeCode, {
        ...(c ?? receipt(state, storageId, ep.episodeCode, copies, now)),
        fileIds: uniq([...(c?.fileIds ?? []), ...additional]),
      });
  }
  // A missing folder, partial page or rename alone must never retire a source.
  for (const c of owned.values()) {
    const prior = original.get(c.episodeCode);
    if (!c.fileIds.length) continue;
    if (c.fileStatus === "missing_on_drive") {
      const restored: string[] = [];
      for (const id of c.fileIds) {
        if (!found.has(id) || input.protectedFiles.has(id)) continue;
        if ((await source.probe(id)) === "present") restored.push(id);
      }
      // Only explicit multipart bindings require the complete ordered sequence.
      // Legacy independent candidate lists may recover with surviving files.
      if (isMultipartBinding(c) ? restored.length === c.fileIds.length : restored.length > 0) {
        verified = true;
        const inferred = qualityFor(restored);
        const existingQuality = knownCopyQuality(c);
        const quality = sameFileIdSet(restored, c.fileIds) ? existingQuality ?? inferred : inferred;
        update(c, restored, { quality });
      }
      continue;
    }
    const retained: string[] = [];
    let removed = 0,
      unknown = false,
      visibleRefreshed = false;
    for (const id of c.fileIds) {
      if (!id) continue;
      if (found.has(id)) {
        // Directory-visible Tianyi files can still be download-blacklisted (`InfoSecurityError` / `inBlack=true`).
        // Re-verify a bounded rotating batch (oldest verifiedAt first) and require TWO non-cached "missing" verdicts.
        const probeKey = `${c.trackedSeasonId}\0${id}`;
        if (source.storage.provider === "tianyi" && input.visibleProbeTargets?.has(probeKey)) {
          const first = await source.probe(id);
          input.signal?.throwIfAborted();
          if (first === "missing") {
            const second = await source.probe(id);
            input.signal?.throwIfAborted();
            if (second === "missing") {
              removed++;
              continue;
            }
            if (second === "unknown") {
              unknown = true;
              warn("部分文件暂时无法核实");
            }
          } else if (first === "present") {
            visibleRefreshed = true;
          } else {
            unknown = true;
            warn("部分文件暂时无法核实");
          }
        }
        retained.push(id);
        verified = true;
        continue;
      }
      const evidence = await source.probe(id);
      input.signal?.throwIfAborted();
      if (evidence === "missing") removed++;
      else {
        retained.push(id);
        if (evidence === "unknown") {
          unknown = true;
          warn("部分文件暂时无法核实");
        }
      }
    }
    if (removed) {
      if (isMultipartBinding(c)) update(c, []);
      else update(c, retained, retained.length ? { quality: qualityFor(retained) } : {});
      removedFiles += removed;
    } else if (visibleRefreshed) {
      const inferred = qualityFor(retained);
      const priorQuality = knownCopyQuality(prior) ?? knownCopyQuality(c);
      const quality = prior && sameFileIdSet(retained, prior.fileIds) ? priorQuality ?? inferred : inferred;
      update(c, retained, { quality });
    } else if (!unknown && c !== prior) {
      const inferred = qualityFor(retained);
      const priorQuality = knownCopyQuality(prior);
      const quality = prior && sameFileIdSet(retained, prior.fileIds) ? priorQuality ?? inferred : inferred;
      update(c, retained, { bindingSource: prior?.bindingSource ?? "legacy", quality });
    } else if (!unknown && c === prior && !knownCopyQuality(c)) {
      const inferred = qualityFor(retained);
      if (inferred || (c.runId === "virtual_emby_backfill" && retained.every(id => found.has(id)))) {
        update(c, retained, { quality: inferred });
      }
    }
  }

  if (folder) {
    const filled = new Map(original);
    for (const [code, c] of next) filled.set(code, c);
    const decisions = await attribute({ ...input, files, state, existing: [...filled.values()] });
    for (const choice of decisions) {
      const prior = original.get(choice.code);
      const replacesLoss =
        filled.get(choice.code)?.fileStatus === "missing_on_drive" || input.lost.has(choice.code);
      let verifiedFiles = choice.files;
      if (replacesLoss) {
        // A new file ID after a deletion needs independent confirmation too.
        // Never re-use subtitles or quality claims from the deleted version.
        const verifiedIds: string[] = [];
        for (const id of choice.files) {
          const verdict = await source.probe(id);
          if (verdict === "present") verifiedIds.push(id);
          if (verdict === "unknown") warn("新版本暂时无法核实");
        }
        const needAll = isMultipartBinding({ fileIds: choice.files, bindingSource: choice.via });
        if (!verifiedIds.length || (needAll && verifiedIds.length !== choice.files.length)) continue;
        verifiedFiles = needAll ? choice.files : verifiedIds;
      }
      for (const id of verifiedFiles) {
        const oldCode = held.get(id);
        if (!oldCode || oldCode === choice.code) continue;
        const from = next.get(oldCode) ?? original.get(oldCode)!;
        const keep = from.fileIds.filter((f) => f !== id);
        if (!keep.length) throw new Error("unsafe split");
        update(from, keep, { quality: qualityFor(keep) });
        reassigned++;
      }
      const subs = subtitleMatches(files, verifiedFiles, listedSubs).map((f) => ({
        fileId: f.providerFileId,
        name: basename(f.path),
        sizeBytes: f.sizeBytes,
      }));
      subs.forEach((f) => listedSubs.add(f.fileId));
      const inferred = qualityFor(verifiedFiles);
      const preserveExisting = !replacesLoss && Boolean(prior) && sameFileIdSet(verifiedFiles, prior!.fileIds);
      const priorQuality = knownCopyQuality(prior);
      update(prior ?? receipt(state, storageId, choice.code, copies, now), verifiedFiles, {
        bindingSource: choice.via,
        quality: preserveExisting ? priorQuality ?? inferred : inferred,
        subtitleFiles: replacesLoss ? subs : [...(prior?.subtitleFiles ?? []), ...subs],
      });
      verified = true;
    }
  }
  const corrected = folder && verified && folder.id !== local?.season.storageDirectoryId;
  if (!next.size && !corrected) return null;
  const indexed = [...next.values()].filter(
    (c) =>
      c.fileStatus === "present" &&
      (!original.get(c.episodeCode)?.fileIds.length ||
        original.get(c.episodeCode)?.fileStatus === "missing_on_drive"),
  ).length;
  const change: CalibrationUpdate = {
    seasonId: state.season.id,
    storageId,
    ...(corrected ? { directoryId: folder.id } : {}),
    copies: [...next.values()],
  };
  return { change, indexed, removedFiles, reassigned };
}

export function unresolvedEpisodes(group: Group, copies: readonly EpisodeCopy[]) {
  const gaps = history(group);
  for (const copy of copies) {
    if (copy.fileIds.some(Boolean) || copy.fileStatus === "missing_on_drive") gaps.delete(copy.episodeCode);
  }
  for (const row of group)
    for (const ep of row.episodes)
      if (ep.obtained && ep.verifiedFileIds.some(Boolean)) gaps.delete(ep.episodeCode);
  return gaps;
}

/** No database or drive writes. The caller commits only when the inventory,
 * account, lease and host role still match the observed state. */
export async function planLibraryCalibration(input: CalibrationInput) {
  const { signal, scope, now } = input;
  const summary: CalibrationSummary = {
    checked: 0,
    folders: 0,
    correctedFolders: 0,
    indexed: 0,
    removedFiles: 0,
    reassigned: 0,
    unresolved: 0,
    uncertain: 0,
    notes: [],
  };
  const updates: CalibrationUpdate[] = [];
  const drives = input.storages.filter((s) => s.accountId === input.accountId && s.status === "active");
  const allowed = new Set(drives.map((s) => s.id));
  const known = input.states.filter(
    (s) => s.accountId === input.accountId && s.connectedStorageId && allowed.has(s.connectedStorageId),
  );
  const titles = new Map<string, Set<number>>();
  for (const s of known) {
    const key = (s.title.type === "movie" ? "m" : "s") + legacyMediaLibraryFolderName(s.title);
    if (!titles.has(key)) titles.set(key, new Set());
    titles.get(key)!.add(s.title.tmdbId);
  }
  const candidates = known.filter(
    (s) => !scope || (scope.tmdbId === s.title.tmdbId && scope.mediaType === s.title.type),
  );
  const groups = selectCalibrationGroups(candidates, input.rotation);
  const sources = drives.map((s) => sourcesFor(input, s, titles));
  const copiesBySeason = new Map<string, EpisodeCopy[]>();
  const claims = new Map<string, Map<string, string>>();
  const visibleProbeLimit = Math.max(0, Math.trunc(input.visibleProbeLimitPerDrive ?? 8));
  const tianyiCandidatesByDrive = new Map<string, Array<{ key: string; age: string }>>();
  for (const c of input.copies)
    if (allowed.has(c.storageId)) {
      if (!copiesBySeason.has(c.trackedSeasonId)) copiesBySeason.set(c.trackedSeasonId, []);
      copiesBySeason.get(c.trackedSeasonId)!.push(c);
      if (!claims.has(c.storageId)) claims.set(c.storageId, new Map());
      const onDrive = claims.get(c.storageId)!;
      for (const file of c.fileIds) onDrive.set(file, onDrive.has(file) ? "" : c.trackedSeasonId);
      const drive = drives.find((d) => d.id === c.storageId);
      if (visibleProbeLimit > 0 && drive?.provider === "tianyi" && c.fileStatus !== "missing_on_drive") {
        const age = c.verifiedAt ?? c.recordedAt ?? "";
        const bucket = tianyiCandidatesByDrive.get(c.storageId) ?? [];
        for (const file of c.fileIds) {
          if (file) bucket.push({ key: `${c.trackedSeasonId}\0${file}`, age });
        }
        tianyiCandidatesByDrive.set(c.storageId, bucket);
      }
    }
  const visibleProbeTargetsByDrive = new Map<string, Set<string>>();
  for (const [storageId, bucket] of tianyiCandidatesByDrive) {
    bucket.sort((a, b) => a.age.localeCompare(b.age) || a.key.localeCompare(b.key));
    const selected = new Set<string>();
    for (const item of bucket) {
      if (selected.size >= visibleProbeLimit) break;
      selected.add(item.key);
    }
    visibleProbeTargetsByDrive.set(storageId, selected);
  }

  for (const row of known) {
    const drive = row.connectedStorageId!;
    const onDrive = claims.get(drive) ?? new Map<string, string>();
    claims.set(drive, onDrive);
    for (const ep of row.episodes)
      if (ep.obtained) {
        for (const id of ep.verifiedFileIds) {
          const reserved = onDrive.get(id);
          if (!id || reserved === row.season.id) continue;
          onDrive.set(id, reserved === undefined ? row.season.id : "");
        }
      }
  }

  const aliases = new Map<number, Promise<Map<string, string>>>();
  const mapper = input.mapper ? limitMapper(input.mapper, signal) : null;
  const judge: Judge = {
    aliases(id) {
      if (!aliases.has(id)) aliases.set(id, input.aliases?.(id) ?? Promise.resolve(new Map()));
      return aliases.get(id)!;
    },
    async map(payload) {
      return (await mapper?.run(payload)) ?? [];
    },
  };
  let finished = 0;
  input.onProgress?.(0, groups.length);
  for (const group of groups) {
    signal?.throwIfAborted();
    const { title, season } = group[0]!;
    const label = title.type === "movie" ? title.title : title.title + " 第" + season.seasonNumber + "季";
    const notes = new Set<string>();
    if (input.busy?.has(season.id)) {
      notes.add("正在获取，下次再核对");
    } else {
      const copies = copiesBySeason.get(season.id) ?? [];
      const gaps = unresolvedEpisodes(group, copies);
      const lost = new Set(copies.filter((c) => c.fileStatus === "missing_on_drive").map((c) => c.episodeCode));
      for (const c of copies)
        if (c.fileStatus !== "missing_on_drive" && c.fileIds.length) lost.delete(c.episodeCode);
      const listed = new Map<string, Folder | null>();
      const firstUpdate = updates.length;
      const ordered = sources.map((source) => ({
        source,
        local: group.find((g) => g.connectedStorageId === source.storage.id),
      }));
      // Exhaust the known locations before looking on a different drive.
      for (const primary of [true, false]) {
        if (!primary && !gaps.size && !lost.size) break;
        const results = await Promise.all(
          ordered
            .filter((x) => !!x.local === primary)
            .map(async ({ source, local }) => {
              const storage = source.storage;
              const warn = (reason: string) => {
                notes.add(
                  (storage.label ||
                    (isRegisteredStorageProvider(storage.provider)
                      ? getStorageBrand(storage.provider).label
                      : "网盘")) +
                    " · " +
                    reason,
                );
              };
              try {
                const folder = await source.locate(group);
                signal?.throwIfAborted();
                if (!local && !folder) return;
                if (folder) summary.folders++;
                const eligible = new Set([...gaps, ...lost]);
                if (local) for (const code of history([local])) eligible.add(code);
                const held = claims.get(storage.id);
                const protectedFiles = new Set<string>();
                for (const f of folder?.files ?? []) {
                  const owner = held?.get(f.providerFileId);
                  if (owner !== undefined && owner !== season.id) protectedFiles.add(f.providerFileId);
                }
                const result = await inspect({
                  source,
                  group,
                  folder,
                  copies,
                  eligible,
                  lost,
                  protectedFiles,
                  ...(visibleProbeTargetsByDrive.get(storage.id)
                    ? { visibleProbeTargets: visibleProbeTargetsByDrive.get(storage.id)! }
                    : {}),
                  judge,
                  now,
                  warn,
                  local,
                  ...(signal && { signal }),
                });
                listed.set(storage.id, folder);
                return result;
              } catch (error) {
                signal?.throwIfAborted();
                warn(isBrandStorageAuthError(error) ? "网盘登录已失效" : "未能确认目录或文件归属，保留原记录");
              }
            }),
        );
        for (const result of results) {
          if (!result) continue;
          updates.push(result.change);
          summary.removedFiles += result.removedFiles;
          summary.indexed += result.indexed;
          summary.reassigned += result.reassigned;
          if (result.change.directoryId) summary.correctedFolders++;
          for (const c of result.change.copies) {
            if (c.fileIds.length) gaps.delete(c.episodeCode);
            if (c.fileStatus === "missing_on_drive") lost.add(c.episodeCode);
          }
        }
        if (lost.size) {
          const observed = new Map(copies.map((c) => [JSON.stringify([c.storageId, c.episodeCode]), c]));
          for (const u of updates.slice(firstUpdate)) {
            for (const c of u.copies) observed.set(JSON.stringify([c.storageId, c.episodeCode]), c);
          }
          for (const c of observed.values())
            if (c.fileStatus !== "missing_on_drive" && c.fileIds.length) lost.delete(c.episodeCode);
        }
      }
      // Old multi-drive runs sometimes saved the landing drive's folder on
      // an empty primary. Require positive evidence on the other drive too.
      for (const row of group) {
        const storageId = row.connectedStorageId!;
        const old = row.season.storageDirectoryId;
        if (
          !old ||
          !listed.has(storageId) ||
          listed.get(storageId)?.id === old ||
          updates.slice(firstUpdate).some((u) => u.storageId === storageId) ||
          row.episodes.some((e) => e.verifiedFileIds?.length) ||
          copies.some((c) => c.storageId === storageId && c.fileIds.length)
        )
          continue;
        const borrowed = [...listed].some(
          ([other, location]) =>
            other !== storageId &&
            location?.id === old &&
            location.files.some((f) =>
              copies.some(
                (c) =>
                  c.storageId === other &&
                  c.fileStatus !== "missing_on_drive" &&
                  c.fileIds.includes(f.providerFileId),
              ),
            ),
        );
        if (!borrowed) continue;
        updates.push({ seasonId: season.id, storageId, directoryId: listed.get(storageId)?.id ?? "", copies: [] });
        summary.correctedFolders++;
      }
      summary.unresolved += gaps.size;
      if (gaps.size) notes.add(title.type === "movie" ? "尚未确认片源" : "仍有 " + gaps.size + " 集没有确认片源");
      summary.checked++;
    }
    if (notes.size) {
      summary.uncertain++;
      if (summary.notes.length < 50) summary.notes.push(label + " · " + [...notes].join("，"));
    }
    input.onProgress?.(++finished, groups.length);
  }
  signal?.throwIfAborted();
  return { summary, updates, total: groups.length };
}
