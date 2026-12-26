"use client";

import { useEffect, useId, useRef, useState, useTransition, type ReactNode } from "react";
import {
  ArrowDownUp, ArrowLeft, Check, ChevronDown, ChevronRight, ChevronsUpDown,
  CloudCheck, LockKeyhole, Plus, Route, Search, ShieldCheck,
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
import { CompanionDialog, Row, Segments } from "./settings/companion-ui";
import { Logo, sharingLabel } from "./model-brand";
import { ModelCenterEditor, type SafeProviderDraft } from "./model-center-editor";

const aliases: Record<string, string> = {
  custom: "自定义网关 中转 代理 gateway relay", deepseek: "深度求索 深度探索",
  volcengine: "豆包 火山 方舟 doubao ark", qwen: "阿里云 百炼 dashscope tongyi",
  moonshot: "月之暗面 普通 Kimi", "kimi-coding": "月之暗面 订阅 包月 Kimi Code",
  zhipuai: "智谱 清言 zai chatglm", xiaomi: "小米 MiMo", siliconflow: "硅基流动 Silicon Cloud",
  minimax: "稀宇科技 海螺", openrouter: "路由", openai: "ChatGPT GPT", anthropic: "Claude 克劳德",
  gemini: "谷歌 Google 双子座", ollama: "本机 本地", "kilo-free": "免费池 免 Key Kilo Code",
};
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, "");
const matches = (id: string, text: string, query: string) => normalize([id, aliases[id], text].join(" ")).includes(normalize(query));
const presets = [LLM_PROVIDER_PRESETS.find(p => p.id === "custom")!, ...LLM_PROVIDER_PRESETS.filter(p => p.id !== "custom")];
export function filterProviders(search: string) {
  return presets.filter(p => matches(p.id, [p.label, ...(p.id === "kimi-coding" ? [] : p.catalogProviders)].join(" "), search));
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
  connections: ProviderConnection[]; onChoose: (p: LlmProviderPreset, saved?: ProviderConnection) => void;
  onClose: () => void; restore?: (() => HTMLElement | null) | undefined;
}) {
  const [query, filter] = useState("");
  const list = filterProviders(query);
  return <CompanionDialog title="添加服务商" className="new-provider" onClose={onClose} restore={restore}>
    <Filter label="搜索服务商" value={query} onChange={filter} />
    <div className="providers">
      {list.map(p => {
        const saved = p.id !== "custom" ? connections.find(c => c.presetId === p.id) : undefined;
        return <button key={p.id} type="button" data-preset={p.id} onClick={() => onChoose(p, saved)}>
          <Logo id={p.id} size={31} /><span>
            <b>{p.id === "custom" ? "自定义网关" : p.label}</b>
            <small>{p.id === "kimi-coding" && "包月 · "}{p.id === "custom" ? "可添加多个" :
              saved ? "已连接 · 管理" : p.noApiKey ? "免 Key" : p.protocol === "anthropic" ? "Messages" : "OpenAI 兼容"}</small>
          </span>
          {saved ? <Check className="accent" size={16} /> : <Plus size={16} />}
        </button>;
      })}
    </div>
    {!list.length && <p className="empty-state">没有找到，试试「自定义」。</p>}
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
  default: "通用模型", cue: "Cue 对话", acquire: "找片与巡检", fast: "快速任务", fallback: "限流回退",
};
type Purpose = keyof typeof purposes;
const hints = {
  cue: "影伴问答与推荐", acquire: "后台获取与追更", fast: "整理记忆与简短归纳", fallback: "仅在尚未输出或调用工具时切换一次，可能产生费用",
};
const assignments = ["cue", "acquire", "fast", "fallback"] as const;
const sources = { env: "环境变量 · 只读", db: "实例设置 · 只读", synced: "主机共享", "free-preset": "Kilo 免费池" };
const refKey = (ref?: ModelRef | null) => ref && JSON.stringify([ref.connectionId, ref.modelId]);
export function isCueShareable(provider?: ProviderConnection): boolean {
  return !!provider && sharingLabel(provider) === "可加密同步";
}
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
  provider: ProviderConnection,
  sameAsDefault: boolean,
  fallbackCapable: boolean,
  hasOtherOverride: boolean,
  noCenterPrimary: boolean,
): string {
  if (role !== "fallback") return sharingLabel(provider);
  if (noCenterPrimary) return "需先选择通用模型或用途覆盖";
  if (sameAsDefault && !hasOtherOverride) return "当前通用模型";
  if (!fallbackCapable) return "需先通过工具测试";
  return sharingLabel(provider);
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

export function ModelPicker({ role, center, busy, choose, free, add, close, feedback, restore }: {
  role: Purpose; center: ModelCenterView; busy: boolean; choose: (ref: ModelRef | null) => void;
  free: () => void; add: () => void; close: () => void; feedback: ReactNode; restore: () => HTMLElement | null;
}) {
  const [query, filter] = useState("");
  const { routing, inherited } = center;
  const pool = enabledModels(center.connections);
  const current = selection(routing, role);
  const list = pool.filter(({ provider, ref }) => matches(provider.presetId, provider.displayName + " " + ref.modelId, query));
  const poolHasFree = pool.some(row => row.provider.presetId === "kilo-free" && row.ref.modelId === FREE_LLM_PRESET.modelId);
  const inheritedIsFree = inherited?.source === "free-preset";
  const offerFree = role === "default" && !poolHasFree && !inheritedIsFree;
  const showInherited = role === "default" && !!inherited && (!inheritedIsFree || !poolHasFree) &&
    (!query || (inheritedIsFree && matches("kilo-free", FREE_LLM_PRESET.modelId, query)));
  const noCenterPrimary = !hasAnyCenterPrimary(routing);
  return <CompanionDialog title={"选择" + purposes[role]} className="model-picker" onClose={close} restore={restore}>
    <Filter label="过滤已启用模型" placeholder="输入模型或服务商名称" value={query} onChange={filter} />
    {role === "fallback" && noCenterPrimary && <p className="notice warn" role="status">
      需先在模型中心选择通用模型或至少一个用途覆盖，回退才会生效。
    </p>}
    {role !== "default" && !query && <Row icon={Route} name={role === "fallback" ? "不自动切换" : "跟随通用模型"}
      chosen={!current} disabled={busy} onClick={() => choose(null)} />}
    {list.map(({ ref, provider, fallback }) => {
      const same = refKey(routing.defaultRef) === refKey(ref);
      const otherOverride = hasDistinctRoleOverride(routing, ref);
      const disabled = role === "fallback" && (noCenterPrimary || (same && !otherOverride) || !fallback);
      return <Row key={refKey(ref)} graphic={<Logo id={provider.presetId} />} name={ref.modelId}
        hint={provider.displayName + " · " + modelOptionHint(role, provider, same, fallback, otherOverride, noCenterPrimary)}
        chosen={refKey(current) === refKey(ref)} disabled={busy || disabled} onClick={() => choose(ref)} />;
    })}
    {!list.length && <p className="empty-state">{pool.length ? "没有找到匹配的模型。" : "还没有启用模型。请先添加服务商并测试连接。"}</p>}
    {showInherited && inherited && (
      <Row
        {...(inheritedIsFree ? { graphic: <Logo id="kilo-free" /> } : { icon: Route })}
        name={"沿用" + sources[inherited.source]}
        hint={inheritedIsFree ? "免 Key · " + inherited.modelId : inherited.modelId}
        chosen={!current}
        disabled={busy}
        onClick={() => choose(null)}
      />
    )}
    {offerFree && matches("kilo-free", FREE_LLM_PRESET.modelId, query) &&
      <Row graphic={<Logo id="kilo-free" />} name="Kilo 免费池" hint="免 Key" disabled={busy} onClick={free} />}
    {!pool.length && <Button size="sm" disabled={busy} onClick={add}><Plus size={15} />添加服务商</Button>}
    {feedback}
  </CompanionDialog>;
}

function ProviderRow({ provider: p, open, disabled }: { provider: ProviderConnection; open: () => void; disabled: boolean }) {
  const enabled = p.models.filter(m => m.enabled);
  const [probe] = p.models.flatMap(m => m.probe ? [m.probe] : []).sort((a, b) => b.at - a.at);
  const when = probe && new Date(probe.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const tier = sharingLabel(p);
  return <button type="button" className="provider-row" onClick={open} disabled={disabled}>
    <span className="identity"><Logo id={p.presetId} /><span><b>{p.displayName}</b>
      <small>{p.presetId === "kilo-free" ? "内置服务" : p.hasApiKey ? "密钥已保存" : "无密钥"}</small></span></span>
    <span className="active-name">{enabled[0]?.modelId ?? "未启用"}{enabled.length > 1 && <small>+{enabled.length - 1}</small>}</span>
    <span className="health"><span className={"state " + (probe ? probe.ok ? "" : "warn" : "dim")}><i />
      {probe ? probe.ok ? "工具可用" : probe.error === "timeout" ? "实测超时" : "未通过" : "未实测"}</span>
      {when && <small>{when}</small>}</span>
    <span className="tier">{tier === "可加密同步" || tier === "免 Key" ? <CloudCheck size={15} /> : <LockKeyhole size={14} />}{tier}</span>
    <ChevronRight size={16} aria-hidden />
  </button>;
}

type Panel = { kind: "providers" } | { kind: "pick"; role: Purpose } |
  { kind: "edit"; preset: LlmProviderPreset; connection?: ProviderConnection };
type Tab = "providers" | "pool" | "roles";

export function LlmConfigForm({ initialView, onBack }: { initialView?: ModelCenterView; onBack: () => void }) {
  const router = useRouter();
  const [center, setCenter] = useState(initialView);
  const [panel, setPanel] = useState<Panel>();
  const [tab, setTab] = useState<Tab>("providers");
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);
  const submitting = useRef(false);
  const drafts = useRef(new Map<string, SafeProviderDraft>());
  const trigger = useRef<HTMLElement | null>(null);
  const restore = () => trigger.current?.isConnected ? trigger.current : document.querySelector<HTMLElement>(".model-wrap .page-title .button");
  const busy = pending || stale || !center;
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
        setCenter(data); setStale(false); setError(""); setPanel(undefined);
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
    setMessage(""); setError(""); setPanel(next);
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
  function change(command: ModelCenterChange) {
    if (busy || submitting.current) return;
    submitting.current = true;
    setMessage(""); setError("");
    start(async () => {
      try {
        const response = await runAction(() => updateModelCenterAction(command), setError);
        if (!response.ok) { setStale(true); return; }
        if (!response.value.success) {
          setError(response.value.message);
          setStale(!!response.value.conflict);
          return;
        }
        setCenter({ ...response.value.center, ...(center?.inherited ? { inherited: center.inherited } : {}) });
        drafts.current.clear();
        setPanel(undefined);
        setMessage(command.op === "save" ? "连接已保存，通用模型保持不变。" :
          command.op === "delete" ? "已移除连接和密钥。" : "已更新模型分配，新任务生效。");
        router.refresh();
      } finally { submitting.current = false; }
    });
  }
  function route(next: ModelRouting) {
    change({ op: "route", expectedRevision: revision, routing: next });
  }
  const routing = center?.routing;
  const current = routing?.defaultRef;
  const connections = center?.connections ?? [];
  const pool = enabledModels(connections);
  const active = connections.find(c => c.connectionId === current?.connectionId);
  const inherited = center?.inherited;
  const activeName = current?.modelId ?? inherited?.modelId ?? (center ? "未配置" : error ? "读取失败" : "读取中…");
  const activeSource = active?.displayName ?? (inherited ? sources[inherited.source] : "模型中心");
  const brand = active?.presetId ?? inherited?.presetId ?? (inherited?.source === "free-preset" ? "kilo-free" : "custom");
  const cueRef = routing && activeModelRef(routing, "cue");
  const cue = connections.find(c => c.connectionId === cueRef?.connectionId);
  const cueName = cueRef?.modelId ?? activeName;
  const shareable = isCueShareable(cue);
  const feedback = error && <div role="alert" className="model-error">
    {error}
    {(stale || !center) && <Button size="sm" variant="secondary" onClick={() => {
      drafts.current.clear(); setReload(n => n + 1);
    }}>重新读取</Button>}
  </div>;
  const chooseMain = () => open({ kind: "pick", role: "default" });
  const add = () => open({ kind: "providers" });
  return <section aria-label="模型中心" className="model-wrap" aria-busy={pending || (!center && !error)}>
    <div className="page-title">
      <button type="button" className="icon model-back" aria-label="返回设置" title="返回设置" onClick={onBack}><ArrowLeft size={20} /></button>
      <h1 tabIndex={-1} id="llm">模型中心</h1>
      <Button size="sm" variant="secondary" className="button" disabled={busy} onClick={add}><Plus size={16} />添加服务商</Button>
    </div>
    <div className="model-banner">
      <SignalArt />
      <div className="active-label"><span className="state"><i />当前通用模型</span></div>
      <button type="button" className="model-focal" onClick={chooseMain} disabled={busy}>
        <Logo id={brand} size={42} /><strong>{activeName}</strong><ChevronsUpDown size={20} />
      </button>
      <div className="model-meta"><span>{activeSource}</span><i />{active ? sharingLabel(active) : brand === "kilo-free" ? "免 Key" : "仅主机"}
        <i />{routing?.enabled ? "已按用途分配" : "对话与巡检共用"}</div>
      <button type="button" className="quick-switch" disabled={busy} onClick={chooseMain}><ArrowDownUp size={15} />切换模型</button>
    </div>
    {center?.needsConfirmation && <p className="notice warn" role="status">旧配置的地址或密钥不完整，请核对后重新保存。</p>}
    {connections.some(c => c.mobileReviewRequired) && <p className="notice warn" role="status">
      旧连接未授权手机使用。请在对应服务商中复核共享设置。
    </p>}
    {!panel && feedback}
    {message && <p role="status" className="model-saved">{message}</p>}
    <div className="between subtabrow">
      <Segments<Tab> label="模型配置" value={tab} onChange={setTab}
        options={[["providers", "服务商"], ["pool", "已启用 " + pool.length], ["roles", "用途分配"]]} />
      {tab === "providers" ? <small>{connections.length} 项已保存</small> : tab === "pool" ? <small>新任务使用新模型</small> : null}
    </div>
    {center && tab === "providers" && <div className="model-table in">
      <div className="provider-row m-head"><span>服务商</span><span>已启用模型</span><span>上次测试</span><span>共享范围</span><span /></div>
      {connections.map(provider => <ProviderRow key={provider.connectionId} provider={provider} disabled={busy}
        open={() => edit(presets.find(p => p.id === provider.presetId) ?? presets[0]!, provider)} />)}
      {!connections.length && <p className="empty-state">尚未保存连接。添加服务商并测试后，可在这里切换模型。</p>}
    </div>}
    {routing && tab === "pool" && <div className="pool-box in">
      {pool.map(({ ref, provider }) => <Row key={refKey(ref)} graphic={<Logo id={provider.presetId} />}
        name={ref.modelId} hint={provider.displayName + " · " + sharingLabel(provider)}>
        {refKey(current) === refKey(ref) ? <span className="state"><i />使用中</span> :
          <Button className="button slim" variant="secondary" size="sm" disabled={busy}
            onClick={() => route(assignedRoute(routing, "default", ref))}>设为通用</Button>}
      </Row>)}
      {!pool.length && <p className="empty-state">还没有启用模型，请先在服务商中选择并测试模型。</p>}
    </div>}
    {routing && tab === "roles" && <div className="route-box in">
      <Row name={<label htmlFor="model-split">按用途分配</label>} hint="关闭时全部跟随通用模型，不自动回退。">
        <Switch id="model-split" checked={routing.enabled} disabled={busy}
          onCheckedChange={enabled => route({ ...routing, enabled })} />
      </Row>
      {routing.enabled && <div className="routes in">
        {assignments.map(role => {
          const ref = selection(routing, role);
          const provider = ref ? connections.find(c => c.connectionId === ref.connectionId) : role !== "fallback" ? active : undefined;
          return <button type="button" className="route-line" key={role} disabled={busy} onClick={() => open({ kind: "pick", role })}>
            <span><b>{purposes[role]}</b><small>{hints[role]}</small></span>
            <span className="role-v">
              {(provider || role !== "fallback") && <Logo id={provider?.presetId ?? brand} size={25} />}
              <span>{ref?.modelId ?? (role === "fallback" ? "不启用" : "跟随通用模型")}</span><ChevronDown size={15} />
            </span>
          </button>;
        })}
      </div>}
      <div className="notice">{shareable ? <CloudCheck size={17} /> : <LockKeyhole size={17} />}
        <span><b>手机上的 Cue　</b>{cueName} · {shareable ? "已授权，仅在公网地址核验通过后加密共享这一个模型。" :
          (cue?.presetId ?? brand) === "kilo-free" ? "使用免密免费池。" : "未共享。手机使用 Kilo 免费池。"}</span>
      </div>
    </div>}
    {center && <div className="model-foot"><ShieldCheck size={15} />切换只影响新任务，其他连接将保留。</div>}
    {panel?.kind === "providers" && <ProviderList connections={connections} onChoose={edit} onClose={close} restore={restore} />}
    {panel?.kind === "edit" && routing && <ModelCenterEditor key={panel.connection?.connectionId ?? panel.preset.id}
      preset={panel.preset} connection={panel.connection} revision={revision} busy={busy} feedback={feedback}
      initialDraft={drafts.current.get(panel.preset.id)} onBack={draft => { drafts.current.set(panel.preset.id, draft); add(); }}
      routedModelIds={routedModels(routing).filter(ref => ref.connectionId === panel.connection?.connectionId).map(ref => ref.modelId)}
      onChange={change} onClose={close} onConflict={message => { setError(message); setStale(true); }}
      onClearFeedback={() => { if (!stale) setError(""); }}
      restore={restore} names={connections.map(c => c.displayName)}
      another={panel.connection && !panel.preset.noApiKey ? () => edit(panel.preset) : undefined} />}
    {panel?.kind === "pick" && center && routing && <ModelPicker center={center} role={panel.role} busy={busy}
      restore={restore} feedback={feedback} choose={ref => {
        if (refKey(ref) === refKey(selection(routing, panel.role))) close();
        else route(assignedRoute(routing, panel.role, ref));
      }} free={() => change({ op: "free", expectedRevision: revision })} add={add} close={close} />}
  </section>;
}
