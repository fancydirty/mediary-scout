// apps/web/lib/service-status.test.ts
import { describe, expect, it } from "vitest";
import {
  assrtPills,
  isEnvBackedValue,
  jevPills,
  llmPills,
  connectorOverviewPills,
  connectorSubtitlePills,
  prowlarrPills,
  tmdbPills,
  type ServicePill,
} from "./service-status";
import { connectorFixture } from "./connector-test-fixtures";

describe("connector status pills", () => {
  it("distinguishes empty and fully disabled registries", () => {
    expect(connectorOverviewPills([])).toEqual([{ label: "未接入", tone: "off" }]);
    expect(connectorOverviewPills([connectorFixture({ enabled: false, status: "fault" })]))
      .toEqual([{ label: "全部停用", tone: "off" }]);
  });

  it.each([["ok", null], ["degraded", "查询不完整"], ["fault", "需要检查"]] as const)(
    "summarizes enabled %s connectors", (status, warning) => {
      expect(connectorOverviewPills([
        connectorFixture({ status }), connectorFixture({ enabled: false, status: "fault" }),
      ])).toEqual([{ label: "1 个已启用", tone: "on" }, ...(warning ? [{ label: warning, tone: "warn" }] : [])]);
    },
  );

  it("counts enabled subtitle connector names", () => {
    expect(connectorSubtitlePills([])).toEqual([{ label: "未接入", tone: "off" }]);
    expect(connectorSubtitlePills(["家庭连接器", "字幕源"])).toEqual([{ label: "2 个连接器", tone: "on" }]);
  });
});

/** 表驱动：每行一个输入 → 期望的完整胶囊列表（顺序即渲染顺序）。 */
type Case<F extends (...args: never[]) => ServicePill[]> = {
  name: string;
  input: Parameters<F>[0];
  want: ServicePill[];
};

/** 生效值里有一层来自环境变量（DB 留空、env 补位）时追加的中性胶囊。 */
const ENV: ServicePill = { label: "来自环境变量", tone: "neutral" };

describe("isEnvBackedValue", () => {
  it.each([
    { name: "blank DB + effective env value", db: "", effective: "env-value", want: true },
    { name: "whitespace DB + effective env value", db: "  ", effective: "env-value", want: true },
    { name: "DB value wins over env", db: "db-value", effective: "db-value", want: false },
    { name: "no effective value", db: "", effective: undefined, want: false },
  ])("$name", ({ db, effective, want }) => {
    expect(isEnvBackedValue(db, effective)).toBe(want);
  });
});

describe("llmPills（输入 = resolveAgentModelConfig 的生效值）", () => {
  it.each<Case<typeof llmPills>>([
    {
      name: "baseURL + modelId → 已配置 · <modelId 去首尾空白> (on)",
      input: { baseURL: "https://x/v1", modelId: " mimo-v2.5-pro ", fromEnv: false },
      want: [{ label: "已配置 · mimo-v2.5-pro", tone: "on" }],
    },
    {
      name: "只有 baseURL → 配置不全 (warn)",
      input: { baseURL: "https://x/v1", modelId: "", fromEnv: false },
      want: [{ label: "配置不全", tone: "warn" }],
    },
    {
      name: "只有 modelId → 配置不全 (warn)",
      input: { baseURL: "", modelId: "m", fromEnv: false },
      want: [{ label: "配置不全", tone: "warn" }],
    },
    {
      name: "都空 → 未配置 (off)",
      input: { baseURL: "", modelId: "  ", fromEnv: false },
      want: [{ label: "未配置", tone: "off" }],
    },
    {
      name: "有一项来自 env → 状态胶囊后追加 来自环境变量",
      input: { baseURL: "https://env/v1", modelId: "env-model", fromEnv: true },
      want: [{ label: "已配置 · env-model", tone: "on" }, ENV],
    },
    {
      name: "env 只补了一半 → 配置不全 + 来自环境变量",
      input: { baseURL: "https://env/v1", modelId: "", fromEnv: true },
      want: [{ label: "配置不全", tone: "warn" }, ENV],
    },
    {
      name: "未配置时不追加 来自环境变量（没有可归属的值）",
      input: { baseURL: "", modelId: "", fromEnv: true },
      want: [{ label: "未配置", tone: "off" }],
    },
    {
      name: "fromFreePreset=true → 单颗 Kilo 免费池 (on)，不显示预设的 modelId",
      input: { baseURL: "https://free.example.com/v1", modelId: "kilo-free", fromEnv: false, fromFreePreset: true },
      want: [{ label: "Kilo 免费池", tone: "on" }],
    },
    {
      name: "fromFreePreset=true 时不叠 来自环境变量（免费预设不是 env 补的）",
      input: { baseURL: "https://free.example.com/v1", modelId: "kilo-free", fromEnv: true, fromFreePreset: true },
      want: [{ label: "Kilo 免费池", tone: "on" }],
    },
    {
      name: "显式 fromFreePreset=false → 与不传等价，走原判定",
      input: { baseURL: "https://x/v1", modelId: "mimo-v2.5-pro", fromEnv: false, fromFreePreset: false },
      want: [{ label: "已配置 · mimo-v2.5-pro", tone: "on" }],
    },
  ])("$name", ({ input, want }) => {
    expect(llmPills(input)).toEqual(want);
  });
});

describe("jevPills（apiKeySet = getJevConfig 的生效 key 是否存在）", () => {
  const base = { apiKeySet: true, healthy: true, active: true, model: "jev-1.13.0", fromEnv: false };
  it.each<Case<typeof jevPills>>([
    {
      name: "生效中 + 模型名",
      input: base,
      want: [
        { label: "生效中", tone: "on" },
        { label: "jev-1.13.0", tone: "neutral" },
      ],
    },
    {
      name: "有 key、探活过、未启用 → 已关闭 (off)",
      input: { ...base, active: false },
      want: [
        { label: "已关闭", tone: "off" },
        { label: "jev-1.13.0", tone: "neutral" },
      ],
    },
    {
      name: "有 key 但没探活过 → 待测试 (warn)，不显示模型",
      input: { apiKeySet: true, healthy: false, active: false, model: null, fromEnv: false },
      want: [{ label: "待测试", tone: "warn" }],
    },
    {
      name: "无 key → 未配置 (off)，即使残留 model 也不显示",
      input: { apiKeySet: false, healthy: false, active: false, model: "stale", fromEnv: false },
      want: [{ label: "未配置", tone: "off" }],
    },
    {
      name: "model 为空串不追加胶囊",
      input: { ...base, model: "" },
      want: [{ label: "生效中", tone: "on" }],
    },
    {
      name: "model 为 null 不追加胶囊",
      input: { ...base, model: null },
      want: [{ label: "生效中", tone: "on" }],
    },
    {
      name: "key 来自 env → 来自环境变量 排在最后（模型名之后）",
      input: { ...base, fromEnv: true },
      want: [
        { label: "生效中", tone: "on" },
        { label: "jev-1.13.0", tone: "neutral" },
        ENV,
      ],
    },
    {
      name: "env key 还没测过 → 待测试 + 来自环境变量",
      input: { apiKeySet: true, healthy: false, active: false, model: null, fromEnv: true },
      want: [{ label: "待测试", tone: "warn" }, ENV],
    },
    {
      name: "无 key 时 fromEnv 不生效",
      input: { apiKeySet: false, healthy: false, active: false, model: null, fromEnv: true },
      want: [{ label: "未配置", tone: "off" }],
    },
  ])("$name", ({ input, want }) => {
    expect(jevPills(input)).toEqual(want);
  });
});

describe("tmdbPills（与 getTmdbAccesses 同序：DB Key → env TMDB_READ_TOKEN → 代理）", () => {
  it.each<Case<typeof tmdbPills>>([
    {
      name: "DB 里有自己的 Key → 直连 (on)",
      input: { userKeySet: true, envKeySet: false },
      want: [{ label: "直连 · 自己的 Key", tone: "on" }],
    },
    {
      name: "DB 与 env 都有 → 直连，先用 DB 那层，不标 来自环境变量",
      input: { userKeySet: true, envKeySet: true },
      want: [{ label: "直连 · 自己的 Key", tone: "on" }],
    },
    {
      name: "只有 env TMDB_READ_TOKEN → 直连 + 来自环境变量",
      input: { userKeySet: false, envKeySet: true },
      want: [{ label: "直连 · 自己的 Key", tone: "on" }, ENV],
    },
    {
      name: "都没有 → 代理兜底 (neutral)",
      input: { userKeySet: false, envKeySet: false },
      want: [{ label: "代理兜底", tone: "neutral" }],
    },
  ])("$name", ({ input, want }) => {
    expect(tmdbPills(input)).toEqual(want);
  });
});

describe("prowlarrPills（输入 = getProwlarrConfig 的生效值）", () => {
  const MAGNET_ONLY: ServicePill = { label: "仅磁力盘", tone: "neutral" };
  it.each<Case<typeof prowlarrPills>>([
    {
      name: "URL + key 只证明已配置，不能代替实际查询",
      input: { baseURL: "http://x:9696", apiKeySet: true, fromEnv: false },
      want: [{ label: "已配置", tone: "neutral" }, MAGNET_ONLY],
    },
    {
      name: "只有 URL → 配置不全 (warn)",
      input: { baseURL: "http://x:9696", apiKeySet: false, fromEnv: false },
      want: [{ label: "配置不全", tone: "warn" }, MAGNET_ONLY],
    },
    {
      name: "只有 key → 配置不全 (warn)",
      input: { baseURL: "", apiKeySet: true, fromEnv: false },
      want: [{ label: "配置不全", tone: "warn" }, MAGNET_ONLY],
    },
    {
      name: "都无 → 未接入 (off)，仍带 仅磁力盘",
      input: { baseURL: "", apiKeySet: false, fromEnv: false },
      want: [{ label: "未接入", tone: "off" }, MAGNET_ONLY],
    },
    {
      name: "有一项来自 env → 状态、来自环境变量、仅磁力盘",
      input: { baseURL: "http://prowlarr:9696", apiKeySet: true, fromEnv: true },
      want: [{ label: "已配置", tone: "neutral" }, ENV, MAGNET_ONLY],
    },
    {
      name: "env 只补了一半 → 配置不全 + 来自环境变量 + 仅磁力盘",
      input: { baseURL: "http://prowlarr:9696", apiKeySet: false, fromEnv: true },
      want: [{ label: "配置不全", tone: "warn" }, ENV, MAGNET_ONLY],
    },
    {
      name: "未接入时不追加 来自环境变量",
      input: { baseURL: "", apiKeySet: false, fromEnv: true },
      want: [{ label: "未接入", tone: "off" }, MAGNET_ONLY],
    },
  ])("$name", ({ input, want }) => {
    expect(prowlarrPills(input)).toEqual(want);
  });
});

describe("assrtPills", () => {
  it("有 token → 已配置 (on)；无 → 未配置 (off)", () => {
    expect(assrtPills({ tokenSet: true })).toEqual([{ label: "已配置", tone: "on" }]);
    expect(assrtPills({ tokenSet: false })).toEqual([{ label: "未配置", tone: "off" }]);
  });
});
