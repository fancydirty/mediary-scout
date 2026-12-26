"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Activity, Check, ExternalLink, Eye, EyeOff, KeyRound, LoaderCircle, LockKeyhole, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  BUILTIN_FALLBACK_CATALOG, evaluateModelCapability, isAnthropicBaseUrl, isModelGateBlocked,
  normalizeKiloModelId, type ModelCatalogItem,
} from "@media-track/workflow/model-gate-shared";
import { settingsNoAutofill } from "../lib/settings-inputs";
import {
  MAX_MODELS, canonicalLlmEndpoint, getKeylessKiloModelError, isMobileLlmCredential, mergeModelChoices, sameLlmEndpoint,
  type CredentialIntent, type LlmConnectionDraft, type LlmProtocol, type LlmProviderPreset, type ModelCenterChange,
  type ModelChoice, type ProviderConnection,
} from "../lib/llm-providers";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { CompanionDialog, Confirm, Row, Segments } from "./settings/companion-ui";
import { Logo, mobileLimit } from "./model-brand";

type Choice = ModelChoice & { proof?: string };
type Catalog = { catalog: Record<string, ModelCatalogItem>; providerModels: Record<string, ModelCatalogItem[]> };
export type SafeProviderDraft = {
  name: string; baseURL: string; protocol: LlmProtocol;
  models: Pick<ModelChoice, "modelId" | "source" | "enabled">[];
  manual: string;
};
type Props = {
  preset: LlmProviderPreset; connection?: ProviderConnection | undefined; revision: number;
  routedModelIds: readonly string[]; busy: boolean; feedback: ReactNode;
  onChange: (change: ModelCenterChange) => void; onConflict: (message: string) => void; onClose: () => void;
  onClearFeedback?: (() => void) | undefined;
  onBack?: (draft: SafeProviderDraft) => void; restore?: () => HTMLElement | null; names?: string[];
  initialDraft?: SafeProviderDraft | undefined; another?: (() => void) | undefined;
};

function connectionName(preset: LlmProviderPreset, used: string[]) {
  const base = preset.id === "custom" ? "自定义网关" : preset.label;
  if (!used.includes(base)) return base;
  let n = 2;
  while (used.includes(base + " " + n)) n++;
  return base + " " + n;
}

export function ModelCenterEditor({ preset, connection: saved, initialDraft, names = [], revision, routedModelIds,
  busy, feedback, onChange, onConflict, onClearFeedback, onClose, onBack, restore, another }: Props) {
  const id = useId();
  const custom = preset.id === "custom";
  const keyless = !!preset.noApiKey;
  const coding = preset.id === "kimi-coding";
  const defaultName = saved?.displayName ?? connectionName(preset, names);
  const [name, setName] = useState(saved?.displayName ?? initialDraft?.name ?? defaultName);
  const [rename, setRename] = useState(custom || !!initialDraft || defaultName !== preset.label);
  const [baseURL, setBase] = useState(saved?.baseURL ?? initialDraft?.baseURL ?? preset.baseURL);
  const [protocol, setProtocol] = useState<LlmProtocol>(saved?.protocol ?? initialDraft?.protocol ?? preset.protocol ?? "openai-compatible");
  const [credential, setCredential] = useState<CredentialIntent>("keep");
  const key = useRef<HTMLInputElement>(null);
  const [keyLength, setKeyLength] = useState(0);
  const [keyInvalidForMobile, setKeyInvalidForMobile] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [shared, setShared] = useState(!!saved?.shareWithMobile);
  const [models, setModels] = useState<Choice[]>(() => saved?.models ?? initialDraft?.models ??
    (preset.defaultModel ? [{ modelId: preset.defaultModel, enabled: true, source: "preset" }] : []));
  const [manual, setManual] = useState(saved ? "" : initialDraft?.manual ?? "");
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<Catalog>({ catalog: BUILTIN_FALLBACK_CATALOG, providerModels: {} });
  const [operation, setOperation] = useState<"probe" | "discover" | null>(null);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<"delete" | "discard" | "clear">();
  const [filter, setFilter] = useState("");
  const [showCatalog, setShowCatalog] = useState(false);
  const [edited, setEdited] = useState(!!initialDraft && !saved);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const query = saved ? "?connectionId=" + encodeURIComponent(saved.connectionId) : "";
    void fetch("/api/llm/models" + query, { cache: "no-store", redirect: "error", signal: controller.signal })
      .then(async res => {
        if (res.ok) {
          const data = await res.json() as Catalog;
          if (!controller.signal.aborted && data.catalog && data.providerModels) setCatalog(data);
        }
      }).catch(() => { /* Local capability data remains available offline. */ });
    return () => { controller.abort(); request.current?.abort(); };
  }, [revision, saved]);

  const same = saved && sameLlmEndpoint(baseURL, saved.baseURL, protocol, saved.protocol);
  const changedBinding = !!saved && (!same || credential !== "keep");
  const needsChoice = !same && saved?.hasApiKey && credential === "keep";
  const newKey = credential === "replace";
  const blocked = !canonicalLlmEndpoint(baseURL) || !!needsChoice || (newKey && !keyLength) ||
    (!preset.keyOptional && !custom && !saved && !keyLength);
  const savedKeyIncompatible = same && credential === "keep" && !!saved?.mobileKeyIncompatible;
  const limitation = changedBinding ? "地址、协议或密钥已更改。保存后请重新确认手机共享。"
    : (newKey ? keyInvalidForMobile : savedKeyIncompatible) ? "密钥超过手机支持的长度或包含不兼容字符。"
    : mobileLimit(baseURL, protocol);
  const sharing = !keyless && !limitation && shared;
  const locked = busy || !!operation;
  const active = models.filter(m => m.enabled);
  const untested = active.filter(m => !m.proof || !m.probe?.ok);
  const needsTest = untested.some(m => !!m.proof || changedBinding || !saved?.models.some(old => old.enabled && old.modelId === m.modelId));
  const dirty = !saved || name.trim() !== saved.displayName || changedBinding || sharing !== saved.shareWithMobile ||
    models.some(m => m.proof) || models.length !== saved.models.length || models.some(
      m => !saved.models.some(old => old.modelId === m.modelId && old.enabled === m.enabled));
  const catalogIds = coding ? [] : preset.catalogProviders.flatMap(p =>
    (catalog.providerModels[p] ?? []).filter(m => m.toolCall && m.status !== "deprecated").map(m => m.id));
  const primaryOptions = [...discovered, ...preset.recommendedModels];
  const extra = catalogIds.some(id => !primaryOptions.includes(id) && !models.some(m => m.modelId === id));
  const candidates = mergeModelChoices(models, showCatalog ? [...primaryOptions, ...catalogIds] : primaryOptions);
  const visible = candidates.filter(m => m.modelId.toLowerCase().includes(filter.trim().toLowerCase()));
  const used = routedModelIds.length > 0;
  const canSave = !locked && !blocked && dirty && !!name.trim() && !needsTest && !manual.trim() &&
    !!models.length && (!!active.length || !!saved && !used);
  const passed = !!active.length && !untested.length;
  const draft = (): LlmConnectionDraft => ({
    ...(saved ? { connectionId: saved.connectionId } : {}), expectedRevision: revision, presetId: preset.id,
    baseURL, protocol, credential, keylessKilo: keyless, ...(newKey ? { apiKey: key.current?.value ?? "" } : {}),
  });

  function resetEvidence() {
    setModels(rows => rows.map(({ modelId, source, enabled }) => ({ modelId, source, enabled })));
    setDiscovered([]); setNotice(""); setShared(false); setEdited(true); setFilter("");
    onClearFeedback?.();
  }
  function changeEndpoint(value: string, nextProtocol: LlmProtocol) {
    if (!sameLlmEndpoint(value, baseURL, nextProtocol, protocol)) {
      setKeyLength(0); setKeyInvalidForMobile(false); setReveal(false); setCredential("keep"); resetEvidence();
    }
    setBase(value); setProtocol(nextProtocol);
  }
  function changeKey(next: CredentialIntent) {
    resetEvidence(); setCredential(next); setKeyLength(0); setKeyInvalidForMobile(false); setReveal(false);
    if (next === "keep" && same && saved) {
      setModels(saved.models); setShared(saved.shareWithMobile);
    }
    if (next === "clear" && !used) setModels(rows => rows.map(m => ({ ...m, enabled: false })));
  }

  function toggle(row: Choice) {
    if (row.enabled && routedModelIds.includes(row.modelId)) {
      setNotice("模型仍在使用，请先切换通用模型或对应的用途。"); return;
    }
    const current = models.find(m => m.modelId === row.modelId);
    if (!current && models.length >= MAX_MODELS) { setNotice(`最多保存 ${MAX_MODELS} 个候选模型。`); return; }
    if (!row.enabled) {
      const problem = getKeylessKiloModelError(baseURL, row.modelId, same && saved?.hasApiKey && credential === "keep" ? "saved" : key.current?.value ?? "");
      const verdict = evaluateModelCapability({ baseURL, modelId: row.modelId, catalog: catalog.catalog });
      if (problem || isModelGateBlocked(verdict)) { setNotice(problem ?? verdict.summary); return; }
    }
    const { proof: _dropped, ...base } = row;
    const next: Choice = row.enabled ? { ...base, enabled: false } : { ...row, enabled: true };
    setModels(rows => current ? rows.map(m => m.modelId === row.modelId ? next : m) : [...rows, next]);
    setNotice(""); setEdited(true); onClearFeedback?.();
  }

  function addModel() {
    const modelId = normalizeKiloModelId(baseURL, manual);
    if (!modelId) { setNotice("请填写模型 ID。"); return; }
    const row = models.find(m => m.modelId === modelId);
    if (row?.enabled) { setNotice("已在启用列表中。"); return; }
    toggle(row ?? { modelId, source: "manual", enabled: false });
    setFilter(""); setManual("");
  }

  async function test(op: "probe" | "discover") {
    if (locked || request.current || blocked) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    const input = draft();
    onClearFeedback?.();
    setOperation(op); setNotice("");
    type Reply = { error?: string; models?: { id: string }[]; proof?: string;
      probe?: { ok: boolean; latencyMs: number; reason?: string; summary: string } };
    async function post(modelId?: string): Promise<Reply> {
      const res = await fetch("/api/llm/" + op, { method: "POST", headers: { "Content-Type": "application/json" },
        redirect: "error", signal, body: JSON.stringify({ ...input, modelId }) });
      const result = await res.json() as Reply;
      signal.throwIfAborted();
      if (!res.ok) {
        const message = result.error || "请求失败，请稍后重试。";
        if (res.status === 409) onConflict(message);
        throw new Error(message);
      }
      return result;
    }
    try {
      if (op === "discover") {
        const { models: items } = await post();
        if (!items) throw new Error("服务商没有返回可用列表。");
        if (items.length) setDiscovered(existing => [...new Set([...existing, ...items.map(item => item.id)])]);
        setFilter("");
        setNotice(items.length ? `已获取 ${items.length} 个候选，请测试勾选的模型。` : "服务商未返回模型，原有项目已保留。");
        return;
      }
      const needingProof = untested.filter(m =>
        changedBinding || !saved?.models.some(old => old.enabled && old.modelId === m.modelId));
      const targets = needingProof.length ? needingProof : untested.length ? untested : active;
      for (const [i, row] of targets.entries()) {
        signal.throwIfAborted();
        if (targets.length > 1) setNotice(`正在测试 ${i + 1} / ${targets.length} · ${row.modelId}`);
        const { probe, proof } = await post(row.modelId);
        if (!probe || !proof) throw new Error("未收到完整的工具实测结果，请重试。");
        const { ok, latencyMs, reason } = probe;
        setModels(rows => rows.map(m => m.modelId !== row.modelId ? m :
          { ...m, proof, probe: { ok, latencyMs, at: Date.now(), ...(reason ? { error: reason } : {}) } }));
        if (!ok) { setNotice(row.modelId + " · " + probe.summary); return; }
      }
      setNotice(""); setEdited(true);
    } catch (error) {
      if (!signal.aborted) setNotice(error instanceof Error && error.constructor === Error ? error.message : "连接中断，请检查网络后重试。");
    } finally {
      if (request.current === controller) request.current = null;
      if (!signal.aborted) setOperation(null);
    }
  }

  function save() {
    if (!canSave) return;
    const choices = models.map(({ modelId, enabled, source, proof }) => ({
      modelId, enabled, source, ...(enabled && proof ? { proof } : {}),
    }));
    onChange({ ...draft(), op: "save", presetId: preset.id, displayName: name.trim(), shareWithMobile: sharing, models: choices });
  }

  function close() {
    if (busy && !feedback) return;
    if (edited && (dirty || !!manual.trim())) setConfirm("discard");
    else onClose();
  }
  function back() {
    if (!onBack || locked) return;
    // Only public form fields survive navigation. Never carry a key, a
    // sharing grant or a proof to another provider, even on the same host.
    onBack({ name, baseURL, protocol, manual, models: models.map(({ modelId, source, enabled }) => ({ modelId, source, enabled })) });
  }

  return <CompanionDialog className="provider-edit" title={saved?.displayName ?? "添加服务商"}
    onClose={close} restore={restore} back={!saved && onBack && !locked ? back : undefined}
    footer={<>
      {feedback}
      {notice ? <p className="notice warn" role="status">{notice}</p> :
        !feedback && (passed ? <div className="probe-ok" role="status"><span className="state"><i />连接正常</span>
          <span className="state"><i />工具调用通过</span><small>{active.length} 个可用</small></div> :
        <small className="probe-note">{needsChoice ? "地址或协议已变，请重新填入或清除密钥。" : manual.trim() ? "点击加号将模型 ID 加入测试。" :
          !active.length ? "请勾选需要启用的模型。" : "仅测试勾选的模型，可能消耗服务商额度。"}</small>)}
      <div className="actions">
        {saved && <button type="button" className="icon remove-provider" aria-label="移除服务商"
          disabled={locked || used} title={used ? "使用中，请先切换相关用途" : "移除服务商"} onClick={() => setConfirm("delete")}><Trash2 size={16} /></button>}
        <Button variant="secondary" size="sm" className="button" disabled={locked || blocked || !active.length || !!manual.trim()} onClick={() => void test("probe")}>
          {operation === "probe" ? <LoaderCircle size={16} className="motion-safe:animate-spin" /> : <Activity size={16} />}
          {operation === "probe" ? "测试中…" : "测试连接与工具"}
        </Button>
        <Button variant="primary" size="sm" className="button" onClick={save} disabled={!canSave}>保存</Button>
      </div>
    </>}>
    <div className="provider-summary">
      <Logo id={preset.id} size={42} />
      <span><h4>{custom ? "自定义网关" : preset.label}</h4>
        <small>{coding ? "包月 · Anthropic Messages" : custom ? "每个地址有独立凭据" : keyless ? "不需要密钥" :
          protocol === "anthropic" ? "Anthropic Messages" : "OpenAI 兼容"}</small>
      </span>
      {preset.keyUrl && <a className="textbtn" href={preset.keyUrl} target="_blank" rel="noopener noreferrer">获取密钥 <ExternalLink size={13} /></a>}
      {!custom && !rename && <button type="button" className="icon" disabled={locked} aria-label="修改连接名称" onClick={() => setRename(true)}><Pencil size={15} /></button>}
    </div>
    <fieldset disabled={locked} className="provider-fields">
      {rename && <label className="field">连接名称<input aria-label="连接名称" type="text" {...settingsNoAutofill} maxLength={64}
        value={name} onChange={e => { setName(e.target.value); setEdited(true); onClearFeedback?.(); }} /></label>}
      {custom && <div className="field">协议
        <Segments<LlmProtocol> value={protocol} label="请求协议" options={[["openai-compatible", "OpenAI 兼容"], ["anthropic", "Anthropic Messages"]]}
          disabled={locked} onChange={value => changeEndpoint(baseURL, value)} />
      </div>}
      {!keyless && <>
        <label className="field">接入地址
          <input aria-label="LLM Base URL" type="text" inputMode="url" {...settingsNoAutofill} maxLength={2048}
            readOnly={!custom && preset.id !== "ollama"} placeholder="https://gateway.example.com/v1" value={baseURL}
            onChange={e => changeEndpoint(e.target.value, isAnthropicBaseUrl(e.target.value) ? "anthropic" : protocol)} />
        </label>
        <div className="credential"><KeyRound size={17} /><div>
          <b>{credential === "clear" ? "保存后清除密钥" : newKey ? "使用新密钥" : same && saved.hasApiKey ? "••••　••••　已保存" :
            preset.keyOptional || custom ? "可不填密钥" : "尚未设置密钥"}</b>
          <small>{needsChoice ? "地址已变化，原密钥不会带到新地址。" : "仅显示状态，原密钥不会回填。"}</small>
        </div>
          {credential !== "keep" && <Button size="sm" variant="ghost" className="button slim" onClick={() => changeKey("keep")}>撤销</Button>}
          {!newKey && <Button size="sm" variant="secondary" className="button slim" onClick={() => changeKey("replace")}>
            {saved?.hasApiKey ? "替换密钥" : "填写密钥"}
          </Button>}
          {saved?.hasApiKey && credential === "keep" && <button type="button" className="icon" aria-label="清除密钥" title="清除密钥" onClick={() => setConfirm("clear")}>
            <Trash2 size={15} />
          </button>}
        </div>
        {newKey && <div className="model-entry">
          <input ref={key} type="text" aria-label="LLM API Key" {...settingsNoAutofill} maxLength={8192} autoFocus
            placeholder="粘贴新的 API Key" className={reveal ? "" : "m2-secret-masked"}
            onChange={e => {
              const trimmed = e.currentTarget.value.trim();
              resetEvidence();
              setKeyLength(trimmed.length);
              setKeyInvalidForMobile(trimmed.length > 0 && !isMobileLlmCredential(trimmed));
            }} />
          <button className="icon" type="button" aria-label={reveal ? "隐藏 API Key" : "显示 API Key"} onClick={() => setReveal(!reveal)}>
            {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>}
      </>}
      <div className="between enabled-caption"><h4>启用模型</h4>
        {extra && <button type="button" className="textbtn" aria-expanded={showCatalog} onClick={() => {
          setShowCatalog(!showCatalog); setFilter("");
        }}>{showCatalog ? "仅看推荐" : "更多候选"}</button>}
        <button type="button" className="textbtn" disabled={blocked} onClick={() => void test("discover")}>
          <RefreshCw size={14} className={operation === "discover" ? "motion-safe:animate-spin" : ""} />
          {operation === "discover" ? "读取中…" : "拉取模型"}
        </button>
      </div>
      {(showCatalog || candidates.length > 8 || !!filter) && <input type="search" aria-label="筛选候选模型" placeholder="搜索模型 ID" {...settingsNoAutofill}
        value={filter} onChange={e => setFilter(e.target.value)} />}
      <div className="enable-grid">
        {visible.map(row => {
          const modelId = row.modelId;
          const routed = routedModelIds.includes(modelId);
          const meta = catalog.catalog[modelId];
          const proof = models.find(m => m.modelId === modelId)?.probe;
          const details = [meta?.context && (meta.context >= 1_000_000 ? Number((meta.context / 1_000_000).toFixed(1)) + "M" : Math.round(meta.context / 1000) + "K"), meta?.vision && "视觉",
            meta?.cost && "$" + meta.cost.input + "/M", proof?.ok && proof.latencyMs + " ms"].filter(Boolean).join(" · ");
          return <div className="model-choice" key={modelId}>
            <button type="button" className={row.enabled ? "enabled" : ""} aria-pressed={row.enabled} onClick={() => toggle(row)}>
              <span>{row.enabled && <Check size={13} />}</span><b>{modelId}{details && <small>{details}</small>}</b>
              {routed && <small>使用中</small>}
            </button>
            {!row.enabled && !routed && models.some(m => m.modelId === modelId) &&
              <button type="button" aria-label={"移除候选 " + modelId} onClick={() => {
                setModels(items => items.filter(m => m.modelId !== modelId)); setEdited(true); setNotice(""); onClearFeedback?.();
              }}><Trash2 size={14} /></button>}
          </div>;
        })}
        {!visible.length && filter && <p className="empty-state">没有匹配的模型。</p>}
      </div>
      {!keyless && <div className="model-entry">
        <input type="text" {...settingsNoAutofill} aria-label="LLM Model ID" value={manual} maxLength={256} placeholder="或填写模型 ID"
          onChange={e => { setManual(e.target.value); setEdited(true); onClearFeedback?.(); }}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); addModel(); } }} />
        <button type="button" className="icon" aria-label="添加模型 ID" onClick={addModel} disabled={!manual.trim()}><Plus size={18} /></button>
      </div>}
      {limitation || keyless ? <div className="notice"><LockKeyhole size={17} /><span>{keyless ? "内置免费池没有密钥。" : limitation}</span></div> :
        <Row name={<label htmlFor={id + "-share"}>共享给手机 Cue</label>} hint={saved?.mobileReviewRequired ?
          "旧配置不代表已同意。开启后，仅在这条连接用于 Cue 时加密下发当前模型与密钥。" :
          "只在选为影伴时，向影院内手机加密下发当前模型与密钥。"}>
          <Switch id={id + "-share"} disabled={locked} checked={sharing} onCheckedChange={next => { setShared(next); setEdited(true); onClearFeedback?.(); }} />
        </Row>}
      {used && <small>使用中的连接和模型需先切换对应的用途才能移除。</small>}
      {another && <button type="button" className="textbtn another" disabled={dirty} onClick={another}><Plus size={14} />另建同类连接</button>}
    </fieldset>
    {confirm && <Confirm title={confirm === "delete" ? "移除 " + name + "？" : confirm === "clear" ? "清除这条连接的密钥？" : "放弃未保存的更改？"}
      body={confirm === "delete" ? "只移除这一项连接、它的密钥和模型。其他服务商不受影响。" :
        confirm === "clear" ? "保存后生效。仍要启用的模型需要重新测试。" : "关闭后会清除这次输入的内容。"}
      yes={confirm === "delete" ? "移除服务" : confirm === "clear" ? "清除密钥" : "放弃更改"}
      busy={busy && !feedback} onClose={() => { if (!busy || feedback) setConfirm(undefined); }}
      onConfirm={() => {
        if (confirm === "discard") { request.current?.abort(); onClose(); }
        else if (confirm === "clear") { changeKey("clear"); setConfirm(undefined); }
        else if (saved) { setConfirm(undefined); onChange({ op: "delete", expectedRevision: revision, connectionId: saved.connectionId }); }
      }} />}
  </CompanionDialog>;
}
