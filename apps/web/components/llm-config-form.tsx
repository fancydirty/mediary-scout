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
  evaluateModelCapability,
  lookupModelInCatalog,
  type ModelCatalogItem,
} from "@media-track/workflow/model-gate";
import { saveLlmConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import {
  LLM_PROVIDER_PRESETS,
  detectLlmProviderPreset,
  type LlmProviderPreset,
} from "../lib/llm-providers";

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

export function LlmConfigForm({
  baseURL: initialBaseURL,
  modelId: initialModelId,
  apiKeySet,
  apiKeyMask,
}: {
  baseURL: string;
  modelId: string;
  apiKeySet: boolean;
  apiKeyMask?: string | null;
}) {
  const router = useRouter();
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const comboboxWrapRef = useRef<HTMLDivElement | null>(null);
  const [isPending, startTransition] = useTransition();

  const [baseURL, setBaseURL] = useState(initialBaseURL);
  const [modelId, setModelId] = useState(initialModelId);
  // API key is NEVER echoed in plaintext from server; blank submit keeps stored key unless `clearApiKey` is set.
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);

  const initialPreset = useMemo(() => detectLlmProviderPreset(initialBaseURL), [initialBaseURL]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(initialPreset.id);
  const [showBaseUrlInput, setShowBaseUrlInput] = useState<boolean>(
    () =>
      initialPreset.id === "custom" ||
      initialPreset.id === "ollama" ||
      (Boolean(initialBaseURL.trim()) &&
        initialBaseURL.trim().replace(/\/+$/, "") !== initialPreset.baseURL.replace(/\/+$/, "")),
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

  // Close searchable model combobox on outside click
  useEffect(() => {
    if (!comboOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (comboboxWrapRef.current && !comboboxWrapRef.current.contains(e.target as Node)) {
        setComboOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [comboOpen]);

  const activePreset = useMemo(
    () => LLM_PROVIDER_PRESETS.find((p) => p.id === selectedProviderId) ?? LLM_PROVIDER_PRESETS[0]!,
    [selectedProviderId],
  );

  const isDirty =
    baseURL.trim() !== initialBaseURL.trim() ||
    modelId.trim() !== initialModelId.trim() ||
    apiKey.trim().length > 0 ||
    clearApiKey;

  // Build deduplicated, sorted option list for the searchable Combobox
  const allModelOptions = useMemo<ModelOptionRow[]>(() => {
    const map = new Map<string, ModelOptionRow>();

    // 1. Live discovered models from `/api/llm/discover` (highest priority for Ollama / custom relays)
    for (const item of discoveredModels) {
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
        if (entry.releaseDate && entry.releaseDate < "2026-06") continue;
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
  }, [activePreset, catalog, discoveredModels, providerModels]);

  const filteredOptions = useMemo(() => {
    const q = modelId.trim().toLowerCase();
    // If the input already exactly equals a curated/catalog model and user just opened the picker,
    // show the full list so they can easily switch models without clearing the input first.
    if (!q || allModelOptions.some((o) => o.id.toLowerCase() === q)) {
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
  }, [allModelOptions, modelId]);

  // Shared canonical capability verdict from `@media-track/workflow/model-gate` (includes FREE_LLM_PRESET!)
  const gateVerdict = useMemo(() => {
    if (!modelId.trim()) return null;
    return evaluateModelCapability({
      baseURL,
      modelId,
      catalog,
    });
  }, [baseURL, catalog, modelId]);

  const selectProvider = (preset: LlmProviderPreset) => {
    setSelectedProviderId(preset.id);
    setProbeFeedback(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setComboOpen(false);
    setHighlightIdx(0);
    if (preset.baseURL) {
      setBaseURL(preset.baseURL);
    }
    if (preset.defaultModel) {
      setModelId(preset.defaultModel);
    }
    setShowBaseUrlInput(preset.id === "custom" || preset.id === "ollama");
    if (!preset.keyOptional) {
      apiKeyInputRef.current?.focus();
    }
  };

  // Whether the saved API key belongs to the CURRENTLY selected endpoint's origin.
  const sameOriginAsSaved = useMemo(() => {
    const a = baseURL.trim();
    const b = initialBaseURL.trim();
    if (!a || !b) return false;
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      return `${ua.protocol}//${ua.host.toLowerCase()}` === `${ub.protocol}//${ub.host.toLowerCase()}`;
    } catch {
      return false;
    }
  }, [baseURL, initialBaseURL]);
  const savedKeyReusable = apiKeySet && sameOriginAsSaved && !clearApiKey;

  const handleDiscoverModels = async () => {
    if (discovering || !baseURL.trim()) return;
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await fetch("/api/llm/discover", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseURL, apiKey, clearApiKey }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        models?: DiscoveredModel[];
        error?: string;
      };
      if (!res.ok || !Array.isArray(json.models)) {
        setDiscoverError(json.error ?? "拉取模型列表失败");
        return;
      }
      setDiscoveredModels(json.models);
      setComboOpen(true);
      setHighlightIdx(0);
      if (json.models.length === 0) {
        setDiscoverError("服务商返回了空的模型列表，请直接输入 Model ID。");
      }
    } catch {
      setDiscoverError("无法连接服务端拉取模型列表");
    } finally {
      setDiscovering(false);
    }
  };

  const handleProbe = async () => {
    if (probing) return;
    setProbing(true);
    setProbeFeedback(null);
    try {
      const res = await fetch("/api/llm/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseURL, modelId, apiKey, clearApiKey }),
      });
      const json = (await res.json().catch(() => ({}))) as ProbeResponse;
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
      setProbeFeedback({ ok: false, text: "无法连接服务端执行能力实测" });
    } finally {
      setProbing(false);
    }
  };

  const handleSave = () => {
    startTransition(async () => {
      const r = await runAction(
        () => saveLlmConfigAction({ baseURL, modelId, apiKey, clearApiKey }),
        (msg) => {
          setResult(`❌ ${msg}`);
          setTimeout(() => setResult(null), 4000);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      setResult(res.success ? "✅ 保存成功" : `❌ ${res.message ?? "保存失败"}`);
      if (res.success) {
        setApiKey("");
        setClearApiKey(false);
        router.refresh();
      }
      setTimeout(() => setResult(null), 4000);
    });
  };

  const verdictTone: "ok" | "warn" | "muted" =
    gateVerdict?.status === "pass"
      ? "ok"
      : gateVerdict?.status === "warn_no_tools" ||
          gateVerdict?.status === "warn_small_context" ||
          gateVerdict?.status === "warn_outdated" ||
          gateVerdict?.status === "warn_deprecated"
        ? "warn"
        : "muted";

  return (
    <div className="push-form">
      {/* Multi-Provider Selector Strip (14 presets covering CN + Global + Native Anthropic + Local Ollama + Custom) */}
      <div className="mb-3">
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
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="模型厂商预设">
          {LLM_PROVIDER_PRESETS.map((preset) => {
            const active = preset.id === selectedProviderId;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                onClick={() => selectProvider(preset)}
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition ${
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
      <div className="push-field">
        <div className="mb-1 flex items-center justify-between gap-2">
          <label className="push-label !mb-0">API Key</label>
          <div className="flex items-center gap-2 text-[11px]">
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
            ) : apiKeySet && !sameOriginAsSaved ? (
              <span className="text-[var(--m2-warn)]">
                已切换新服务商，不会沿用旧 Key（请填写新 Key）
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
        <div className="relative flex items-center">
          <input
            ref={apiKeyInputRef}
            type={showApiKey ? "text" : "password"}
            className="setting-control !pr-9"
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              if (event.target.value.trim()) setClearApiKey(false);
              setProbeFeedback(null);
            }}
            placeholder={
              activePreset.keyOptional
                ? "本地模型可留空"
                : savedKeyReusable
                  ? "已保存（留空沿用当前 Key，输入即替换）"
                  : `粘贴 ${activePreset.label} API Key（sk-…）`
            }
            aria-label="LLM API Key"
            autoComplete="off"
          />
          <button
            type="button"
            aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
            onClick={() => setShowApiKey((v) => !v)}
            className="absolute right-2.5 flex h-6 w-6 cursor-pointer items-center justify-center rounded text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
          >
            {showApiKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {/* Searchable Model Combobox + Live `/models` Discovery Button */}
      <div className="push-field" ref={comboboxWrapRef}>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <label className="push-label !mb-0">模型名称（Model ID）</label>
          <button
            type="button"
            disabled={discovering || !baseURL.trim()}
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

        <div className="relative">
          <input
            type="text"
            role="combobox"
            aria-expanded={comboOpen}
            aria-controls="llm-model-combobox-list"
            aria-autocomplete="list"
            aria-label="LLM Model ID"
            className="setting-control !pr-8"
            value={modelId}
            onFocus={() => setComboOpen(true)}
            onChange={(event) => {
              setModelId(event.target.value);
              setComboOpen(true);
              setHighlightIdx(0);
              setProbeFeedback(null);
            }}
            onKeyDown={(e) => {
              if (!comboOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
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
                setModelId(filteredOptions[highlightIdx]!.id);
                setComboOpen(false);
                setProbeFeedback(null);
              } else if (e.key === "Escape") {
                setComboOpen(false);
              }
            }}
            placeholder={activePreset.defaultModel || "输入或搜索模型 ID（例如 deepseek-flash）"}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label="展开模型候选列表"
            onClick={() => setComboOpen((v) => !v)}
            className="absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>

          {comboOpen && filteredOptions.length > 0 ? (
            <ul
              id="llm-model-combobox-list"
              role="listbox"
              aria-label="推荐与在线模型列表"
              className="absolute right-0 left-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
            >
              {filteredOptions.map((opt, idx) => {
                const ctxBadge = opt.meta ? formatContextCompact(opt.meta.context) : null;
                const costBadge = opt.meta ? formatCostCompact(opt.meta.cost) : null;
                const selected = modelId.trim() === opt.id;
                const highlighted = idx === highlightIdx;
                return (
                  <li
                    key={opt.id}
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setModelId(opt.id);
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
              })}
            </ul>
          ) : null}
        </div>
        {discoverError ? <p className="mt-1.5 text-xs text-[var(--m2-warn)]">{discoverError}</p> : null}
      </div>

      {/* Collapsible Base URL for known providers (expanded automatically for Ollama / Custom / custom relay) */}
      <div className="push-field">
        {!showBaseUrlInput && activePreset.baseURL ? (
          <button
            type="button"
            onClick={() => setShowBaseUrlInput(true)}
            className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
          >
            <ChevronRight size={13} aria-hidden="true" />
            <span>接口地址：{baseURL || activePreset.baseURL}（默认官方 · 点此自定义中转）</span>
          </button>
        ) : null}
        <div className={showBaseUrlInput || !activePreset.baseURL ? "block" : "sr-only"}>
          <label className="push-label">接口地址（Base URL）</label>
          <input
            type="text"
            className="setting-control"
            value={baseURL}
            onChange={(event) => {
              const val = event.target.value;
              setBaseURL(val);
              setSelectedProviderId(detectLlmProviderPreset(val).id);
              setProbeFeedback(null);
            }}
            placeholder="https://api.deepseek.com/v1"
            aria-label="LLM Base URL"
          />
        </div>
      </div>

      {/* Live Capability Gate Verdict (from shared `@media-track/workflow/model-gate`) */}
      {gateVerdict ? (
        <div
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
            verdictTone === "ok"
              ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
              : verdictTone === "warn"
                ? "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]"
                : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]"
          }`}
        >
          {verdictTone === "ok" ? (
            <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          ) : verdictTone === "warn" ? (
            <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          ) : (
            <Sparkles size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          )}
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
      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        <button
          type="button"
          className="ghost-button"
          onClick={() => void handleProbe()}
          disabled={probing || isPending || !baseURL.trim() || !modelId.trim()}
          title="使用当前表单填写的配置发送一次真实工具调用探针，验证连通性与函数调用能力"
        >
          {probing ? <LoaderCircle size={13} className="spin" aria-hidden /> : <Zap size={13} aria-hidden />}
          实测连通与工具能力
        </button>
        {isDirty && !result ? (
          <span className="text-[11px] text-[var(--m2-warn)]">有未保存更改</span>
        ) : null}
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
