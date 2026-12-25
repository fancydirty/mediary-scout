"use client";

import { useEffect, useId, useState } from "react";
import { Check, ExternalLink, Eye, EyeOff, LoaderCircle, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import {
  BUILTIN_FALLBACK_CATALOG, FREE_LLM_PRESET, evaluateModelCapability, isAnthropicBaseUrl,
  isKimiCodingBaseUrl, isModelGateBlocked, normalizeKiloModelId, type ModelCatalogItem,
} from "@media-track/workflow/model-gate-shared";
import { normalizeMobileLlmBaseUrl } from "@media-track/workflow/sync";
import { settingsNoAutofill } from "../lib/settings-inputs";
import {
  LLM_PROVIDER_PRESETS, MAX_MODELS, getKeylessKiloModelError, mergeModelChoices, sameLlmEndpoint,
  type CredentialIntent, type LlmConnectionDraft, type LlmProtocol, type LlmProviderPreset, type ModelCenterChange,
  type ModelChoice, type ProviderConnection,
} from "../lib/llm-providers";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

type Choice = ModelChoice & { proof?: string };
type Catalog = { catalog: Record<string, ModelCatalogItem>; providerModels: Record<string, ModelCatalogItem[]> };
type Props = {
  connection?: ProviderConnection;
  revision: number;
  inUse: boolean;
  routedModelIds?: readonly string[];
  busy: boolean;
  hasEffectiveConfig?: boolean;
  onChange: (change: ModelCenterChange) => void;
  onConflict?: (message: string) => void;
  onClose: () => void;
};

export function providerLabel(id: string) {
  return LLM_PROVIDER_PRESETS.find(p => p.id === id)?.label ?? "自定义";
}

function PresetPicker({ preset, select, editing }: {
  preset: LlmProviderPreset; select: (p: LlmProviderPreset) => void; editing: boolean;
}) {
  return <div role="group" aria-label="模型厂商预设" className="flex flex-wrap items-center gap-1.5">
    {(editing ? [preset] : LLM_PROVIDER_PRESETS).map(p => <button key={p.id} type="button"
      id={`llm-provider-pill-${p.id}`} aria-pressed={p.id === preset.id} onClick={() => { if (!editing && p !== preset) select(p); }}
      className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-full bg-[var(--m2-paper-2)] px-3 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] aria-pressed:bg-[var(--m2-accent-soft)] aria-pressed:text-[var(--m2-accent-text)]">
      {p.id === preset.id && <Check size={13} aria-hidden />}{p.label}
    </button>)}
    {preset.keyUrl && <a href={preset.keyUrl} target="_blank" rel="noopener noreferrer"
      className="ml-auto inline-flex items-center gap-1 py-1 text-xs text-[var(--m2-accent-text)] hover:underline">
      获取 API Key<ExternalLink size={12} aria-hidden />
    </a>}
  </div>;
}

export function ModelCenterEditor({ connection: saved, revision, inUse, routedModelIds, busy, hasEffectiveConfig, onChange, onConflict, onClose }: Props) {
  const id = useId();
  const [preset, setPreset] = useState(() => LLM_PROVIDER_PRESETS.find(p => p.id === saved?.presetId) ?? LLM_PROVIDER_PRESETS[0]!);
  const [name, setName] = useState(saved?.displayName ?? preset.label);
  const [baseURL, setBase] = useState(saved?.baseURL ?? preset.baseURL);
  const [protocol, setProtocol] = useState<LlmProtocol>(saved?.protocol ?? preset.protocol ?? "openai-compatible");
  const [credential, setCredential] = useState<CredentialIntent>("keep");
  const [apiKey, setKey] = useState("");
  const [reveal, setReveal] = useState(false);
  const [shared, setShared] = useState(!!saved?.shareWithMobile);
  const [models, setModels] = useState<Choice[]>(saved?.models ?? []);
  const [input, setInput] = useState(saved?.models[0]?.modelId ?? preset.defaultModel);
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<Catalog>({ catalog: BUILTIN_FALLBACK_CATALOG, providerModels: {} });
  const [operation, setOperation] = useState<"probe" | "discover" | null>(null);
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [filter, setFilter] = useState("");

  // Public capability data is independent of the private /models discovery.
  useEffect(() => {
    if (revision < 0) return;
    const controller = new AbortController();
    const query = saved ? "?connectionId=" + encodeURIComponent(saved.connectionId) : "";
    void fetch("/api/llm/models" + query, { cache: "no-store", signal: controller.signal })
      .then(async res => {
        if (res.ok) {
          const data = await res.json() as Catalog;
          if (!controller.signal.aborted && data.catalog && data.providerModels) setCatalog(data);
        }
      }).catch(() => { /* Offline catalog is already loaded. */ });
    return () => controller.abort();
  }, [revision, saved]);

  const keyless = !!preset.noApiKey;
  const same = saved && sameLlmEndpoint(baseURL, saved.baseURL, protocol, saved.protocol);
  const changedBinding = !!saved && (!same || credential !== "keep");
  const needsChoice = !same && saved?.hasApiKey && credential === "keep";
  const eligible = !keyless && ((protocol === "openai-compatible" && !isAnthropicBaseUrl(baseURL)) || isKimiCodingBaseUrl(baseURL)) &&
    !!normalizeMobileLlmBaseUrl(baseURL) && apiKey.length <= 4096;
  const target = normalizeKiloModelId(baseURL, input.trim());
  const selected = models.find(m => m.modelId === target);
  const verdict = target && evaluateModelCapability({ baseURL, modelId: target, catalog: catalog.catalog });
  const gateError = getKeylessKiloModelError(baseURL, target, credential === "keep" && same && saved?.hasApiKey ? "saved" : apiKey);
  const draft: LlmConnectionDraft = {
    ...(saved?.connectionId ? { connectionId: saved.connectionId } : {}), expectedRevision: revision,
    baseURL, protocol, credential, keylessKilo: keyless, ...(credential === "replace" ? { apiKey } : {}),
  };
  const blocked = !baseURL.trim() || needsChoice || (credential === "replace" && !apiKey.trim());
  const dirty = !saved || name !== saved.displayName || changedBinding || shared !== saved.shareWithMobile || models !== saved.models;
  const candidates = mergeModelChoices(models, [...discovered, ...preset.recommendedModels,
    ...preset.catalogProviders.flatMap(p => (catalog.providerModels[p] ?? []).filter(m => m.toolCall && m.status !== "deprecated").map(m => m.id))]);
  const visible = candidates.filter(m => m.modelId.toLowerCase().includes(filter.trim().toLowerCase()));

  function chooseProvider(p: LlmProviderPreset) {
    setPreset(p); setName(p.label); setBase(p.baseURL); setProtocol(p.protocol ?? "openai-compatible");
    setInput(p.defaultModel); setDiscovered([]); setModels([]); setFilter(""); setNotice("");
    setCredential("keep"); setKey(""); setReveal(false); setShared(false);
  }

  function resetEvidence() {
    setModels(rows => rows.map(({ modelId, source }) => ({ modelId, source, enabled: false })));
    setDiscovered([]); setNotice(""); setShared(false);
  }

  function changeEndpoint(value: string, nextProtocol: LlmProtocol) {
    if (!sameLlmEndpoint(value, baseURL, nextProtocol, protocol)) {
      setKey(""); setReveal(false); setCredential("keep"); resetEvidence();
    }
    setBase(value); setProtocol(nextProtocol);
  }

  function changeKey(next: CredentialIntent, value = "") {
    resetEvidence(); setKey(value); setCredential(next);
    if (next !== "replace") setReveal(false);
    if (next === "keep" && same && saved) {
      setModels(saved.models); setShared(saved.shareWithMobile);
    }
  }

  function replaceChoice(next: Choice) {
    if (!models.some(m => m.modelId === next.modelId) && models.length >= MAX_MODELS) {
      setNotice(`最多保存 ${MAX_MODELS} 个候选模型，请先移除未使用的模型。`);
      return;
    }
    setModels(rows => rows.some(m => m.modelId === next.modelId)
      ? rows.map(m => m.modelId === next.modelId ? next : m) : [next, ...rows]);
    setFilter("");
  }

  function removeChoice(modelId: string) {
    setModels(rows => rows.filter(m => m.modelId !== modelId));
    setNotice("");
  }

  function currentChoice(): Choice {
    return selected ?? { modelId: target, enabled: false,
      source: discovered.includes(target) ? "discovered" : preset.recommendedModels.includes(target) ? "preset" : "manual" };
  }

  async function request(op: "probe" | "discover") {
    if (operation || busy || revision < 0 || blocked) return;
    if (op === "probe") {
      if (gateError) { setNotice(gateError); return; }
      if (!selected && models.length >= MAX_MODELS) {
        setNotice(`最多保存 ${MAX_MODELS} 个候选模型，请先移除未使用的模型。`);
        return;
      }
    }
    setOperation(op); setNotice("");
    try {
      const res = await fetch("/api/llm/" + op, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
        body: JSON.stringify(op === "probe" ? { ...draft, modelId: target } : draft),
      });
      const body = await res.json() as {
        error?: string; models?: { id: string }[]; proof?: string;
        probe?: { ok: boolean; latencyMs: number; reason?: string; summary: string };
      };
      if (!res.ok) {
        const message = body.error ?? "请求失败，请稍后重试。";
        setNotice(message);
        if (res.status === 409) onConflict?.(message);
        return;
      }
      if (op === "discover" && body.models) {
        setDiscovered(body.models.map(m => m.id)); setFilter("");
        setNotice(body.models.length ? `拉取到 ${body.models.length} 个模型。选择模型后可实测。` : "服务商未返回模型，已保留手动添加的项目。");
      } else if (body.probe && body.proof) {
        const { ok, latencyMs, reason, summary } = body.probe;
        replaceChoice({ ...currentChoice(), enabled: ok && !!selected?.enabled, proof: body.proof, probe: { ok, at: Date.now(), latencyMs, ...(reason ? { error: reason } : {}) } });
        setNotice(summary + (ok && !selected?.enabled ? " 可勾选启用。" : ""));
      } else setNotice("服务商没有返回可用结果。");
    } catch { setNotice("请求未完成，请检查网络后重试。"); }
    finally { setOperation(null); }
  }

  function save() {
    const choices = models.map(({ modelId, enabled, source, proof }) => ({ modelId, enabled, source, ...(proof ? { proof } : {}) }));
    onChange({ ...draft, op: "save", presetId: preset.id, displayName: name.trim(), shareWithMobile: eligible && shared, models: choices });
  }

  return <fieldset disabled={busy || !!operation || revision < 0} className="flex min-w-0 flex-col gap-4 py-4">
    <PresetPicker preset={preset} select={chooseProvider} editing={!!saved} />
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <label className="min-w-0">
        <span className="m2-field-label">连接名称</span>
        <input type="text" className="m2-input" value={name} maxLength={64} {...settingsNoAutofill} onChange={e => setName(e.target.value)} />
      </label>
      {!keyless && <label>
        <span className="m2-field-label">接口协议</span>
        <select className="m2-select" value={protocol} onChange={e => changeEndpoint(baseURL, e.target.value as LlmProtocol)}>
          <option value="openai-compatible">OpenAI 兼容</option><option value="anthropic">Anthropic Messages</option>
        </select>
      </label>}
    </div>
    {!keyless && <>
      <label className="min-w-0">
        <span className="m2-field-label">接口地址</span>
        <input type="text" className="m2-input" aria-label="LLM Base URL" {...settingsNoAutofill}
          placeholder="https://gateway.example.com/v1" maxLength={2048} value={baseURL}
          onChange={e => changeEndpoint(e.target.value, isAnthropicBaseUrl(e.target.value) ? "anthropic" : protocol)} />
      </label>
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--m2-ink-2)]">
          <label htmlFor={id + "-key"} className="m2-field-label !mb-0">API Key</label>
          {saved?.hasApiKey && <div role="group" aria-label="凭据处理方式" className="flex items-center gap-3">
            {same && <span>已保存 {saved.apiKeyMask}</span>}
            {(["keep", "replace", "clear"] as const).map(mode => <button key={mode} type="button"
              className="cursor-pointer hover:text-[var(--m2-ink)] aria-pressed:text-[var(--m2-accent-text)] disabled:opacity-50"
              aria-pressed={mode === credential} disabled={mode === "keep" && !same}
              onClick={() => changeKey(mode)}>{{ keep: "沿用", replace: "替换", clear: "清除" }[mode]}</button>)}
          </div>}
        </div>
        {credential === "clear" ? <p className="m2-pref-note text-[var(--m2-warn)]">保存后将清除这条连接的密钥。</p> :
          <div className="relative">
            <input type="text" id={id + "-key"} aria-label="LLM API Key" {...settingsNoAutofill}
              className={`m2-input !pr-12${reveal ? "" : " m2-secret-masked"}`} maxLength={8192} value={apiKey}
              placeholder={same && credential === "keep" && saved.hasApiKey ? "留空沿用已保存的密钥" : preset.keyOptional ? "本机服务可留空" : "粘贴新的 API Key"}
              onChange={e => changeKey(e.target.value ? "replace" : "keep", e.target.value)} />
            <Button variant="ghost" size="icon" className="absolute top-1/2 right-1 -translate-y-1/2"
              aria-label={reveal ? "隐藏 API Key" : "显示 API Key"} onClick={() => setReveal(!reveal)}>
              {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
            </Button>
          </div>}
        {needsChoice && <p className="m2-pref-note text-[var(--m2-warn)]">地址或协议已改变。请重新填写密钥或选择清除。</p>}
      </div>
    </>}
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <label className="m2-field-label !mb-0" htmlFor={id + "-model"}>模型 ID</label>
        <button type="button" className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--m2-accent-text)] disabled:opacity-50"
          disabled={!!blocked} onClick={() => void request("discover")}>
          <RefreshCw size={13} aria-hidden className={operation === "discover" ? "motion-safe:animate-spin" : ""} />拉取服务商模型列表
        </button>
      </div>
      <div className="flex items-center gap-2">
        <input type="text" id={id + "-model"} aria-label="LLM Model ID" {...settingsNoAutofill} maxLength={256} className="m2-input"
          placeholder="选择下方模型，或手动输入 ID" value={input} onChange={e => { setInput(e.target.value); setNotice(""); }} />
        <Button variant="secondary" size="sm" disabled={!target || !!selected} onClick={() => replaceChoice(currentChoice())}>
          <Plus size={14} aria-hidden />加入
        </Button>
      </div>
      {verdict && <p className={`m2-pref-note ${isModelGateBlocked(verdict) ? "!text-[var(--m2-warn)]" : ""}`}>
        {gateError || (verdict.status === "unknown" ? "目录中暂无完整能力记录，请实测后启用。" : verdict.summary)}
      </p>}
    </div>
    {candidates.length > 0 && <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">已启用 {models.filter(m => m.enabled).length} 个模型</span>
        {candidates.length > 6 && <input aria-label="筛选模型" className="m2-input !min-h-8 !w-40 !py-1" type="search" {...settingsNoAutofill}
          value={filter} placeholder="筛选模型" onChange={e => setFilter(e.target.value)} />}
      </div>
      <div className="m2-theater-scroll max-h-56 overflow-y-auto">
        {visible.map(m => {
          const row: Choice = m;
          const meta = catalog.catalog[m.modelId];
          const builtIn = keyless && m.modelId === FREE_LLM_PRESET.modelId;
          const canEnable = row.enabled || builtIn || row.probe?.ok;
          const isSavedRow = models.some(savedRow => savedRow.modelId === m.modelId);
          const isRouted = routedModelIds?.includes(m.modelId) ?? false;
          return <div key={m.modelId} className={`flex items-center gap-3 rounded-xl px-3 py-2 text-[13px] hover:bg-[var(--m2-paper-2)] ${m.modelId === target ? "bg-[var(--m2-accent-soft)]" : ""}`}>
            <input type="checkbox" className="size-4 shrink-0 cursor-pointer accent-[var(--m2-accent)] disabled:cursor-default"
              aria-label={`启用 ${row.modelId}`} disabled={!canEnable} checked={row.enabled}
              onChange={e => replaceChoice({ ...row, enabled: e.target.checked })} />
            <button type="button" className="min-w-0 flex-1 cursor-pointer text-left [overflow-wrap:anywhere]"
              onClick={() => { setInput(row.modelId); setNotice(""); }}>
              {row.modelId}
              {meta?.context ? <span className="ml-2 text-xs text-[var(--m2-ink-3)]">
                {meta.context >= 1_000_000 ? Number((meta.context / 1_000_000).toFixed(1)) + "M" : Math.round(meta.context / 1_000) + "K"}
                {meta.vision ? " · 视觉" : ""}{meta.cost ? " · $" + meta.cost.input + "/M" : ""}
              </span> : null}
            </button>
            <span className={`shrink-0 text-xs ${row.probe?.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-ink-3)]"}`}>
              {row.probe ? row.probe.ok ? `工具通过 · ${row.probe.latencyMs} ms` : "未通过" : builtIn ? "内置" : row.source === "legacy" ? "沿用" : "待实测"}
            </span>
            {isSavedRow && !isRouted && <button type="button" aria-label={`移除 ${row.modelId}`} title="移除候选模型"
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
              onClick={() => removeChoice(row.modelId)}>
              <Trash2 size={13} aria-hidden />
            </button>}
          </div>;
        })}
        {!visible.length && <p className="m2-pref-note">没有匹配的模型。</p>}
      </div>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" disabled={!!blocked || (!target && !(revision < 0 && hasEffectiveConfig)) || (keyless && !!gateError) || !!(verdict && isModelGateBlocked(verdict))}
        onClick={() => void request("probe")}>
        {operation === "probe" ? <LoaderCircle className="motion-safe:animate-spin" size={15} /> : <Zap size={15} aria-hidden />}
        实测连通与工具能力
      </Button>
      <span className="text-xs text-[var(--m2-ink-2)]">仅发送测试请求，可能消耗服务商额度。</span>
    </div>
    {notice && <p role="status" className="m2-pref-note">{notice}</p>}
    {!keyless && <div className="m2-pref-row">
      <div><label htmlFor={id + "-share"}>共享给手机 Cue</label>
        <p className="m2-pref-note">{eligible ? "仅在 Cue 使用这条连接时，将当前模型及密钥加密同步到影院内的手机。" : "手机仅支持公网 HTTPS 及 OpenAI 兼容接口，其他连接留在主机。"}</p>
      </div>
      <Switch id={id + "-share"} checked={eligible && shared} disabled={!eligible} onCheckedChange={setShared} />
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={!dirty || !name.trim() || !!blocked || revision < 0} onClick={save}><Check size={14} aria-hidden />保存</Button>
      <Button size="sm" variant="ghost" onClick={onClose}>取消</Button>
      {saved?.connectionId && (inUse ? <span className="ml-auto text-xs text-[var(--m2-ink-3)]">使用中，切走路由后可删除</span> :
        <Button size="sm" className="ml-auto" variant={confirmDelete ? "danger" : "ghost"}
          onClick={() => confirmDelete ? onChange({ op: "delete", connectionId: saved.connectionId, expectedRevision: revision }) : setConfirmDelete(true)}>
          <Trash2 size={14} aria-hidden />{confirmDelete ? "确认删除连接与密钥" : "删除连接"}
        </Button>)}
    </div>
  </fieldset>;
}
