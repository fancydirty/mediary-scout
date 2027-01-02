import {
  addUtcDays,
  PULSE_REMOTE_MODES,
  PULSE_SYNC_ROLES,
  type PulseArch,
  type PulseDriveProvider,
  type PulseErrorCode,
  type PulsePayloadV1,
  type PulsePlatform,
  type PulseRemoteAccessMode,
  type PulseSubsystem,
  type PulseSyncRole,
} from "./schema.js";

// Minimal ambient D1 types (intentionally not @cloudflare/workers-types so global DOM types stay clean).
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(
    statements: D1PreparedStatement[],
  ): Promise<Array<{ results?: unknown[]; meta?: { changes?: number } }>>;
}

export const MAX_DAILY_PULSE_UPDATES_PER_INSTALL = 24;

export interface FunnelStepMetric {
  step:
    | "active_opt_in"
    | "drive_connected"
    | "search_configured"
    | "llm_configured"
    | "library_populated"
    | "acquisition_succeeded"
    | "playback_succeeded";
  label: string;
  installs: number;
  pctOfTotal: number;
  pctOfPrevious: number;
}

export interface AdminOverviewReport {
  windowDays: 7 | 30;
  sinceDay: string;
  todayDay: string;
  generatedAt: string;
  summary: {
    activeInstalls: number;
    dauToday: number;
    dauYesterday: number;
  };
  dauSeries: Array<{ day: string; dau: number }>;
  funnel: FunnelStepMetric[];
  featureAdoption: {
    trackedSeasonsActive: { installs: number; pct: number };
    virtualEmbyEnabled: { installs: number; pct: number };
    subtitleKeyConfigured: { installs: number; pct: number };
    lanAuthEnabled: { installs: number; pct: number };
    remoteAccessModes: Array<{ mode: PulseRemoteAccessMode; installs: number; pct: number }>;
    syncRoles: Array<{ role: PulseSyncRole; installs: number; pct: number }>;
  };
  versions: Array<{ appVersion: string; installs: number; pct: number }>;
  platforms: Array<{ platform: PulsePlatform; arch: PulseArch; installs: number; pct: number }>;
  drives: Array<{ provider: PulseDriveProvider; installs: number; pct: number }>;
  topErrors: Array<{
    subsystem: PulseSubsystem;
    code: PulseErrorCode;
    totalCount: number;
    affectedInstalls: number;
  }>;
}

export interface PulseDb {
  upsertDailyPulseBatch(
    payload: PulsePayloadV1,
    nowIso: string,
  ): Promise<{ throttledByDailyCap: boolean }>;
  queryAdminOverview(days: 7 | 30, todayDay: string, nowIso: string): Promise<AdminOverviewReport>;
  pruneBeforeDay(cutoffDay: string): Promise<{ deletedPulses: number; deletedDrives: number; deletedErrors: number }>;
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

export function createD1PulseDb(d1: D1Database): PulseDb {
  return {
    async upsertDailyPulseBatch(payload, nowIso) {
      // HARD CIRCUIT BREAKER: ZERO `SELECT` queries on D1 during POST /v1/pulse.
      // Single atomic d1.batch([...]) RTT using primary-key UPSERTs only.
      const statements: D1PreparedStatement[] = [
        d1
          .prepare(
            `INSERT INTO daily_pulses (
              install_id, day, schema_version, app_version, platform, arch,
              drive_count, has_search_connector, has_llm_configured, has_subtitle_key,
              library_titles_bucket, tracked_seasons_bucket, virtual_emby_enabled,
              remote_access_mode, lan_auth_enabled, sync_role,
              playback_succeeded_24h, acquisition_succeeded_24h,
              flush_count, first_seen_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT (install_id, day) DO UPDATE SET
              app_version = excluded.app_version,
              platform = excluded.platform,
              arch = excluded.arch,
              drive_count = excluded.drive_count,
              has_search_connector = excluded.has_search_connector,
              has_llm_configured = excluded.has_llm_configured,
              has_subtitle_key = excluded.has_subtitle_key,
              library_titles_bucket = excluded.library_titles_bucket,
              tracked_seasons_bucket = excluded.tracked_seasons_bucket,
              virtual_emby_enabled = excluded.virtual_emby_enabled,
              remote_access_mode = excluded.remote_access_mode,
              lan_auth_enabled = excluded.lan_auth_enabled,
              sync_role = excluded.sync_role,
              playback_succeeded_24h = MAX(daily_pulses.playback_succeeded_24h, excluded.playback_succeeded_24h),
              acquisition_succeeded_24h = MAX(daily_pulses.acquisition_succeeded_24h, excluded.acquisition_succeeded_24h),
              flush_count = daily_pulses.flush_count + 1,
              updated_at = excluded.updated_at
            WHERE daily_pulses.flush_count < ?`,
          )
          .bind(
            payload.installId,
            payload.day,
            payload.schemaVersion,
            payload.appVersion,
            payload.platform,
            payload.arch,
            payload.funnel.driveProviders.length,
            payload.funnel.hasSearchConnector ? 1 : 0,
            payload.funnel.hasLlmConfigured ? 1 : 0,
            payload.funnel.hasSubtitleKey ? 1 : 0,
            payload.funnel.libraryTitlesBucket,
            payload.funnel.trackedSeasonsBucket,
            payload.funnel.virtualEmbyEnabled ? 1 : 0,
            payload.funnel.remoteAccessMode,
            payload.funnel.lanAuthEnabled ? 1 : 0,
            payload.funnel.syncRole,
            payload.funnel.playbackSucceeded24h ? 1 : 0,
            payload.funnel.acquisitionSucceeded24h ? 1 : 0,
            nowIso,
            nowIso,
            MAX_DAILY_PULSE_UPDATES_PER_INSTALL,
          ),
        d1
          .prepare(`DELETE FROM daily_pulse_drives WHERE day = ? AND install_id = ?`)
          .bind(payload.day, payload.installId),
      ];

      for (const provider of payload.funnel.driveProviders) {
        statements.push(
          d1
            .prepare(
              `INSERT OR IGNORE INTO daily_pulse_drives (day, install_id, provider) VALUES (?, ?, ?)`,
            )
            .bind(payload.day, payload.installId, provider),
        );
      }

      for (const err of payload.errors) {
        statements.push(
          d1
            .prepare(
              `INSERT INTO daily_error_counts (day, subsystem, code, install_id, count, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (day, subsystem, code, install_id) DO UPDATE SET
                 count = MAX(daily_error_counts.count, excluded.count),
                 updated_at = excluded.updated_at`,
            )
            .bind(payload.day, err.subsystem, err.code, payload.installId, err.count, nowIso),
        );
      }

      const results = await d1.batch(statements);
      const pulseChanges = results[0]?.meta?.changes ?? 1;
      return { throttledByDailyCap: pulseChanges === 0 };
    },

    async queryAdminOverview(days, todayDay, nowIso) {
      const sinceDay = addUtcDays(todayDay, -(days - 1));
      const yesterdayDay = addUtcDays(todayDay, -1);

      const [
        dauResult,
        funnelRow,
        latestSnapshotResult,
        drivesResult,
        errorsResult,
      ] = await Promise.all([
        d1
          .prepare(
            `SELECT day, COUNT(*) AS dau
             FROM daily_pulses
             WHERE day >= ? AND day <= ?
             GROUP BY day
             ORDER BY day ASC`,
          )
          .bind(sinceDay, todayDay)
          .all<{ day: string; dau: number }>(),
        d1
          .prepare(
            `SELECT
              COUNT(*) AS activeInstalls,
              COALESCE(SUM(driveConnected), 0) AS driveConnected,
              COALESCE(SUM(searchConfigured), 0) AS searchConfigured,
              COALESCE(SUM(llmConfigured), 0) AS llmConfigured,
              COALESCE(SUM(libraryPopulated), 0) AS libraryPopulated,
              COALESCE(SUM(acquisitionSucceeded), 0) AS acquisitionSucceeded,
              COALESCE(SUM(playbackSucceeded), 0) AS playbackSucceeded,
              COALESCE(SUM(trackedSeasonsActive), 0) AS trackedSeasonsActive,
              COALESCE(SUM(virtualEmbyEnabled), 0) AS virtualEmbyEnabled,
              COALESCE(SUM(subtitleKeyConfigured), 0) AS subtitleKeyConfigured,
              COALESCE(SUM(lanAuthEnabled), 0) AS lanAuthEnabled
             FROM (
              SELECT
                install_id,
                CASE WHEN MAX(drive_count) > 0 THEN 1 ELSE 0 END AS driveConnected,
                MAX(has_search_connector) AS searchConfigured,
                MAX(has_llm_configured) AS llmConfigured,
                CASE WHEN MAX(CASE WHEN library_titles_bucket != '0' THEN 1 ELSE 0 END) = 1 THEN 1 ELSE 0 END AS libraryPopulated,
                MAX(acquisition_succeeded_24h) AS acquisitionSucceeded,
                MAX(playback_succeeded_24h) AS playbackSucceeded,
                CASE WHEN MAX(CASE WHEN tracked_seasons_bucket != '0' THEN 1 ELSE 0 END) = 1 THEN 1 ELSE 0 END AS trackedSeasonsActive,
                MAX(virtual_emby_enabled) AS virtualEmbyEnabled,
                MAX(has_subtitle_key) AS subtitleKeyConfigured,
                MAX(lan_auth_enabled) AS lanAuthEnabled
              FROM daily_pulses
              WHERE day >= ? AND day <= ?
              GROUP BY install_id
             )`,
          )
          .bind(sinceDay, todayDay)
          .first<{
            activeInstalls: number;
            driveConnected: number;
            searchConfigured: number;
            llmConfigured: number;
            libraryPopulated: number;
            acquisitionSucceeded: number;
            playbackSucceeded: number;
            trackedSeasonsActive: number;
            virtualEmbyEnabled: number;
            subtitleKeyConfigured: number;
            lanAuthEnabled: number;
          }>(),
        d1
          .prepare(
            `SELECT p.app_version AS appVersion, p.platform AS platform, p.arch AS arch,
                    p.remote_access_mode AS remoteAccessMode, p.sync_role AS syncRole
             FROM daily_pulses p
             JOIN (
               SELECT install_id, MAX(day) AS maxDay
               FROM daily_pulses
               WHERE day >= ? AND day <= ?
               GROUP BY install_id
             ) latest ON p.install_id = latest.install_id AND p.day = latest.maxDay`,
          )
          .bind(sinceDay, todayDay)
          .all<{
            appVersion: string;
            platform: PulsePlatform;
            arch: PulseArch;
            remoteAccessMode: PulseRemoteAccessMode;
            syncRole: PulseSyncRole;
          }>(),
        d1
          .prepare(
            `SELECT provider, COUNT(DISTINCT install_id) AS installs
             FROM daily_pulse_drives
             WHERE day >= ? AND day <= ?
             GROUP BY provider
             ORDER BY installs DESC, provider ASC`,
          )
          .bind(sinceDay, todayDay)
          .all<{ provider: PulseDriveProvider; installs: number }>(),
        d1
          .prepare(
            `SELECT subsystem, code, SUM(count) AS totalCount, COUNT(DISTINCT install_id) AS affectedInstalls
             FROM daily_error_counts
             WHERE day >= ? AND day <= ?
             GROUP BY subsystem, code
             ORDER BY affectedInstalls DESC, totalCount DESC, subsystem ASC, code ASC
             LIMIT 25`,
          )
          .bind(sinceDay, todayDay)
          .all<{
            subsystem: PulseSubsystem;
            code: PulseErrorCode;
            totalCount: number;
            affectedInstalls: number;
          }>(),
      ]);

      const dauByDay = new Map<string, number>();
      for (const row of dauResult.results) {
        dauByDay.set(row.day, Number(row.dau));
      }
      const dauSeries: Array<{ day: string; dau: number }> = [];
      for (let offset = 0; offset < days; offset += 1) {
        const d = addUtcDays(sinceDay, offset);
        dauSeries.push({ day: d, dau: dauByDay.get(d) ?? 0 });
      }

      const activeInstalls = Number(funnelRow?.activeInstalls ?? 0);
      const rawSteps: Array<{
        step: FunnelStepMetric["step"];
        label: string;
        installs: number;
      }> = [
        { step: "active_opt_in", label: "活跃匿名诊断实例", installs: activeInstalls },
        { step: "drive_connected", label: "已连接至少 1 个网盘", installs: Number(funnelRow?.driveConnected ?? 0) },
        { step: "search_configured", label: "已配置搜索连接器或 Prowlarr", installs: Number(funnelRow?.searchConfigured ?? 0) },
        { step: "llm_configured", label: "已配置自有大模型", installs: Number(funnelRow?.llmConfigured ?? 0) },
        { step: "library_populated", label: "片库已有入库作品", installs: Number(funnelRow?.libraryPopulated ?? 0) },
        { step: "acquisition_succeeded", label: "24h 内成功获取过影片", installs: Number(funnelRow?.acquisitionSucceeded ?? 0) },
        { step: "playback_succeeded", label: "24h 内成功播放过影片", installs: Number(funnelRow?.playbackSucceeded ?? 0) },
      ];

      const funnel: FunnelStepMetric[] = rawSteps.map((item, idx) => {
        const prevInstalls = idx === 0 ? activeInstalls : rawSteps[idx - 1]!.installs;
        return {
          step: item.step,
          label: item.label,
          installs: item.installs,
          pctOfTotal: idx === 0 ? (activeInstalls > 0 ? 100 : 0) : roundPct(item.installs, activeInstalls),
          pctOfPrevious: idx === 0 ? (activeInstalls > 0 ? 100 : 0) : roundPct(item.installs, prevInstalls),
        };
      });

      const versionCounts = new Map<string, number>();
      const platformCounts = new Map<string, { platform: PulsePlatform; arch: PulseArch; installs: number }>();
      const remoteModeCounts = new Map<PulseRemoteAccessMode, number>();
      const syncRoleCounts = new Map<PulseSyncRole, number>();

      for (const row of latestSnapshotResult.results) {
        versionCounts.set(row.appVersion, (versionCounts.get(row.appVersion) ?? 0) + 1);
        const pKey = `${row.platform}:${row.arch}`;
        const existingP = platformCounts.get(pKey);
        if (existingP) {
          existingP.installs += 1;
        } else {
          platformCounts.set(pKey, { platform: row.platform, arch: row.arch, installs: 1 });
        }
        remoteModeCounts.set(row.remoteAccessMode, (remoteModeCounts.get(row.remoteAccessMode) ?? 0) + 1);
        syncRoleCounts.set(row.syncRole, (syncRoleCounts.get(row.syncRole) ?? 0) + 1);
      }

      const versions = [...versionCounts.entries()]
        .map(([appVersion, installs]) => ({
          appVersion,
          installs,
          pct: roundPct(installs, activeInstalls),
        }))
        .sort((a, b) => b.installs - a.installs || b.appVersion.localeCompare(a.appVersion));

      const platforms = [...platformCounts.values()]
        .map((item) => ({
          ...item,
          pct: roundPct(item.installs, activeInstalls),
        }))
        .sort(
          (a, b) =>
            b.installs - a.installs ||
            a.platform.localeCompare(b.platform) ||
            a.arch.localeCompare(b.arch),
        );

      const remoteAccessModes = PULSE_REMOTE_MODES.map((mode) => {
        const installs = remoteModeCounts.get(mode) ?? 0;
        return { mode, installs, pct: roundPct(installs, activeInstalls) };
      });

      const syncRoles = PULSE_SYNC_ROLES.map((role) => {
        const installs = syncRoleCounts.get(role) ?? 0;
        return { role, installs, pct: roundPct(installs, activeInstalls) };
      });

      const drives = drivesResult.results.map((row) => ({
        provider: row.provider,
        installs: Number(row.installs),
        pct: roundPct(Number(row.installs), activeInstalls),
      }));

      const topErrors = errorsResult.results.map((row) => ({
        subsystem: row.subsystem,
        code: row.code,
        totalCount: Number(row.totalCount),
        affectedInstalls: Number(row.affectedInstalls),
      }));

      return {
        windowDays: days,
        sinceDay,
        todayDay,
        generatedAt: nowIso,
        summary: {
          activeInstalls,
          dauToday: dauByDay.get(todayDay) ?? 0,
          dauYesterday: dauByDay.get(yesterdayDay) ?? 0,
        },
        dauSeries,
        funnel,
        featureAdoption: {
          trackedSeasonsActive: {
            installs: Number(funnelRow?.trackedSeasonsActive ?? 0),
            pct: roundPct(Number(funnelRow?.trackedSeasonsActive ?? 0), activeInstalls),
          },
          virtualEmbyEnabled: {
            installs: Number(funnelRow?.virtualEmbyEnabled ?? 0),
            pct: roundPct(Number(funnelRow?.virtualEmbyEnabled ?? 0), activeInstalls),
          },
          subtitleKeyConfigured: {
            installs: Number(funnelRow?.subtitleKeyConfigured ?? 0),
            pct: roundPct(Number(funnelRow?.subtitleKeyConfigured ?? 0), activeInstalls),
          },
          lanAuthEnabled: {
            installs: Number(funnelRow?.lanAuthEnabled ?? 0),
            pct: roundPct(Number(funnelRow?.lanAuthEnabled ?? 0), activeInstalls),
          },
          remoteAccessModes,
          syncRoles,
        },
        versions,
        platforms,
        drives,
        topErrors,
      };
    },

    async pruneBeforeDay(cutoffDay) {
      const results = await d1.batch([
        d1.prepare(`DELETE FROM daily_pulses WHERE day < ?`).bind(cutoffDay),
        d1.prepare(`DELETE FROM daily_pulse_drives WHERE day < ?`).bind(cutoffDay),
        d1.prepare(`DELETE FROM daily_error_counts WHERE day < ?`).bind(cutoffDay),
      ]);
      return {
        deletedPulses: results[0]?.meta?.changes ?? 0,
        deletedDrives: results[1]?.meta?.changes ?? 0,
        deletedErrors: results[2]?.meta?.changes ?? 0,
      };
    },
  };
}
