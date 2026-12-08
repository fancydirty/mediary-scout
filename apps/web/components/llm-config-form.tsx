"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import {
  BUILTIN_FALLBACK_CATALOG,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isKiloFreeModelId,
  isKiloPresetGateway,
  isLegacyKiloFreeModelId,
  lookupModelInCatalog,
  normalizeKiloModelId,
  type ModelCatalogItem,
} from "@media-track/workflow/model-gate-shared";
import { saveLlmConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import {
  LLM_PROVIDER_PRESETS,
  detectLlmProviderPreset,
  type LlmProviderPreset,
} from "../lib/llm-providers";
import { Button } from "./ui/button";

interface ProbeResponse {
  verdict?: { status: string; summary: string };
  probe?: { ok: boolean; latencyMs: number; summary: string; reason?: string };
  error?: string;
}

interface DiscoveredModel {
  id: string;
  name: string;
  catalogMeta?: ModelCatalogItem | null;
}

interface ModelOptionRow {
  id: string;
  name: string;
  meta: ModelCatalogItem | null;
  source: "curated" | "catalog" | "discovered";
}

function formatContextCompact(ctx: number): string | null {
  if (!ctx || ctx <= 0) return null;
  if (ctx >= 1_000_000) {
    const m = ctx / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(ctx / 1000)}K`;
}

function formatCostCompact(cost?: { input: number; output: number } | null): string | null {
  if (!cost || typeof cost.input !== "number") return null;
  if (cost.input === 0 && cost.output === 0) return "免费";
  const val = cost.input < 1 ? cost.input.toFixed(2) : cost.input.toFixed(1);
  return `$${val}/M`;
}

function extractOriginKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function resolveVerdictTone(status: string | undefined): "ok" | "warn" | "muted" {
  if (status === "pass") return "ok";
  if (
    status === "warn_no_tools" ||
    status === "warn_small_context" ||
    status === "warn_outdated" ||
    status === "warn_deprecated"
  ) {
    return "warn";
  }
  return "muted";
}

function resolveVerdictBannerClass(tone: "ok" | "warn" | "muted"): string {
  if (tone === "ok") {
    return "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]";
  }
  if (tone === "warn") {
    return "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]";
  }
  return "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]";
}

const customPreset = detectLlmProviderPreset("");

function resolveApiKeyPlaceholder(
  preset: LlmProviderPreset,
  savedKeyReusable: boolean,
): string {
  if (preset.keyOptional) return "本地模型可留空";
  if (savedKeyReusable) return "已保存（留空沿用当前 Key，输入即替换）";
  return `粘贴 ${preset.label} API Key（sk-…）`;
}

export function LlmConfigForm({
  baseURL: initialBaseURL,
  modelId: initialModelId,
  apiKeySet,
  apiKeyMask,
  hasEffectiveConfig = false,
}: {
  baseURL: string;
  modelId: string;
  apiKeySet: boolean;
  apiKeyMask?: string | null;
  hasEffectiveConfig?: boolean;
}) {
  const router = useRouter();
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const comboboxWrapRef = useRef<HTMLDivElement | null>(null);
  const discoverGenRef = useRef(0);
  const probeGenRef = useRef(0);
  const [isPending, startTransition] = useTransition();

  const [baseURL, setBaseURL] = useState(initialBaseURL);
  const [modelId, setModelId] = useState(initialModelId);
  const [modelFilter, setModelFilter] = useState("");
  // API key is NEVER echoed in plaintext from server; blank submit keeps stored key unless `clearApiKey` is set.
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);

  const initialPreset = useMemo(() => {
    const preset = detectLlmProviderPreset(initialBaseURL);
    // The endpoint alone is not a keyless selection: Custom can use a Kilo key
    // or inherit a model that isn't present in the saved fields.
    return preset.noApiKey && (apiKeySet || !isKiloFreeModelId(initialModelId)) ? customPreset : preset;
  }, [apiKeySet, initialBaseURL, initialModelId]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(initialPreset.id);
  const [showBaseUrlInput, setShowBaseUrlInput] = useState<boolean>(
    () =>
      !initialPreset.noApiKey &&
      (initialPreset.id === "custom" ||
        initialPreset.id === "ollama" ||
        (Boolean(initialBaseURL.trim()) &&
          initialBaseURL.trim().replace(/\/+$/, "") !== initialPreset.baseURL.replace(/\/+$/, ""))),
  );

  const [catalog, setCatalog] = useState<Record<string, ModelCatalogItem>>(
    () => ({ ...BUILTIN_FALLBACK_CATALOG }),
  );
  const [providerModels, setProviderModels] = useState<Record<string, ModelCatalogItem[]>>({});
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const [comboOpen, setComboOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);

  const [probing, setProbing] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetch("/api/llm/models", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          json: {
            catalog?: Record<string, ModelCatalogItem>;
            providerModels?: Record<string, ModelCatalogItem[]>;
          } | null,
        ) => {
          if (!alive || !json) return;
          if (json.catalog) setCatalog(json.catalog);
          if (json.providerModels) setProviderModels(json.providerModels);
        },
      )
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // Close searchable model combobox on outside pointer down (works reliably on both desktop & touch)
  useEffect(() => {
    if (!comboOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (comboboxWrapRef.current && !comboboxWrapRef.current.contains(e.target as Node)) {
        setComboOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [comboOpen]);

  const activePreset = useMemo(
    () => LLM_PROVIDER_PRESETS.find((p) => p.id === selectedProviderId) ?? LLM_PROVIDER_PRESETS[0]!,
    [selectedProviderId],
  );

  const keylessKilo = activePreset.noApiKey === true;
  const requestBaseURL = keylessKilo ? activePreset.baseURL : baseURL;
  const requestApiKey = keylessKilo ? "" : apiKey;
  const requestConfig = { baseURL: requestBaseURL, apiKey: requestApiKey, clearApiKey, keylessKilo };

  const isDirty =
    selectedProviderId !== initialPreset.id ||
    baseURL.trim() !== initialBaseURL.trim() ||
    modelId.trim() !== initialModelId.trim() ||
    apiKey.trim().length > 0 ||
    clearApiKey;

  // Build deduplicated, sorted option list for the searchable Combobox
  const allModelOptions = useMemo<ModelOptionRow[]>(() => {
    const map = new Map<string, ModelOptionRow>();

    // 1. Live discovered models from `/api/llm/discover` (highest priority for Ollama / custom relays)
    for (const item of discoveredModels) {
      if (isKiloPresetGateway(requestBaseURL, { allowModelsPath: true }) && isLegacyKiloFreeModelId(item.id)) continue;
      map.set(item.id, {
        id: item.id,
        name: item.name,
        meta: item.catalogMeta ?? lookupModelInCatalog(item.id, catalog),
        source: "discovered",
      });
    }

    // 2. Curated recommended models for selected provider
    for (const id of activePreset.recommendedModels) {
      if (!map.has(id)) {
        const meta = lookupModelInCatalog(id, catalog);
        map.set(id, {
          id,
          name: meta?.name ?? id,
          meta,
          source: "curated",
        });
      }
    }

    // 3. Per-provider indexed models from distilled `models.dev` v2 catalog (`providerModels`)
    for (const pKey of activePreset.catalogProviders) {
      const entries = providerModels[pKey] ?? [];
      for (const entry of entries) {
        if (!entry.toolCall || entry.status === "deprecated") continue;
        if (entry.releaseDate && entry.releaseDate < MODEL_GATE_MIN_RELEASE_DATE) continue;
        if (!map.has(entry.id)) {
          map.set(entry.id, {
            id: entry.id,
            name: entry.name,
            meta: entry,
            source: "catalog",
          });
        }
      }
    }

    return [...map.values()];
  }, [activePreset, catalog, discoveredModels, providerModels, requestBaseURL]);

  const filteredOptions = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) {
      return allModelOptions.slice(0, 40);
    }
    return allModelOptions
      .filter(
        (o) =>
          o.id.toLowerCase().includes(q) ||
          o.name.toLowerCase().includes(q) ||
          (o.meta?.provider.toLowerCase().includes(q) ?? false),
      )
      .slice(0, 40);
  }, [allModelOptions, modelFilter]);

  // Shared canonical capability verdict from `@media-track/workflow/model-gate-shared` (includes FREE_LLM_PRESET!)
  const gateVerdict = useMemo(() => {
    if (!modelId.trim()) return null;
    return evaluateModelCapability({ baseURL: requestBaseURL, modelId: normalizeKiloModelId(requestBaseURL, modelId), catalog });
  }, [requestBaseURL, catalog, modelId]);

  const invalidateInFlightRequests = () => {
    discoverGenRef.current += 1;
    probeGenRef.current += 1;
    setDiscovering(false);
    setProbing(false);
  };

  const selectProvider = (preset: LlmProviderPreset) => {
    const nextUrl = preset.baseURL || "";
    const originMoved = extractOriginKey(nextUrl) !== extractOriginKey(baseURL);
    invalidateInFlightRequests();
    setSelectedProviderId(preset.id);
    setProbeFeedback(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setModelFilter("");
    setComboOpen(false);
    setHighlightIdx(0);
    if (originMoved || preset.noApiKey) {
      // Never carry a draft API key across origins or into the keyless preset.
      setApiKey("");
    }
    if (preset.noApiKey) {
      setClearApiKey(false);
      setShowApiKey(false);
    }
    if (preset.baseURL) {
      setBaseURL(preset.baseURL);
    }
    if (preset.defaultModel) {
      setModelId(preset.defaultModel);
    }
    setShowBaseUrlInput(!preset.noApiKey && (preset.id === "custom" || preset.id === "ollama"));
    if (!preset.keyOptional && !preset.noApiKey) {
      apiKeyInputRef.current?.focus();
    }
  };

  const currentOrigin = extractOriginKey(requestBaseURL);
  const canReuseSavedKey = !keylessKilo && Boolean(currentOrigin && currentOrigin === extractOriginKey(initialBaseURL));
  const savedKeyReusable = apiKeySet && canReuseSavedKey && !clearApiKey;

  const handleDiscoverModels = async () => {
    if (discovering || !requestBaseURL.trim()) return;
    const gen = ++discoverGenRef.current;
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await fetch("/api/llm/discover", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestConfig),
      });
      if (discoverGenRef.current !== gen) return;
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        models?: DiscoveredModel[];
        error?: string;
      };
      if (discoverGenRef.current !== gen) return;
      if (!res.ok || !Array.isArray(json.models)) {
        setDiscoverError(json.error ?? "拉取模型列表失败");
        return;
      }
      setDiscoveredModels(json.models);
      // Reset filter so all discovered models from custom relays are immediately visible
      setModelFilter("");
      setComboOpen(true);
      setHighlightIdx(0);
      if (json.models.length === 0) {
        setDiscoverError(activePreset.noApiKey
          ? "未拉取到可免 Key 使用的模型，请选择推荐模型。"
          : "服务商返回了空的模型列表，请直接输入 Model ID。");
      }
    } catch {
      if (discoverGenRef.current !== gen) return;
      setDiscoverError("无法连接服务端拉取模型列表");
    } finally {
      if (discoverGenRef.current === gen) {
        setDiscovering(false);
      }
    }
  };

  const handleProbe = async () => {
    if (probing) return;
    if (activePreset.noApiKey && !isKiloFreeModelId(modelId)) {
      setProbeFeedback({ ok: false, text: "Kilo 免费池免 Key 仅支持免费模型，请选择推荐模型或改用自定义填入 Kilo API Key。" });
      return;
    }
    const gen = ++probeGenRef.current;
    setProbing(true);
    setProbeFeedback(null);
    try {
      const res = await fetch("/api/llm/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(keylessKilo || isDirty || !hasEffectiveConfig ? { ...requestConfig, modelId } : {}),
      });
      if (probeGenRef.current !== gen) return;
      const json = (await res.json().catch(() => ({}))) as ProbeResponse;
      if (probeGenRef.current !== gen) return;
      if (!res.ok) {
        setProbeFeedback({ ok: false, text: json.error ?? "能力实测请求失败" });
        return;
      }
      if (json.probe) {
        setProbeFeedback({
          ok: json.probe.ok,
          text: json.probe.summary,
        });
      }
    } catch {
      if (probeGenRef.current !== gen) return;
      setProbeFeedback({ ok: false, text: "无法连接服务端执行能力实测" });
    } finally {
      if (probeGenRef.current === gen) {
        setProbing(false);
      }
    }
  };

  const handleSave = () => {
    // Displayed defaults are inherited until the user actually changes something.
    if (!isDirty) return;
    startTransition(async () => {
      const r = await runAction(
        () => saveLlmConfigAction({ ...requestConfig, modelId }),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 4000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(
        res.success
          ? res.message
            ? `⚠️ ${res.message}`
            : "✅ 保存成功"
          : `❌ ${res.message ?? "保存失败"}`,
      );
      if (res.success) {
        setApiKey("");
        setClearApiKey(false);
        router.refresh();
      }
      setTimeout(() => setResult(null), 4000);
    });
  };

  const verdictTone = resolveVerdictTone(gateVerdict?.status);
  const verdictBannerClass = resolveVerdictBannerClass(verdictTone);
  const apiKeyPlaceholder = resolveApiKeyPlaceholder(activePreset, savedKeyReusable);
  const canProbe = Boolean((requestBaseURL.trim() && modelId.trim()) || (!isDirty && hasEffectiveConfig));
  const listboxVisible = comboOpen && filteredOptions.length > 0;
  const activeOptionId =
    listboxVisible && filteredOptions[highlightIdx] ? `llm-model-opt-${highlightIdx}` : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Provider presets */}
      <div className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--m2-ink-2)]">
            选择模型厂商（自动匹配协议、接口地址与新一代推荐模型）
          </span>
          {activePreset.keyUrl ? (
            <a
              href={activePreset.keyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-[var(--m2-accent-text)] hover:underline"
            >
              获取 {activePreset.label} API Key
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          ) : null}
        </div>
        <div
          className="flex min-w-0 max-w-full flex-wrap gap-1.5"
          role="group"
          aria-label="模型厂商预设"
        >
          {LLM_PROVIDER_PRESETS.map((preset) => {
            const active = preset.id === selectedProviderId;
            return (
              <button
                key={preset.id}
                id={`llm-provider-pill-${preset.id}`}
                type="button"
                aria-pressed={active}
                onClick={() => selectProvider(preset)}
                className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition ${
                  active
                    ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:border-[var(--m2-rule)] hover:text-[var(--m2-ink)]"
                }`}
              >
                <span>{preset.label}</span>
                {preset.badge ? (
                  <span className="rounded-full bg-[var(--m2-accent)] px-1.5 py-[1px] text-[10px] font-semibold text-[var(--m2-accent-ink)]">
                    {preset.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-xs text-[var(--m2-ink-3)]">{activePreset.note}</p>
      </div>

      {/* API Key Field with Visibility Toggle, Masked Fingerprint & Clear Action */}
      {!activePreset.noApiKey && <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="m2-field-label !mb-0">API Key</label>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {savedKeyReusable ? (
              <>
                <span className="m2-tabular text-[var(--m2-ink-3)]">
                  已保存 {apiKeyMask ?? "••••"}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setClearApiKey(true);
                    setApiKey("");
                    setProbeFeedback(null);
                  }}
                  className="inline-flex cursor-pointer items-center gap-0.5 text-[var(--m2-ink-3)] hover:text-[var(--m2-danger)]"
                >
                  <Trash2 size={11} aria-hidden="true" />
                  清除已存 Key
                </button>
              </>
            ) : apiKeySet && !canReuseSavedKey ? (
              <span className="text-[var(--m2-warn)]">
                不会沿用旧 Key（如需认证，请填写新 Key）
              </span>
            ) : clearApiKey ? (
              <button
                type="button"
                onClick={() => setClearApiKey(false)}
                className="cursor-pointer text-[var(--m2-warn)] hover:underline"
              >
                保存时将清除旧 Key（点此撤销）
              </button>
            ) : null}
          </div>
        </div>
        <div className="relative flex w-full items-center">
          <input
            ref={apiKeyInputRef}
            type="text"
            className={`m2-input pr-10${showApiKey ? "" : " m2-secret-masked"}`}
            value={apiKey}
            onChange={(event) => {
              probeGenRef.current += 1;
              setApiKey(event.target.value);
              if (event.target.value.trim()) setClearApiKey(false);
              setProbeFeedback(null);
            }}
            placeholder={apiKeyPlaceholder}
            aria-label="LLM API Key"
            {...settingsNoAutofill}
          />
          <button
            type="button"
            aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
            onClick={() => setShowApiKey((v) => !v)}
            className="absolute right-3 flex h-6 w-6 cursor-pointer items-center justify-center rounded text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
          >
            {showApiKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>}

      {/* Searchable Model Combobox + Live `/models` Discovery Button */}
      <div className="flex min-w-0 flex-col gap-1.5" ref={comboboxWrapRef}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="m2-field-label !mb-0">模型名称（Model ID）</label>
          <button
            type="button"
            disabled={discovering || !requestBaseURL.trim()}
            onClick={() => void handleDiscoverModels()}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-2.5 py-0.5 text-[11px] text-[var(--m2-ink-2)] transition hover:border-[var(--m2-rule)] hover:text-[var(--m2-ink)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {discovering ? (
              <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={11} aria-hidden="true" />
            )}
            拉取服务商模型列表
          </button>
        </div>

        <div className="relative w-full">
          <input
            type="text"
            role="combobox"
            aria-expanded={comboOpen}
            aria-controls="llm-model-combobox-list"
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label="LLM Model ID"
            {...settingsNoAutofill}
            className="m2-input pr-10"
            value={modelId}
            onFocus={() => {
              setModelFilter("");
              setComboOpen(true);
            }}
            onChange={(event) => {
              probeGenRef.current += 1;
              setModelId(event.target.value);
              setModelFilter(event.target.value);
              setComboOpen(true);
              setHighlightIdx(0);
              setProbeFeedback(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && comboOpen) {
                e.preventDefault();
                setComboOpen(false);
                return;
              }
              if (!comboOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                setModelFilter("");
                setComboOpen(true);
                return;
              }
              if (!comboOpen || filteredOptions.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setHighlightIdx((i) => (i + 1) % filteredOptions.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setHighlightIdx((i) => (i - 1 + filteredOptions.length) % filteredOptions.length);
              } else if (e.key === "Enter" && filteredOptions[highlightIdx]) {
                e.preventDefault();
                probeGenRef.current += 1;
                setModelId(filteredOptions[highlightIdx]!.id);
                setModelFilter("");
                setComboOpen(false);
                setProbeFeedback(null);
              }
            }}
            placeholder={activePreset.defaultModel || "输入或搜索模型 ID（例如 deepseek-flash）"}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label="展开模型候选列表"
            onClick={() => {
              setModelFilter("");
              setComboOpen((v) => !v);
            }}
            className="absolute top-1/2 right-3 flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>

          {comboOpen ? (
            <ul
              id="llm-model-combobox-list"
              role="listbox"
              aria-label="推荐与在线模型列表"
              className="absolute right-0 left-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
            >
              {filteredOptions.length === 0 ? (
                <li
                  role="option"
                  aria-disabled="true"
                  aria-selected={false}
                  className="flex flex-col gap-2 px-3 py-2.5 text-xs leading-relaxed text-[var(--m2-ink-3)]"
                >
                  <span>
                    {allModelOptions.length === 0
                      ? "当前厂商暂无本地预设列表。填好下方接口地址后点击「拉取服务商模型列表」，或直接手动输入 Model ID。"
                      : "没有找到匹配的预设模型，可修改关键词，或直接使用当前输入的自定义 Model ID。"}
                  </span>
                  {allModelOptions.length === 0 && baseURL.trim() ? (
                    <div>
                      <button
                        type="button"
                        disabled={discovering}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          void handleDiscoverModels();
                        }}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--m2-accent-text)] transition hover:border-[var(--m2-accent)] disabled:opacity-50"
                      >
                        {discovering ? (
                          <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw size={11} aria-hidden="true" />
                        )}
                        立即拉取该服务商模型列表
                      </button>
                    </div>
                  ) : null}
                </li>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const ctxBadge = opt.meta ? formatContextCompact(opt.meta.context) : null;
                  const costBadge = opt.meta ? formatCostCompact(opt.meta.cost) : null;
                  const selected = modelId.trim() === opt.id;
                  const highlighted = idx === highlightIdx;
                  return (
                    <li
                      key={opt.id}
                      id={`llm-model-opt-${idx}`}
                      role="option"
                      aria-selected={selected}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        probeGenRef.current += 1;
                        setModelId(opt.id);
                        setModelFilter("");
                        setComboOpen(false);
                        setProbeFeedback(null);
                      }}
                      className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs transition ${
                        highlighted
                          ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                          : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-[var(--m2-ink)]">{opt.id}</span>
                          {opt.source === "discovered" ? (
                            <span className="shrink-0 rounded-full bg-[var(--m2-accent-soft)] px-1.5 py-[1px] text-[10px] text-[var(--m2-accent-text)]">
                              实时拉取
                            </span>
                          ) : null}
                        </div>
                        {opt.name !== opt.id ? (
                          <div className="truncate text-[11px] text-[var(--m2-ink-3)]">{opt.name}</div>
                        ) : null}
                      </div>
                      <div className="m2-tabular flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--m2-ink-3)]">
                        {ctxBadge ? (
                          <span className="rounded bg-[var(--m2-paper-2)] px-1.5 py-0.5">{ctxBadge}</span>
                        ) : null}
                        {costBadge ? (
                          <span className="rounded bg-[var(--m2-paper-2)] px-1.5 py-0.5">{costBadge}</span>
                        ) : null}
                        {opt.meta?.toolCall ? (
                          <span className="rounded bg-[var(--m2-ok-soft)] px-1.5 py-0.5 text-[var(--m2-ok)]">
                            工具 ✓
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })
              )}
            </ul>
          ) : null}
        </div>
        {discoverError ? <p className="mt-1 text-xs text-[var(--m2-warn)]">{discoverError}</p> : null}
      </div>

      {/* Known providers can expand the endpoint field; the keyless preset fixes it. */}
      {!activePreset.noApiKey && <div className="flex min-w-0 flex-col gap-1.5">
        {!showBaseUrlInput && activePreset.baseURL ? (
          <button
            type="button"
            onClick={() => setShowBaseUrlInput(true)}
            className="inline-flex cursor-pointer items-center gap-1.5 text-left text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
          >
            <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
            <span className="break-all">接口地址：{baseURL || activePreset.baseURL}（默认官方 · 点此自定义中转）</span>
          </button>
        ) : (
          <div className="flex w-full flex-col gap-1.5">
            <label className="m2-field-label !mb-0">接口地址（Base URL）</label>
            <input
              type="text"
              className="m2-input"
              value={baseURL}
              onChange={(event) => {
                const val = event.target.value;
                const originMoved = extractOriginKey(val) !== extractOriginKey(baseURL);
                invalidateInFlightRequests();
                setBaseURL(val);
                const preset = detectLlmProviderPreset(val);
                // Only an explicit tab click opts into the keyless preset.
                const detected = preset.noApiKey ? customPreset : preset;
                setSelectedProviderId(detected.id);
                setShowBaseUrlInput(
                  detected.id === "custom" ||
                    detected.id === "ollama" ||
                    val.trim().replace(/\/+$/, "") !== detected.baseURL.replace(/\/+$/, ""),
                );
                if (originMoved) {
                  setApiKey("");
                  setDiscoveredModels([]);
                  setDiscoverError(null);
                }
                setProbeFeedback(null);
              }}
              placeholder="https://api.deepseek.com/v1"
              aria-label="LLM Base URL"
              {...settingsNoAutofill}
            />
          </div>
        )}
      </div>}

      {/* Live Capability Gate Verdict (from shared `@media-track/workflow/model-gate-shared`) */}
      {gateVerdict ? (
        <div
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${verdictBannerClass}`}
        >
          {verdictTone === "ok" && <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
          {verdictTone === "warn" && <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
          {verdictTone === "muted" && <Sparkles size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
          <span>{gateVerdict.summary}</span>
        </div>
      ) : null}

      {probeFeedback ? (
        <div
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
            probeFeedback.ok
              ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
              : "border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]"
          }`}
        >
          {probeFeedback.ok ? (
            <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          ) : (
            <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          )}
          <span>{probeFeedback.text}</span>
        </div>
      ) : null}

      {/* Single Merged Probe + Save Bar */}
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <Button type="button" variant="primary" size="sm" onClick={handleSave} disabled={isPending || !isDirty}>
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void handleProbe()}
          disabled={probing || isPending || !canProbe}
          title="使用当前配置发送一次真实工具调用探针，验证连通性与函数调用能力"
        >
          {probing ? <LoaderCircle size={13} className="animate-spin" aria-hidden /> : <Zap size={13} aria-hidden />}
          实测连通与工具能力
        </Button>
        {isDirty && !result ? (
          <span className="text-[11px] text-[var(--m2-warn)]">有未保存更改</span>
        ) : null}
        {result ? <span className="text-xs text-[var(--m2-ink-2)]">{result}</span> : null}
      </div>
    </div>
  );
}
