import { driveConnectionBadge } from "../../lib/settings-badge";
import { getHasSpaceAttention } from "../../lib/cinema-library";
import { maskLlmApiKey } from "../../lib/llm-endpoint-guard";
import { maskProviderUid } from "../../lib/mask-provider-uid";
import { resolveRequestOrigin } from "../../lib/request-origin";
import Link from "next/link";
import { connection } from "next/server";
import { headers } from "next/headers";
import { Suspense } from "react";
import {
  ArrowRight,
  Bell,
  Bot,
  Cable,
  CalendarClock,
  ChevronRight,
  Clapperboard,
  ExternalLink,
  KeyRound,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Subtitles,
  TriangleAlert,
  Tv,
  Users,
} from "lucide-react";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { MuseChannelsSection } from "../../components/settings/muse-channels-section";
import { AddDriveBrandTabs } from "../../components/add-drive-brand-tabs";
import { TestConnectionButton } from "../../components/test-connection-button";
import { UnbindStorageButton } from "../../components/unbind-storage-button";
import { PushNotificationForm } from "../../components/push-notification-form";
import { MediaServerRefreshForm } from "../../components/media-server-refresh-form";
import { VirtualEmbyPanel } from "../../components/virtual-emby-panel";
import { getVirtualEmbyBackfillStatus } from "../../lib/virtual-emby-backfill-runner";
import { LlmConfigForm } from "../../components/llm-config-form";
import { RestoreFreeLlmButton } from "../../components/restore-free-llm-button";
import { TmdbApiKeyForm } from "../../components/tmdb-api-key-form";
import { AssrtTokenForm } from "../../components/assrt-token-form";
import { SubdlApiKeyForm, XunleiSubtitlesToggle } from "../../components/subtitle-sources-form";
import { ProwlarrConfigForm } from "../../components/prowlarr-config-form";
import { HaisouConfigForm } from "../../components/haisou-config-form";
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
  haisouPills,
  isEnvBackedValue,
  jevPills,
  llmPills,
  pansouPills,
  prowlarrPills,
  subdlPills,
  tmdbPills,
  xunleiSubtitlePills,
} from "../../lib/service-status";
import { PanSouConfigForm } from "../../components/pansou-config-form";
import { DailySweepForm } from "../../components/daily-sweep-form";
import { PatrolConcurrencyForm } from "../../components/patrol-concurrency-form";
import { PatrolNowButton } from "../../components/patrol-now-button";
import { SettingsTabs } from "../../components/settings-tabs";
import { PasswordChangeForm } from "../../components/password-change-form";
import { AccountAdminPanel } from "../../components/account-admin-panel";
import { RemoteAccessSection } from "../../components/settings/remote-access-section";
import { UpdateSection } from "../../components/settings/update-section";
import { SettingsActionInbox } from "../../components/settings-action-inbox";
import { SupportAuthorLink } from "../../components/support-author-link";
import {
  loadSettingsAttentionSummary,
  markSettingsAttentionSeen,
  resolveCurrentIsOwner,
} from "../../lib/settings-attention-server";
import {
  getAccountConnectedStorages,
  getAccountScopedSettings,
  getAccountSubtitleConfig,
  getCurrentAccountId,
  getCurrentAccountSummary,
  isMultiUserEnabled,
  isRemoteRequest,
  listManagedAccounts,
  getDailySweepTimes,
  getPatrolConcurrency,
  MAX_DAILY_SWEEP_TIMES,
  MAX_PATROL_CONCURRENCY,
  LAST_SWEEP_COMPLETED_AT_SETTING_KEY,
  beijingDateTime,
  getPan115ConnectionStatus,
  getWorkflowRepository,
  getLlmConfig,
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
  getProwlarrConfig,
  HAISOU_API_KEY_SETTING_KEY,
  getHaisouApiKey,
  resolveAgentModelConfig,
  getJevConfig,
  getJevBaseUrlOverride,
  getJevInheritedBaseUrl,
  isJevPrefilterActive,
  JEV_API_KEY_SETTING_KEY,
  JEV_BASE_URL_SETTING_KEY,
  JEV_MODEL_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  resolveGlobalWorkspace,
  resolveIsDesktop,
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
  MEDIA_SERVER_SETTING_KEYS,
  parseMediaServerDelaySeconds,
  readMediaServerConfig,
} from "@media-track/workflow";
import { isDemoMode } from "../../lib/demo-mode";

function SectionSkeleton({ fullWidth = false }: { fullWidth?: boolean }) {
  return (
    <div
      className={`${fullWidth ? "w-full" : "m2-form-col"} h-44 animate-pulse rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]`}
      aria-hidden
    />
  );
}

export default function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  const content = (
    <div className="m2-container pt-10 pb-16">
      <div className="m2-settings-shell">
        <header className="mb-8 border-b border-[var(--m2-rule-subtle)] pb-6">
          <h1 className="m2-display text-[clamp(26px,3vw,34px)] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
            设置
          </h1>
          <p className="mt-1.5 text-sm text-[var(--m2-ink-2)]">
            网盘连接、播放直连、AI 模型与系统运行配置
          </p>
        </header>

        {isDemoMode() ? (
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
        ) : (
          <>
            <Suspense fallback={null}>
              <SettingsAttentionSection searchParams={searchParams} />
            </Suspense>
            <Suspense fallback={<SectionSkeleton fullWidth />}>
              <SettingsTabs
                drives={
                  <Suspense fallback={<SectionSkeleton fullWidth />}>
                    <Pan115Section />
                  </Suspense>
                }
                playback={
                  <>
                    <Suspense fallback={<SectionSkeleton />}>
                      <VirtualEmbySection />
                    </Suspense>
                    <Suspense fallback={<SectionSkeleton />}>
                      <MediaServerRefreshSection />
                    </Suspense>
                  </>
                }
                services={
                  <>
                    <Suspense fallback={<SectionSkeleton />}>
                      <LlmConfigSection />
                    </Suspense>
                    <MuseChannelsSection />
                    <Suspense fallback={<SectionSkeleton />}>
                      <TmdbApiKeySection />
                    </Suspense>
                    <Suspense fallback={<SectionSkeleton />}>
                      <ResourceProviderSection />
                    </Suspense>
                    <Suspense fallback={<SectionSkeleton />}>
                      <SubtitleSourceSection />
                    </Suspense>
                  </>
                }
                patrol={
                  <>
                    <Suspense fallback={<SectionSkeleton />}>
                      <DailySweepSection />
                    </Suspense>
                    <Suspense fallback={<SectionSkeleton />}>
                      <MusePreferenceBridgeSection searchParams={searchParams} />
                    </Suspense>
                    <Suspense fallback={<SectionSkeleton />}>
                      <PushNotificationSection />
                    </Suspense>
                  </>
                }
                update={
                  <Suspense fallback={null}>
                    <UpdateSection />
                  </Suspense>
                }
                account={
                  <>
                    <Suspense fallback={null}>
                      <PasswordChangeSection />
                    </Suspense>
                    <Suspense fallback={null}>
                      <AccountManagementSection />
                    </Suspense>
                  </>
                }
                // Fallback is null, not a skeleton: a skeleton element would stream
                // into the slot and the empty-slot observer would read the tab as
                // visible before we know whether the viewer is the 站主.
                remote={
                  // 桌面版没有远程访问功能(自托管才有):slot 置空 →
                  // SettingsTabs 观察不到内容 → 「远程访问」tab 不出现。
                  resolveIsDesktop() ? null : (
                    <Suspense fallback={null}>
                      <RemoteAccessSection searchParams={searchParams} />
                    </Suspense>
                  )
                }
              />
            </Suspense>
            <footer className="mt-12 flex justify-center border-t border-[var(--m2-rule-subtle)] pt-6">
              <SupportAuthorLink />
            </footer>
          </>
        )}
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

async function SettingsWorkspaceShell({
  searchParams,
  children,
}: {
  searchParams: Promise<{ w?: string }>;
  children: React.ReactNode;
}) {
  await connection();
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

async function PasswordChangeSection() {
  // connection() FIRST: cacheComponents would otherwise prerender this at build time
  // (multi-user off) and bake it as null → never shows in production multi-user.
  await connection();
  if (!isMultiUserEnabled()) return null;
  return (
    <section id="password" className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <KeyRound size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>修改密码</span>
        </h2>
        <p className="m2-card-note">修改后所有登录会话失效，需用新密码重新登录</p>
      </div>
      <PasswordChangeForm />
    </section>
  );
}

async function AccountManagementSection() {
  await connection();
  if (!isMultiUserEnabled()) return null;
  const me = await getCurrentAccountSummary();
  if (!me?.isOwner) return null;
  const accounts = await listManagedAccounts(await getCurrentAccountId());
  if (!accounts) return null;
  return (
    <section id="accounts" className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Users size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>账号管理</span>
        </h2>
        <p className="m2-card-note">作为站主，你可以为忘记密码的用户重置密码（不影响他们的网盘和媒体库）</p>
      </div>
      <AccountAdminPanel accounts={accounts} />
    </section>
  );
}

async function LlmConfigSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const isMultiUser = isMultiUserEnabled();
  const isOwner = !isMultiUser || (await resolveCurrentIsOwner());
  const [ownBaseURL, ownModelId, ownApiKey] = await Promise.all([
    repository.getOwnSetting(LLM_BASE_URL_SETTING_KEY),
    repository.getOwnSetting(LLM_MODEL_ID_SETTING_KEY),
    repository.getOwnSetting(LLM_API_KEY_SETTING_KEY),
  ]);
  const hasOwnLlm = Boolean(ownBaseURL?.trim() || ownModelId?.trim() || ownApiKey?.trim());
  const llmDb = await getLlmConfig(repository);
  const baseURL = llmDb.baseURL ?? "";
  const modelId = llmDb.modelId ?? "";
  const rawSavedApiKey = llmDb.apiKey ?? "";
  const apiKeySet = Boolean(rawSavedApiKey);
  const apiKeyMask = maskLlmApiKey(rawSavedApiKey);
  // The form shows the DB values; the pill shows what acquisitions will actually use —
  // the worker's own resolver (DB → AGENT_MODEL_* → XIAOMI_MIMO_* → 出厂免费预设).
  const effectiveLlm = await resolveAgentModelConfig(repository);
  // 免费档判定用 spec 的 predicate（生效值逐字 == 出厂预设），不只看 source：
  // 「换回免费模型」把预设写进 DB 后 source 是 "db"，但界面必须回到出厂态
  // （胶囊「Kilo 免费池」、表单预填、无按钮）——spec e2e 第 2 步就断言这个。
  const fromFreePreset = isFreeLlmPreset(effectiveLlm);
  // Multi-user isolation: a non-owner account that has NOT configured its own LLM MUST NOT
  // see the operator's private baseURL or apiKeyMask in form inputs (which would also freeze
  // the operator's URL without a key if the member clicked Save).
  const hideInheritedOperatorLlm = isMultiUser && !isOwner && !hasOwnLlm;
  const usingSharedOperatorModel = hideInheritedOperatorLlm && !fromFreePreset;
  // fromEnv: a non-blank effective value was filled in by env because its DB field is blank.
  // 免费档不算 env 补的（预设是我们写死的）：isEnvBackedValue 对「DB 空 + 预设生效值」
  // 会误报 true，以前免费态胶囊错误地叠「来自环境变量」就是这么来的。
  const llmFromEnv =
    !fromFreePreset &&
    !usingSharedOperatorModel &&
    (isEnvBackedValue(baseURL, effectiveLlm.baseURL) ||
      isEnvBackedValue(modelId, effectiveLlm.modelId) ||
      (!apiKeySet && Boolean(effectiveLlm.apiKey?.trim())));
  const formBaseURL = fromFreePreset
    ? FREE_LLM_PRESET.baseURL
    : hideInheritedOperatorLlm
      ? ""
      : baseURL;
  const formModelId = fromFreePreset
    ? FREE_LLM_PRESET.modelId
    : hideInheritedOperatorLlm
      ? ""
      : modelId;
  const formApiKeySet = fromFreePreset || hideInheritedOperatorLlm ? false : apiKeySet;
  const formApiKeyMask = fromFreePreset || hideInheritedOperatorLlm ? "" : apiKeyMask;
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
    <section className="m2-card m2-form-col">
      <div id="llm" className="mb-5 scroll-mt-20">
        <h2 className="m2-card-title">
          <Bot size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>AI 模型配置</span>
        </h2>
        <p className="m2-card-note">用于影伴对话、智能识片与自动追更，以及协助快速筛选候选的预筛模型</p>
      </div>
      <div>
        <ServiceBlock
          name="主模型"
          collapsible={false}
          pills={llmPills({
            baseURL: effectiveLlm.baseURL ?? "",
            modelId: effectiveLlm.modelId ?? "",
            fromEnv: llmFromEnv,
            fromFreePreset,
          })}
          summary={
            fromFreePreset
              ? "任意 OpenAI 兼容服务；当前用的是内置免费默认值，可直接改成自己的。"
              : "任意 OpenAI 兼容服务；Key 只存你本机。"
          }
          details={
            fromFreePreset ? (
              <p className="m-0">
                当前生效的内置免费默认值来自 Kilo Code 公共免费模型池：无需注册、不用填
                Key；每小时限 200 次请求，默认模型为 {FREE_LLM_PRESET.modelId}。该池由第三方提供，可能限速或变动，不保证一直可用。清空地址保存即恢复默认。
              </p>
            ) : (
              <p className="m-0">
                自带你自己的 key——它只存在你这台机器的数据库里，作者看不到。未配置时回落内置免费模型；本地模型
                Key 可留空。留空 API Key 不会改动已保存的值。
              </p>
            )
          }
          headerAction={fromFreePreset ? undefined : <RestoreFreeLlmButton />}
        >
          {/* 出厂态表单预填：DB 空时展示预设的真实值（可改）。只在免费档预填 ——
              env 层在供值时（DB 空、source=env）保持显示 DB 空值，预填会把预设冻进
              账号行、盖掉 env 层（同下方 Jev override 不预填继承值的理由）。
              key 绑定服务端初始值：保存/「换回免费模型」后的 router.refresh() 会让
              useState 的旧值让位给服务端真相 —— 否则点完换回按钮表单还留着旧服务地址，
              用户再点一次保存就把旧配置悄悄写回去了（走查实证过这个陷阱）。输入过程
              不会触发（props 只在 action 成功 + refresh 后才变）。 */}
          {usingSharedOperatorModel ? (
            <p className="mb-3 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
              当前账号未单独配置模型，正在共用站主配置的共享 AI 模型；如需改用自己的服务，直接在下方填写并保存即可覆盖。
            </p>
          ) : null}
          <LlmConfigForm
            key={`${formBaseURL}|${formModelId}`}
            baseURL={formBaseURL}
            modelId={formModelId}
            apiKeySet={formApiKeySet}
            apiKeyMask={formApiKeyMask}
            hasEffectiveConfig={Boolean(effectiveLlm.baseURL && effectiveLlm.modelId)}
          />
        </ServiceBlock>
        <ServiceBlock
          name="Jev 候选预筛"
          collapsible
          defaultOpen={Boolean(jev.apiKey || jevBaseUrlOverride)}
          pills={jevPills({
            apiKeySet: Boolean(jev.apiKey),
            healthy: jev.health === "ok",
            active: isJevPrefilterActive(jev),
            model: jevModel,
            fromEnv: jevFromEnv,
          })}
          summary="搜索结果进入智能选源前先剔除无关候选、标记存疑；每次搜索约 1–3 秒，成本可忽略。未配置时不产生任何调用。"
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
          summary="每次找片或补缺集前先参考这部作品的笔记，结束后把搜不到的词、假资源、好用的字幕组记下来。"
          details={
            <p className="m-0">
              为了避免重复踩坑，系统会把找片教训写成笔记，比如「带 2025 搜不到，这部 2026 年才开播」。每部作品的笔记在详情中可查、记错了可一键删除；对所有作品都适用的通用经验列在这里。
            </p>
          }
        >
          <AgentMemoryStats stats={memoryStats} enabled={memoryEnabled} now={memoryNow.toISOString()} />
          <AgentMemoryNotes
            address={{ scope: "global" }}
            items={globalMemories.map((m) => toMemoryItem(m, memoryDriveLabel))}
            summaryLabel="查看通用经验（{n} 条）"
            now={memoryNow.toISOString()}
          />
        </ServiceBlock>
      </div>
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
    <section className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Clapperboard size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>TMDB 元数据</span>
        </h2>
        <p className="m2-card-note">影视资料、海报与播出排期来源</p>
      </div>
      <div>
        <ServiceBlock
          name="TMDB"
          collapsible
          defaultOpen={apiKeySet}
          pills={tmdbPills({ userKeySet: apiKeySet, envKeySet })}
          summary="海报、简介、集数的来源；默认走内置代理兜底，填自己的 Token 可直连。"
          details={
            <>
              <p className="m-0">
                你在页面上看到的电影、剧集海报、简介、集数等数据，都来自 The Movie Database (TMDB)。默认由代理服务兜底（已缓存、开箱即用，无需任何配置）。想更稳定可申请自己的 API Read Token 填入直连你自己的额度；调不通时会自动回退到代理。留空不改动已保存的值。
              </p>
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
            </>
          }
        >
          <TmdbApiKeyForm apiKeySet={apiKeySet} />
        </ServiceBlock>
      </div>
    </section>
  );
}

const PANSOU_SELF_HOST_TUTORIAL_URL =
  "https://github.com/fancydirty/mediary-scout/blob/main/docs/pansou-self-host.md";

async function ResourceProviderSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const isMultiUser = isMultiUserEnabled();
  const isOwner = !isMultiUser || (await resolveCurrentIsOwner());
  const pansouBaseURL = (await repository.getSetting(PANSOU_BASE_URL_SETTING_KEY)) ?? "";
  const pansouHealth = (await repository.getSetting(PANSOU_HEALTH_SETTING_KEY)) ?? "";
  const haisouApiKeySet = Boolean((await repository.getSetting(HAISOU_API_KEY_SETTING_KEY))?.trim());
  // The form shows DB state; the pill follows what the worker mounts (DB → env).
  const haisouFromEnv = !haisouApiKeySet && Boolean((await getHaisouApiKey(repository))?.trim());
  // Ownership-tier isolated Prowlarr reads (never raw `repository.getSetting` on PROWLARR_*):
  // `prowlarrDb` reads DB-only config; `prowlarr` applies DB → env fallback for the pill.
  const [prowlarrDb, prowlarr] = await Promise.all([
    getProwlarrConfig(repository, {} as NodeJS.ProcessEnv),
    getProwlarrConfig(repository),
  ]);
  const prowlarrBaseURL = prowlarrDb.baseURL ?? "";
  const prowlarrApiKeySet = Boolean(prowlarrDb.apiKey);
  const prowlarrFromEnv =
    (!prowlarrBaseURL && Boolean(prowlarr.baseURL)) || (!prowlarrApiKeySet && Boolean(prowlarr.apiKey));
  // Prowlarr (磁力/PT) only works for brands that support magnet. Hide it when no
  // connected drive supports it. Shown for legacy/env-only setups (no
  // connected_storages rows) so we never hide it from a working 115.
  const drives = await getAccountConnectedStorages();
  const showProwlarr = drives.length === 0 || drives.some((drive) => brandSupportsProwlarr(drive.provider));
  const isDesktop = resolveIsDesktop();
  const magnetBrands = brandsSupportingProwlarr().join(" / ");
  const ownerCanEditProviders = !isMultiUser || isOwner;

  return (
    <section className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Radio size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>资源提供商</span>
        </h2>
        <p className="m2-card-note">
          {showProwlarr
            ? "自动找片的资源来源；以网盘搜索为主，磁力源可选加挂、结果自动合并"
            : "自动找片的资源来源；当前已连接的网盘不支持磁力离线，Prowlarr 已自动隐藏"}
        </p>
      </div>
      <div>
        <ServiceBlock
          name="网盘资源搜索（内置）"
          collapsible
          defaultOpen={ownerCanEditProviders && (Boolean(pansouBaseURL.trim()) || pansouHealth === "unreachable")}
          pills={pansouPills({
            // The two layers of resolveUserPanSouBaseUrl (DB, then env PANSOU_BASE_URL);
            // both blank → the runtime falls back to the public DEFAULT_PANSOU_BASE_URL.
            dbBaseURL: pansouBaseURL,
            envBaseURL: process.env.PANSOU_BASE_URL?.trim() ?? "",
            health: pansouHealth,
          })}
          summary={
            isDesktop
              ? "未配置时用公共默认实例，建议自建。"
              : "默认内置、开箱即用；填地址可换成自建或公共实例。"
          }
          details={
            <>
              {isDesktop ? (
                <p className="m-0">
                  桌面端<b>不含</b>内置搜索容器。未在下方配置时，默认指向公共实例（资源有限、偶尔不稳）。想要更丰富的网盘源（尤其 115 分享、4K），建议自建一个配好频道的实例，把地址填在下方。{" "}
                  <a href={PANSOU_SELF_HOST_TUTORIAL_URL} target="_blank" rel="noopener noreferrer">
                    查看自建教程 <ExternalLink size={12} aria-hidden />
                  </a>
                </p>
              ) : (
                <p className="m-0">
                  内置网盘资源搜索源，开箱即用。docker compose 部署会自动指向自带容器；想换成自建实例或公共域名时在此手填覆盖。留空则回退到环境变量 / 公共默认实例。
                </p>
              )}
              <p className="m-0">
                <a href="https://github.com/fish2018/pansou" target="_blank" rel="noopener noreferrer">
                  了解更多 <ExternalLink size={12} aria-hidden />
                </a>
              </p>
            </>
          }
        >
          {ownerCanEditProviders ? (
            <PanSouConfigForm baseURL={pansouBaseURL} />
          ) : (
            <p className="m-0 text-xs text-[var(--m2-ink-3)]">
              网盘资源搜索源由站主统一配置维护，当前账号仅使用站点配置。
            </p>
          )}
        </ServiceBlock>
        <ServiceBlock
          name="海搜 (haisou)"
          collapsible
          defaultOpen={haisouApiKeySet}
          pills={haisouPills({ apiKeySet: haisouApiKeySet || haisouFromEnv, fromEnv: haisouFromEnv })}
          summary="补充源：自有索引（夸克 2.48 亿文件，光鸭/天翼也有量）。走站方官方 API，每天前 100 次免费。"
          details={
            <>
              <p className="m-0">
                海搜是独立索引的网盘搜索库，与默认搜索源数据不重合。此接入走官方开放接口，只需填写 API Key，不需要登录账号或粘贴 cookie。
              </p>
              <p className="m-0">
                <b>每天前 100 次免费</b>，之后阶梯计费（约 $0.0001/次）。按常规用量（每天巡检一两个时间点）够用；如果巡检时间点很密或同时追很多部，可能会碰到额度上限。额度用完后该源会返回「没结果」而不是报错，适合作为主力源的补充。
              </p>
              <p className="m-0">
                取 Key：{" "}
                <a href="https://www.idatariver.com/zh-cn/console/apikeys" target="_blank" rel="noopener noreferrer">
                  idatariver 控制台 → API Keys <ExternalLink size={12} aria-hidden />
                </a>{" "}
                （注册免费，选中 haisou API 项目即可）
              </p>
            </>
          }
        >
          <HaisouConfigForm apiKeySet={haisouApiKeySet} />
        </ServiceBlock>
        {showProwlarr ? (
          <ServiceBlock
            name="Prowlarr 磁力 / PT"
            collapsible
            defaultOpen={ownerCanEditProviders && Boolean(prowlarrBaseURL || prowlarrApiKeySet)}
            pills={prowlarrPills({
              baseURL: prowlarr.baseURL ?? "",
              apiKeySet: Boolean(prowlarr.apiKey),
              fromEnv: prowlarrFromEnv,
            })}
            summary={`把你的种子站聚合成一个 API，磁力靠秒传瞬时落盘；仅对支持磁力的盘生效（${magnetBrands}）。`}
            details={
              <>
                <p className="m-0">
                  Prowlarr 是索引器聚合器：用它把你的公共/私有种子站统一成一个 API，找片时会把磁力候选与网盘搜索结果合并挑选。磁力靠网盘秒传瞬时转存。不填则只用内置网盘搜索。留空 API Key 不改动已保存的值。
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
            {ownerCanEditProviders ? (
              <ProwlarrConfigForm baseURL={prowlarrBaseURL} apiKeySet={prowlarrApiKeySet} />
            ) : (
              <p className="m-0 text-xs text-[var(--m2-ink-3)]">
                Prowlarr 索引服务由站主统一配置维护，当前账号仅使用站点配置。
              </p>
            )}
          </ServiceBlock>
        ) : null}
      </div>
    </section>
  );
}

async function SubtitleSourceSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const subtitleCfg = await getAccountSubtitleConfig(repository);
  const xunleiEnabled = subtitleCfg.xunleiEnabled;
  const tokenSet = Boolean(subtitleCfg.assrtToken);
  const subdlKeySet = Boolean(subtitleCfg.subdlApiKey);

  return (
    <section className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Subtitles size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>字幕来源</span>
        </h2>
        <p className="m2-card-note">外挂中文字幕自动补全（开箱即用免 Key 中文源 + 多源并行检索，本地持久化卷六盘通用）</p>
      </div>
      <div>
        <ServiceBlock
          name="迅雷公开中文字幕（默认）"
          collapsible={false}
          pills={xunleiSubtitlePills({ enabled: xunleiEnabled })}
          summary="免 API Key、免注册、零验证码，开箱即可自动匹配中文简体/双语 .srt / .ass 外挂字幕。"
          details={
            <p className="m-0">
              调用迅雷公开字幕索引按片名与剧集号匹配字幕文件，直接下载保存到本地持久化卷并自动转码，网页播放器、桌面端与直连播放器开箱即可加载。若同时配置了伪射手或 SubDL，会多源并行合并候选。
            </p>
          }
        >
          <XunleiSubtitlesToggle initialEnabled={xunleiEnabled} />
        </ServiceBlock>

        <ServiceBlock
          name="assrt.net 字幕"
          collapsible
          defaultOpen={tokenSet}
          pills={assrtPills({ tokenSet })}
          summary="伪射手官方免费 API：自动搜非国产内容中文字幕，支持自动解压 .zip 并将 GB18030/UTF-16 转码为 UTF-8。"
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
          name="SubDL 官方免费字幕"
          collapsible
          defaultOpen={subdlKeySet}
          pills={subdlPills({ apiKeySet: subdlKeySet })}
          summary="官方免费 REST API，支持按 TMDB ID 精准匹配海外电影/美剧中文字幕，与伪射手互补。"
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
    </section>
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

async function Pan115Section() {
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
          <h2 className="m2-card-title">
            <Cable size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
            <span>网盘连接</span>
          </h2>
          <p className="m2-card-note">多块网盘统一协作：根据资源画质与剩余空间自动入库，单盘能收齐绝不拆盘</p>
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
        <div className="m2-card-subtle mb-5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          还没有连接任何网盘，选择下方品牌完成连接后即可开始获取资源。
        </div>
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
                className={`flex min-w-0 flex-col gap-3 rounded-2xl border p-4 transition-colors ${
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

      <div className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-6">
        <div className="mb-3.5">
          <h3 className="m-0 text-sm font-semibold text-[var(--m2-ink)]">
            {drives.length > 0 ? "添加网盘 · 选择品牌开始连接" : "添加你的第一块网盘"}
          </h3>
          {drives.length > 0 ? (
            <p className="mt-1 mb-0 text-xs text-[var(--m2-ink-3)]">
              不同账号即新增一块可用网盘；绑已连的同一账号会自动刷新登录
            </p>
          ) : null}
        </div>
        <AddDriveBrandTabs defaultBrand={drives.length > 0 ? null : "pan115"} />
      </div>

      <p className="mt-5 mb-0 flex items-start gap-2 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--m2-ink-3)]">
        <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--m2-warn)]" />
        <span>同一网盘账号勿在多个账号或多个实例绑定，易触发风控；每个网盘账号在本实例内只能归属一个用户。</span>
      </p>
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
  // 坏 ISO 串（手改/旧版遗留）会让 format() 抛 RangeError 炸掉整页 SSR——先验有效性。
  const lastSweepDate = lastSweepAt ? new Date(lastSweepAt) : null;
  const lastLabel =
    lastSweepDate && Number.isFinite(lastSweepDate.getTime())
      ? new Intl.DateTimeFormat("zh-CN", {
          timeZone: "Asia/Shanghai",
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(lastSweepDate)
      : "尚未巡检";

  return (
    <section className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <CalendarClock size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>每日定时巡检</span>
        </h2>
        <p className="m2-card-note">在这些时间点自动追更：检查已追踪剧集，获取新播出或仍缺失的集数</p>
      </div>
      <div className="space-y-4">
        <DailySweepForm initial={times} max={MAX_DAILY_SWEEP_TIMES} />
        <PatrolConcurrencyForm initial={concurrency} max={MAX_PATROL_CONCURRENCY} />
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] pt-4">
        <PatrolNowButton />
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
          上次巡检 {lastLabel} · 下次巡检 {nextSlot}
        </span>
      </div>
    </section>
  );
}

async function MusePreferenceBridgeSection({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  await connection();
  const { w } = await searchParams;
  const trimmedW = w?.trim();
  const museHref = trimmedW ? `/muse?w=${encodeURIComponent(trimmedW)}` : "/muse";
  return (
    <section className="m2-card m2-form-col">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <h2 className="m2-card-title">
            <Sparkles size={17} aria-hidden className="shrink-0 text-[var(--m2-accent-text)]" />
            <span>观影口味、画质选源与主动提醒边界</span>
          </h2>
          <p className="m2-card-note">
            画质与语言字幕选源偏好、多网盘分工及主动打扰边界已交由「影伴」统一接管。直接和影伴说一句（如「以后优先 4K」「日漫用 1080p」「夜间 0 点后别打扰我」）即可即时生效并长期记住。
          </p>
        </div>
        <Link
          href={museHref}
          className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 self-start rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] px-4 text-xs font-semibold text-[var(--m2-accent-text)] no-underline transition hover:border-[var(--m2-accent)] sm:self-center"
        >
          <span>去影伴调整偏好与边界</span>
          <ArrowRight size={13} aria-hidden />
        </Link>
      </div>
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
              <span>单向推送渠道（Bark / Server酱 / 企业微信 / Webhook）</span>
            </h2>
            <p className="m2-card-note">
              微信 / Telegram 影伴已支持双向对话与主动播报；如仍需纯单向推送可在此配置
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

async function VirtualEmbySection() {
  await connection();
  const [accountId, isOwner, hdrs] = await Promise.all([
    getCurrentAccountId(),
    resolveCurrentIsOwner(),
    headers(),
  ]);
  if (!accountId || accountId === "acct_unauthenticated") return null;
  const repository = getWorkflowRepository();
  const isRemote = isRemoteRequest(hdrs);
  const [enabled, account, summaryState, initialBackfillStatus] = await Promise.all([
    isVirtualEmbyEnabled(repository),
    repository.getAccountById(accountId),
    loadVirtualEmbySettingsSummary(repository, accountId, { allowProxyStreams: !isRemote })
      .then((value) => ({ value, error: false }))
      .catch(() => ({
        value: { movies: 0, series: 0, episodes: 0, unindexedSeasons: 0 },
        error: true,
      })),
    getVirtualEmbyBackfillStatus(accountId).catch(() => undefined),
  ]);
  const counts = {
    movies: summaryState.value.movies,
    series: summaryState.value.series,
    episodes: summaryState.value.episodes,
  };
  const token = enabled ? await ensureVirtualEmbyToken(repository, accountId) : "";
  const initialServerUrl = resolveRequestOrigin(hdrs);

  return (
    <section id="virtual-emby" className="m2-card m2-form-col">
      <div className="mb-5">
        <h2 className="m2-card-title">
          <Tv size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>私人影院直连服务</span>
        </h2>
        <p className="m2-card-note">
          把已连接的网盘聚合成统一片库，供 Infuse、VidHub、网易爆米花、Yamby 等播放器零扫库直连观看
        </p>
      </div>
      <VirtualEmbyPanel
        initialEnabled={enabled}
        initialServerUrl={initialServerUrl}
        username={account?.username ?? "default"}
        initialToken={token}
        isOwner={isOwner}
        isRemote={isRemote}
        counts={counts}
        unindexedSeasons={summaryState.value.unindexedSeasons}
        unindexedCountError={summaryState.error}
        initialBackfillStatus={initialBackfillStatus}
      />
    </section>
  );
}

async function MediaServerRefreshSection() {
  await connection();
  if (!(await resolveCurrentIsOwner())) return null;
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const [embyUrl, embyKey, jellyfinUrl, jellyfinKey, plexUrl, plexToken, webhookUrl, delayRaw, effective] =
    await Promise.all([
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.webhookUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.delaySeconds),
      readMediaServerConfig(repository),
    ]);

  const hasAnyMediaServerConfigured = Boolean(
    effective.emby || effective.jellyfin || effective.plex || effective.webhookUrl,
  );

  return (
    <section className="m2-card m2-form-col">
      <details open={hasAnyMediaServerConfigured} className="group">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-3 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0 flex-1">
            <h2 className="m2-card-title">
              <RefreshCw size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
              <span>进阶：同步外部 Emby / Jellyfin / Plex / Webhook</span>
            </h2>
            <p className="m2-card-note">
              新视频落盘后自动通知你已有的媒体服务器刷新入库，无需手动扫库
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className={hasAnyMediaServerConfigured ? "m2-badge m2-badge-ok" : "m2-badge"}>
              {hasAnyMediaServerConfigured ? "已配置" : "按需开启"}
            </span>
            <ChevronRight
              size={15}
              aria-hidden
              className="shrink-0 text-[var(--m2-ink-3)] transition-transform duration-150 group-open:rotate-90"
            />
          </div>
        </summary>
        <div className="mt-5 border-t border-[var(--m2-rule-subtle)] pt-5">
          <MediaServerRefreshForm
            initial={{
              embyUrl: embyUrl ?? "",
              embyKeySet: Boolean(embyKey?.trim()),
              jellyfinUrl: jellyfinUrl ?? "",
              jellyfinKeySet: Boolean(jellyfinKey?.trim()),
              plexUrl: plexUrl ?? "",
              plexTokenSet: Boolean(plexToken?.trim()),
              webhookSet: Boolean(webhookUrl?.trim()),
              delaySeconds: parseMediaServerDelaySeconds(delayRaw),
            }}
          />
        </div>
      </details>
    </section>
  );
}
