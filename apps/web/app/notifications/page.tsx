import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { collapseToRanges } from "../../lib/episode-ranges";
import {
  ArrowRight,
  Bell,
  CalendarClock,
  CheckCircle2,
  CircleSlash,
  Clock3,
  DownloadCloud,
  Film,
  Layers,
  PartyPopper,
  Repeat,
  RotateCcw,
  Sparkles,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import type { NotificationEvent, NotificationReportStatus } from "@media-track/workflow";
import { getStorageBrand, isRegisteredStorageProvider, landedSize } from "@media-track/workflow";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { getHasSpaceAttention } from "../../lib/cinema-library";
import { NotificationsSeenMarker } from "../../components/notifications-seen-marker";
import { DemoSessionNotifications } from "../../components/demo-session-notifications";
import { CinemaShell } from "../../components/cinema-shell";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
  resolveGlobalWorkspace,
} from "../../lib/workflow-runtime";

type Tone = "green" | "indigo" | "amber" | "muted";

const kindIcon: Record<string, { tone: Tone; icon: typeof Bell }> = {
  series_initialized: { tone: "green", icon: Layers },
  package_initialized: { tone: "green", icon: Film },
  tracking_initialized: { tone: "indigo", icon: DownloadCloud },
  episodes_restored: { tone: "indigo", icon: DownloadCloud },
  tracking_completed: { tone: "green", icon: PartyPopper },
  already_current: { tone: "muted", icon: CheckCircle2 },
  no_coverage: { tone: "amber", icon: CircleSlash },
  transfer_failed: { tone: "amber", icon: XCircle },
  replacement_done: { tone: "indigo", icon: Repeat },
  foreign_work_detected: { tone: "amber", icon: Film },
};

const statusMeta: Record<NotificationReportStatus, { label: string; tone: Tone; icon: typeof Bell }> = {
  complete: { label: "已完结", tone: "green", icon: CheckCircle2 },
  acquired: { label: "已入库", tone: "green", icon: CheckCircle2 },
  airing: { label: "追更中", tone: "indigo", icon: Clock3 },
  partial: { label: "有缺集", tone: "amber", icon: TriangleAlert },
  no_coverage: { label: "暂无资源", tone: "amber", icon: CircleSlash },
  failed: { label: "获取失败", tone: "amber", icon: XCircle },
  retrying: { label: "重试中", tone: "indigo", icon: RotateCcw },
  replaced: { label: "已换源", tone: "green", icon: Repeat },
};

function formatNotificationFailureReason(raw: string): string {
  const normalized = raw
    .replace(/设置\s*→\s*网盘连接/g, "设置 → 网盘")
    .replace(/「网盘连接」/g, "「设置 → 网盘」")
    .trim();
  if (!normalized) return normalized;

  const looksLikeRawSdkError =
    /failed after \d+ attempts|last error:|provider returned error|ai_retryerror|ai_apicallerror|invalid json response|no output generated|headers timeout|fetch failed|econnrefused|econnreset|etimedout|enotfound|bad gateway|service unavailable|too many requests|\bhttp\s*(?:401|403|429|500|502|503|504)\b|\bstatus\s*(?:401|403|429|500|502|503|504)\b/i.test(
      normalized,
    );
  if (!looksLikeRawSdkError) return normalized;

  if (/\b429\b|too many requests|rate\s*limit|quota/i.test(normalized)) {
    return "AI 模型请求触发限流或配额不足，请稍后重试或在「设置 → AI 与服务」检查模型配置";
  }
  if (/\b(?:401|403)\b|unauthorized|invalid.*api[_\s-]?key|authentication/i.test(normalized)) {
    return "AI 模型鉴权失败，请前往「设置 → AI 与服务」核对 API Key";
  }
  if (/\b(?:500|502|503|504)\b|bad gateway|service unavailable|overloaded/i.test(normalized)) {
    return "AI 模型或上游服务暂时不可用，系统将在下次巡检自动重试";
  }
  if (/timeout|timed out|aborterror|etimedout|headers timeout/i.test(normalized)) {
    return "上游服务响应超时，请稍后重试";
  }
  if (/econnrefused|econnreset|enotfound|fetch failed|network/i.test(normalized)) {
    return "网络连接暂时波动，请稍后重试";
  }
  return "AI 模型接口返回异常，请稍后重试或在「设置 → AI 与服务」切换更稳定的模型";
}

function iconCircleToneClass(tone: Tone): string {
  switch (tone) {
    case "green":
      return "border-[color-mix(in_oklch,var(--m2-ok)_36%,transparent)] bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]";
    case "amber":
      return "border-[var(--m2-warn)]/35 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]";
    case "indigo":
      return "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]";
    default:
      return "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]";
  }
}

function statusBadgeClass(tone: Tone): string {
  switch (tone) {
    case "green":
      return "m2-badge m2-badge-ok";
    case "amber":
      return "m2-badge m2-badge-warn";
    default:
      return "m2-badge";
  }
}

// `searchParams` (the active drive `?w`) is a dynamic input + a DB read; reading it
// inside a Suspense boundary lets the static app shell prerender instead of the
// whole route blocking on it (cacheComponents "blocking-route"). Mirrors page.tsx.
export default function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  return (
    <Suspense fallback={<NotificationsShell />}>
      <NotificationsSurface searchParams={searchParams} />
    </Suspense>
  );
}

function NotificationsShell() {
  return (
    <CinemaShell active="spaces">
      <div className="m2-container" aria-busy="true">
        <FeedSkeleton />
      </div>
    </CinemaShell>
  );
}

async function NotificationsSurface({ searchParams }: { searchParams: Promise<{ w?: string }> }) {
  await connection();
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  const hasSpaceAttention = await getHasSpaceAttention(workspace.activeStorageId).catch(() => false);
  const spacesHealthHref = workspace.activeStorageId
    ? `/spaces?space=health&w=${encodeURIComponent(workspace.activeStorageId)}`
    : "/spaces?space=health";

  return (
    <CinemaShell
      active="spaces"
      storageId={workspace.activeStorageId}
      hasSpaceAttention={hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <div className="m2-container">
        <NotificationsSeenMarker />
        <div className="mx-auto mb-6 flex w-full max-w-[860px] flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="m2-display m-0 mb-1.5 text-2xl font-semibold text-[var(--m2-ink)]">
              片源动态记录
            </h1>
            <p className="m-0 text-sm leading-relaxed text-[var(--m2-ink-2)]">
              近 7 天的入库、追更与异常完整记录。日常待确认项可在「空间 → 片源巡检」集中处理。
            </p>
          </div>
          <Link
            href={spacesHealthHref}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-4 text-xs font-medium text-[var(--m2-ink)] no-underline transition hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-3)]"
          >
            <Sparkles size={13} className="text-[var(--m2-accent-text)]" aria-hidden />
            前往片源巡检
            <ArrowRight size={13} aria-hidden />
          </Link>
        </div>

        <div className="mx-auto w-full max-w-[860px]">
          <DemoSessionNotifications />
          <Suspense fallback={<FeedSkeleton />}>
            <NotificationFeed connectedStorageId={workspace.connectedStorageId} />
          </Suspense>
        </div>
      </div>
    </CinemaShell>
  );
}

async function NotificationFeed({ connectedStorageId }: { connectedStorageId: string | null }) {
  // SQLite reads + "today/yesterday" labels are request-time work; declare it
  // so the PPR shell stays static and this hole streams per request.
  await connection();
  const repository = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  await ensureDemoSeeded(repository);
  const notifications = await repository.listNotifications({
    limit: 100,
    accountId,
    connectedStorageId,
    // Only the last 7 days — old notifications shouldn't pile up forever.
    since: notificationWindowSince(),
  });

  // Poster backfill: older notifications predate report.posterPath. Source the
  // poster from the still-tracked title (by tmdbId, then name) so cards show a
  // real poster instead of nothing.
  const trackedStates = await repository.listTrackedSeasonStates({ accountId, connectedStorageId });
  const storages = await repository.listConnectedStorages(accountId);
  const driveLabelById = new Map<string, string>();
  for (const s of storages) {
    const nickname = s.label?.trim();
    const brandName = isRegisteredStorageProvider(s.provider)
      ? getStorageBrand(s.provider).label.replace(/\s*(?:网盘|云盘)$/, "")
      : s.provider;
    driveLabelById.set(s.id, nickname || brandName);
  }
  const posterByTmdb = new Map<number, string>();
  const posterByName = new Map<string, string>();
  for (const state of trackedStates) {
    if (state.title.posterPath) {
      posterByTmdb.set(state.title.tmdbId, state.title.posterPath);
      posterByName.set(state.title.title, state.title.posterPath);
    }
  }
  const fallbackPoster = (report: { posterPath?: string | null; tmdbId?: number; titleName: string }): string | null =>
    report.posterPath ??
    (report.tmdbId != null ? posterByTmdb.get(report.tmdbId) : undefined) ??
    posterByName.get(report.titleName) ??
    null;

  if (notifications.length === 0) {
    return (
      <div className="m2-card flex flex-col items-center py-14 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
          <Bell size={20} aria-hidden />
        </div>
        <strong className="text-sm font-semibold text-[var(--m2-ink)]">还没有任何记录</strong>
        <span className="mt-1.5 text-xs text-[var(--m2-ink-3)]">
          发起获取或等待例行检查后，这里会按日期展示完整结果。
        </span>
      </div>
    );
  }

  const days = buildDays(notifications);
  return (
    <section className="flex flex-col gap-7">
      {days.map((day) => (
        <section className="flex flex-col gap-3" key={day.dateKey}>
          <header className="flex flex-wrap items-baseline justify-between gap-2 px-1">
            <span className="text-sm font-semibold text-[var(--m2-ink)]">{day.dayLabel}</span>
            <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{day.summary}</span>
          </header>
          <div className="flex flex-col gap-3">
            {day.blocks.map((block) =>
              block.type === "routine" ? (
                <RoutineCard key={block.id} items={block.items} time={block.time} />
              ) : (
                <NotificationCard
                  key={block.id}
                  notification={block.notification}
                  fallbackPoster={
                    block.notification.report ? fallbackPoster(block.notification.report) : null
                  }
                  fallbackDriveLabel={
                    block.notification.connectedStorageId
                      ? driveLabelById.get(block.notification.connectedStorageId) ?? null
                      : null
                  }
                />
              ),
            )}
          </div>
        </section>
      ))}
    </section>
  );
}

/** One acquisition/tracking event — its own separated card. */
function NotificationCard({
  notification,
  fallbackPoster = null,
  fallbackDriveLabel = null,
}: {
  notification: NotificationEvent;
  fallbackPoster?: string | null;
  fallbackDriveLabel?: string | null;
}) {
  const icon = kindIcon[notification.kind] ?? { tone: "muted" as Tone, icon: Bell };
  const KindIcon = icon.icon;
  const report = notification.report;

  // Legacy / report-less events (foreign work, old plain records).
  if (!report) {
    return (
      <article
        className="m2-card flex flex-col gap-2.5 p-4 sm:p-5"
        data-created-at={notification.createdAt}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border ${iconCircleToneClass(icon.tone)}`}
          >
            <KindIcon size={14} aria-hidden />
          </span>
          <strong className="min-w-0 flex-1 break-words text-sm font-semibold text-[var(--m2-ink)]">
            {notification.title}
          </strong>
          <time className="m2-tabular shrink-0 text-xs text-[var(--m2-ink-3)]" dateTime={notification.createdAt}>
            {timeLabel(notification.createdAt)}
          </time>
        </div>
        <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          {formatNotificationFailureReason(notification.body)}
        </p>
        {notification.kind === "foreign_work_detected" ? (
          <div className="pt-1">
            <Link
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] px-3.5 text-xs font-medium text-[var(--m2-accent-text)] no-underline transition hover:border-[var(--m2-accent)]"
              href={`/foreign-work/${encodeURIComponent(notification.workflowRunId)}`}
            >
              去处理
              <ArrowRight size={12} aria-hidden />
            </Link>
          </div>
        ) : null}
      </article>
    );
  }

  const status = statusMeta[report.status];
  const StatusIcon = status.icon;
  const heading = report.seasonLabel
    ? `${report.titleName} ${report.seasonLabel}`
    : report.year
      ? `${report.titleName} (${report.year})`
      : report.titleName;
  // A movie's only line is "已获取入库", which the "已入库" pill already conveys;
  // similarly a failed report's headline line is often "获取失败", already shown in
  // the "获取失败" badge — drop the duplicate while keeping specific reason lines.
  const lines =
    report.status === "acquired"
      ? []
      : report.status === "failed"
        ? report.lines.filter((line) => line.trim() !== status.label)
        : report.lines;
  const size = landedSize(report);
  let driveLabels: string[] = [];
  if (report.driveLabels && report.driveLabels.length > 0) {
    driveLabels = report.driveLabels;
  } else if (
    fallbackDriveLabel &&
    (report.status === "acquired" ||
      report.status === "complete" ||
      report.status === "airing" ||
      report.status === "partial" ||
      report.status === "replaced")
  ) {
    driveLabels = [fallbackDriveLabel];
  }
  const hasChips =
    report.newlyObtained.length > 0 ||
    report.realMissing.length > 0 ||
    Boolean(size) ||
    driveLabels.length > 0;
  // The same TMDB poster the push uses — a small thumbnail turns the row into a
  // proper media card (parity with the WeChat/Bark notification).
  const posterPath = report.posterPath ?? fallbackPoster;
  const posterUrl = tmdbImageUrl(posterPath, "w342");

  return (
    <article
      className="m2-card flex items-start gap-3.5 p-4 sm:gap-4 sm:p-5"
      data-created-at={notification.createdAt}
    >
      {posterUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className="h-[84px] w-[56px] shrink-0 rounded-xl border border-[var(--m2-rule-subtle)] object-cover"
          src={posterUrl}
          alt=""
          loading="lazy"
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${iconCircleToneClass(icon.tone)}`}
          >
            <KindIcon size={13} aria-hidden />
          </span>
          <strong className="min-w-0 break-words text-sm font-semibold text-[var(--m2-ink)]">
            {heading}
          </strong>
          <span className={`${statusBadgeClass(status.tone)} text-[11px]`}>
            <StatusIcon size={11} aria-hidden />
            {status.label}
          </span>
          <time
            className="m2-tabular ml-auto shrink-0 text-xs text-[var(--m2-ink-3)]"
            dateTime={notification.createdAt}
          >
            {timeLabel(notification.createdAt)}
          </time>
        </div>

        {lines.length > 0 ? (
          <div className="flex flex-col gap-1">
            {lines.map((line) => (
              <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]" key={line}>
                {formatNotificationFailureReason(line)}
              </p>
            ))}
          </div>
        ) : null}

        {hasChips ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-0.5">
            <ChipGroup label="本次新增" codes={report.newlyObtained} tone="ok" />
            <ChipGroup label="缺集" codes={report.realMissing} tone="warn" />
            {driveLabels.length > 0 ? (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-[11px] text-[var(--m2-ink-3)]">网盘</span>
                {driveLabels.map((dl) => (
                  <span
                    className="rounded-md border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-2 py-0.5 text-[11px] text-[var(--m2-ink-2)]"
                    key={dl}
                  >
                    {dl}
                  </span>
                ))}
              </span>
            ) : null}
            {size ? (
              <span className="m2-tabular inline-flex items-center gap-1.5 text-xs">
                <span className="text-[11px] text-[var(--m2-ink-3)]">{size.label}</span>
                <span className="rounded-md border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-2 py-0.5 text-[11px] text-[var(--m2-ink-2)]">
                  {size.value}
                </span>
              </span>
            ) : null}
          </div>
        ) : null}

        {report.selectionPreference ? (
          <details className="text-xs text-[var(--m2-ink-3)]">
            <summary className="cursor-pointer select-none hover:text-[var(--m2-ink-2)]">选源要求</summary>
            <p className="m2-card-subtle mt-2 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
              {report.selectionPreference}
            </p>
          </details>
        ) : null}
      </div>
    </article>
  );
}

function ChipGroup({
  label,
  codes,
  tone,
}: {
  label: string;
  codes: string[];
  tone: "ok" | "warn";
}) {
  if (codes.length === 0) {
    return null;
  }
  // Collapse contiguous episodes into ranges so a 164-episode acquisition is a few
  // tokens (E01–E164 · E170 · E175–E178), not 164 chips that stretch the card.
  const ranges = collapseToRanges(codes);
  const chipCls =
    tone === "ok"
      ? "border-[color-mix(in_oklch,var(--m2-ok)_36%,transparent)] bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]"
      : "border-[var(--m2-warn)]/35 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]";
  return (
    <span className="m2-tabular inline-flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-[11px] text-[var(--m2-ink-3)]">
        {label} {codes.length}
      </span>
      <span className="inline-flex flex-wrap gap-1">
        {ranges.map((range) => (
          <span className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${chipCls}`} key={range}>
            {range}
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * A scheduled sweep that found nothing to do for a set of shows collapses into a
 * single quiet "例行巡检" card that NAMES each show it checked (rather than a
 * "其余 N 部" count), with the current state of each.
 */
function RoutineCard({ items, time }: { items: NotificationEvent[]; time: string }) {
  return (
    <article className="m2-card p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span
          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${iconCircleToneClass("muted")}`}
        >
          <CalendarClock size={13} aria-hidden />
        </span>
        <strong className="text-sm font-semibold text-[var(--m2-ink)]">例行巡检</strong>
        <span className="m2-badge m2-tabular text-[11px]">
          <CheckCircle2 size={11} aria-hidden />
          {items.length} 项已最新
        </span>
        <time className="m2-tabular ml-auto shrink-0 text-xs text-[var(--m2-ink-3)]" dateTime={time}>
          {timeLabel(time)}
        </time>
      </div>
      <ul className="m-0 flex list-none flex-col divide-y divide-[var(--m2-rule-subtle)] p-0">
        {items.map((item) => {
          const report = item.report;
          const heading = report
            ? report.seasonLabel
              ? `${report.titleName} ${report.seasonLabel}`
              : report.titleName
            : item.title;
          const rawLine = report?.lines[0] ?? item.body;
          const line = rawLine ? formatNotificationFailureReason(rawLine) : "";
          return (
            <li
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-xs first:pt-0 last:pb-0"
              key={item.id}
            >
              <span className="font-medium text-[var(--m2-ink)]">{heading}</span>
              {line ? <span className="text-[var(--m2-ink-3)]">{line}</span> : null}
            </li>
          );
        })}
      </ul>
    </article>
  );
}

type Block =
  | { type: "event"; id: string; time: string; notification: NotificationEvent }
  | { type: "routine"; id: string; time: string; items: NotificationEvent[] };

interface DayGroup {
  dateKey: string;
  dayLabel: string;
  summary: string;
  blocks: Block[];
}

/**
 * Turn the flat notification log into day sections of separated, strictly
 * time-ordered cards:
 *  - every acquisition/tracking event becomes its own card;
 *  - duplicate same-day events for the same (title · season · kind) collapse to
 *    the latest one (re-running a sweep shouldn't show 校园之外 twice);
 *  - routine "nothing changed" checks fold into a single 例行巡检 card.
 */
function buildDays(notifications: NotificationEvent[]): DayGroup[] {
  const sorted = [...notifications].sort((a, b) => compareDesc(a.createdAt, b.createdAt));
  const dayMap = new Map<string, NotificationEvent[]>();
  for (const notification of sorted) {
    const key = dateKey(notification.createdAt);
    const list = dayMap.get(key) ?? [];
    list.push(notification);
    dayMap.set(key, list);
  }

  return [...dayMap.entries()].map(([key, items]) => {
    const routineRaw = items.filter((item) => item.kind === "already_current");
    const eventsRaw = items.filter((item) => item.kind !== "already_current");

    // One card per show per day: the latest milestone wins regardless of kind,
    // so "开始追踪" in the morning and "追踪完成" at night don't both show — only
    // the freshest state of 校园之外 survives.
    const blocks: Block[] = [];
    const eventSubjects = new Set<string>();
    for (const notification of eventsRaw) {
      const subject = subjectKey(notification);
      if (eventSubjects.has(subject)) continue; // sorted desc → first seen is latest
      eventSubjects.add(subject);
      blocks.push({ type: "event", id: notification.id, time: notification.createdAt, notification });
    }

    // Routine checks only cover shows that didn't already get an event card today
    // (no point listing 抽烟 in 例行巡检 when its own card already states its state).
    const seenRoutine = new Set<string>();
    const routineItems: NotificationEvent[] = [];
    for (const notification of routineRaw) {
      const subject = subjectKey(notification);
      if (eventSubjects.has(subject) || seenRoutine.has(subject)) continue;
      seenRoutine.add(subject);
      routineItems.push(notification);
    }
    if (routineItems.length > 0) {
      blocks.push({ type: "routine", id: `routine_${key}`, time: routineItems[0]!.createdAt, items: routineItems });
    }

    blocks.sort((a, b) => compareDesc(a.time, b.time));
    return {
      dateKey: key,
      dayLabel: dayLabel(key),
      summary: daySummary(blocks),
      blocks,
    };
  });
}

/** Identity of the show a notification is about — kind-independent, so all of a
 *  day's events for one season collapse to its latest milestone. */
function subjectKey(notification: NotificationEvent): string {
  const name = notification.report?.titleName ?? notification.title;
  const season = notification.report?.seasonLabel ?? "";
  return `${name}|${season}`;
}

function compareDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

function dateKey(iso: string): string {
  return new Date(iso).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

function dayLabel(key: string): string {
  const today = dateKey(new Date().toISOString());
  const yesterday = dateKey(new Date(Date.now() - 86_400_000).toISOString());
  if (key === today) return "今天";
  if (key === yesterday) return "昨天";
  const [year, month, day] = key.split("-");
  const thisYear = today.split("-")[0];
  return year === thisYear ? `${Number(month)}月${Number(day)}日` : `${year}年${Number(month)}月${Number(day)}日`;
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function daySummary(blocks: Block[]): string {
  const eventBlocks = blocks.filter((block): block is Extract<Block, { type: "event" }> => block.type === "event");
  const newly = eventBlocks.reduce((sum, block) => sum + (block.notification.report?.newlyObtained.length ?? 0), 0);
  const failedCount = eventBlocks.filter(
    (block) =>
      block.notification.kind === "transfer_failed" || block.notification.report?.status === "failed",
  ).length;
  const noCoverage = eventBlocks.filter((block) => block.notification.kind === "no_coverage").length;
  const routine = blocks.find((block): block is Extract<Block, { type: "routine" }> => block.type === "routine");

  const parts: string[] = [`${eventBlocks.length} 项更新`];
  if (newly > 0) parts.push(`${newly} 集新增`);
  if (failedCount > 0) parts.push(`${failedCount} 项获取失败`);
  if (noCoverage > 0) parts.push(`${noCoverage} 项暂无资源`);
  if (routine) parts.push(`巡检 ${routine.items.length} 部`);
  return parts.join(" · ");
}

function FeedSkeleton() {
  return (
    <section className="mx-auto flex w-full max-w-[860px] flex-col gap-4">
      <div className="h-6 w-36 animate-pulse rounded-lg bg-[var(--m2-paper-1)]" />
      <div className="h-28 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
      <div className="h-28 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
      <div className="h-28 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
    </section>
  );
}
