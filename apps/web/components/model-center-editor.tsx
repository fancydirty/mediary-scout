"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Activity, Check, ChevronDown, ExternalLink, Eye, EyeOff, KeyRound,
  LoaderCircle, LockKeyhole, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2,
} from "lucide-react";
import {
  BUILTIN_FALLBACK_CATALOG, MAX_CUSTOM_HEADERS, MAX_CUSTOM_HEADER_NAME_LENGTH,
  MAX_CUSTOM_HEADER_VALUE_LENGTH, evaluateModelCapability, isForbiddenCustomHeaderName,
  isModelGateBlocked, normalizeCustomHeaders, normalizeKiloModelId, type ModelCatalogItem,
} from "@media-track/workflow/model-gate-shared";
import { settingsNoAutofill } from "../lib/settings-inputs";
import {
  MAX_MODELS, canonicalLlmEndpoint, getKeylessKiloModelError, isMobileLlmCredential,
  mergeModelChoices, sameLlmEndpoint, type CredentialIntent, type CustomHeadersIntent,
  type LlmConnectionDraft, type LlmProviderPreset, type ModelCenterChange, type ModelCenterView,
  type ModelChoice, type ProviderConnection,
} from "../lib/llm-providers";
import { Button } from "./ui/button";
import { CompanionDialog, Confirm } from "./settings/companion-ui";
import { Logo, mobileLimit } from "./model-brand";

type Choice = ModelChoice & { proof?: string };
type HeaderRow = { id: string; name: string; value: string; reveal: boolean };
type Catalog = { catalog: Record<string, ModelCatalogItem>; providerModels: Record<string, ModelCatalogItem[]> };
export type SafeProviderDraft = {
  name: string;
  baseURL: string;
  models: Pick<ModelChoice, "modelId" | "source" | "enabled">[];
  manual: string;
};
type Props = {
  preset: LlmProviderPreset;
  connection?: ProviderConnection | undefined;
  endpointScope?: ModelCenterView["cueEndpointScope"];
  defaultModelId?: string | undefined;
  revision: number;
  routedModelIds: readonly string[];
  busy: boolean;
  feedback: ReactNode;
  onChange: (change: ModelCenterChange) => void;
  onConflict: (message: string) => void;
  onClose: () => void;
  onClearFeedback?: (() => void) | undefined;
  onBack?: (draft: SafeProviderDraft) => void;
  restore?: () => HTMLElement | null;
  names?: string[];
  initialDraft?: SafeProviderDraft | undefined;
};

function resolveHeadersIntent(input: {
  keyless: boolean;
  custom: boolean;
  hasSavedHeaders: boolean;
  sameEndpoint: boolean;
  headersIntent: CustomHeadersIntent;
  validationOk: boolean;
  draftHeaderCount: number;
}): CustomHeadersIntent {
  if (input.keyless) return "clear";
  if (!input.custom) return input.hasSavedHeaders && input.sameEndpoint ? "keep" : "clear";
  if (input.headersIntent === "keep") return "keep";
  if (input.headersIntent === "clear") return "clear";
  if (input.validationOk && input.draftHeaderCount === 0) {
    return input.hasSavedHeaders ? "clear" : "keep";
  }
  return "replace";
}

function connectionName(preset: LlmProviderPreset, used: string[]) {
  const base = preset.id === "custom" ? "自定义网关" : preset.label;
  if (!used.includes(base)) return base;
  let n = 2;
  while (used.includes(base + " " + n)) n++;
  return base + " " + n;
}

function validateHeaderRows(rows: readonly HeaderRow[]):
  | { ok: true; headers: Record<string, string> }
  | { ok: false; error: string } {
  const record: Record<string, string> = {};
  for (const row of rows) {
    const name = row.name.trim();
    const value = row.value.trim();
    if (!name && !value) continue;
    if (!name) return { ok: false, error: "请填写请求头名称。" };
    if (isForbiddenCustomHeaderName(name)) {
      return { ok: false, error: `不允许自定义请求头：${name}` };
    }
    if (!value) return { ok: false, error: `请填写请求头 ${name} 的值。` };
    if (Object.keys(record).some(k => k.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `存在重复的请求头名称：${name}` };
    }
    record[name] = value;
  }
  return normalizeCustomHeaders(record);
}

export function ModelCenterEditor({
  preset, connection: saved, endpointScope, defaultModelId, initialDraft, names = [], revision, routedModelIds,
  busy, feedback, onChange, onConflict, onClearFeedback, onClose, onBack, restore,
}: Props) {
  const nextRowId = useRef(0);
  const custom = preset.id === "custom";
  const keyless = !!preset.noApiKey;
  const showBaseUrl = custom || preset.id === "ollama";
  const defaultName = saved?.displayName ?? connectionName(preset, names);
  const savedHeaderNames = saved?.customHeaderNames ?? [];
  const headerHeadingId = useId();
  const [name, setName] = useState(saved?.displayName ?? initialDraft?.name ?? defaultName);
  const [rename, setRename] = useState(custom || !!initialDraft || defaultName !== preset.label);
  const [baseURL, setBase] = useState(saved?.baseURL ?? initialDraft?.baseURL ?? preset.baseURL);
  const [credential, setCredential] = useState<CredentialIntent>("keep");
  const [headersIntent, setHeadersIntent] = useState<CustomHeadersIntent>(savedHeaderNames.length ? "keep" : "replace");
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [headersOpen, setHeadersOpen] = useState(false);
  const key = useRef<HTMLInputElement>(null);
  const [keyLength, setKeyLength] = useState(0);
  const [keyInvalidForMobile, setKeyInvalidForMobile] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [models, setModels] = useState<Choice[]>(() => saved?.models ?? initialDraft?.models ??
    (preset.defaultModel ? [{ modelId: preset.defaultModel, enabled: true, source: "preset" }] : []));
  const [preferredModelId, setPreferredModelId] = useState<string>(() =>
    defaultModelId ??
    saved?.models.find(m => m.enabled)?.modelId ??
    initialDraft?.models.find(m => m.enabled)?.modelId ??
    preset.defaultModel ??
    "",
  );
  const [manual, setManual] = useState(saved ? "" : initialDraft?.manual ?? "");
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<Catalog>({ catalog: BUILTIN_FALLBACK_CATALOG, providerModels: {} });
  const [operation, setOperation] = useState<"activate" | "save" | "discover" | null>(null);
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

  const same = !!saved && sameLlmEndpoint(baseURL, saved.baseURL);
  const hasSavedHeaders = savedHeaderNames.length > 0;
  const headerValidation = custom && headersIntent === "replace"
    ? validateHeaderRows(headerRows)
    : { ok: true as const, headers: {} as Record<string, string> };
  const draftHeaderCount = headerValidation.ok ? Object.keys(headerValidation.headers).length : headerRows.length;
  const effectiveHeadersIntent = resolveHeadersIntent({
    keyless,
    custom,
    hasSavedHeaders,
    sameEndpoint: same,
    headersIntent,
    validationOk: headerValidation.ok,
    draftHeaderCount,
  });
  const headersChanged = !!saved && (effectiveHeadersIntent === "clear" ? hasSavedHeaders : effectiveHeadersIntent === "replace");
  const changedBinding = !!saved && (!same || credential !== "keep" || headersChanged);
  const needsChoice = !same && (saved?.hasApiKey || hasSavedHeaders) &&
    ((saved?.hasApiKey && credential === "keep") || (hasSavedHeaders && headersIntent === "keep"));
  const newKey = credential === "replace";
  const invalidHeaders = custom && headersIntent === "replace" && !headerValidation.ok;
  const endpoint = canonicalLlmEndpoint(baseURL);
  const blocked = !endpoint || !!needsChoice || (newKey && !keyLength) ||
    (!preset.keyOptional && !custom && !saved && !keyLength) || invalidHeaders;
  const savedKeyIncompatible = same && credential === "keep" && !!saved?.mobileKeyIncompatible;
  const draftScope = same ? endpointScope : undefined;
  const limitation = !keyless && endpoint ? mobileLimit(endpoint, draftScope) : "";
  const keyWarning = !keyless && (newKey ? keyInvalidForMobile : savedKeyIncompatible);
  const locked = busy || !!operation;
  const isSavedEnabled = (m: Choice) =>
    !changedBinding && !!saved?.models.some(old => old.enabled && old.modelId === m.modelId);
  const hasFreshProof = (m: Choice) => Boolean(m.proof && m.probe?.ok);
  const needsProbe = (m: Choice) =>
    m.enabled && !hasFreshProof(m) && (!isSavedEnabled(m) || (!!m.proof && !m.probe?.ok));
  const active = models.filter(m => m.enabled);
  const untested = active.filter(m => !hasFreshProof(m));
  const needsTest = active.some(needsProbe);
  const dirty = !saved || name.trim() !== saved.displayName || changedBinding ||
    models.some(m => m.proof) || models.length !== saved.models.length || models.some(
      m => !saved.models.some(old => old.modelId === m.modelId && old.enabled === m.enabled));
  const catalogIds = preset.catalogProviders.flatMap(p =>
    (catalog.providerModels[p] ?? []).filter(m => m.toolCall && m.status !== "deprecated").map(m => m.id));
  const primaryOptions = [...discovered, ...preset.recommendedModels];
  const extra = catalogIds.some(id => !primaryOptions.includes(id) && !models.some(m => m.modelId === id));
  const candidates = mergeModelChoices(models, showCatalog ? [...primaryOptions, ...catalogIds] : primaryOptions);
  const visible = candidates.filter(m => m.modelId.toLowerCase().includes(filter.trim().toLowerCase()));
  const used = routedModelIds.length > 0;
  const canSave = !locked && !blocked && dirty && !!name.trim() && !needsTest && !manual.trim() &&
    !!models.length && (!!active.length || !!saved && !used);
  const canTestAndSave = !locked && !blocked && !!name.trim() && !manual.trim() && !!active.length;
  const canTestAndUse = !locked && !blocked && !!name.trim() && !manual.trim() && !!active.length;
  const showTestAndSave = needsTest && !!active.length;
  const passed = !!active.length && !untested.length;

  function draft(): LlmConnectionDraft {
    return {
      ...(saved ? { connectionId: saved.connectionId } : {}),
      expectedRevision: revision,
      presetId: preset.id,
      baseURL,
      credential,
      keylessKilo: keyless,
      ...(newKey ? { apiKey: key.current?.value ?? "" } : {}),
      ...(custom || hasSavedHeaders ? { customHeadersIntent: effectiveHeadersIntent } : {}),
      ...(effectiveHeadersIntent === "replace" && headerValidation.ok ? { customHeaders: headerValidation.headers } : {}),
    };
  }

  function resetEvidence() {
    setModels(rows => rows.map(({ modelId, source, enabled }) => ({ modelId, source, enabled })));
    setDiscovered([]);
    setNotice("");
    setEdited(true);
    setFilter("");
    onClearFeedback?.();
  }
  function invalidateHeaderProofs() {
    setModels(rows => rows.map(row => {
      const savedProbe = same ? saved?.models.find(old => old.modelId === row.modelId)?.probe : undefined;
      return {
        modelId: row.modelId,
        source: row.source,
        enabled: row.enabled,
        ...(savedProbe ? { probe: savedProbe } : {}),
      };
    }));
    setNotice("");
    setEdited(true);
    onClearFeedback?.();
  }
  function changeEndpoint(value: string) {
    if (!sameLlmEndpoint(value, baseURL)) {
      setKeyLength(0);
      setKeyInvalidForMobile(false);
      setReveal(false);
      setCredential("keep");
      if (hasSavedHeaders && headersIntent !== "clear") {
        setHeadersIntent("keep");
      }
      setHeaderRows([]);
      resetEvidence();
    }
    setBase(value);
  }
  function changeKey(next: CredentialIntent) {
    resetEvidence();
    setCredential(next);
    setKeyLength(0);
    setKeyInvalidForMobile(false);
    setReveal(false);
    if (next === "keep" && same && saved) setModels(saved.models);
    if (next === "clear" && !used) setModels(rows => rows.map(m => ({ ...m, enabled: false })));
  }

  function addHeaderRow() {
    if (headerRows.length >= MAX_CUSTOM_HEADERS) {
      setNotice(`最多添加 ${MAX_CUSTOM_HEADERS} 项请求头。`);
      return;
    }
    invalidateHeaderProofs();
    setHeadersIntent("replace");
    setHeaderRows(rows => [...rows, { id: "h_" + (++nextRowId.current), name: "", value: "", reveal: false }]);
  }

  function updateHeaderRow(rowId: string, patch: Partial<Pick<HeaderRow, "name" | "value" | "reveal">>) {
    if (patch.name !== undefined || patch.value !== undefined) invalidateHeaderProofs();
    setHeaderRows(rows => rows.map(row => row.id === rowId ? { ...row, ...patch } : row));
  }

  function removeHeaderRow(rowId: string) {
    invalidateHeaderProofs();
    setHeaderRows(rows => rows.filter(row => row.id !== rowId));
  }

  function undoHeaders() {
    invalidateHeaderProofs();
    setHeadersIntent("keep");
    setHeaderRows([]);
  }

  function toggle(row: Choice) {
    if (row.enabled && routedModelIds.includes(row.modelId)) {
      setNotice("模型仍在使用，请先切换当前模型或对应用途。");
      return;
    }
    const current = models.find(m => m.modelId === row.modelId);
    if (!current && models.length >= MAX_MODELS) {
      setNotice(`最多保存 ${MAX_MODELS} 个候选模型。`);
      return;
    }
    if (!row.enabled) {
      const problem = getKeylessKiloModelError(baseURL, row.modelId, same && saved?.hasApiKey && credential === "keep" ? "saved" : key.current?.value ?? "");
      const verdict = evaluateModelCapability({ baseURL, modelId: row.modelId, catalog: catalog.catalog });
      if (problem || isModelGateBlocked(verdict)) {
        setNotice(problem ?? verdict.summary);
        return;
      }
    }
    const { proof: _dropped, ...base } = row;
    const next: Choice = row.enabled ? { ...base, enabled: false } : { ...row, enabled: true };
    if (!row.enabled) setPreferredModelId(row.modelId);
    setModels(rows => current ? rows.map(m => m.modelId === row.modelId ? next : m) : [...rows, next]);
    setNotice("");
    setEdited(true);
    onClearFeedback?.();
  }

  function addModel() {
    const modelId = normalizeKiloModelId(baseURL, manual);
    if (!modelId) {
      setNotice("请填写模型 ID。");
      return;
    }
    const row = models.find(m => m.modelId === modelId);
    if (row?.enabled) {
      setNotice("已在启用列表中。");
      return;
    }
    toggle(row ?? { modelId, source: "manual", enabled: false });
    setFilter("");
    setManual("");
  }

  async function runRequest(op: "activate" | "save" | "discover") {
    if (locked || request.current || blocked) return;
    if (op === "activate" && !canTestAndUse) return;
    if (op === "save" && !canTestAndSave) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    const input = draft();
    onClearFeedback?.();
    setOperation(op);
    setNotice("");
    type Reply = {
      error?: string;
      models?: { id: string }[];
      proof?: string;
      probe?: { ok: boolean; latencyMs: number; reason?: string; summary: string };
    };
    async function post(endpoint: "discover" | "probe", modelId?: string): Promise<Reply> {
      const res = await fetch("/api/llm/" + endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal,
        body: JSON.stringify({ ...input, modelId }),
      });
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
        const { models: items } = await post("discover");
        if (!items) throw new Error("服务商没有返回可用列表。");
        if (items.length) setDiscovered(existing => [...new Set([...existing, ...items.map(item => item.id)])]);
        setFilter("");
        setNotice(items.length ? `已获取 ${items.length} 个模型，勾选后点「测试并使用」。` : "未返回模型列表，原有项目已保留。");
        return;
      }
      const nextModels: Choice[] = models.map(m => ({ ...m }));
      const needingProof = nextModels.filter(needsProbe);
      const targets = op === "save"
        ? needingProof
        : (needingProof.length ? needingProof : nextModels.filter(m => m.enabled));
      for (const [i, row] of targets.entries()) {
        signal.throwIfAborted();
        if (targets.length > 1) setNotice(`正在测试 ${i + 1} / ${targets.length} · ${row.modelId}`);
        const { probe, proof } = await post("probe", row.modelId);
        if (!probe || !proof) throw new Error("未收到完整的测试结果，请重试。");
        const { ok, latencyMs, reason } = probe;
        const idx = nextModels.findIndex(m => m.modelId === row.modelId);
        if (idx >= 0) {
          nextModels[idx] = {
            ...nextModels[idx]!,
            proof,
            probe: { ok, latencyMs, at: Date.now(), ...(reason ? { error: reason } : {}) },
          };
          setModels([...nextModels]);
        }
        if (!ok) {
          setNotice(row.modelId + " · " + probe.summary);
          return;
        }
      }
      setNotice("");
      const choices = nextModels.map(({ modelId, enabled, source, proof }) => ({
        modelId, enabled, source, ...(enabled && proof ? { proof } : {}),
      }));
      if (op === "save") {
        onChange({
          ...input,
          op: "save",
          presetId: preset.id,
          displayName: name.trim(),
          models: choices,
          activate: false,
        });
        return;
      }
      const activateModelId = nextModels.some(m => m.enabled && m.modelId === preferredModelId)
        ? preferredModelId
        : targets[0]?.modelId ?? nextModels.find(m => m.enabled)?.modelId;
      onChange({
        ...input,
        op: "save",
        presetId: preset.id,
        displayName: name.trim(),
        models: choices,
        activate: true,
        ...(activateModelId ? { activateModelId } : {}),
      });
    } catch (error) {
      if (!signal.aborted) {
        setNotice(error instanceof Error && error.constructor === Error ? error.message : "连接中断，请检查网络后重试。");
      }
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
    onChange({ ...draft(), op: "save", presetId: preset.id, displayName: name.trim(), models: choices, activate: false });
  }

  function close() {
    if (busy && !feedback) return;
    if (edited && (dirty || !!manual.trim())) setConfirm("discard");
    else onClose();
  }
  function back() {
    if (!onBack || locked) return;
    // Only public form fields survive navigation. Never carry a key, custom header value, or proof.
    onBack({
      name,
      baseURL,
      manual,
      models: models.map(({ modelId, source, enabled }) => ({ modelId, source, enabled })),
    });
  }

  const hintText = needsChoice
    ? "服务地址已变更，请重新填写或清除密钥与请求头。"
    : invalidHeaders && !headerValidation.ok
      ? headerValidation.error
      : manual.trim()
        ? "请按回车将刚填写的模型加入上方列表。"
        : !active.length
          ? "请勾选至少一个模型。"
          : "";

  return <CompanionDialog
    className="provider-edit"
    title={saved?.displayName ?? (custom ? "自定义网关" : "添加服务商")}
    onClose={close}
    restore={restore}
    back={!saved && onBack && !locked ? back : undefined}
    footer={<>
      {feedback}
      {notice ? <p className="notice warn" role="status">{notice}</p> :
        !feedback && (passed && saved && !dirty ? <div className="probe-ok" role="status"><span className="state"><i />连接正常</span>
          <small>{active.length} 个可用</small></div> :
        hintText ? <small className="probe-note">{hintText}</small> : null)}
      <div className="actions">
        {saved && <button type="button" className="icon remove-provider" aria-label="移除服务商"
          disabled={locked || used} title={used ? "使用中，请先切换当前模型或对应用途" : "移除服务商"}
          onClick={() => setConfirm("delete")}><Trash2 size={16} /></button>}
        {showTestAndSave ? (
          <Button variant="secondary" size="sm" className="button" disabled={!canTestAndSave}
            onClick={() => void runRequest("save")}>
            {operation === "save" ? <LoaderCircle size={16} className="motion-safe:animate-spin" /> : null}
            {operation === "save" ? "测试中…" : "测试并保存"}
          </Button>
        ) : saved ? (
          <Button variant="secondary" size="sm" className="button" onClick={save} disabled={!canSave}>保存</Button>
        ) : null}
        <Button variant="primary" size="sm" className="button" disabled={!canTestAndUse}
          onClick={() => void runRequest("activate")}>
          {operation === "activate" ? <LoaderCircle size={16} className="motion-safe:animate-spin" /> : <Activity size={16} />}
          {operation === "activate" ? "测试中…" : "测试并使用"}
        </Button>
      </div>
    </>}
  >
    <div className="provider-summary">
      <Logo id={preset.id} size={42} />
      <span><h4>{custom ? "自定义网关" : preset.label}</h4>
        {keyless ? <small>免密钥</small> : custom ? <small>支持自定义请求头</small> : null}
      </span>
      {preset.keyUrl && <a className="textbtn" href={preset.keyUrl} target="_blank" rel="noopener noreferrer">获取密钥 <ExternalLink size={13} /></a>}
      {!custom && !rename && <button type="button" className="icon" disabled={locked} aria-label="修改连接名称" onClick={() => setRename(true)}><Pencil size={15} /></button>}
    </div>
    <fieldset disabled={locked} className="provider-fields">
      {rename && <label className="field">连接名称<input aria-label="连接名称" type="text" {...settingsNoAutofill} maxLength={64}
        value={name} onChange={e => { setName(e.target.value); setEdited(true); onClearFeedback?.(); }} /></label>}
      {!keyless && <>
        {showBaseUrl && <label className="field">服务地址
          <input aria-label="LLM Base URL" type="text" inputMode="url" {...settingsNoAutofill} maxLength={2048}
            placeholder={custom ? "https://gateway.example.com/v1" : "http://127.0.0.1:11434/v1"}
            value={baseURL}
            onChange={e => changeEndpoint(e.target.value)} />
        </label>}
        {(limitation || keyWarning) && <div className="notice"><LockKeyhole size={17} /><span>
          {limitation}{keyWarning && "密钥超过多端同步支持的长度或包含不兼容字符，仅在这台主机上使用。"}
        </span></div>}
        <div className="credential"><KeyRound size={17} /><div>
          <b>{credential === "clear" ? "保存后清除密钥" : newKey ? "使用新密钥" : same && saved?.hasApiKey ? "••••　••••　已保存" :
            preset.keyOptional || custom ? "可不填密钥" : "尚未设置密钥"}</b>
          {needsChoice ? <small>服务地址已变更，原密钥不会带到新地址。</small> : null}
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
      <div className="between enabled-caption"><h4>模型</h4>
        {extra && <button type="button" className="textbtn" aria-expanded={showCatalog} onClick={() => {
          setShowCatalog(!showCatalog);
          setFilter("");
        }}>{showCatalog ? "仅看推荐" : "更多候选"}</button>}
        <button type="button" className="textbtn" disabled={blocked} onClick={() => void runRequest("discover")}>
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
          const details = [meta?.context && (meta.context >= 1_000_000 ? Number((meta.context / 1_000_000).toFixed(1)) + "M" : Math.round(meta.context / 1000) + "K"),
            meta?.vision && "视觉", proof?.ok && proof.latencyMs + " ms"].filter(Boolean).join(" · ");
          return <div className="model-choice" key={modelId}>
            <button type="button" className={row.enabled ? "enabled" : ""} aria-pressed={row.enabled} onClick={() => toggle(row)}>
              <span>{row.enabled && <Check size={13} />}</span><b>{modelId}{details && <small>{details}</small>}</b>
              {routed && <small>使用中</small>}
            </button>
            {!row.enabled && !routed && models.some(m => m.modelId === modelId) &&
              <button type="button" aria-label={"移除候选 " + modelId} onClick={() => {
                setModels(items => items.filter(m => m.modelId !== modelId));
                setEdited(true);
                setNotice("");
                onClearFeedback?.();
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
      {custom && <section className="advanced-headers" aria-labelledby={headerHeadingId}>
        <button type="button" className="headers-toggle" id={headerHeadingId}
          aria-expanded={headersOpen} onClick={() => setHeadersOpen(open => !open)}>
          <SlidersHorizontal size={15} aria-hidden />
          <span>高级设置：自定义请求头</span>
          {effectiveHeadersIntent === "keep" && hasSavedHeaders && <small>{same ? `已保存 ${savedHeaderNames.length} 项` : "需重新确认"}</small>}
          {effectiveHeadersIntent === "replace" && draftHeaderCount > 0 && <small>{draftHeaderCount} 项</small>}
          {effectiveHeadersIntent === "clear" && hasSavedHeaders && <small>待清空</small>}
          <ChevronDown size={15} className={headersOpen ? "rotated" : ""} aria-hidden />
        </button>
        {headersOpen && <div className="headers-body">
          {headersIntent === "keep" && hasSavedHeaders ? <>
            {!same && <small>地址已变化，原请求头不会带到新地址。</small>}
            <div className="saved-headers">
              {savedHeaderNames.map(hName => <div className="saved-header-row" key={hName}>
                <b>{hName}</b><small>•••• 已保存</small>
              </div>)}
            </div>
            <div className="header-actions">
              <Button size="sm" variant="secondary" className="button slim" onClick={() => {
                invalidateHeaderProofs();
                setHeadersIntent("replace");
                setHeaderRows(savedHeaderNames.map(hName => ({
                  id: "h_" + (++nextRowId.current), name: hName, value: "", reveal: false,
                })));
              }}>修改请求头</Button>
              <Button size="sm" variant="ghost" className="button slim" onClick={() => {
                invalidateHeaderProofs();
                setHeadersIntent("clear");
                setHeaderRows([]);
              }}>清空请求头</Button>
            </div>
          </> : headersIntent === "clear" && hasSavedHeaders ? <div className="between">
            <small>保存后将清空已保存的自定义请求头。</small>
            <Button size="sm" variant="ghost" className="button slim" onClick={undoHeaders}>撤销</Button>
          </div> : <>
            <small>可按需填写 User-Agent、x-* 等请求头（加密保存，不回显旧值）。Host、Authorization 等路由头会被拦截。</small>
            {headerRows.map(row => <div className="header-edit-row" key={row.id}>
              <input type="text" {...settingsNoAutofill} aria-label="请求头名称" placeholder="请求头名称，如 User-Agent"
                maxLength={MAX_CUSTOM_HEADER_NAME_LENGTH} value={row.name}
                onChange={e => updateHeaderRow(row.id, { name: e.target.value })} />
              <input type="text" {...settingsNoAutofill} aria-label="请求头值" placeholder="请求头值"
                maxLength={MAX_CUSTOM_HEADER_VALUE_LENGTH} value={row.value}
                className={row.reveal ? "" : "m2-secret-masked"}
                onChange={e => updateHeaderRow(row.id, { value: e.target.value })} />
              <button type="button" className="icon" aria-label={row.reveal ? "隐藏请求头值" : "显示请求头值"}
                onClick={() => updateHeaderRow(row.id, { reveal: !row.reveal })}>
                {row.reveal ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <button type="button" className="icon" aria-label="删除请求头" onClick={() => removeHeaderRow(row.id)}>
                <Trash2 size={15} />
              </button>
            </div>)}
            <div className="header-actions">
              <Button size="sm" variant="secondary" className="button slim" onClick={addHeaderRow}
                disabled={headerRows.length >= MAX_CUSTOM_HEADERS}>
                <Plus size={14} />添加请求头
              </Button>
              {hasSavedHeaders && same && <Button size="sm" variant="ghost" className="button slim" onClick={undoHeaders}>撤销</Button>}
            </div>
            {!headerValidation.ok && <p className="warn" role="alert">{headerValidation.error}</p>}
          </>}
        </div>}
      </section>}
      {used && <small>使用中的连接和模型需先切换当前模型或对应用途才能移除。</small>}
    </fieldset>
    {confirm && <Confirm
      title={confirm === "delete" ? "移除 " + name + "？" : confirm === "clear" ? "清除这条连接的密钥？" : "放弃未保存的更改？"}
      body={confirm === "delete" ? "只移除这一项连接、它的密钥和模型。其他服务商不受影响。" :
        confirm === "clear" ? "保存后生效。仍要启用的模型需要重新测试。" : "关闭后会清除这次输入的内容。"}
      yes={confirm === "delete" ? "移除服务" : confirm === "clear" ? "清除密钥" : "放弃更改"}
      busy={busy && !feedback}
      onClose={() => { if (!busy || feedback) setConfirm(undefined); }}
      onConfirm={() => {
        if (confirm === "discard") { request.current?.abort(); onClose(); }
        else if (confirm === "clear") { changeKey("clear"); setConfirm(undefined); }
        else if (saved) { setConfirm(undefined); onChange({ op: "delete", expectedRevision: revision, connectionId: saved.connectionId }); }
      }}
    />}
  </CompanionDialog>;
}
