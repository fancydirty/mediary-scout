"use client";

import { useEffect, useId, useRef, useState, useTransition, type ReactNode } from "react";
import {
  ArrowDownUp, ArrowLeft, Check, ChevronDown, ChevronRight, ChevronsUpDown, Plus, Route, Search,
} from "lucide-react";
import { FREE_LLM_PRESET } from "@media-track/workflow/model-gate-shared";
import { updateModelCenterAction } from "../app/actions";
import {
  activeModelRef, canServeAsFallback, LLM_PROVIDER_PRESETS, routedModels,
  type LlmProviderPreset, type ModelCenterChange, type ModelCenterView, type ModelRef, type ModelRouting,
  type ProviderConnection,
} from "../lib/llm-providers";
import { useRouter } from "../lib/use-router";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { CompanionDialog, Row } from "./settings/companion-ui";
import { Logo, isUnsupportedMobileAddress } from "./model-brand";
import { ModelCenterEditor, type SafeProviderDraft } from "./model-center-editor";

const aliases: Record<string, string> = {
  custom: "自定义网关 中转 代理 gateway relay",
  deepseek: "深度求索 深度探索",
  volcengine: "豆包 火山 方舟 doubao ark",
  qwen: "阿里云 百炼 dashscope tongyi",
  moonshot: "月之暗面 Kimi",
  zhipuai: "智谱 清言 zai chatglm",
  xiaomi: "小米 MiMo",
  siliconflow: "硅基流动 Silicon Cloud",
  minimax: "稀宇科技 海螺",
  openrouter: "路由",
  openai: "ChatGPT GPT",
  anthropic: "Claude 克劳德",
  gemini: "谷歌 Google 双子座",
  ollama: "本机 本地",
  "kilo-free": "免费池 免密钥 Kilo Code",
};
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, "");
const matches = (id: string, text: string, query: string) => normalize([id, aliases[id], text].join(" ")).includes(normalize(query));
const presets = [LLM_PROVIDER_PRESETS.find(p => p.id === "custom")!, ...LLM_PROVIDER_PRESETS.filter(p => p.id !== "custom")];
export function filterProviders(search: string) {
  return presets.filter(p => matches(p.id, [p.label, ...p.catalogProviders].join(" "), search));
}

function Filter({ label, placeholder, value, onChange }: {
  label: string; placeholder?: string; value: string; onChange: (s: string) => void;
}) {
  return <div className="filter-field">
    <Search size={17} aria-hidden />
    <input type="search" {...settingsNoAutofill} placeholder={placeholder ?? label} aria-label={label}
      value={value} onChange={event => onChange(event.target.value)} />
  </div>;
}

export function ProviderList({ connections, onChoose, onClose, restore }: {
  connections: ProviderConnection[];
  onChoose: (p: LlmProviderPreset, saved?: ProviderConnection) => void;
  onClose: () => void;
  restore?: (() => HTMLElement | null) | undefined;
}) {
  const [query, filter] = useState("");
  const list = filterProviders(query);
  return <CompanionDialog title="添加服务商" className="new-provider" onClose={onClose} restore={restore}>
    <Filter label="搜索服务商" value={query} onChange={filter} />
    <div className="providers">
      {list.map(p => {
        const saved = p.id !== "custom" ? connections.find(c => c.presetId === p.id) : undefined;
        const subtitle = p.id === "custom" ? "可添加多个" : saved ? "已添加" : p.noApiKey ? "免密钥" : "";
        return <button key={p.id} type="button" data-preset={p.id} onClick={() => onChoose(p, saved)}>
          <Logo id={p.id} size={31} /><span>
            <b>{p.id === "custom" ? "自定义网关" : p.label}</b>
            {subtitle && <small>{subtitle}</small>}
          </span>
          {saved ? <Check className="accent" size={16} /> : <Plus size={16} />}
        </button>;
      })}
    </div>
    {!list.length && <p className="empty-state">没有找到，试试「自定义网关」。</p>}
  </CompanionDialog>;
}

function SignalArt() {
  const gradient = useId();
  return <svg viewBox="0 0 600 185" aria-hidden="true" preserveAspectRatio="none" className="wave">
    <defs><linearGradient id={gradient} x1="0%" y1="0%" x2="100%" y2="35%">
      <stop stopColor="#1e5c45" stopOpacity="0" /><stop offset=".45" stopColor="#75f6bc" />
      <stop offset="1" stopColor="#25c399" stopOpacity=".1" />
    </linearGradient></defs>
    {Array.from({ length: 39 }, (_, i) => <path key={i} fill="none" stroke={`url(#${gradient})`}
      strokeOpacity={.18 + i / 130} strokeWidth=".9"
      d={`M-10 ${120 + i} C170 ${45 + i * 1.6} 220 ${196 - i * 5.4} 347 ${90 - i * 1.35} S520 ${7 + i * 4.2} 625 ${126 - i * 2.15}`} />)}
  </svg>;
}

const purposes = {
  default: "当前模型",
  cue: "影伴对话",
  acquire: "找片与巡检",
  fast: "快速任务",
  fallback: "备用模型",
};
type Purpose = keyof typeof purposes;
const hints = {
  cue: "影伴问答与推荐",
  acquire: "后台获取与追更",
  fast: "整理记忆与简短归纳",
  fallback: "当前模型暂时无响应时切换一次",
};
const assignments = ["cue", "acquire", "fast", "fallback"] as const;
const sources = { env: "环境变量", db: "实例设置", synced: "主机共享", "free-preset": "Kilo 免费池" };
const refKey = (ref?: ModelRef | null) => ref && JSON.stringify([ref.connectionId, ref.modelId]);
const selection = (routing: ModelRouting, role: Purpose) => role === "default" ? routing.defaultRef
  : role === "fallback" ? routing.fallbackRef : routing.overrides[role];

function enabledModels(connections: ProviderConnection[]) {
  return connections.flatMap(p => p.models.filter(m => m.enabled).map(m => ({
    provider: p, ref: { connectionId: p.connectionId, modelId: m.modelId }, fallback: canServeAsFallback(p, m),
  })));
}

function hasDistinctRoleOverride(routing: ModelRouting, fallbackRef: ModelRef | null | undefined): boolean {
  if (!routing.enabled || !fallbackRef) return false;
  const fallbackKey = refKey(fallbackRef);
  return (["cue", "acquire", "fast"] as const).some(role => {
    const override = routing.overrides[role];
    return !!override && refKey(override) !== fallbackKey;
  });
}

function hasAnyCenterPrimary(routing: ModelRouting): boolean {
  return !!routing.defaultRef || (routing.enabled && (["cue", "acquire", "fast"] as const).some(role => !!routing.overrides[role]));
}

function modelOptionHint(
  role: Purpose,
  sameAsDefault: boolean,
  fallbackCapable: boolean,
  hasOtherOverride: boolean,
  noCenterPrimary: boolean,
): string | undefined {
  if (role !== "fallback") return sameAsDefault ? "当前使用" : undefined;
  if (noCenterPrimary) return "需先选择当前模型";
  if (sameAsDefault && !hasOtherOverride) return "已是当前模型";
  if (!fallbackCapable) return "需先通过测试";
  return undefined;
}

export function assignedRoute(routing: ModelRouting, role: Purpose, ref: ModelRef | null): ModelRouting {
  if (role === "fallback") return { ...routing, fallbackRef: ref };
  if (role === "default") {
    const sameFallback = refKey(ref) === refKey(routing.fallbackRef);
    const keepFallback = sameFallback && hasDistinctRoleOverride(routing, routing.fallbackRef);
    return { ...routing, defaultRef: ref, fallbackRef: sameFallback && !keepFallback ? null : routing.fallbackRef };
  }
  const overrides = { ...routing.overrides };
  if (ref) overrides[role] = ref;
  else delete overrides[role];
  return { ...routing, overrides };
}

function effectiveRoutedModels(routing: ModelRouting): ModelRef[] {
  if (!routing.enabled) return routing.defaultRef ? [routing.defaultRef] : [];
  return routedModels(routing);
}

function resolveBannerName(center: ModelCenterView | undefined, error: string): string {
  if (!center) return error ? "读取失败" : "读取中…";
  if (center.routing.defaultRef) return center.routing.defaultRef.modelId;
  if (center.inherited?.source === "free-preset") return "Kilo 免费池";
  if (center.inherited) return center.inherited.modelId;
  return center.inheritedUnavailable ? "模型状态暂不可用" : "尚未选择";
}

function resolveBannerHint(active: ProviderConnection | undefined, center: ModelCenterView | undefined): string {
  if (!center) return "";
  const hints: string[] = [];
  if (active?.mobileKeyIncompatible) hints.push("密钥超出多端同步限制，仅本机可用");
  if (active?.models.some(m => m.modelId === center.routing.defaultRef?.modelId && m.probe && !m.probe.ok)) {
    hints.push("最近测试未通过，建议重新测试");
  }
  const cue = activeModelRef(center.routing, "cue");
  const provider = center.connections.find(c => c.connectionId === cue?.connectionId);
  const scope = center.cueEndpointScope;
  if (cue && refKey(cue) !== refKey(center.routing.defaultRef) &&
      provider?.models.some(m => m.modelId === cue.modelId && m.probe?.ok === false)) {
    hints.push("Cue 最近测试未通过，建议重新测试");
  }
  if (active && provider !== active && isUnsupportedMobileAddress(active.baseURL)) hints.push("此地址不支持共享");
  if (provider?.mobileKeyIncompatible && provider !== active) hints.push("Cue 密钥超出多端同步限制");
  if (scope === "unavailable") {
    hints.push("影伴模型状态暂不可用");
  } else if (scope === "private") {
    hints.push((provider === active ? "" : "Cue ") + "仅本机 · 其他设备自动使用 Kilo 免费池");
  } else if (scope === "unsupported" || (!scope && provider && isUnsupportedMobileAddress(provider.baseURL))) {
    hints.push("影伴模型地址不支持共享 · 其他设备自动使用 Kilo 免费池");
  } else if (!cue && center.inheritedUnavailable) {
    hints.push("暂时无法读取继承的模型设置");
  } else if (!cue && center.inherited && center.inherited.source !== "free-preset" && center.inherited.presetId !== "kilo-free") {
    if (scope === "unknown") hints.push("暂时无法验证影伴模型地址");
    hints.push(center.incomplete ? "其他设备暂时使用 Kilo 免费池" : "请在模型中心保存此连接，其他设备暂时使用 Kilo 免费池");
  } else if (scope === "unknown") {
    hints.push("暂时无法验证影伴模型地址 · 其他设备使用 Kilo 免费池");
  }
  return hints.join(" · ");
}

function providerStatus(p: ProviderConnection, routing: ModelRouting): { label: string; tone: "ok" | "warn" | "dim" } {
  if (p.modelsUnavailable) return { label: "需检查", tone: "warn" };
  const routed = effectiveRoutedModels(routing).some(r => r.connectionId === p.connectionId);
  if (routed) return { label: "使用中", tone: "ok" };
  if (!p.models.some(m => m.enabled)) return { label: "未启用模型", tone: "dim" };
  if (p.models.some(m => m.enabled && m.probe && !m.probe.ok) || p.mobileKeyIncompatible) {
    return { label: "需检查", tone: "warn" };
  }
  if (p.presetId !== "kilo-free" && isUnsupportedMobileAddress(p.baseURL)) {
    return { label: "不支持共享", tone: "dim" };
  }
  return { label: "可选", tone: "dim" };
}

function primaryModelForProvider(p: ProviderConnection, routing: ModelRouting): { modelId: string; extra: number } {
  if (p.modelsUnavailable) return { modelId: "模型状态暂不可用", extra: 0 };
  const enabled = p.models.filter(m => m.enabled);
  const direct = routing.defaultRef?.connectionId === p.connectionId ? routing.defaultRef.modelId : undefined;
  const anyRouted = effectiveRoutedModels(routing).find(r => r.connectionId === p.connectionId)?.modelId;
  const modelId = direct ?? anyRouted ?? enabled[0]?.modelId ?? "未启用模型";
  return { modelId, extra: Math.max(0, enabled.length - 1) };
}

function customRoleCount(routing: ModelRouting): number {
  if (!routing.enabled) return 0;
  return (["cue", "acquire", "fast"] as const).filter(r => !!routing.overrides[r]).length + (routing.fallbackRef ? 1 : 0);
}

export function ModelPicker({ role, center, busy, choose, free, add, close, back, feedback, restore }: {
  role: Purpose;
  center: ModelCenterView;
  busy: boolean;
  choose: (ref: ModelRef | null) => void;
  free: () => void;
  add: () => void;
  close: () => void;
  back?: (() => void) | undefined;
  feedback: ReactNode;
  restore: () => HTMLElement | null;
}) {
  const [query, filter] = useState("");
  const { routing, inherited } = center;
  const pool = enabledModels(center.connections);
  const current = selection(routing, role);
  const filtered = pool.filter(({ provider, ref }) => matches(provider.presetId, provider.displayName + " " + ref.modelId, query));
  const groups = new Map<string, { provider: ProviderConnection; items: typeof filtered }>();
  for (const item of filtered) {
    const id = item.provider.connectionId;
    const existing = groups.get(id);
    if (existing) existing.items.push(item);
    else groups.set(id, { provider: item.provider, items: [item] });
  }
  const poolHasFree = pool.some(row => row.provider.presetId === "kilo-free" && row.ref.modelId === FREE_LLM_PRESET.modelId);
  const inheritedIsFree = inherited?.source === "free-preset";
  const offerFree = role === "default" && !poolHasFree && !inheritedIsFree;
  const showInherited = role === "default" && !!inherited && (!inheritedIsFree || !poolHasFree) &&
    (!query || (inheritedIsFree && matches("kilo-free", FREE_LLM_PRESET.modelId, query)));
  const noCenterPrimary = !hasAnyCenterPrimary(routing);
  return <CompanionDialog
    title={"选择" + purposes[role]}
    className="model-picker"
    onClose={close}
    back={back}
    restore={restore}
  >
    <Filter label="搜索模型" placeholder="输入模型或服务商名称" value={query} onChange={filter} />
    {role === "fallback" && noCenterPrimary && <p className="notice warn" role="status">
      需先选择当前模型或至少一个用途设置，备用模型才会生效。
    </p>}
    {role !== "default" && !query && <Row icon={Route} name={role === "fallback" ? "不启用备用模型" : "跟随当前模型"}
      chosen={!current} disabled={busy} onClick={() => choose(null)} />}
    {[...groups.values()].map(({ provider, items }) => <div className="picker-group" key={provider.connectionId}>
      <div className="picker-group-head">
        <Logo id={provider.presetId} size={22} />
        <span>{provider.displayName}</span>
      </div>
      {items.map(({ ref, fallback }) => {
        const same = refKey(routing.defaultRef) === refKey(ref);
        const otherOverride = hasDistinctRoleOverride(routing, ref);
        const disabled = role === "fallback" && (noCenterPrimary || (same && !otherOverride) || !fallback);
        const hint = modelOptionHint(role, same, fallback, otherOverride, noCenterPrimary);
        return <Row
          key={refKey(ref)}
          name={ref.modelId}
          {...(hint ? { hint } : {})}
          chosen={refKey(current) === refKey(ref)}
          disabled={busy || disabled}
          onClick={() => choose(ref)}
        />;
      })}
    </div>)}
    {!filtered.length && !showInherited && <p className="empty-state">{pool.length ? "没有找到匹配的模型。" : "还没有可用模型，请先添加服务商。"}</p>}
    {showInherited && inherited && (
      <Row
        {...(inheritedIsFree ? { graphic: <Logo id="kilo-free" /> } : { icon: Route })}
        name={inheritedIsFree ? "Kilo 免费池" : "沿用" + sources[inherited.source]}
        hint={inheritedIsFree ? "免密钥" : inherited.modelId}
        chosen={!current}
        disabled={busy}
        onClick={() => choose(null)}
      />
    )}
    {offerFree && matches("kilo-free", FREE_LLM_PRESET.modelId, query) &&
      <Row graphic={<Logo id="kilo-free" />} name="Kilo 免费池" hint="免密钥" disabled={busy} onClick={free} />}
    {!pool.length && <Button size="sm" disabled={busy} onClick={add}><Plus size={15} />添加服务商</Button>}
    {feedback}
  </CompanionDialog>;
}

function RoleRoutingDialog({ center, busy, onToggle, onPickRole, onClose, feedback, restore }: {
  center: ModelCenterView;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onPickRole: (role: Exclude<Purpose, "default">) => void;
  onClose: () => void;
  feedback: ReactNode;
  restore: () => HTMLElement | null;
}) {
  const { routing, connections } = center;
  const active = connections.find(c => c.connectionId === routing.defaultRef?.connectionId);
  const brand = active?.presetId ?? center.inherited?.presetId ?? (center.inherited?.source === "free-preset" ? "kilo-free" : "custom");
  return <CompanionDialog title="按用途选择模型" className="role-dialog" onClose={onClose} restore={restore}>
    <div className="route-box">
      <Row name={<label htmlFor="model-split">按用途分开设置</label>} hint="关闭时全部使用当前模型。">
        <Switch id="model-split" checked={routing.enabled} disabled={busy} onCheckedChange={onToggle} />
      </Row>
      {routing.enabled && <div className="routes in">
        {assignments.map(role => {
          const ref = selection(routing, role);
          const provider = ref ? connections.find(c => c.connectionId === ref.connectionId) : role !== "fallback" ? active : undefined;
          return <button type="button" className="route-line" key={role} disabled={busy} onClick={() => onPickRole(role)}>
            <span><b>{purposes[role]}</b><small>{hints[role]}</small></span>
            <span className="role-v">
              {(provider || role !== "fallback") && <Logo id={provider?.presetId ?? brand} size={25} />}
              <span>{ref?.modelId ?? (role === "fallback" ? "不启用" : "跟随当前模型")}</span><ChevronDown size={15} />
            </span>
          </button>;
        })}
      </div>}
    </div>
    {feedback}
  </CompanionDialog>;
}

function ProviderRow({ provider: p, routing, open, disabled }: {
  provider: ProviderConnection;
  routing: ModelRouting;
  open: () => void;
  disabled: boolean;
}) {
  const { modelId, extra } = primaryModelForProvider(p, routing);
  const status = providerStatus(p, routing);
  return <button type="button" className="provider-row" onClick={open} disabled={disabled}>
    <span className="identity"><Logo id={p.presetId} /><b>{p.displayName}</b></span>
    <span className="active-name">{modelId}{extra > 0 && <small>+{extra}</small>}</span>
    <span className="health"><span className={"state " + (status.tone === "ok" ? "" : status.tone)}><i />{status.label}</span></span>
    <ChevronRight size={16} aria-hidden />
  </button>;
}

type Panel =
  | { kind: "providers" }
  | { kind: "roles" }
  | { kind: "pick"; role: Purpose; fromRoles?: boolean }
  | { kind: "edit"; preset: LlmProviderPreset; connection?: ProviderConnection };

export function LlmConfigForm({ initialView, onBack }: { initialView?: ModelCenterView; onBack: () => void }) {
  const router = useRouter();
  const [center, setCenter] = useState(initialView);
  const [panel, setPanel] = useState<Panel>();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);
  const submitting = useRef(false);
  const drafts = useRef(new Map<string, SafeProviderDraft>());
  const trigger = useRef<HTMLElement | null>(null);
  const restore = () => trigger.current?.isConnected
    ? trigger.current
    : document.querySelector<HTMLElement>(".model-wrap .provider-add") ?? document.querySelector<HTMLElement>(".model-wrap h1");
  const busy = pending || stale || !center || !!center.incomplete;
  const revision = center?.revision ?? -1;

  useEffect(() => {
    if (initialView && !reload) return;
    const controller = new AbortController();
    void fetch("/api/llm/models?center=1", { cache: "no-store", redirect: "error", signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !data.routing || !Array.isArray(data.connections)) {
          setError(data.error || "暂时无法读取模型中心。");
          return;
        }
        setCenter(data);
        setStale(false);
        setError("");
        setPanel(undefined);
      }).catch(() => { if (!controller.signal.aborted) setError("暂时无法读取模型中心。"); });
    return () => controller.abort();
  }, [initialView, reload]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 3000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function open(next: Panel) {
    if (busy) return;
    if (!panel) trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMessage("");
    setError("");
    setPanel(next);
  }
  function close() {
    if (submitting.current) return;
    drafts.current.clear();
    setPanel(undefined);
    if (!stale) setError("");
  }
  function edit(preset: LlmProviderPreset, connection?: ProviderConnection) {
    open({ kind: "edit", preset, ...(connection ? { connection } : {}) });
  }
  function change(command: ModelCenterChange, nextPanel?: Panel) {
    if (busy || submitting.current) return;
    submitting.current = true;
    setMessage("");
    setError("");
    start(async () => {
      try {
        const response = await runAction(() => updateModelCenterAction(command), setError);
        if (!response.ok) { setStale(true); return; }
        if (!response.value.success) {
          setError(response.value.message);
          setStale(!!response.value.conflict);
          return;
        }
        setCenter(response.value.center);
        drafts.current.clear();
        setPanel(response.value.center.incomplete ? undefined : nextPanel);
        setMessage(
          command.op === "save" && command.activate ? "已测试并切换为当前模型。" :
          command.op === "save" ? "已保存。" :
          command.op === "delete" ? "已移除服务商。" : "已更新模型设置。",
        );
        router.refresh();
      } finally { submitting.current = false; }
    });
  }
  function route(next: ModelRouting, nextPanel?: Panel) {
    change({ op: "route", expectedRevision: revision, routing: next }, nextPanel);
  }

  const routing = center?.routing;
  const current = routing?.defaultRef;
  const connections = center?.connections ?? [];
  const active = connections.find(c => c.connectionId === current?.connectionId);
  const inherited = center?.inherited;
  const isFreeOnly = !!center && !current && inherited?.source === "free-preset" && connections.length === 0;
  const activeName = resolveBannerName(center, error);
  const activeSource = isFreeOnly
    ? "内置免费体验"
    : active?.displayName ?? (inherited ? sources[inherited.source] : "模型中心");
  const brand = active?.presetId ?? inherited?.presetId ?? (inherited?.source === "free-preset" ? "kilo-free" : "custom");
  const bannerHint = resolveBannerHint(active, center);
  const cueCount = routing ? customRoleCount(routing) : 0;
  const roleSummary = cueCount > 0 ? `已单独设置 ${cueCount} 项` : "全部使用当前模型";
  const feedback = error && <div role="alert" className="model-error">
    {error}
    {(stale || !center) && <Button size="sm" variant="secondary" onClick={() => {
      drafts.current.clear();
      setReload(n => n + 1);
    }}>重新读取</Button>}
  </div>;
  const chooseMain = () => open({ kind: "pick", role: "default" });
  const add = () => open({ kind: "providers" });

  return <section aria-label="模型中心" className="model-wrap" aria-busy={pending || (!center && !error)}>
    <div className="page-title">
      <button type="button" className="icon model-back" aria-label="返回设置" title="返回设置" onClick={onBack}><ArrowLeft size={20} /></button>
      <h1 tabIndex={-1} id="llm">模型中心</h1>
    </div>
    <div className="model-banner">
      <SignalArt />
      <div className="active-label"><span className="state"><i />当前模型</span></div>
      <button type="button" className="model-focal" onClick={chooseMain} disabled={busy}>
        <Logo id={brand} size={42} /><strong>{activeName}</strong><ChevronsUpDown size={20} />
      </button>
      <div className="model-meta">
        <span>{activeSource}</span>
        {bannerHint && <><i /><span className="warn-note">{bannerHint}</span></>}
      </div>
      <button type="button" className="quick-switch" disabled={busy} onClick={isFreeOnly ? add : chooseMain}>
        {isFreeOnly ? <><Plus size={15} />添加自己的模型</> : <><ArrowDownUp size={15} />切换模型</>}
      </button>
    </div>
    {center?.incomplete && <div className="notice warn" role="status">
      部分模型无法安全显示，已暂停编辑。请检查本机密钥和模型配置。
      <Button size="sm" variant="secondary" onClick={() => setReload(n => n + 1)}>重新读取</Button>
    </div>}
    {center?.needsConfirmation && !center.incomplete && <p className="notice warn" role="status">旧配置的地址或密钥不完整，请核对后重新保存。</p>}
    {!panel && feedback}
    {message && <p role="status" className="model-saved">{message}</p>}
    {center && routing && <section className="provider-section" aria-label="我的服务商">
      <div className="between provider-head">
        <h2>我的服务商</h2>
        <Button size="sm" variant="secondary" className="button provider-add" disabled={busy} onClick={add}>
          <Plus size={16} />添加服务商
        </Button>
      </div>
      <div className="model-table in">
        <div className="provider-row m-head"><span>服务商</span><span>模型</span><span>状态</span><span /></div>
        {connections.map(provider => <ProviderRow key={provider.connectionId} provider={provider} routing={routing} disabled={busy}
          open={() => edit(presets.find(p => p.id === provider.presetId) ?? presets[0]!, provider)} />)}
        {!connections.length && <p className="empty-state">尚未添加服务商。点击「添加服务商」接入自己的模型。</p>}
      </div>
    </section>}
    {center && routing && <div className="role-entry">
      <Row icon={Route} name="按用途选择模型"
        disabled={busy} hint={center.incomplete ? "用途设置暂不可用" : roleSummary}
        onClick={() => open({ kind: "roles" })} />
    </div>}
    {panel?.kind === "providers" && <ProviderList connections={connections} onChoose={edit} onClose={close} restore={restore} />}
    {panel?.kind === "roles" && center && routing && <RoleRoutingDialog center={center} busy={busy}
      onToggle={enabled => route({ ...routing, enabled }, { kind: "roles" })}
      onPickRole={role => open({ kind: "pick", role, fromRoles: true })}
      onClose={close} feedback={feedback} restore={restore} />}
    {panel?.kind === "edit" && routing && <ModelCenterEditor
      key={panel.connection?.connectionId ?? panel.preset.id}
      preset={panel.preset}
      connection={panel.connection}
      endpointScope={activeModelRef(routing, "cue")?.connectionId === panel.connection?.connectionId ? center?.cueEndpointScope : undefined}
      defaultModelId={panel.connection && routing.defaultRef?.connectionId === panel.connection.connectionId ? routing.defaultRef.modelId : undefined}
      revision={revision}
      busy={busy}
      feedback={feedback}
      initialDraft={drafts.current.get(panel.preset.id)}
      onBack={draft => { drafts.current.set(panel.preset.id, draft); add(); }}
      routedModelIds={routedModels(routing).filter(ref => ref.connectionId === panel.connection?.connectionId).map(ref => ref.modelId)}
      onChange={change}
      onClose={close}
      onConflict={msg => { setError(msg); setStale(true); }}
      onClearFeedback={() => { if (!stale) setError(""); }}
      restore={restore}
      names={connections.map(c => c.displayName)}
    />}
    {panel?.kind === "pick" && center && routing && <ModelPicker
      center={center}
      role={panel.role}
      busy={busy}
      restore={restore}
      feedback={feedback}
      back={panel.fromRoles ? () => open({ kind: "roles" }) : undefined}
      choose={ref => {
        const backTo = panel.fromRoles ? { kind: "roles" as const } : undefined;
        if (refKey(ref) === refKey(selection(routing, panel.role))) setPanel(backTo);
        else route(assignedRoute(routing, panel.role, ref), backTo);
      }}
      free={() => change({ op: "free", expectedRevision: revision })}
      add={add}
      close={close}
    />}
  </section>;
}
