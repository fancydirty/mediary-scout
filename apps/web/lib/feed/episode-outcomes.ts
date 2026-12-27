import type { NotificationEvent, TrackedSeasonState } from "@media-track/workflow";
import { collapseToRanges, parseDisplaySeasonNumber, reportedMissingEpisodes } from "../episode-ranges";
import { feedTitleKey } from "./artwork";
import type { EpisodeAirDateLookup, FeedTimelineDay, EnrichedEpisodeAirInfo } from "./feed-server-data";

const dateLabel = (iso: string) => `${Number(iso.slice(5, 7))}月${Number(iso.slice(8, 10))}日`;
const keyFor = (title: string, season: number, episode: number) => `${title}:s${season}:e${episode}`;

function formatGiB(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gib = bytes / (1024 ** 3);
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = bytes / (1024 ** 2);
  return `${Math.max(1, Math.round(mib))} MiB`;
}

function replaceLinkIds(notice: NotificationEvent): Set<string> {
  const ctx = notice.report?.replaceContext;
  const ids = new Set<string>();
  if (ctx?.requestId?.trim()) ids.add(`req:${ctx.requestId.trim()}`);
  if (ctx?.messageId?.trim()) ids.add(`msg:${ctx.messageId.trim()}`);
  if (ctx?.originRunId?.trim()) ids.add(`run:${ctx.originRunId.trim()}`);
  return ids;
}

function isReplaceNotice(notice: NotificationEvent): boolean {
  if (notice.report?.status === "no_coverage" || notice.kind === "no_coverage") {
    return Boolean(notice.report?.replaceContext);
  }
  return Boolean(
    notice.kind === "replacement_done" ||
      notice.report?.status === "replaced" ||
      notice.report?.replaceContext,
  );
}

function sameReplaceCause(miss: NotificationEvent, landed: NotificationEvent): boolean {
  const missCtx = miss.report?.replaceContext;
  const landedCtx = landed.report?.replaceContext;
  if (landedCtx?.originRunId && landedCtx.originRunId === miss.workflowRunId) return true;
  if (missCtx?.requestId && landedCtx?.requestId && missCtx.requestId === landedCtx.requestId) return true;
  if (missCtx?.messageId && landedCtx?.messageId && missCtx.messageId === landedCtx.messageId) return true;
  const a = replaceLinkIds(miss);
  const b = replaceLinkIds(landed);
  for (const id of a) if (b.has(id)) return true;
  return false;
}

export function formatReplaceOutcomeCopy(
  notice: NotificationEvent,
  opts?: {
    miss?: NotificationEvent | undefined;
    complete?: boolean | undefined;
  },
): string | null {
  const ctx = notice.report?.replaceContext;
  const miss = opts?.miss;
  const missCtx = miss?.report?.replaceContext;
  if (!ctx && !missCtx) {
    return null;
  }
  // Never infer that the original copy is still present from an older miss report;
  // default to "unverified" unless the current notice explicitly verified originalStatus.
  const mergedOriginalStatus = ctx?.originalStatus ?? "unverified";
  const mergedOriginalDrive = (
    ctx?.originalDriveLabel ??
    (mergedOriginalStatus === "present" ? missCtx?.originalDriveLabel : undefined) ??
    ""
  ).trim();
  const mergedOriginalSize = formatGiB(
    ctx?.originalSizeBytes ?? (mergedOriginalStatus === "present" ? missCtx?.originalSizeBytes : undefined),
  );
  const newDrive = (ctx?.newDriveLabel ?? notice.report?.driveLabels?.[0] ?? "").trim();
  const newSize = formatGiB(ctx?.newSizeBytes ?? notice.report?.totalBytes);
  const hasPending = ctx?.hasPending ?? missCtx?.hasPending ?? false;
  const withdrawn = ctx?.withdrawn ?? missCtx?.withdrawn ?? false;

  if (notice.report?.status === "no_coverage" || notice.kind === "no_coverage") {
    if (withdrawn) {
      if (mergedOriginalStatus === "present") {
        const origLabel = mergedOriginalDrive ? `${mergedOriginalDrive} 原版` : "原版";
        return `换源请求已撤回，${origLabel}仍可看。`;
      }
      return "换源请求已撤回，不会继续查找。";
    }
    const retrySuffix = hasPending ? "下次巡检继续找。" : "";
    if (mergedOriginalStatus === "present") {
      const origLabel = mergedOriginalDrive ? `${mergedOriginalDrive} 原版` : "原版";
      return `这次没找到更合适的版本，${origLabel}仍可看。${retrySuffix}`;
    }
    if (mergedOriginalStatus === "missing") {
      return `这次没找到合适版本，且原版当前不可用。${retrySuffix}`;
    }
    return `这次没找到更合适的版本，原版状态暂未核实。${retrySuffix}`;
  }

  if (
    notice.report?.status === "replaced" ||
    notice.report?.status === "partial" ||
    notice.kind === "replacement_done"
  ) {
    if (withdrawn) return "换源请求已撤回。";
    const caused = Boolean(miss && sameReplaceCause(miss, notice));
    const when = (ctx?.whenLabel?.trim() || (miss ? "上次" : "本次")).replace(/的$/, "");
    const partial =
      notice.report?.status === "partial" ||
      opts?.complete === false ||
      (notice.report?.realMissing?.length ?? 0) > 0;
    const actionLabel = partial ? "部分完成" : "已完成";
    let prefix = partial ? "换源部分完成。" : "换源已完成。";
    if (caused) {
      prefix = `${when}的换源请求${actionLabel}。`;
    } else if (partial) {
      prefix = "本次换源部分完成。";
    }
    const detailLine =
      partial
        ? notice.report?.lines?.find((l) => l.trim().includes("换好") || l.trim().includes("还在找") || l.trim().includes("未换"))?.trim()
        : undefined;
    const addedPart = detailLine
      ? detailLine
      : newDrive
        ? `${newDrive}新增 ${newSize ? `${newSize} ` : ""}版本`
        : `已新增 ${newSize ? `${newSize} ` : ""}版本`;
    if (mergedOriginalStatus === "present") {
      const origLabel = mergedOriginalDrive ? `${mergedOriginalDrive} 原版` : "原版";
      const origSize = mergedOriginalSize ? ` ${mergedOriginalSize}` : "";
      return `${prefix}${addedPart}，${origLabel}${origSize} 仍保留。`;
    }
    if (mergedOriginalStatus === "missing") {
      return `${prefix}${addedPart}，原版已不可用。`;
    }
    return `${prefix}${addedPart}，原版状态暂未核实。`;
  }

  return null;
}

// Only exact coordinates can reconcile a miss. Display ranges and ambiguous
// title-only notifications stay visible, but cannot resolve another receipt.
function position(code: string, season: number | null) {
  const match = /^(?:S(\d+))?E(\d+)$/i.exec(code.trim());
  if (!match) return null;
  const s = match[1] ? Number(match[1]) : season;
  const n = Number(match[2]);
  return s && n && Number.isSafeInteger(s) && Number.isSafeInteger(n) ? { s, n } : null;
}

interface Outcome {
  reported: Set<string>;
  lastMiss?: NotificationEvent;
  latestArrival?: NotificationEvent;
}

export function indexOutcomes(notices: readonly NotificationEvent[], dateOf: (at: string) => string | null) {
  const items = new Map<string, Outcome>();
  const resolved = new Map<string, NotificationEvent>();
  const previous = new Map<string, NotificationEvent>();
  const missing = new Map<string, string[]>();
  const pendingMisses = new Map<string, NotificationEvent[]>();
  const record = (key: string, date: string) => {
    const item: Outcome = items.get(key) ?? { reported: new Set<string>() };
    item.reported.add(date);
    items.set(key, item);
    return item;
  };
  // Input is newest first. Consume misses independently per request id in chronological order.
  for (let i = notices.length - 1; i >= 0; i--) {
    const notice = notices[i]!;
    const report = notice.report,
      date = dateOf(notice.createdAt);
    if (!report?.tmdbId || !report.mediaType || !date || notice.kind === "already_current") continue;
    const title = feedTitleKey(report.mediaType, report.tmdbId);
    const movie = report.mediaType === "movie";
    const season = parseDisplaySeasonNumber(report.seasonLabel);
    const keys = (codes: readonly string[] = []) =>
      codes.flatMap((code) => {
        const p = position(code, season);
        return p ? [keyFor(title, p.s, p.n)] : [];
      });
    const missed = reportedMissingEpisodes(report);
    const gaps = movie
      ? ["no_coverage", "failed", "retrying", "partial"].includes(report.status)
        ? [title]
        : []
      : keys(missed);
    const added = movie
      ? report.status === "acquired" || report.status === "replaced"
        ? [title]
        : []
      : keys(report.newlyObtained);
    if (gaps.length) {
      // An unparseable part of a batch prevents a blanket "all resolved".
      if (movie || gaps.length === missed.length) missing.set(notice.id, gaps);
      for (const key of gaps) {
        record(key, date).lastMiss = notice;
        const waits = pendingMisses.get(key) ?? [];
        waits.push(notice);
        pendingMisses.set(key, waits);
      }
    }
    const addedAt = Date.parse(notice.createdAt);
    const addedIsReplace = isReplaceNotice(notice);
    for (const key of added) {
      const item = record(key, date);
      item.latestArrival = notice;
      const waits = pendingMisses.get(key);
      if (!waits?.length) continue;
      const matched: NotificationEvent[] = [];
      const remaining: NotificationEvent[] = [];
      for (const candidate of waits) {
        const earlier = Date.parse(candidate.createdAt) < addedAt;
        const missIsReplace = isReplaceNotice(candidate);
        // Replace-request continuations require explicit causal linkage (requestId/messageId/originRunId).
        // Never infer causality across unrelated acquisitions or different requests solely by title/day.
        const causalOk = !(missIsReplace || addedIsReplace) || sameReplaceCause(candidate, notice);
        if (earlier && causalOk) {
          matched.push(candidate);
        } else {
          remaining.push(candidate);
        }
      }
      if (matched.length > 0) {
        previous.set(notice.id, matched[matched.length - 1]!);
        for (const m of matched) resolved.set(JSON.stringify([m.id, key]), notice);
        if (remaining.length > 0) {
          pendingMisses.set(key, remaining);
          item.lastMiss = remaining[remaining.length - 1]!;
        } else {
          pendingMisses.delete(key);
          delete item.lastMiss;
        }
      }
    }
  }
  return {
    items,
    previous,
    recoveryFor(id: string) {
      const gaps = missing.get(id);
      if (!gaps) return;
      const matches = gaps.map((key) => resolved.get(JSON.stringify([id, key])));
      if (matches.some((m) => !m)) return;
      return matches.sort((a, b) => b!.createdAt.localeCompare(a!.createdAt))[0];
    },
  };
}

export function recoveryNote(
  miss: NotificationEvent,
  landed: NotificationEvent,
  dateOf: (at: string) => string | null,
  timeOf: (at: string) => string | null,
  complete: boolean,
) {
  if (isReplaceNotice(miss) || isReplaceNotice(landed)) {
    const exact = formatReplaceOutcomeCopy(landed, { miss, complete });
    if (exact) return exact;
  }
  const first = dateOf(miss.createdAt),
    last = dateOf(landed.createdAt);
  const prefix = first && first !== last ? dateLabel(first) + " " : "";
  const reason =
    miss.kind === "no_coverage" || miss.report?.status === "no_coverage"
      ? "未找到合适片源"
      : miss.kind === "transfer_failed"
        ? "转存未成功"
        : "未能收齐";
  const result = landed.report?.mediaType === "movie" ? "已入库" : complete ? "已补齐" : "补到部分集数";
  return `${prefix}${timeOf(miss.createdAt)} ${reason}，${timeOf(landed.createdAt)} ${result}`;
}

interface Release {
  title: TrackedSeasonState["title"];
  season: number | null;
  episode: number | null;
  date: string | null;
  former: string | null;
  name: string | null;
  obtained: boolean;
  active: boolean;
  aired: boolean;
}

function relevantName(name: string | null, n: number, code: string) {
  const trimmed = name?.trim();
  if (
    !trimmed ||
    trimmed.toUpperCase() === code ||
    /^E\d+$/i.test(trimmed) ||
    /^episode\s*#?\s*\d+$/i.test(trimmed) ||
    /^第\s*\d+\s*[集话話回幕期]$/u.test(trimmed) ||
    /^S\d+E\d+$/i.test(trimmed) ||
    trimmed === String(n)
  )
    return "";
  return ` · ${trimmed}`;
}

export function populateReleaseCalendar(input: {
  states: readonly TrackedSeasonState[];
  lookup?: EpisodeAirDateLookup | undefined;
  days: ReadonlyMap<string, FeedTimelineDay>;
  history: ReturnType<typeof indexOutcomes>;
  today: string;
  dateOf: (at: string) => string | null;
}) {
  const { states, days, lookup, history, today, dateOf } = input;
  const releases = new Map<string, Release>();
  const active = new Map<string, TrackedSeasonState>();
  function include(
    state: TrackedSeasonState,
    n: number | null,
    obtained: boolean,
    aired: boolean,
    date: string | null,
    name: string | null,
  ) {
    const { title, season } = state;
    const id = feedTitleKey(title.type, title.tmdbId);
    const key = n === null ? id : keyFor(id, season.seasonNumber, n);
    const cached = lookup?.get(key);
    const meta: EnrichedEpisodeAirInfo | undefined = typeof cached === "string" ? { airDate: cached } : cached;
    const prev = releases.get(key);
    const prior = meta?.previousAirDate;
    releases.set(key, {
      title: prev?.title.posterPath ? prev.title : title,
      season: n === null ? null : season.seasonNumber,
      episode: n,
      date: prior ? (meta?.airDate ?? null) : (meta?.airDate ?? date ?? prev?.date ?? null),
      former: prior ?? null,
      name: meta?.name ?? name ?? prev?.name ?? null,
      active: !!prev?.active || season.status === "active",
      obtained: !!prev?.obtained || obtained,
      aired: !!prev?.aired || aired || (!!meta?.confirmedAirDate && meta.confirmedAirDate <= today),
    });
  }
  for (const state of states) {
    const { title, season, episodes } = state;
    if (title.type === "movie") {
      include(
        state,
        null,
        episodes.some((ep) => ep.obtained),
        false,
        title.releaseDate?.slice(0, 10) ?? null,
        null,
      );
      continue;
    }
    if (season.status === "active") active.set(`tv:${title.tmdbId}:s${season.seasonNumber}`, state);
    for (const ep of episodes) {
      const p = position(ep.episodeCode, season.seasonNumber);
      if (!p || p.s !== season.seasonNumber) continue;
      include(state, p.n, ep.obtained, ep.airStatus === "aired", ep.airDate?.slice(0, 10) ?? null, ep.title);
    }
  }
  // Metadata can announce a new episode before the next inventory sweep.
  for (const key of lookup?.keys() ?? []) {
    if (releases.has(key)) continue;
    const match = /^(tv:\d+:s\d+):e(\d+)$/.exec(key);
    const state = match && active.get(match[1]!);
    if (state && match) include(state, Number(match[2]), false, false, null, null);
  }

  type Group = { release: Release; numbers: number[]; notes: Map<string, string[]>; obtained: boolean };
  const grouped = new Map<FeedTimelineDay, Map<string, Group>>();
  const add = (day: FeedTimelineDay | undefined, release: Release, note: string, obtained = false) => {
    if (!day) return;
    const byShow = grouped.get(day) ?? new Map<string, Group>();
    grouped.set(day, byShow);
    const key = `${feedTitleKey(release.title.type, release.title.tmdbId)}:s${release.season ?? 0}`;
    const group = byShow.get(key) ?? { release, numbers: [], notes: new Map<string, string[]>(), obtained: true };
    const codes = group.notes.get(note) ?? [];
    if (release.episode && release.season) {
      const code = `S${String(release.season).padStart(2, "0")}E${String(release.episode).padStart(2, "0")}`;
      codes.push(code);
      group.numbers.push(release.episode);
    }
    group.obtained &&= obtained;
    group.notes.set(note, codes);
    byShow.set(key, group);
  };

  for (const [key, release] of releases) {
    const { date, former, obtained, active: tracked, aired, episode } = release;
    const receipts = history.items.get(key);
    const arrived = receipts?.latestArrival ? dateOf(receipts.latestArrival.createdAt) : null;
    const missed = receipts?.lastMiss;
    const reportedToday = receipts?.reported.has(today);
    if (date && date > today) {
      add(days.get(date), release, episode ? "更新" : "院线 / 流媒体上映");
    }
    if (obtained || arrived) {
      if (date === today && !reportedToday && obtained) add(days.get(today), release, "已入库", true);
      if (date && arrived && date < arrived && !receipts?.reported.has(date)) {
        add(days.get(date), release, `${dateLabel(arrived)} 已入库`, obtained);
      }
      continue;
    }
    if (!tracked) continue;
    if (former && former <= today && days.has(former) && (!date || date > former)) {
      const label = date ? `延期至 ${dateLabel(date)}` : "排期待定";
      if (!receipts?.reported.has(former)) add(days.get(former), release, label);
      if (former !== today && !reportedToday && (!date || date > today)) add(days.get(today), release, label);
    }
    // Some sources only supply an aired count. Never manufacture an air date,
    // but do keep a known gap out of the "nothing new" group.
    if (!date || !days.has(date)) {
      const checked = days
        .get(today)
        ?.routineChecked.some(
          (row) =>
            row.tmdbId === release.title.tmdbId &&
            row.mediaType !== "movie" &&
            (!row.seasonLabel || parseDisplaySeasonNumber(row.seasonLabel) === release.season),
        );
      if (episode && (!date || date < today) && !reportedToday && !former && (missed || (aired && checked))) {
        add(days.get(today), release, missed ? "等待补齐" : "已播，等待获取");
      }
      continue;
    }
    if (date > today) continue;
    const waiting = episode === null ? "已到上映日，等待获取" : aired ? "已播，等待获取" : "尚未确认播出";
    if (date < today && !receipts?.reported.has(date)) add(days.get(date), release, waiting);
    if (!reportedToday) {
      const note = missed ? (missed.kind === "no_coverage" ? "暂未找到合适片源" : "等待补齐") : waiting;
      add(days.get(today), release, note);
    }
  }
  for (const [day, groups] of grouped) {
    const scheduledTitles = new Set<string>();
    for (const [key, group] of groups) {
      const { release, numbers, notes, obtained } = group;
      const { title, season } = release;
      scheduledTitles.add(feedTitleKey(title.type, title.tmdbId));
      const label = [...notes]
        .map(([note, codes]) => {
          if (!codes.length) return note;
          const range = collapseToRanges(codes).join(" · ");
          const name = numbers.length === 1 ? relevantName(release.name, numbers[0]!, codes[0]!) : "";
          return note === "已入库" || note === "更新" ? `${note} ${range}${name}` : `${range} · ${note}${name}`;
        })
        .join("，");
      day.scheduled.push({
        key: `${day.dateIso}:sched:${key}`,
        tmdbId: title.tmdbId,
        mediaType: title.type,
        title: title.title,
        posterPath: title.posterPath ?? null,
        label,
        obtained,
        playable: obtained && !day.isFuture,
        ...(season ? { seasonNumber: season } : {}),
        ...(numbers.length === 1 ? { episodeNumber: numbers[0]! } : {}),
      });
    }
    day.routineChecked = day.routineChecked.filter(
      (item) => !item.tmdbId || !scheduledTitles.has(feedTitleKey(item.mediaType, item.tmdbId)),
    );
  }
}
