// apps/web/lib/service-status.ts
import type { StoredConnectorItem } from "./connector-registry";

/**
 * 设置 → 网盘与片源 每个「服务块」头部的状态胶囊。输入是各服务的**生效配置**：
 * 调用方用 runtime 同一套解析器读（DB 优先、再 env），所以胶囊说的就是真正在跑的
 * 那一份 —— 仍然不探活、不轮询、不编造。纯函数，node 环境可测。
 *
 * tone 语义（CSS 里对应 .service-pill.is-<tone>）：
 *   on      已配置 / 生效中 / 已接入 —— 用户想要的状态
 *   neutral 默认可用态或纯信息（代理兜底、内置实例、模型名、仅磁力盘、来自环境变量）
 *   warn    需要用户处理（配置不全、待测试、连不上）
 *   off     未配置 / 未接入 / 已关闭
 */
export type ServicePillTone = "on" | "neutral" | "warn" | "off";

export interface ServicePill {
  label: string;
  tone: ServicePillTone;
}

const nonBlank = (value: string): boolean => value.trim().length > 0;

/** True when the effective value is present but its account-scoped DB override is blank. */
export function isEnvBackedValue(dbValue: string | null | undefined, effectiveValue: string | undefined): boolean {
  return !dbValue?.trim() && Boolean(effectiveValue?.trim());
}

/** 生效值里有一层是 env 补上的（DB 那格留空）：输入框是空的，服务却在用这个值 ——
 *  标出来源，免得用户以为没配、或者找不到它从哪来。 */
const ENV_SOURCE_PILL: ServicePill = { label: "来自环境变量", tone: "neutral" };

/** 主模型：baseURL / modelId 是 resolveAgentModelConfig 的生效值（DB → AGENT_MODEL_* →
 *  XIAOMI_MIMO_* → 出厂免费预设）；fromEnv = 其中非空的一项是 env 补的（DB 那格留空）。
 *  Key 不参与判定 —— 本地模型 Key 可留空（与面板导语一致）。
 *  fromFreePreset = 调用方用 isFreeLlmPreset(effectiveLlm) 按生效 baseURL/modelId
 *  逐字比较算好传入（不等于 source === "free-preset"：「换回免费模型」按钮写库后
 *  source 是 db，但值仍逐字等于预设，同样算免费档）：DB 和 env 都空、吃到出厂免费预设时，
 *  只报一颗「Kilo 免费池」—— 预设的 baseURL/modelId 是我们写死的，展示出来只是噪音；
 *  也无意叠「来自环境变量」（预设不是 env 补的）。 */
export function llmPills(input: { baseURL: string; modelId: string; fromEnv: boolean; fromFreePreset?: boolean }): ServicePill[] {
  if (input.fromFreePreset) return [{ label: "Kilo 免费池", tone: "on" }];
  const hasUrl = nonBlank(input.baseURL);
  const hasModel = nonBlank(input.modelId);
  const source = input.fromEnv ? [ENV_SOURCE_PILL] : [];
  if (hasUrl && hasModel) return [{ label: `已配置 · ${input.modelId.trim()}`, tone: "on" }, ...source];
  if (hasUrl || hasModel) return [{ label: "配置不全", tone: "warn" }, ...source];
  return [{ label: "未配置", tone: "off" }];
}

/** Jev：apiKeySet 看 getJevConfig 的生效 key（DB → env JEV_API_KEY）；fromEnv = 这把 key
 *  是 env 补的（DB 留空），此时 来自环境变量 排在最后。`active` 由调用方用
 *  isJevPrefilterActive 算好传入（单一事实源）。模型名只在有 key 且非空时追加；
 *  清除配置后即使残留也不显示。 */
export function jevPills(input: {
  apiKeySet: boolean;
  healthy: boolean;
  active: boolean;
  model: string | null;
  fromEnv: boolean;
}): ServicePill[] {
  const pills: ServicePill[] = [];
  if (input.active) pills.push({ label: "生效中", tone: "on" });
  else if (input.apiKeySet && input.healthy) pills.push({ label: "已关闭", tone: "off" });
  else if (input.apiKeySet) pills.push({ label: "待测试", tone: "warn" });
  else pills.push({ label: "未配置", tone: "off" });
  if (input.apiKeySet && input.model && nonBlank(input.model)) {
    pills.push({ label: input.model.trim(), tone: "neutral" });
  }
  if (input.apiKeySet && input.fromEnv) pills.push(ENV_SOURCE_PILL);
  return pills;
}

/** TMDB：与 getTmdbAccesses 同序 —— DB 里用户自己的 Key（userKeySet）→ env
 *  TMDB_READ_TOKEN（envKeySet）→ 作者代理。env 那层同样直连，只是值不在输入框里。 */
export function tmdbPills(input: { userKeySet: boolean; envKeySet: boolean }): ServicePill[] {
  if (input.userKeySet) return [{ label: "直连 · 自己的 Key", tone: "on" }];
  if (input.envKeySet) return [{ label: "直连 · 自己的 Key", tone: "on" }, ENV_SOURCE_PILL];
  return [{ label: "代理兜底", tone: "neutral" }];
}

export function connectorLabel(item: StoredConnectorItem) {
  if (!item.enabled) return { label: "已停用", className: "" };
  const media = item.lastHealth;
  const sub = item.lastSubtitleSearch;
  const file = item.lastSubtitleFetch;
  const bad = [
    [item.lastProbe, "服务声明"], [media, "片源搜索"], [sub, "字幕搜索"], [file, "字幕正文"],
  ] as const;
  for (const [check, name] of bad) {
    if (check?.status === "fault") return { label: name + "异常", className: "m2-badge-danger" };
  }
  if (item.lastProbe?.status === "degraded") return { label: "声明有更新", className: "m2-badge-warn" };
  if (media?.status === "degraded" || sub?.status === "degraded") return { label: "查询不完整", className: "m2-badge-warn" };
  if (media?.outcome === "found") return { label: "已查到候选", className: "m2-badge-ok" };
  if (media?.outcome === "empty") return { label: "上次未命中", className: "" };
  if (file?.outcome === "found") return { label: "已读取字幕", className: "m2-badge-ok" };
  if (sub?.outcome === "empty") return { label: "字幕未命中", className: "" };
  return { label: "尚未实测", className: "" };
}

/** Summarize enabled connectors without allowing parked entries to trigger warnings. */
export function connectorOverviewPills(items: StoredConnectorItem[]): ServicePill[] {
  if (items.length === 0) return [{ label: "未接入", tone: "off" }];
  const enabled = items.filter((item) => item.enabled);
  if (enabled.length === 0) return [{ label: "全部停用", tone: "off" }];
  const pills: ServicePill[] = [{ label: `${enabled.length} 个已启用`, tone: "on" }];
  const checks = enabled.flatMap(item => [item.lastHealth, item.lastProbe, item.lastSubtitleSearch, item.lastSubtitleFetch]);
  if (checks.some(h => h?.status === "fault")) {
    pills.push({ label: "需要检查", tone: "warn" });
  } else if (checks.some(h => h?.status === "degraded")) {
    pills.push({ label: "查询不完整", tone: "warn" });
  }
  return pills;
}

/** Prowlarr：baseURL / apiKeySet 是 getProwlarrConfig 的生效值（DB → env PROWLARR_*）；
 *  fromEnv = 其中非空的一项是 env 补的。恒带「仅磁力盘」且排最后 —— 它只对支持磁力的盘
 *  生效（品牌列表见 brandsSupportingProwlarr，写在一句话里，不重复进胶囊）。 */
export function prowlarrPills(input: { baseURL: string; apiKeySet: boolean; fromEnv: boolean }): ServicePill[] {
  const hasUrl = nonBlank(input.baseURL);
  const first: ServicePill =
    hasUrl && input.apiKeySet
      ? { label: "已配置", tone: "neutral" }
      : hasUrl || input.apiKeySet
        ? { label: "配置不全", tone: "warn" }
        : { label: "未接入", tone: "off" };
  const source = input.fromEnv && (hasUrl || input.apiKeySet) ? [ENV_SOURCE_PILL] : [];
  return [first, ...source, { label: "仅磁力盘", tone: "neutral" }];
}

export function connectorSubtitlePills(subtitleConnectorNames: string[]): ServicePill[] {
  return subtitleConnectorNames.length
    ? [{ label: `${subtitleConnectorNames.length} 个连接器`, tone: "on" }]
    : [{ label: "未接入", tone: "off" }];
}

/** assrt：只有 DB 一层（getAssrtToken 不读 env），DB 里有没有 token 就是生效值。 */
export function assrtPills(input: { tokenSet: boolean }): ServicePill[] {
  return input.tokenSet ? [{ label: "已配置", tone: "on" }] : [{ label: "未配置", tone: "off" }];
}

/** SubDL：官方免费 REST API，支持按 TMDB ID 精准匹配中文字幕。 */
export function subdlPills(input: { apiKeySet: boolean }): ServicePill[] {
  return input.apiKeySet
    ? [{ label: "已配置", tone: "on" }, { label: "TMDB 精准匹配", tone: "neutral" }]
    : [{ label: "未配置", tone: "off" }];
}
