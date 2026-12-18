import { tailnetAccess } from "../../lib/tailnet-access";
import { allowsTailnetMedia, tailnetPath } from "../../lib/tailnet-media";
import { driveConnectionBadge } from "../../lib/settings-badge";
import { getHasSpaceAttention } from "../../lib/cinema-library";
import { maskLlmApiKey } from "../../lib/llm-endpoint-guard";
import { maskProviderUid } from "../../lib/mask-provider-uid";
import { resolveRequestOrigin } from "../../lib/request-origin";
import { canManageCinema, getCinemaRole } from "../../lib/sync/access";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { headers } from "next/headers";
import { Suspense } from "react";
import {
  Bell,
  ChevronRight,
  ExternalLink,
  ShieldCheck,
  TriangleAlert,
  Tv,
} from "lucide-react";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { CompanionChannelsSection } from "../../components/settings/companion-channels-section";
import { AddDriveBrandTabs } from "../../components/add-drive-brand-tabs";
import { TestConnectionButton } from "../../components/test-connection-button";
import { UnbindStorageButton } from "../../components/unbind-storage-button";
import { PushNotificationForm } from "../../components/push-notification-form";
import { RemoteAccessPanel } from "../../components/settings/remote-access-panel";
import { remoteAccess } from "../../lib/remote-access";
import { localControlOrigin, remoteBrowsers } from "../../lib/remote-identity";
import { composeEmbyEndpoints } from "../../lib/emby-endpoints";
import { LibraryCalibrationPanel } from "../../components/settings/library-calibration-panel";
import { VirtualEmbyPanel } from "../../components/virtual-emby-panel";
import { getVirtualEmbyBackfillStatus } from "../../lib/virtual-emby-backfill-runner";
import { LlmConfigForm } from "../../components/llm-config-form";
import { TmdbApiKeyForm } from "../../components/tmdb-api-key-form";
import { AssrtTokenForm } from "../../components/assrt-token-form";
import { SubdlApiKeyForm } from "../../components/subtitle-sources-form";
import { ProwlarrConfigForm } from "../../components/prowlarr-config-form";
import { ConnectorConfigPanel, LegacyDiscoveryUpgradeNotice } from "../../components/connector-config-panel";
import { installedCapabilities, listConnectorsForUi, missingSourceKey, readConnectorBindings } from "../../lib/connector-registry";
import { sourceSetupForDrive, usableCueDrive } from "../../lib/cue/source-setup";
import { isSourceSetupHost } from "../../lib/source-setup-host";
import { SourceSetup } from "../../components/settings/source-setup";
import { SourceSetupLink } from "../../components/source-setup-link";
import { JevPrefilterForm } from "../../components/jev-prefilter-form";
import { ServiceBlock } from "../../components/service-block";
import { AgentMemoryNotes, AgentMemoryStats } from "../../components/agent-memory-panel";
import {
  driveLabelerFor,
  isAgentMemoryEnabled,
  listMemoriesForUi,
  memoryStatsForUi,
  toMemoryItem,
} from "../../lib/agent-memory-server";
import {
  assrtPills,
  connectorOverviewPills,
  connectorSubtitlePills,
  isEnvBackedValue,
  jevPills,
  llmPills,
  prowlarrPills,
  subdlPills,
  tmdbPills,
} from "../../lib/service-status";
import { DailySweepForm } from "../../components/daily-sweep-form";
import { PatrolConcurrencyForm } from "../../components/patrol-concurrency-form";
import { PatrolNowButton } from "../../components/patrol-now-button";
import { CuePrivacySettings } from "../../components/settings/cue-privacy";
import { PlaybackPreferences } from "../../components/settings/playback-preferences";
import { DESKTOP_AUTOPLAY_KEY, resolveIsDesktop } from "../../lib/playback-mode";
import { ThemeSwitcher } from "../../components/theme-switcher";
import { SettingsTabs } from "../../components/settings-tabs";
import { AccessPasswordSection } from "../../components/settings/access-password-section";
import { MediaServerRefreshSection } from "../../components/settings/media-server-refresh-section";
import { SyncSection } from "../../components/settings/sync-section";
import { UpdateSection } from "../../components/settings/update-section";
import { SettingsActionInbox } from "../../components/settings-action-inbox";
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
  LAST_SWEEP_COMPLETED_AT_SETTING_KEY,
  beijingDateTime,
  getPan115ConnectionStatus,
  getWorkflowRepository,
  getLlmConfig,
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
  brandsSupportingProwlarr,
  ensureVirtualEmbyToken,
  formatDriveSpaceSummary,
  FREE_LLM_PRESET,
  loadVirtualEmbySettingsSummary,
  getStorageBrand,
  isFreeLlmPreset,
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
    <div className="m2-container pt-10 pb-16">
      <div className="m2-settings-shell">
        <header className="mb-7 flex flex-wrap items-center justify-between gap-4">
          <h1 className="m2-display text-[clamp(26px,3vw,34px)] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
            设置
          </h1>
          <ThemeSwitcher />
        </header>

        <SettingsModeContent>
          <>
            <Suspense fallback={null}>
              <SettingsAttentionSection searchParams={searchParams} />
            </Suspense>
            <Suspense fallback={<SectionSkeleton fullWidth />}>
              <DeviceSettingsTabs
                drives={<>
                  <Suspense fallback={<SectionSkeleton fullWidth />}><DriveSection /></Suspense>
                  <Suspense fallback={<SectionSkeleton />}><ResourceProviderSection searchParams={searchParams} /></Suspense>
                  <Suspense fallback={<SectionSkeleton />}><SubtitleSourceSection /></Suspense>
                  <details className="m2-setting-fold">
                    <summary>高级设置<ChevronRight size={17} aria-hidden /></summary>
                    <Suspense fallback={<SectionSkeleton />}><TmdbApiKeySection /></Suspense>
                  </details>
                </>}
                playback={<Suspense fallback={<SectionSkeleton />}><PlaybackSection /></Suspense>}
                sync={<Suspense fallback={<SectionSkeleton />}><SyncSection /></Suspense>}
                services={<>
                  <Suspense fallback={<SectionSkeleton />}><LlmConfigSection /></Suspense>
                  <details id="companion-channels" className="m2-setting-fold">
                    <summary>微信与 Telegram<ChevronRight size={17} aria-hidden /></summary>
                    <CompanionChannelsSection />
                  </details>
                </>}
                cue={<CuePrivacySettings />}
                patrol={<>
                  <Suspense fallback={<SectionSkeleton />}><DailySweepSection /></Suspense>
                  <Suspense fallback={<SectionSkeleton />}><PushNotificationSection /></Suspense>
                </>}
                update={<>
                  <Suspense fallback={null}><AccessPasswordSection /></Suspense>
                  <Suspense fallback={null}><UpdateSection /></Suspense>
                </>}
              />
            </Suspense>
          </>
        </SettingsModeContent>
      </div>
    </div>
  );

  return (
    <Suspense
      fallback={
        <CinemaShell active="settings">
          <div className="m2-container pt-10 pb-16" aria-busy="true">
            <div className="m2-settings-shell">
              <div className="h-[320px] animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
            </div>
          </div>
        </CinemaShell>
      }
    >
      <SettingsWorkspaceShell searchParams={searchParams}>{content}</SettingsWorkspaceShell>
    </Suspense>
  );
}

async function DeviceSettingsTabs({ services, ...props }: React.ComponentProps<typeof SettingsTabs> & { services: React.ReactNode }) {
  await connection();
  const role = await getCinemaRole(await getCurrentAccountId(), getWorkflowRepository());
  const privateViewer = !!tailnetPath(await headers());
  const viewer = privateViewer || (role !== "host" && role !== "standalone");
  // Omit the server sections entirely so hidden forms do not fetch credentials
  // or start their own channel polling on a viewing device.
  return <SettingsTabs {...props} viewer={viewer} desktop={resolveIsDesktop()} privateViewer={privateViewer}
    sync={privateViewer ? null : props.sync} update={privateViewer ? null : props.update}
    drives={viewer ? null : props.drives} patrol={viewer ? null : props.patrol}
    cue={<>{props.cue}{viewer ? null : services}</>} />;
}

async function SettingsModeContent({ children }: { children: React.ReactNode }) {
  await connection();
  if (!isDemoMode()) return children;
  return (
    <div className="m2-card">
      <p className="m-0 text-sm leading-relaxed text-[var(--m2-ink-2)]">
        这是只读演示站，不提供网盘连接、登录与任何写入设置。想真正使用（连 夸克/UC/115/光鸭/123/天翼、配大模型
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
    </div>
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
  // Fail-closed gate for the entire /settings page: proxy.ts only checks cookie presence,
  // so a remote caller carrying a forged/expired mt_session cookie must be redirected here
  // before any settings section renders or reads global/env configuration.
  if (!isDemoMode() && !(await resolveCurrentIsOwner())) {
    redirect("/login");
  }
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  const hasSpaceAttention = await getHasSpaceAttention(workspace.activeStorageId).catch(() => false);
  return (
    <CinemaShell
      active="settings"
      storageId={workspace.activeStorageId}
      hasSpaceAttention={hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      {children}
    </CinemaShell>
  );
}

async function SettingsAttentionSection({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  // Request-time only: account drives + LLM config + optional update probe.
  // Loader resolves account/drives once (including optional ?w deep-link context).
  await connection();
  const { w } = await searchParams;
  const summary = await loadSettingsAttentionSummary({ ...(w ? { w } : {}) });
  // AFTER the summary load: anything first sighted during THIS render gets
  // createdAt <= the seen_at written here → never badges the page it was shown on.
  await markSettingsAttentionSeen();
  return <SettingsActionInbox items={summary.items} />;
}

async function LlmConfigSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const llmDb = await getLlmConfig(repository);
  const baseURL = llmDb.baseURL ?? "";
  const modelId = llmDb.modelId ?? "";
  const rawSavedApiKey = llmDb.apiKey ?? "";
  const apiKeySet = Boolean(rawSavedApiKey);
  const apiKeyMask = maskLlmApiKey(rawSavedApiKey);
  // The form shows the DB values; the pill shows what acquisitions will actually use —
  // the worker's own resolver (DB → AGENT_MODEL_* → XIAOMI_MIMO_* → 出厂免费预设).
  const effectiveLlm = await resolveAgentModelConfig(repository);
  // The DB and environment can also select the keyless Kilo pool explicitly.
  const fromFreePreset = isFreeLlmPreset(effectiveLlm);
  // The Kilo pill has its own label; only report env backing for the other providers.
  const llmFromEnv =
    !fromFreePreset && effectiveLlm.source !== "synced" &&
    (isEnvBackedValue(baseURL, effectiveLlm.baseURL) ||
      isEnvBackedValue(modelId, effectiveLlm.modelId) ||
      (!apiKeySet && Boolean(effectiveLlm.apiKey?.trim())));
  const formBaseURL = fromFreePreset ? FREE_LLM_PRESET.baseURL : baseURL;
  const formModelId = fromFreePreset ? (effectiveLlm.modelId ?? FREE_LLM_PRESET.modelId) : modelId;
  const formApiKeySet = fromFreePreset ? false : apiKeySet;
  const formApiKeyMask = fromFreePreset ? "" : apiKeyMask;
  // Jev lives here, not under 资源提供商: it is not a resource SOURCE, it is a second
  // AI service (with its own key) that assists the main model. One read, one rule:
  // getJevConfig applies DB→env fallback; isJevPrefilterActive is the same go/no-go
  // the worker uses, so the pill cannot drift from what actually runs.
  const jev = await getJevConfig(repository);
  const jevKeyFromEnv = !(await repository.getSetting(JEV_API_KEY_SETTING_KEY))?.trim() && Boolean(jev.apiKey);
  // The input shows THIS account's own override — not the resolved default and not a
  // global value (the facade above would fall back to it). Prefilling either would be
  // typed straight back on the next 保存, freezing that endpoint into the account row
  // and shadowing later global / env JEV_BASE_URL changes; the placeholder already
  // tells the user what blank resolves to.
  const jevBaseUrlOverride = await getJevBaseUrlOverride(accountId);
  const jevGlobalBaseUrl = (await getWorkflowRepository().getSetting(JEV_BASE_URL_SETTING_KEY))?.trim() ?? "";
  const jevBaseUrlFromEnv =
    !jevBaseUrlOverride && isEnvBackedValue(jevGlobalBaseUrl, process.env.JEV_BASE_URL);
  const jevFromEnv = jevKeyFromEnv || jevBaseUrlFromEnv;
  // …and blank resolves to THIS (instance → env → OpenRouter), shown as the placeholder.
  const jevInheritedBaseUrl = await getJevInheritedBaseUrl();
  const jevModel = (await repository.getSetting(JEV_MODEL_SETTING_KEY))?.trim() || null;
  const memoryEnabled = await isAgentMemoryEnabled(getWorkflowRepository(), accountId);
  const globalMemories = await listMemoriesForUi(getWorkflowRepository(), accountId, { scope: "global" });
  const memoryDriveLabel = await driveLabelerFor(getWorkflowRepository(), accountId);
  const memoryNow = new Date();
  const memoryStats = await memoryStatsForUi(getWorkflowRepository(), accountId, memoryNow);

  return (
    <section className="m2-form-col">
        <ServiceBlock id="llm" name="主模型" collapsible
          pills={llmPills({
            baseURL: effectiveLlm.baseURL ?? "",
            modelId: effectiveLlm.modelId ?? "",
            fromEnv: llmFromEnv,
            fromFreePreset,
          })}
          summary={effectiveLlm.source === "synced" ? "沿用原主机的模型。保存后将改用本机设置。" : "用于影伴对话、找片和追更。"}
          details={<p>使用公网模型时，模型配置和密钥会加密同步给影院内的设备。内网模型只在主机使用。</p>}
        >
          <LlmConfigForm
            key={`${formBaseURL}|${formModelId}|${formApiKeyMask}`}
            baseURL={formBaseURL}
            modelId={formModelId}
            apiKeySet={formApiKeySet}
            apiKeyMask={formApiKeyMask}
            hasEffectiveConfig={Boolean(effectiveLlm.baseURL && effectiveLlm.modelId)}
          />
        </ServiceBlock>
        <details className="m2-setting-fold">
          <summary>找片高级设置<ChevronRight size={17} aria-hidden /></summary>
          <ServiceBlock
          name="Jev 候选预筛"
          collapsible
          pills={jevPills({
            apiKeySet: Boolean(jev.apiKey),
            healthy: jev.health === "ok",
            active: isJevPrefilterActive(jev),
            model: jevModel,
            fromEnv: jevFromEnv,
          })}
          summary="找片时先过滤无关结果。使用你配置的服务，可能产生费用。"
          details={
            <>
              <p className="m-0">
                搜索结果进入主模型挑选之前，先由 Jev（TypeSafe 决策模型）判断每条候选是否指向目标作品——确定无关的直接剔除，拿不准的标记「相关度存疑」交给主模型复核。
              </p>
              <p className="m-0">
                Jev API Key 两种来源都可以（模型 jev-latest）：{" "}
                <a href="https://openrouter.ai/typesafe/jev-latest" target="_blank" rel="noopener noreferrer">
                  OpenRouter <ExternalLink size={12} aria-hidden />
                </a>{" "}
                或{" "}
                <a href="https://console.typesafe.ai/keys" target="_blank" rel="noopener noreferrer">
                  TypeSafe 官方 <ExternalLink size={12} aria-hidden />
                </a>
                。用官方 Key 时把 Base URL 填为 https://api.typesafe.ai/v1/systemone；留空则沿用实例配置的地址（框内灰字，都未配置时为 OpenRouter 的 decisions 端点）。
              </p>
            </>
          }
        >
          <JevPrefilterForm
            baseUrl={jevBaseUrlOverride}
            inheritedBaseUrl={jevInheritedBaseUrl}
            apiKeySet={Boolean(jev.apiKey)}
            enabled={jev.enabled}
            healthy={jev.health === "ok"}
          />
        </ServiceBlock>
        <ServiceBlock
          name="找片经验记忆"
          collapsible
          defaultOpen={false}
          pills={
            memoryEnabled
              ? [
                  { label: "开启", tone: "on" },
                  { label: `${memoryStats.titleEntries} 条作品笔记`, tone: "neutral" },
                ]
              : [{ label: "已关闭", tone: "off" }]
          }
          summary="找片时参考过去的转存结果。与影伴记住的观影偏好分开保存。"
        >
          <AgentMemoryStats stats={memoryStats} enabled={memoryEnabled} now={memoryNow.toISOString()} />
          <AgentMemoryNotes
            address={{ scope: "global" }}
            items={globalMemories.map((m) => toMemoryItem(m, memoryDriveLabel))}
            summaryLabel="查看通用经验（{n} 条）"
            now={memoryNow.toISOString()}
          />
        </ServiceBlock>
      </details>
    </section>
  );
}

async function TmdbApiKeySection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const apiKeySet = Boolean((await repository.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim());
  // Mirrors getTmdbAccesses' second layer: no DB key → env TMDB_READ_TOKEN goes direct.
  const envKeySet = Boolean(process.env.TMDB_READ_TOKEN?.trim());

  return (
    <section className="m2-form-col pb-5">
      <ServiceBlock name="TMDB 影视资料" pills={tmdbPills({ userKeySet: apiKeySet, envKeySet })}
        summary="默认使用内置服务获取海报与排期，也可以填入自己的 Token。"
        details={
              <p className="m-0">
                了解 TMDB{" "}
                <a href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer">
                  官网 <ExternalLink size={12} aria-hidden />
                </a>
                {" · 申请自己的 API Read Token "}
                <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener noreferrer">
                  获取方法 <ExternalLink size={12} aria-hidden />
                </a>
              </p>
        }
      >
        <TmdbApiKeyForm apiKeySet={apiKeySet} />
      </ServiceBlock>
    </section>
  );
}

async function ResourceProviderSection({ searchParams }: { searchParams: Promise<{ w?: string; check?: string }> }) {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const repo = getWorkflowRepository();
  // Ownership-tier isolated Prowlarr reads (never raw `repository.getSetting` on PROWLARR_*):
  // `prowlarrDb` reads DB-only config; `prowlarr` applies DB → env fallback for the pill.
  const [prowlarrDb, prowlarr, bindings, drives, legacyHint, hdrs] = await Promise.all([
    getProwlarrConfig(repository, {} as NodeJS.ProcessEnv), getProwlarrConfig(repository),
    readConnectorBindings(repo, accountId), repo.listConnectedStorages(accountId), hasLegacyDiscoveryConfigHint(accountId), headers(),
  ]);
  // Only the public installation and the affected drive labels may cross into client props.
  const connectors = bindings.map(({ item }) => ({
    ...item, manifest: { ...item.manifest, capabilities: installedCapabilities(item) },
  }));
  const sources = bindings.map(binding => ({ ...binding.item, missingCredential: missingSourceKey(binding) }));
  const hasIndex = !!(prowlarr.baseURL && prowlarr.apiKey);
  const states = [...new Set(drives.filter(usableCueDrive).map(d => d.provider))].map(provider => ({
    label: providerLabel(provider), state: sourceSetupForDrive(provider, sources, hasIndex),
  }));
  const missing = states.filter(d => d.state === "configure").map(d => d.label);
  // Cue lookups are read-only. A live failure can be newer than the saved check.
  const request = await searchParams;
  const selected = drives.find(d => d.id === request.w);
  const requestedCheck = request.check === "sources" && (selected
    ? usableCueDrive(selected) && ["ready", "repair"].includes(sourceSetupForDrive(selected.provider, sources, hasIndex))
    : states.some(d => d.state === "ready" || d.state === "repair"));
  const repair = requestedCheck || (!missing.length && states.some(d => d.state === "repair"));
  const control = localControlOrigin(hdrs);
  const prowlarrBaseURL = prowlarrDb.baseURL ?? "";
  const prowlarrApiKeySet = Boolean(prowlarrDb.apiKey);
  const prowlarrFromEnv =
    (!prowlarrBaseURL && Boolean(prowlarr.baseURL)) || (!prowlarrApiKeySet && Boolean(prowlarr.apiKey));
  // Prowlarr (磁力/PT) only works for brands that support magnet. Hide it when no
  // connected drive supports it. Shown for legacy/env-only setups (no
  // connected_storages rows) so we never hide it from a working 115.
  const showProwlarr = drives.length === 0 || drives.some((drive) => brandSupportsProwlarr(drive.provider));
  const magnetBrands = brandsSupportingProwlarr().join(" / ");

  return (
    <section className="m2-card m2-form-col scroll-mt-24" id="sources">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m2-card-title">片源</h2>
        {!repair && !missing.length && states.some(d => d.state === "ready") && (
          <SourceSetupLink state="repair" />
        )}
      </div>
      <LegacyDiscoveryUpgradeNotice legacyHint={legacyHint} connectorCount={connectors.length} />
      <SourceSetup desktop={resolveIsDesktop()} local={!!control && isSourceSetupHost(new URL(control).hostname)}
        publicSearch={canUseExaMcp()} missing={missing} repair={repair} configured={connectors.length > 0 || hasIndex}>
        <ServiceBlock
          id="source-list"
          name="资源来源"
          collapsible
          defaultOpen={repair || missing.length > 0}
          pills={connectorOverviewPills(connectors)}
          summary={connectors.length ? "" : "接入已有服务，或导入来源定义。"}
        >
          <ConnectorConfigPanel connectors={connectors} />
        </ServiceBlock>
        {showProwlarr ? (
          <ServiceBlock
            name="Prowlarr 磁力 / PT"
            collapsible
            defaultOpen={requestedCheck && hasIndex}
            pills={prowlarrPills({
              baseURL: prowlarr.baseURL ?? "",
              apiKeySet: Boolean(prowlarr.apiKey),
              fromEnv: prowlarrFromEnv,
            })}
            summary={`通过已接入的索引器搜索磁力资源，适用于${magnetBrands}。`}
            details={
              <>
                <p className="m-0">
                  巡影只使用能提取磁力哈希的种子结果。仅有下载地址或 Usenet 条目时，网盘无法使用。更换服务地址时请重新填写密钥。
                </p>
                <p className="m-0">
                  了解 Prowlarr{" "}
                  <a href="https://prowlarr.com/" target="_blank" rel="noopener noreferrer">
                    官网 <ExternalLink size={12} aria-hidden />
                  </a>
                </p>
              </>
            }
          >
            <ProwlarrConfigForm baseURL={prowlarrBaseURL} apiKeySet={prowlarrApiKeySet} configured={hasIndex} />
          </ServiceBlock>
        ) : null}
      </SourceSetup>
    </section>
  );
}

async function SubtitleSourceSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const [connectors, assrtToken, subdlApiKey] = await Promise.all([
    listConnectorsForUi(getWorkflowRepository(), accountId),
    getAssrtToken(repository),
    getSubdlApiKey(repository),
  ]);
  const subtitleConnectorNames = connectors
    .filter((item) => item.enabled && item.manifest.capabilities.subtitles === "text-v1")
    .map((item) => item.manifest.name);
  const tokenSet = Boolean(assrtToken);
  const subdlKeySet = Boolean(subdlApiKey);

  return (
    <details id="subtitle-sources" className="m2-setting-fold">
      <summary>
        <span>字幕来源</span>
        <span className="ml-auto text-sm text-ink-2">{[...subtitleConnectorNames, tokenSet && "assrt.net", subdlKeySet && "SubDL"].filter(Boolean).join("、") || "未设置"}</span>
        <ChevronRight size={17} aria-hidden />
      </summary>
      <div>
        {subtitleConnectorNames.length > 0 ? (
          <ServiceBlock
            name="连接器字幕"
            collapsible={false}
            pills={connectorSubtitlePills(subtitleConnectorNames)}
            summary={`${subtitleConnectorNames.join("、")} 声明支持文本字幕。可在片源设置中检测搜索和正文读取。`}
            children={null}
          />
        ) : null}

        <ServiceBlock
          name="assrt.net 字幕"
          collapsible
          defaultOpen={tokenSet}
          pills={assrtPills({ tokenSet })}
          summary="自动查找中文字幕。"
          details={
            <>
              <p className="m-0">
                assrt.net（伪射手）提供免费官方 API，获取非国产剧集/电影时会自动搜字幕候选，直接下载保存到服务端本地持久化卷，六大网盘（115 / 夸克 / UC / 光鸭 / 123 / 天翼）全部通用、不消耗网盘配额，播放时直接加载。国产内容原生中文对白，不需要此功能。
              </p>
              <p className="m-0">
                了解 assrt.net{" "}
                <a href="https://assrt.net" target="_blank" rel="noopener noreferrer">
                  官网 <ExternalLink size={12} aria-hidden />
                </a>
                {" · 免费申请 Token "}
                <a href="https://secure.assrt.net/user/register.xml" target="_blank" rel="noopener noreferrer">
                  注册页面 <ExternalLink size={12} aria-hidden />
                </a>
              </p>
            </>
          }
        >
          <AssrtTokenForm tokenSet={tokenSet} />
        </ServiceBlock>

        <ServiceBlock
          name="SubDL 字幕"
          collapsible
          defaultOpen={subdlKeySet}
          pills={subdlPills({ apiKeySet: subdlKeySet })}
          summary="按影片编号匹配字幕，可与 assrt.net 一起使用。"
          details={
            <>
              <p className="m-0">
                SubDL 提供免费官方 API，支持直接用影片 TMDB ID 检索中文字幕包，海外新片与美剧覆盖率高。可与 assrt.net 同时启用，后台与详情页会自动汇总多个来源的候选。
              </p>
              <p className="m-0">
                前往{" "}
                <a href="https://subdl.com/panel/api" target="_blank" rel="noopener noreferrer">
                  SubDL 控制台免费申请 API Key <ExternalLink size={12} aria-hidden />
                </a>
              </p>
            </>
          }
        >
          <SubdlApiKeyForm apiKeySet={subdlKeySet} />
        </ServiceBlock>
      </div>
    </details>
  );
}

const DISPLAY_DRIVE_LABELS: Record<string, string> = {
  pan115: "115 网盘",
  quark: "夸克网盘",
  uc: "UC 网盘",
  guangya: "光鸭云盘",
  tianyi: "天翼云盘",
  pan123: "123 网盘",
};

/** 品牌显示名：中英文间空格统一规范，未注册品牌兜底显示原始 provider 串。盘卡与解绑确认共用。 */
function providerLabel(provider: string): string {
  if (provider in DISPLAY_DRIVE_LABELS) return DISPLAY_DRIVE_LABELS[provider]!;
  return isRegisteredStorageProvider(provider) ? getStorageBrand(provider).label : provider;
}

async function DriveSection() {
  await connection();
  const status = await getPan115ConnectionStatus();
  const drives = await getAccountConnectedStorages({ includeSpace: true });
  // #93: derive the header badge from ALL drives — 115-only status made
  // a 光鸭/夸克-only user read a permanent misleading 未连接.
  const headerBadge = driveConnectionBadge({ envConnected: status.connected && status.source === "env", drives });

  return (
    <section className="m2-card">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="m2-card-title">网盘</h2>
        </div>
        <span className={headerBadge.tone === "green" ? "m2-badge m2-badge-ok" : "m2-badge m2-badge-warn"}>
          {headerBadge.tone === "green" ? (
            <ShieldCheck size={12} aria-hidden />
          ) : (
            <TriangleAlert size={12} aria-hidden />
          )}
          {headerBadge.label}
        </span>
      </div>

      {drives.length === 0 ? (
        <p className="mt-0 mb-5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          选择用来保存影片的网盘。
        </p>
      ) : (
        <div className="m2-drive-grid">
          {drives.map((drive) => {
            const frozen = drive.status === "frozen";
            const ready = !frozen && drive.provisioned;
            const spaceSummary = formatDriveSpaceSummary(drive.space);
            const hasCapacity =
              Boolean(drive.space) &&
              Number.isFinite(drive.space?.totalBytes) &&
              (drive.space?.totalBytes ?? 0) > 0 &&
              Number.isFinite(drive.space?.usedBytes);
            const usedPercent = hasCapacity
              ? Math.min(100, Math.max(0, Math.round(((drive.space?.usedBytes ?? 0) / (drive.space?.totalBytes ?? 1)) * 100)))
              : null;

            let badgeTitle = "目录待建";
            let badgeLabel = "目录待建";
            if (frozen) {
              badgeTitle = "凭证已失效，重新绑定同一账号即可恢复";
              badgeLabel = "掉线";
            } else if (ready) {
              badgeTitle = "目录已就绪";
              badgeLabel = "就绪";
            }

            let statusMetaNode = <span className="text-[var(--m2-ink-2)]">就绪</span>;
            if (frozen) {
              statusMetaNode = <span className="font-medium text-[var(--m2-warn)]">掉线 · 重新绑定即恢复</span>;
            } else if (!drive.provisioned) {
              statusMetaNode = <span className="text-[var(--m2-warn)]">目录待建</span>;
            } else if (drive.connectedAt) {
              statusMetaNode = <span className="m2-tabular text-[var(--m2-ink-3)]">{drive.connectedAt.slice(0, 10)} 连接</span>;
            }

            const barTone = spaceSummary.overQuota
              ? "bg-[var(--m2-danger)]"
              : (usedPercent ?? 0) >= 85
                ? "bg-[var(--m2-warn)]"
                : "bg-[var(--m2-accent)]";

            return (
              <article
                key={drive.id}
                id={`drive-${drive.id}`}
                className={`flex min-w-0 scroll-mt-32 flex-col gap-3 rounded-2xl border p-4 transition-colors ${
                  frozen
                    ? "border-[color-mix(in_oklch,var(--m2-warn)_45%,transparent)] bg-[var(--m2-paper-2)]"
                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]"
                }`}
              >
                <div className="flex items-center gap-3">
                  {isRegisteredStorageProvider(drive.provider) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      className="h-9 w-9 shrink-0 rounded-[10px] object-contain drop-shadow-[0_4px_10px_rgba(0,0,0,0.32)]"
                      src={`/brands/${drive.provider}.svg`}
                      alt=""
                      width={36}
                      height={36}
                    />
                  ) : (
                    <span
                      className="inline-block h-9 w-9 shrink-0 rounded-[10px] border border-[var(--m2-rule)] bg-[var(--m2-paper-3)]"
                      aria-hidden
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-[var(--m2-ink)]">
                      {providerLabel(drive.provider)}
                    </div>
                    <div
                      className="truncate font-mono text-[11px] text-[var(--m2-ink-3)]"
                      title={drive.providerUid}
                    >
                      {maskProviderUid(drive.providerUid)}
                    </div>
                  </div>
                  <span
                    className={ready ? "m2-badge m2-badge-ok" : "m2-badge m2-badge-warn"}
                    title={badgeTitle}
                    aria-label={badgeLabel}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        ready ? "bg-[var(--m2-ok)]" : "bg-[var(--m2-warn)]"
                      }`}
                      aria-hidden
                    />
                    {badgeLabel}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className={spaceSummary.overQuota ? "font-medium text-[var(--m2-warn)]" : "m2-tabular text-[var(--m2-ink-2)]"}>
                      {spaceSummary.badgeText}
                    </span>
                    {usedPercent !== null ? (
                      <span className="m2-tabular shrink-0 text-[11px] text-[var(--m2-ink-3)]">
                        已用 {usedPercent}%
                      </span>
                    ) : null}
                  </div>
                  {usedPercent !== null ? (
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m2-progress-track)]"
                      aria-hidden
                    >
                      <div
                        className={`h-full rounded-full transition-[width] duration-300 ${barTone}`}
                        style={{ width: `${usedPercent}%` }}
                      />
                    </div>
                  ) : null}
                  <div className="text-[11px] leading-snug">{statusMetaNode}</div>
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--m2-rule-subtle)] pt-3">
                  <TestConnectionButton storageId={drive.id} />
                  <UnbindStorageButton storageId={drive.id} label={providerLabel(drive.provider)} />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {drives.length > 0 ? (
        <details className="m2-setting-fold">
          <summary>添加或重新登录网盘<ChevronRight size={17} aria-hidden /></summary>
          <AddDriveBrandTabs defaultBrand={null} />
        </details>
      ) : <AddDriveBrandTabs defaultBrand={null} />}
    </section>
  );
}

async function DailySweepSection() {
  await connection();
  const repository = getWorkflowRepository();
  const times = await getDailySweepTimes(repository);
  const concurrency = await getPatrolConcurrency(repository);
  const lastSweepAt = await repository.getSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY);
  const { hhmm } = beijingDateTime();

  const nextSlot = times.find((slot) => slot > hhmm) ?? times[0]!;
  return (
    <section className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          每日追更
        </h2>
        <p className="m2-card-note">定时检查新集，补齐片库中缺少的集数。</p>
      </div>
      <DailySweepForm initial={times} max={MAX_DAILY_SWEEP_TIMES} />
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] pt-4">
        <PatrolNowButton initialLastSweepAt={lastSweepAt} nextSlot={nextSlot} />
      </div>
      <details className="m2-setting-fold mt-5">
        <summary>高级设置<ChevronRight size={17} aria-hidden /></summary>
        <PatrolConcurrencyForm initial={concurrency} max={MAX_PATROL_CONCURRENCY} />
      </details>
    </section>
  );
}

async function PushNotificationSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());

  // Only whether each channel is configured — the plaintext key is never sent
  // to the client.
  const configured: Record<string, boolean> = {};
  for (const key of ["bark", "serverchan", "wecom", "webhook"]) {
    const value = await repository.getSetting(`push_${key}`);
    configured[key] = Boolean(value && value.trim());
  }
  const hasAnyPushConfigured = Object.values(configured).some(Boolean);

  return (
    <section className="m2-card m2-form-col">
      <details open={hasAnyPushConfigured} className="group">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-3 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0 flex-1">
            <h2 className="m2-card-title">
              <Bell size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
              <span>获取通知</span>
            </h2>
            <p className="m2-card-note">
              通过 Bark、Server酱、企业微信或 Webhook 接收进展。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className={hasAnyPushConfigured ? "m2-badge m2-badge-ok" : "m2-badge"}>
              {hasAnyPushConfigured ? "已配置" : "按需开启"}
            </span>
            <ChevronRight
              size={15}
              aria-hidden
              className="shrink-0 text-[var(--m2-ink-3)] transition-transform duration-150 group-open:rotate-90"
            />
          </div>
        </summary>
        <div className="mt-5 border-t border-[var(--m2-rule-subtle)] pt-5">
          <PushNotificationForm configured={configured} />
        </div>
      </details>
    </section>
  );
}

async function PlaybackSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return null;
  const desktop = resolveIsDesktop();
  const repository = getWorkflowRepository();
  const manager = !tailnetPath(await headers()) && await canManageCinema(accountId, repository);
  const autoplay = !desktop || (await repository.getSetting(DESKTOP_AUTOPLAY_KEY)) !== "0";
  return (
    <>
      <PlaybackPreferences desktop={desktop} autoplayNext={autoplay} />
      {manager && !isDemoMode() && <Suspense fallback={<SectionSkeleton />}><CalibrationSection accountId={accountId} /></Suspense>}
      {!desktop && <Suspense fallback={<SectionSkeleton />}><RemoteAccessSection /></Suspense>}
      {!desktop && <Suspense fallback={<SectionSkeleton />}><TailnetSection /></Suspense>}
      {!desktop && <Suspense fallback={<SectionSkeleton />}><VirtualEmbySection /></Suspense>}
      {manager && <Suspense fallback={<SectionSkeleton />}><MediaServerRefreshSection configuredOnly={desktop} /></Suspense>}
    </>
  );
}

async function CalibrationSection({ accountId }: { accountId: string }) {
  await connection();
  const job = await getVirtualEmbyBackfillStatus(accountId).catch(() => null);
  return <LibraryCalibrationPanel initial={job} />;
}

async function RemoteAccessSection() {
  await connection();
  const [account, hdrs] = await Promise.all([getCurrentAccountId(), headers()]);
  if (tailnetPath(hdrs)) return null;
  if (!account || account === "acct_unauthenticated") return null;
  let status;
  try {
    status = await remoteAccess()?.reconcile();
  } catch {
    return <p role="alert" className="m2-pref-note">暂时读不到远程访问配置，请检查主机数据目录。</p>;
  }
  if (!status) return null;
  const repository = getWorkflowRepository();
  const local = !!localControlOrigin(hdrs);
  if (!status.enabled && (!local || !await canManageCinema(account, repository))) return null;
  const devices = local ? await remoteBrowsers(repository) : [];
  return <RemoteAccessPanel initial={{ ...status, devices }} local={local} passwordSet={await hasLoginPassword() !== false} />;
}

async function TailnetSection() {
  await connection();
  const [account, hdrs] = await Promise.all([getCurrentAccountId(), headers()]);
  const local = !!localControlOrigin(hdrs);
  const path = tailnetPath(hdrs);
  if (!account || account === "acct_unauthenticated" || (!local && !path)) return null;
  const repo = getWorkflowRepository();
  try {
    const service = tailnetAccess();
    if (!service) return null;
    const state = await service.reconcile();
    if (!state.enabled && (!local || !await canManageCinema(account, repo))) return null;
    // One-time authorization links only go to the LAN owner's uncached control request.
    const { authUrl: _auth, lan: _lan, ...status } = state;
    const devices = local ? await remoteBrowsers(repo, true) : [];
    return <RemoteAccessPanel kind="tailscale" initial={{ ...status, ...(path && { lastPath: path }), devices }}
      local={local} passwordSet={await hasLoginPassword() !== false} />;
  } catch {
    return <p role="alert" className="m2-pref-note">暂时读不到 Tailscale 配置，请检查主机数据目录。</p>;
  }
}

async function VirtualEmbySection() {
  await connection();
  const [accountId, hdrs] = await Promise.all([getCurrentAccountId(), headers()]);
  const isOwner = !tailnetPath(hdrs) && accountId !== "acct_unauthenticated";
  if (!accountId || accountId === "acct_unauthenticated") return null;
  const repository = getWorkflowRepository();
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
  const token = enabled ? await ensureVirtualEmbyToken(repository, accountId) : "";
  const initialServerUrl = resolveRequestOrigin(hdrs);
  let access;
  try { access = remoteAccess()?.status(); } catch { /* Keep existing addresses usable on a volume error. */ }
  const privateEntry = !!tailnetPath(hdrs);
  let privateAccess;
  if (privateEntry || localControlOrigin(hdrs)) {
    try { privateAccess = tailnetAccess()?.status(); } catch { /* Other addresses remain available. */ }
  }
  const endpoints = composeEmbyEndpoints({
    isRemote,
    isTailnet: privateEntry,
    requestOrigin: initialServerUrl,
    lan: access?.lan ?? privateAccess?.lan,
    public: access?.address,
    tailscale: privateAccess?.phase === "online" ? privateAccess.address : null,
  });

  return (
    <section id="virtual-emby" className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Tv size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>私人影院直连服务</span>
        </h2>
        <p className="m2-card-note">
          在 Infuse、VidHub、网易爆米花或 Yamby 里直接打开巡影片库。
        </p>
      </div>
      <VirtualEmbyPanel
        initialEnabled={enabled}
        initialServerUrl={initialServerUrl}
        endpoints={endpoints}
        {...(privateEntry && {tailnetMedia:allowsTailnetMedia(hdrs)})}
        username={account?.username ?? "default"}
        initialToken={token}
        isOwner={isOwner}
        isRemote={isRemote}
        counts={counts}
        publicCounts={summaryState.value.publicCounts}
        countError={summaryState.error}
      />
    </section>
  );
}
