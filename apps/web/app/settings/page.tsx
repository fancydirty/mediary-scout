import { tailnetAccess } from "../../lib/tailnet-access";
import { allowsTailnetMedia, tailnetPath, verifiedTailnet } from "../../lib/tailnet-media";
import { isPublicIngressActive } from "../../lib/request-boundary";
import { settingsDriveId } from "../../lib/settings-drive";
import { DriveSettings, type SettingsDrive } from "../../components/settings/drive-settings";
import { SourceSettings } from "../../components/settings/source-settings";
import { getHasSpaceAttention } from "../../lib/cinema-library";
import { cuePreferences } from "@media-track/workflow/sync";
import { readModelCenter } from "../../lib/llm-model-center";
import { echoesCredential, echoesHeader, sensitiveModelId, detectLlmProviderPreset } from "../../lib/llm-providers";
import { CENTER_SETTING, hasModelKeyStore } from "../../lib/llm-vault";
import { cueMemoryScope } from "../../lib/cue/memory-scope";
import { countCueMemoryPreferences } from "../../lib/cue/shared";
import { loadCueSleepSnapshot } from "../../lib/cue/cue-workspace";
import { CHANNEL_TG_BOT_TOKEN_KEY, CHANNEL_TG_ENABLED_KEY, CHANNEL_WX_CREDENTIALS_KEY, CHANNEL_WX_ENABLED_KEY } from "../../lib/cue/channel-store";
import { managedFor } from "../../lib/sync/v2-access";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { CompanionSettings, type CompanionHost } from "../../components/settings/companion-settings";
import { maskProviderUid } from "../../lib/mask-provider-uid";
import { resolveRequestOrigin } from "../../lib/request-origin";
import { canManageCinema, canManageRemoteAccess, canSetCueAutoRecommendations, CUE_PREFERENCE_UPGRADE_MESSAGE, getCinemaRole } from "../../lib/sync/access";
import { readCueAutoRecommendations } from "../../lib/feed/cue-auto-recommendations";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { headers } from "next/headers";
import { Suspense } from "react";
import { CinemaShell } from "../../components/cinema-shell";
import { PushNotificationForm } from "../../components/push-notification-form";
import { RemoteAccessRow, ReverseProxyRow } from "../../components/settings/remote-access-panel";
import { remoteAccess } from "../../lib/remote-access";
import { composeEmbyEndpoints } from "../../lib/emby-endpoints";
import { LibraryCalibrationPanel } from "../../components/settings/library-calibration-panel";
import { VirtualEmbyRow } from "../../components/virtual-emby-panel";
import { getVirtualEmbyBackfillStatus } from "../../lib/virtual-emby-backfill-runner";
import { LegacyDiscoveryUpgradeNotice } from "../../components/connector-config-panel";
import { installedCapabilities, missingSourceKey, readConnectorBindings } from "../../lib/connector-registry";
import { sourceSetupForDrive, usableCueDrive } from "../../lib/cue/source-setup";
import {
  isAgentMemoryEnabled,
  memoryStatsForUi,
} from "../../lib/agent-memory-server";
import {
  connectorOverviewPills,
  isEnvBackedValue,
  prowlarrPills,
} from "../../lib/service-status";
import { DailySweepForm } from "../../components/daily-sweep-form";
import { PatrolConcurrencyForm } from "../../components/patrol-concurrency-form";
import { PlaybackPreferences } from "../../components/settings/playback-preferences";
import { DESKTOP_AUTOPLAY_KEY, resolveIsDesktop } from "../../lib/playback-mode";
import { ActiveSettingsContent, SettingsTabs } from "../../components/settings-tabs";
import { AccessPasswordSection } from "../../components/settings/access-password-section";
import { MediaServerRefreshSection } from "../../components/settings/media-server-refresh-section";
import { SyncSection } from "../../components/settings/sync-section";
import { UpdateSection } from "../../components/settings/update-section";
import {
  loadSettingsAttentionSummary,
  markSettingsAttentionSeen,
  resolveCurrentIsOwner,
} from "../../lib/settings-attention-server";
import {
  canUseExaMcp,
  getAccountConnectedStorages,
  getAccountScopedSettings,
  getAssrtToken,
  getSubdlApiKey,
  hasLegacyDiscoveryConfigHint,
  getCurrentAccountId,
  isRemoteRequest,
  hasLoginPassword,
  getDailySweepTimes,
  getPatrolConcurrency,
  MAX_DAILY_SWEEP_TIMES,
  MAX_PATROL_CONCURRENCY,
  getPatrolStatus,
  DAILY_SWEEP_TIMES_SETTING_KEY,
  PATROL_CONCURRENCY_SETTING_KEY,
  beijingDateTime,
  getPan115ConnectionStatus,
  getWorkflowRepository,
  TMDB_API_KEY_SETTING_KEY,
  getProwlarrConfig,
  resolveAgentModelConfig,
  getJevConfig,
  getJevBaseUrlOverride,
  getJevInheritedBaseUrl,
  isJevPrefilterActive,
  JEV_API_KEY_SETTING_KEY,
  JEV_BASE_URL_SETTING_KEY,
  JEV_MODEL_SETTING_KEY,
  resolveGlobalWorkspace,
} from "../../lib/workflow-runtime";
import {
  brandSupportsProwlarr,
  formatByteSize,
  PUSH_CHANNEL_KEYS,
  resolvePushValue,
  patrolRevisionKey,
  brandsSupportingProwlarr,
  COMPAT_SEARCH_DRIVER,
  loadVirtualEmbySettingsSummary,
  isFreeLlmPreset,
  llmConfigError,
  isRegisteredStorageProvider,
  isVirtualEmbyEnabled,
} from "@media-track/workflow";
import { isDemoMode } from "../../lib/demo-mode";

function SectionSkeleton({ fullWidth = false }: { fullWidth?: boolean }) {
  return (
    <div
      className={`${fullWidth ? "w-full" : "m2-form-col"} h-44 animate-pulse rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]`}
      aria-hidden
      data-settings-placeholder
    />
  );
}

export default function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string; check?: string }>;
}) {
  const content = (
    <div className="m2-settings-shell">
      <SettingsModeContent>
        <Suspense fallback={<SectionSkeleton fullWidth />}>
          <DeviceSettingsTabs
            searchParams={searchParams}
            drives={<>
              <Suspense fallback={<SectionSkeleton fullWidth />}><DriveSection /></Suspense>
              <Suspense fallback={<SectionSkeleton />}><ResourceProviderSection searchParams={searchParams} /></Suspense>
            </>}
            playback={<Suspense fallback={<SectionSkeleton />}><PlaybackSection /></Suspense>}
            sync={<Suspense fallback={<SectionSkeleton />}><SyncSection /></Suspense>}
            patrol={<>
              <Suspense fallback={<SectionSkeleton />}><DailySweepSection /></Suspense>
              <Suspense fallback={<SectionSkeleton />}><PushNotificationSection /></Suspense>
            </>}
            update={<Suspense fallback={null}><UpdateSection /></Suspense>}
          />
        </Suspense>
      </SettingsModeContent>
    </div>
  );

  return (
    <Suspense
      fallback={
        <CinemaShell active="settings">
          <div className="m2-settings-shell" aria-busy="true"><SectionSkeleton fullWidth /></div>
        </CinemaShell>
      }
    >
      <SettingsWorkspaceShell searchParams={searchParams}>{content}</SettingsWorkspaceShell>
    </Suspense>
  );
}

async function DeviceSettingsTabs({ searchParams, ...props }: Omit<React.ComponentProps<typeof SettingsTabs>, "cue"> & {
  searchParams: Promise<{ w?: string }>;
}) {
  await connection();
  const accountId = await getCurrentAccountId();
  const [role, isOwner] = await Promise.all([
    getCinemaRole(accountId, getWorkflowRepository()),
    resolveCurrentIsOwner(),
  ]);
  const viewer = role !== "host" && role !== "standalone";
  const syncAvailable = !isDemoMode() && isOwner;
  // Omit the server sections entirely so hidden forms do not fetch credentials
  // or start their own channel polling on a viewing device.
  return <SettingsTabs key={cueMemoryScope(getWorkflowRepository(), accountId)} {...props} viewer={viewer} syncAvailable={syncAvailable} attention={loadAttention(searchParams)}
    drives={viewer ? null : props.drives} patrol={viewer ? null : props.patrol}
    cue={<Suspense fallback={<SectionSkeleton fullWidth />}>
      <CompanionSection viewer={viewer} searchParams={searchParams} />
    </Suspense>}
    update={<>
      {props.update}
      {!viewer && isOwner && !isDemoMode() && !resolveIsDesktop() && <Suspense fallback={null}><RemoteAccessSection /></Suspense>}
    </>} />;
}

async function SettingsModeContent({ children }: { children: React.ReactNode }) {
  await connection();
  if (!isDemoMode()) return children;
  return (
    <><header><h1>设置</h1></header><div className="m2-card">
      <p className="m-0 text-sm leading-relaxed text-[var(--m2-ink-2)]">
        这是只读演示站，不提供网盘连接、登录与任何写入设置。想真正使用（连 夸克/UC/115/光鸭/123/天翼/PikPak、配大模型
        Key、自定义画质与通知）请{" "}
        <a
          href="https://github.com/fancydirty/mediary-scout"
          target="_blank"
          rel="noreferrer"
          className="text-[var(--m2-accent-text)] underline underline-offset-4 hover:opacity-90"
        >
          自部署
        </a>
        。
      </p>
    </div></>
  );
}

async function SettingsWorkspaceShell({
  searchParams,
  children,
}: {
  searchParams: Promise<{ w?: string }>;
  children: React.ReactNode;
}) {
  await connection();
  // Recheck ownership before reading any settings or credentials.
  if (!isDemoMode() && !(await resolveCurrentIsOwner())) {
    redirect("/login");
  }
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  const hasSpaceAttention = await getHasSpaceAttention(workspace.activeStorageId).catch(() => false);
  return (
    <CinemaShell
      active="settings"
      storageId={workspace.settingsStorageId ?? workspace.activeStorageId}
      hasSpaceAttention={hasSpaceAttention}
    >
      {children}
    </CinemaShell>
  );
}

async function loadAttention(searchParams: Promise<{ w?: string }>) {
  // Request-time only: account drives + LLM config + optional update probe.
  // Loader resolves account/drives once (including optional ?w deep-link context).
  await connection();
  const { w } = await searchParams;
  const summary = await loadSettingsAttentionSummary({ ...(w ? { w } : {}) });
  // AFTER the summary load: anything first sighted during THIS render gets
  // createdAt <= the seen_at written here → never badges the page it was shown on.
  await markSettingsAttentionSeen();
  return summary.items;
}

async function CompanionSection({ viewer, searchParams }: { viewer: boolean; searchParams: Promise<{ w?: string }> }) {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated" || isDemoMode()) return null;
  const repo = getWorkflowRepository();
  const scope = managedFor(repo)?.mediaScope;
  const [{ w }, files, paths, host, autoEnabled, toggle] = await Promise.all([
    searchParams, loadCueSleepSnapshot(repo, accountId).catch(() => null),
    repo.listCuePosterPaths(accountId).catch(() => []),
    !viewer && await canManageCinema(accountId, repo) ? companionHost(accountId) : null,
    readCueAutoRecommendations(repo, accountId),
    canSetCueAutoRecommendations(accountId, repo).then(ok => ({ ok, unverified: false }), () => ({ ok: false, unverified: true })),
  ]);
  const workspace = w && (await repo.listConnectedStorages(accountId)).find(d => d.id === w);
  const chatWorkspace = workspace ? settingsDriveId(workspace.id, workspace.providerUid) : w;
  const preferences = files && cuePreferences(files.map(f => ({ ...f, revision: f.readToken })));
  const counts = preferences && countCueMemoryPreferences(preferences);
  const posters = paths.flatMap(path => tmdbImageUrl(path, "w342", scope) ?? []);
  return <CompanionSettings key={scope} host={host} counts={counts} posters={posters}
    autoRecommendations={{ enabled: autoEnabled, canToggle: toggle.ok,
      blockedHint: toggle.unverified ? "暂时无法核实同步状态，请刷新后重试。" : CUE_PREFERENCE_UPGRADE_MESSAGE }}
    chatHref={chatWorkspace ? "/cue?w=" + encodeURIComponent(chatWorkspace) : "/cue"} />;
}

async function companionHost(accountId: string): Promise<CompanionHost> {
  const repo = getWorkflowRepository();
  const settings = getAccountScopedSettings(accountId);
  const now = new Date();
  // Send counts and state only. The individual channels, notes and model
  // credentials are never serialized into the initial settings page.
  const channel = async (key: string, enabled: string) => {
    const [configured, on] = await Promise.all([key, enabled].map(name => repo.getAccountSetting(accountId, name)));
    if (!configured?.trim()) return "未连接";
    return on === "1" ? "已启用" : "已暂停";
  };
  const [model, jev, baseUrl, inheritedBaseUrl, jevModel, jevKey, globalBase, memory, enabled, wechat, telegram] = await Promise.all([
    companionModel(accountId).catch(() => ({ label: "模型配置暂不可用，请核对本机保险箱", count: null })),
    getJevConfig(settings), getJevBaseUrlOverride(accountId), getJevInheritedBaseUrl(),
    settings.getSetting(JEV_MODEL_SETTING_KEY), settings.getSetting(JEV_API_KEY_SETTING_KEY), repo.getSetting(JEV_BASE_URL_SETTING_KEY),
    memoryStatsForUi(repo, accountId, now), isAgentMemoryEnabled(repo, accountId),
    channel(CHANNEL_WX_CREDENTIALS_KEY, CHANNEL_WX_ENABLED_KEY), channel(CHANNEL_TG_BOT_TOKEN_KEY, CHANNEL_TG_ENABLED_KEY),
  ]);
  return {
    model, wechat, telegram,
    jev: { baseUrl, inheritedBaseUrl, enabled: jev.enabled, active: isJevPrefilterActive(jev),
      apiKeySet: !!jev.apiKey, healthy: jev.health === "ok", model: jevModel,
      fromEnv: (!jevKey?.trim() && !!jev.apiKey) || (!baseUrl && isEnvBackedValue(globalBase?.trim() ?? "", process.env.JEV_BASE_URL)) },
    experience: { stats: memory, enabled, now: now.toISOString() },
  };
}

async function companionModel(accountId: string, retry = true): Promise<{ label: string; count: number | null }> {
  const repo = getWorkflowRepository();
  const { state, raw } = await readModelCenter(repo, accountId, hasModelKeyStore());
  const { defaultRef, enabled } = state.routing;
  const settings = getAccountScopedSettings(accountId, repo);
  const readRole = async (role: "default" | "cue" | "acquire" | "fast") => {
    const selected = await resolveAgentModelConfig(settings, role, process.env, false).catch(() => null);
    if (!selected?.modelId || llmConfigError(selected) ||
        sensitiveModelId(selected.modelId, selected.baseURL, selected.apiKey, selected.customHeaders)) return null;
    return selected;
  };
  const current = await readRole("default");
  const unavailable = "模型状态暂不可用";
  let primary = unavailable;
  if (current) {
    let label = detectLlmProviderPreset(current.baseURL ?? "").label;
    if (current.source === "env") label = "环境变量";
    if (isFreeLlmPreset(current)) label = "Kilo 免费池";
    if (current.routingRevision === state.revision && current.connectionId === defaultRef?.connectionId) {
      const name = state.connections.find(c => c.connectionId === current.connectionId)?.displayName;
      if (name && !echoesCredential(name, current.apiKey ?? "") && !echoesHeader(name, current.customHeaders ?? {})) label = name;
    }
    primary = label + " · " + current.modelId;
  }
  const details = enabled ? await Promise.all((["cue", "acquire", "fast"] as const).map(async (role, n) => {
    const selected = state.routing.overrides[role] ? await readRole(role) : current;
    return ["Cue", "找片", "快速"][n] + " " + (selected?.modelId ?? unavailable);
  })) : [];
  // A concurrent routing edit can change which roles inherit the default.
  // Never combine labels from different revisions.
  if (raw !== await repo.getAccountSetting(accountId, CENTER_SETTING)) {
    if (retry) return companionModel(accountId, false);
    return { label: unavailable, count: null };
  }
  return { label: [primary, ...details].join(" · "), count: state.connections.length };
}

async function ResourceProviderSection({ searchParams }: { searchParams: Promise<{ w?: string; check?: string }> }) {
  await connection();
  const accountId = await getCurrentAccountId();
  const repo = getWorkflowRepository();
  if (isDemoMode() || !await resolveCurrentIsOwner() || !await canManageCinema(accountId, repo)) return null;
  const settings = getAccountScopedSettings(accountId);
  // Only status and coverage cross the initial RSC boundary. Credentials,
  // private addresses and imported definitions never become row props.
  const [saved, effective, bindings, drives, legacy, assrt, subdl, tmdb, request] = await Promise.all([
    getProwlarrConfig(settings, {} as NodeJS.ProcessEnv), getProwlarrConfig(settings),
    readConnectorBindings(repo, accountId), repo.listConnectedStorages(accountId), hasLegacyDiscoveryConfigHint(accountId),
    getAssrtToken(settings), getSubdlApiKey(settings), settings.getSetting(TMDB_API_KEY_SETTING_KEY), searchParams,
  ]);
  const sources = bindings.map(binding => ({ ...binding.item, missingCredential: missingSourceKey(binding) }));
  const hasIndex = !!(effective.baseURL && effective.apiKey);
  const available = drives.filter(usableCueDrive);
  const selected = available.find(d => d.id === request.w || settingsDriveId(d.id, d.providerUid) === request.w);
  const providers = [...new Set(available.map(d => d.provider))];
  const states = providers.map(provider => ({ provider, state: sourceSetupForDrive(provider, sources, hasIndex) }));
  const missing = states.filter(d => d.state === "configure").map(d => d.provider);
  const repair = states.some(d => d.state === "repair");
  const active = sources.filter(s => s.enabled);
  const summary = connectorOverviewPills(sources);
  const capabilities = active.map(installedCapabilities);
  const warning = summary.find(p => p.tone === "warn")?.label ??
    (active.some(c => c.missingCredential) ? "需要检查" : null);
  const fromEnv = (!saved.baseURL && !!effective.baseURL) || (!saved.apiKey && !!effective.apiKey);
  const prowlarr = prowlarrPills({ baseURL: effective.baseURL ?? "", apiKeySet: !!effective.apiKey, fromEnv })[0]!;
  const showIndex = !drives.length || drives.some(d => brandSupportsProwlarr(d.provider));
  const selectedDriveState = selected && brandSupportsProwlarr(selected.provider)
    ? sourceSetupForDrive(selected.provider, sources, false)
    : null;
  return <SourceSettings scope={cueMemoryScope(repo, accountId)}
    connector={{ status: warning ?? summary[0]!.label, warning: !!warning, enabled: active.length,
      media: capabilities.some(c => !!c.media.length), subtitles: capabilities.filter(c => c.subtitles === "text-v1").length }}
    missing={missing} repair={repair} desktop={resolveIsDesktop()} publicSearch={canUseExaMcp()}
    checkIndex={!!(showIndex && hasIndex && (!active.length ||
      selectedDriveState === "configure" || selectedDriveState === "disabled"))}
    prowlarr={showIndex ? { status: prowlarr.label, fromEnv, warning: prowlarr.tone === "warn", brands: brandsSupportingProwlarr().join(" / ") } : null}
    credentials={{ assrt: !!assrt, subdl: !!subdl, tmdb: !!tmdb?.trim(), tmdbEnv: !!process.env.TMDB_READ_TOKEN?.trim() }}>
    <LegacyDiscoveryUpgradeNotice legacyHint={legacy} connectorCount={sources.length} hasProwlarr={hasIndex}
      needsDriveSource={!!missing.length && !sources.length}
      composeAddress={legacy.upgradedFromV1 ? `http://${COMPAT_SEARCH_DRIVER}` : undefined} />
  </SourceSettings>;
}

async function DriveSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (isDemoMode() || !await resolveCurrentIsOwner() || !await canManageCinema(accountId, getWorkflowRepository())) return null;
  const [status, rows] = await Promise.all([getPan115ConnectionStatus(), getAccountConnectedStorages({ includeSpace: true })]);
  const drives: SettingsDrive[] = rows.flatMap(drive => {
    if (!isRegisteredStorageProvider(drive.provider)) return [];
    const { space } = drive;
    const known = space && Number.isFinite(space.totalBytes) && Number.isFinite(space.usedBytes) &&
      space.totalBytes > 0 && space.usedBytes >= 0;
    return [{
      id: settingsDriveId(drive.id, drive.providerUid), provider: drive.provider,
      account: maskProviderUid(drive.providerUid) || "已绑定账号",
      capacity: known ? formatByteSize(space.usedBytes) + " / " + formatByteSize(space.totalBytes)
        : space?.totalBytes === -1 ? `已用 ${formatByteSize(space.usedBytes)} · 容量不限` : "容量暂不可用",
      percent: known ? Math.min(100, space.usedBytes / space.totalBytes * 100) : null,
      frozen: drive.status === "frozen", provisioned: drive.provisioned,
    }];
  });
  return <DriveSettings drives={drives}
    envConnected={status.connected && status.source === "env" && !drives.some(d => d.provider === "pan115")} />;
}

async function DailySweepSection() {
  await connection();
  const repo = getWorkflowRepository();
  if (isDemoMode() || !await resolveCurrentIsOwner() || !await canManageCinema(await getCurrentAccountId(), repo)) return null;
  // Read the guards first. If a writer races the following reads, saving is
  // refused rather than overwriting an unseen revision.
  const [revision, concurrencyRevision] = await Promise.all([
    repo.getSetting(patrolRevisionKey(DAILY_SWEEP_TIMES_SETTING_KEY)!),
    repo.getSetting(patrolRevisionKey(PATROL_CONCURRENCY_SETTING_KEY)!),
  ]);
  const [times, concurrency, status] = await Promise.all([getDailySweepTimes(repo), getPatrolConcurrency(repo), getPatrolStatus(repo)]);
  return <section>
    <DailySweepForm initial={times} max={MAX_DAILY_SWEEP_TIMES} initialTime={beijingDateTime().hhmm}
      revision={revision} initialStatus={status} />
    <PatrolConcurrencyForm initial={concurrency} max={MAX_PATROL_CONCURRENCY} revision={concurrencyRevision} />
  </section>;
}

async function PushNotificationSection() {
  await connection();
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  if (isDemoMode() || !await resolveCurrentIsOwner() || !await canManageCinema(accountId, repo)) return null;
  const channels = await Promise.all(PUSH_CHANNEL_KEYS.map(async key => {
    const [own, fallback] = await Promise.all([repo.getAccountSetting(accountId, "push_" + key), resolvePushValue(repo, key)]);
    return { key, saved: !!own?.trim(), inherited: !!fallback };
  }));
  return <PushNotificationForm channels={channels} />;
}

async function PlaybackSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return null;
  const desktop = resolveIsDesktop();
  const repository = getWorkflowRepository();
  const [manager, isOwner] = await Promise.all([canManageCinema(accountId, repository), resolveCurrentIsOwner()]);
  const isDemo = isDemoMode();
  const autoplay = !desktop || (await repository.getSetting(DESKTOP_AUTOPLAY_KEY)) !== "0";
  return <>
    <PlaybackPreferences desktop={desktop} autoplayNext={autoplay} />
    {manager && isOwner && !isDemo && <section className="setting-group">
      <h3>片库与直连</h3>
      <Suspense fallback={<SectionSkeleton />}><CalibrationSection accountId={accountId} /></Suspense>
      {!desktop && <Suspense fallback={<SectionSkeleton />}>
        <VirtualEmbySection accountId={accountId} />
      </Suspense>}
      <Suspense fallback={<SectionSkeleton />}><MediaServerRefreshSection configuredOnly={desktop} /></Suspense>
    </section>}
  </>;
}

async function CalibrationSection({ accountId }: { accountId: string }) {
  await connection();
  if (isDemoMode() || !await resolveCurrentIsOwner() || accountId !== await getCurrentAccountId() ||
      !await canManageCinema(accountId, getWorkflowRepository())) return null;
  const job = await getVirtualEmbyBackfillStatus(accountId).catch(() => null);
  return <LibraryCalibrationPanel initial={job} />;
}

async function loadRemoteEntryState<T>(factory: () => { reconcile(): Promise<T> } | null) {
  try {
    const service = factory();
    return { state: service ? await service.reconcile() : null, error: false };
  } catch {
    return { state: null, error: true };
  }
}

async function RemoteAccessSection() {
  await connection();
  if (resolveIsDesktop() || isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const repo = getWorkflowRepository();
  const manager = await canManageRemoteAccess(await getCurrentAccountId(), repo);
  if (!manager) return null;
  const [tailnetResult, opentunnelResult] = await Promise.all([
    loadRemoteEntryState(tailnetAccess),
    loadRemoteEntryState(remoteAccess),
  ]);
  const [passwordSet, h] = await Promise.all([hasLoginPassword(), headers()]);
  const entry = tailnetPath(h) ? "tailscale" : h.get("x-mediary-remote");
  const upstream = (process.env.MEDIA_TRACK_PROXY_BIND === "0.0.0.0" ? "web:" : "127.0.0.1:") +
    (Number(process.env.MEDIA_TRACK_PROXY_PORT) || 3301);
  return <ActiveSettingsContent>
    <section id="remote-access" className="setting-group">
      <h3>访问与安全</h3>
      <AccessPasswordSection passwordSet={passwordSet} remoteEnabled={isPublicIngressActive(h, {
        openTunnelEnabled: opentunnelResult.error || !!opentunnelResult.state?.enabled,
        verifiedTailnet: verifiedTailnet(h),
      })} />
      {tailnetResult.error
        ? <p role="alert" className="notice warn">暂时读不到 Tailscale 私网配置，请检查主机数据目录。</p>
        : tailnetResult.state && <RemoteAccessRow kind="tailscale" phase={tailnetResult.state.phase} current={entry === "tailscale"} />}
      {opentunnelResult.error
        ? <p role="alert" className="notice warn">暂时读不到 OpenTunnel 公网配置，请检查主机数据目录。</p>
        : opentunnelResult.state && <RemoteAccessRow kind="opentunnel" phase={opentunnelResult.state.phase} current={entry === "opentunnel"} passwordSet={passwordSet} />}
      <ReverseProxyRow upstream={upstream} />
    </section>
  </ActiveSettingsContent>;
}

async function VirtualEmbySection({ accountId }: { accountId: string }) {
  await connection();
  if (!accountId || accountId === "acct_unauthenticated") return null;
  if (isDemoMode() || resolveIsDesktop() || accountId !== await getCurrentAccountId()) return null;
  const repository = getWorkflowRepository();
  if (!await resolveCurrentIsOwner() || !await canManageCinema(accountId, repository)) return null;
  const scope = cueMemoryScope(repository, accountId);
  const hdrs = await headers();
  const isRemote = isRemoteRequest(hdrs);
  const [enabled, account, summaryState] = await Promise.all([
    isVirtualEmbyEnabled(repository),
    repository.getAccountById(accountId),
    loadVirtualEmbySettingsSummary(repository, accountId)
      .then((value) => ({ value, error: false }))
      .catch(() => ({
        value: { movies: 0, series: 0, episodes: 0, publicCounts: { movies: 0, series: 0, episodes: 0 }, unindexedSeasons: 0 },
        error: true,
      })),
  ]);
  const counts = {
    movies: summaryState.value.movies,
    series: summaryState.value.series,
    episodes: summaryState.value.episodes,
  };
  const initialServerUrl = resolveRequestOrigin(hdrs);
  let access;
  try { access = remoteAccess()?.status(); } catch { /* Keep existing addresses usable on a volume error. */ }
  const privateEntry = !!tailnetPath(hdrs);
  let privateAccess;
  try { privateAccess = tailnetAccess()?.status(); } catch { /* Other addresses remain available. */ }
  const endpoints = composeEmbyEndpoints({
    isRemote,
    isTailnet: privateEntry,
    requestOrigin: initialServerUrl,
    lan: access?.lan ?? privateAccess?.lan,
    public: access?.address ?? process.env.MEDIA_TRACK_PROXY_ORIGIN,
    tailscale: privateAccess?.address ?? privateAccess?.ipAddress,
  });

  if (scope !== cueMemoryScope(repository, accountId) || !await canManageCinema(accountId, repository)) return null;
  return <VirtualEmbyRow initialEnabled={enabled} initialServerUrl={initialServerUrl} endpoints={endpoints}
    {...(privateEntry && { tailnetMedia: allowsTailnetMedia(hdrs) })}
    username={account?.username ?? "default"} isRemote={isRemote} scope={scope} counts={counts}
    publicCounts={summaryState.value.publicCounts} countError={summaryState.error} />;
}
