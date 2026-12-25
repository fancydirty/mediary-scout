"use client";

import { useEffect, useState, useTransition } from "react";
import { ArrowLeftRight, Check, ChevronRight, Cable, LockKeyhole, Plus, Server, Smartphone, Sparkles } from "lucide-react";
import { FREE_LLM_PRESET, isAnthropicBaseUrl, isKiloFreeModelId } from "@media-track/workflow/model-gate-shared";
import { updateModelCenterAction } from "../app/actions";
import {
  activeModelRef, canServeAsFallback, canonicalLlmEndpoint, detectLlmProviderPreset, routedModels,
  type ModelCenterChange, type ModelCenterView, type ModelRef, type ModelRouting, type ProviderConnection,
} from "../lib/llm-providers";
import { useRouter } from "../lib/use-router";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Switch } from "./ui/switch";
import { ModelCenterEditor, providerLabel } from "./model-center-editor";

type Props = {
  baseURL: string;
  modelId: string;
  apiKeySet: boolean;
  apiKeyMask?: string | null;
  hasEffectiveConfig?: boolean;
  initialView?: ModelCenterView;
};

const assignments = [
  ["cue", "Cue 影伴对话"], ["acquire", "后台找片与巡检"], ["fast", "快速摘要任务"], ["fallback", "限流回退"],
] as const;
const sources = { env: "环境变量 · 只读", db: "实例设置 · 只读", synced: "沿用原主机", "free-preset": "Kilo 免费池" };
const refKey = (ref: ModelRef | null | undefined) => ref ? JSON.stringify([ref.connectionId, ref.modelId]) : "";

function previewConnection(props: Props): ProviderConnection {
  const baseURL = canonicalLlmEndpoint(props.baseURL) ?? "";
  const detected = detectLlmProviderPreset(baseURL);
  const preset = detected.noApiKey && (props.apiKeySet || !isKiloFreeModelId(props.modelId)) ? detectLlmProviderPreset("") : detected;
  return {
    connectionId: "", baseURL, displayName: preset.label, presetId: preset.id,
    hasApiKey: props.apiKeySet, apiKeyMask: props.apiKeyMask ?? null, credentialRev: 0,
    protocol: isAnthropicBaseUrl(baseURL) ? "anthropic" : "openai-compatible", shareWithMobile: false, updatedAt: 0,
    models: [{ modelId: props.modelId, enabled: true, source: "legacy" }],
  };
}

function latestProbe(c: ProviderConnection) {
  const [last] = c.models.flatMap(m => m.probe ? [m.probe] : []).sort((a, b) => b.at - a.at);
  if (!last) return c.presetId === "kilo-free" ? "免 Key" : "未实测";
  const when = new Date(last.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return (last.ok ? "工具通过" : last.error === "timeout" ? "实测超时" : "实测未通过") + " · " + when;
}

export function LlmConfigForm(props: Props) {
  const router = useRouter();
  const [center, setCenter] = useState<ModelCenterView | null>(props.initialView ?? null);
  const [editor, setEditor] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    if (props.initialView && !reload) return;
    const controller = new AbortController();
    void fetch("/api/llm/models?center=1", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !data.routing) {
          setMessage(data.error ?? "暂时无法读取模型中心。");
          return;
        }
        setCenter(data); setStale(false); setMessage(""); setEditor(null);
      }).catch(() => { if (!controller.signal.aborted) setMessage("暂时无法读取模型中心。"); });
    return () => controller.abort();
  }, [props.initialView, reload]);

  const connections = center?.connections ?? (props.baseURL ? [previewConnection(props)] : []);
  const routing = center?.routing;
  const revision = center?.revision ?? -1;
  const current = routing?.defaultRef;
  const currentConnection = center ? connections.find(c => c.connectionId === current?.connectionId) : connections[0];
  const inherited = center?.inherited;
  const activeName = current?.modelId || inherited?.modelId || props.modelId || "读取中…";
  const activeSource = currentConnection?.displayName ?? (inherited ? sources[inherited.source] : "模型中心");
  const pool = connections.flatMap(c => c.models.filter(m => m.enabled).map(m => ({
    ref: { connectionId: c.connectionId, modelId: m.modelId }, label: c.displayName, modelId: m.modelId, fallback: canServeAsFallback(c, m),
  })));
  const cue = routing && activeModelRef(routing, "cue");

  function change(command: ModelCenterChange) {
    if (!center || pending || stale) return;
    setMessage(""); setChoosing(false);
    start(async () => {
      const response = await runAction(() => updateModelCenterAction(command), setMessage);
      if (!response.ok) return;
      if (!response.value.success) {
        setMessage(response.value.message);
        setStale(!!response.value.conflict);
        return;
      }
      setCenter({ ...response.value.center, ...(inherited ? { inherited } : {}) });
      setEditor(null);
      setMessage(command.op === "save" ? "连接已保存。" : command.op === "delete" ? "连接已删除。" : "");
      router.refresh();
    });
  }

  function setRouting(next: ModelRouting) {
    change({ op: "route", routing: next, expectedRevision: revision });
  }

  function toggleEditor(next: string) {
    setEditor(editor === next ? null : next);
    if (!stale) setMessage("");
  }

  const editorProps = {
    revision,
    onChange: change,
    onConflict: (errMessage: string) => { setMessage(errMessage); setStale(true); },
    busy: pending || stale,
    onClose: () => setEditor(null),
  };
  const hasFallbackConsumer = !!routing && (
    routing.defaultRef !== null ||
    (["cue", "acquire", "fast"] as const).some(role => !!routing.overrides[role])
  );
  const feedback = message && <div role={stale || !center ? "alert" : "status"} className="flex flex-wrap items-center gap-2 text-sm text-[var(--m2-ink-2)]">
    {message}
    {(stale || !center) && <Button size="sm" variant="secondary" onClick={() => setReload(n => n + 1)}>重新读取</Button>}
  </div>;

  return <section aria-label="模型中心" aria-busy={pending || (!center && !message)} className="flex min-w-0 flex-col gap-5">
    <Popover open={choosing} onOpenChange={setChoosing}>
      <PopoverTrigger asChild>
        <button type="button" disabled={!center || pending || stale || !!editor} aria-label={`切换模型，当前通用模型 ${activeName}`}
          className="group flex min-h-32 w-full cursor-pointer items-center justify-between gap-4 overflow-hidden rounded-[20px] bg-[var(--m2-paper-1)] p-5 text-left transition-colors hover:bg-[var(--m2-paper-2)] disabled:cursor-default sm:px-7"
          style={{ backgroundImage: "radial-gradient(ellipse at 90% 110%, var(--m2-accent-soft), transparent 70%), linear-gradient(108deg,var(--m2-accent-soft),transparent 85%)" }}>
          <span className="flex min-w-0 flex-col gap-1">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--m2-accent-text)]"><Sparkles size={14} aria-hidden />当前通用模型</span>
            <span className="m2-display text-[clamp(22px,3.5vw,32px)] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]">{activeName}</span>
            <span className="text-[13px] text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{activeSource}</span>
          </span>
          <span className="inline-flex h-10 shrink-0 items-center gap-2 rounded-full bg-[var(--m2-cta-bg)] px-3 text-[13px] font-semibold text-[var(--m2-cta-ink)] transition-colors group-enabled:group-hover:bg-[var(--m2-cta-hover)] sm:px-4">
            <ArrowLeftRight size={16} aria-hidden /><span className="max-sm:sr-only">切换模型</span>
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label="已启用模型池" className="m2-theater-scroll max-h-[min(60dvh,420px)] overflow-y-auto p-2">
        <h3 className="px-3 py-2 text-xs font-medium text-[var(--m2-ink-2)]">已启用模型池</h3>
        {pool.map(({ ref, label, modelId }) => <button key={refKey(ref)} type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[var(--m2-paper-2)]"
          aria-pressed={refKey(current) === refKey(ref)} onClick={() => routing && setRouting({ ...routing, defaultRef: ref })}>
          <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{modelId}
            <span className="block text-xs text-[var(--m2-ink-2)]">{label}</span>
          </span>
          {refKey(current) === refKey(ref) && <Check size={16} className="shrink-0 text-[var(--m2-accent-text)]" />}
        </button>)}
        {inherited && (inherited.source !== "free-preset" || current !== null) && <Button variant="ghost" className="w-full !justify-start !whitespace-normal text-left"
          onClick={() => routing && setRouting({ ...routing, defaultRef: null })}>跟随环境变量 / 默认回落 · {sources[inherited.source]}（{inherited.modelId}）</Button>}
        {!pool.some(row => row.modelId === FREE_LLM_PRESET.modelId && connections.some(c => c.connectionId === row.ref.connectionId && c.presetId === "kilo-free")) &&
          <Button variant="ghost" className="w-full !justify-start" onClick={() => change({ op: "free", expectedRevision: revision })}>
            <Sparkles size={15} aria-hidden />Kilo 免费池 · 免 Key
          </Button>}
        <Button variant="ghost" className="w-full !justify-start" onClick={() => { setChoosing(false); toggleEditor("new"); }}>
          <Plus size={15} aria-hidden />添加服务商
        </Button>
      </PopoverContent>
    </Popover>

    {center?.needsConfirmation && <p role="status" className="text-sm text-[var(--m2-warn)]">原配置有未匹配的地址或密钥，请检查后重新保存。未匹配的密钥不会发送。</p>}
    {!editor && feedback}
    <div>
      <div className="flex items-center justify-between gap-3">
        <h3 className="m2-card-title">已连接服务商</h3>
        <Button size="sm" variant="secondary" disabled={!center || pending || stale || !!editor} onClick={() => toggleEditor("new")}>
          <Plus size={15} aria-hidden />添加服务商
        </Button>
      </div>
      {editor === "new" && <><ModelCenterEditor {...editorProps} inUse={false} />{feedback}</>}
      {center && !connections.length && !editor && <p className="m2-pref-note !my-4">还没有保存连接。添加服务商后，可随时从上方切换。</p>}
      {connections.map(c => {
        const open = editor === c.connectionId;
        const inUse = !!routing && routedModels(routing).some(ref => ref.connectionId === c.connectionId);
        const mobile = c.shareWithMobile && cue?.connectionId === c.connectionId;
        const brand = providerLabel(c.presetId);
        const enabled = c.models.filter(m => m.enabled).length;
        return <div key={c.connectionId} className="border-b border-[var(--m2-rule-subtle)] last:border-0">
          <button type="button" aria-expanded={open} aria-controls={`model-center-${c.connectionId}`}
            disabled={pending || stale || !center || (!!editor && !open)} onClick={() => toggleEditor(c.connectionId)}
            className="group flex w-full cursor-pointer items-center gap-3 py-4 text-left disabled:cursor-default sm:gap-4">
            <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--m2-paper-2)] text-sm font-semibold text-[var(--m2-ink-2)]">
              {c.presetId === "custom" ? <Cable size={17} /> : c.presetId === "ollama" ? <Server size={17} /> :
                c.presetId === "kilo-free" ? <Sparkles size={17} /> : brand.slice(0, 1)}
            </span>
            <span className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4">
              <span className="min-w-0 text-[15px] font-medium [overflow-wrap:anywhere] group-enabled:group-hover:text-[var(--m2-accent-text)]">
                {c.displayName}{brand !== c.displayName && <span className="ml-2 text-xs text-[var(--m2-ink-3)]">{brand}</span>}
                <span className="mt-1 block text-xs font-normal text-[var(--m2-ink-2)]">
                  {c.hasApiKey ? "已保存密钥" : c.presetId === "kilo-free" ? "内置服务" : "未设密钥"} · 已启用 {enabled} 个模型
                </span>
              </span>
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--m2-ink-2)]">
                {latestProbe(c)}
                <span className="inline-flex items-center gap-1">{mobile ? <Smartphone size={13} aria-hidden /> : <LockKeyhole size={13} aria-hidden />}
                  {mobile ? "手机 Cue" : c.shareWithMobile ? "已授权 · 未用" : "仅本机"}</span>
              </span>
            </span>
            <ChevronRight size={16} aria-hidden className={`shrink-0 text-[var(--m2-ink-3)] motion-safe:transition-transform ${open ? "rotate-90" : ""}`} />
          </button>
          <div id={`model-center-${c.connectionId}`} hidden={!open}>
            {(open || !center) && <ModelCenterEditor {...editorProps} hasEffectiveConfig={!!props.hasEffectiveConfig}
              connection={c} inUse={inUse}
              routedModelIds={routing ? routedModels(routing).filter(ref => ref.connectionId === c.connectionId).map(ref => ref.modelId) : []} />}
            {open && feedback}
          </div>
        </div>;
      })}
    </div>

    {routing && <fieldset disabled={pending || stale || !!editor} className="min-w-0">
      <div className="m2-pref-row">
        <label htmlFor="model-center-routing" className="m2-card-title">按用途分配</label>
        <Switch id="model-center-routing" checked={routing.enabled} disabled={pending || stale || !!editor}
          onCheckedChange={enabled => setRouting({ ...routing, enabled })} />
      </div>
      {routing.enabled && assignments.map(([role, label]) => {
        const selected = role === "fallback" ? routing.fallbackRef : routing.overrides[role];
        const fallbackIdle = role === "fallback" && !hasFallbackConsumer;
        return <div className="m2-pref-row" key={role}>
          <label htmlFor={"role-" + role}>{label}</label>
          <select className="m2-select" id={"role-" + role} value={refKey(selected)}
            disabled={fallbackIdle && !selected}
            onChange={e => {
            const ref = pool.find(row => refKey(row.ref) === e.target.value)?.ref;
            if (role === "fallback") return setRouting({ ...routing, fallbackRef: ref ?? null });
            const overrides = { ...routing.overrides };
            if (ref) overrides[role] = ref; else delete overrides[role];
            setRouting({ ...routing, overrides });
          }}>
            <option value="">{role === "fallback" ? "不回退" : "跟随通用模型"}</option>
            {pool.filter(row => role !== "fallback" || row.fallback).map(row =>
              <option key={refKey(row.ref)} value={refKey(row.ref)}>{row.label} · {row.modelId}</option>)}
          </select>
        </div>;
      })}
      {routing.enabled && <p className="m2-pref-note">
        {hasFallbackConsumer
          ? "仅在尚未输出或执行工具时回退一次。备用模型需通过实测并处于同一网络范围，可能产生费用。"
          : "当前没有绑定模型中心的通用模型或用途覆写，备用回退不会生效；请先指定至少一个模型中心模型。"}
      </p>}
    </fieldset>}
  </section>;
}
