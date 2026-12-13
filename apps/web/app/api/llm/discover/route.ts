import { connection, NextResponse, type NextRequest } from "next/server";
import {
  fetchDistilledModelCatalogFull,
  isAnthropicBaseUrl,
  lookupModelInCatalog,
  type ModelCatalogItem,
} from "@media-track/workflow";
import {
  FREE_LLM_PRESET,
  isKiloFreeModelId,
  isKiloPresetGateway,
  isLegacyKiloFreeModelId,
} from "@media-track/workflow/model-gate-shared";
import { canManageCinema, CINEMA_MANAGED_MESSAGE } from "../../../../lib/sync/access";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  fetchPinnedLlmEndpoint,
  resolveAndValidateLlmEndpoint,
} from "../../../../lib/llm-endpoint-guard";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
  resolveLlmProbeApiKey,
} from "../../../../lib/workflow-runtime";

export interface DiscoveredModelOption {
  id: string;
  name: string;
  catalogMeta?: ModelCatalogItem | null;
}

interface ProviderModel {
  id?: string;
  display_name?: string;
  name?: string;
  pricing?: { prompt?: string | number; completion?: string | number };
}

function isZeroPrice(price: unknown): boolean {
  return (typeof price === "number" || (typeof price === "string" && price.trim() !== "")) &&
    Number(price) === 0;
}

/**
 * Live `/models` discovery endpoint (Cherry Studio / Open WebUI pattern):
 * lets Ollama, LM Studio, Volcengine Ark endpoints, and private OpenAI/Anthropic relays
 * populate the searchable Model Center Combobox without hand-typing model IDs.
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  if (!await canManageCinema(accountId, getWorkflowRepository())) return NextResponse.json({ error: CINEMA_MANAGED_MESSAGE }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as {
    baseURL?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    keylessKilo?: boolean;
  };

  const settings = getAccountScopedSettings(accountId);
  const resolved = await resolveAgentModelConfig(settings);
  const keylessKilo = body.keylessKilo === true;
  const rawBaseURL = keylessKilo ? FREE_LLM_PRESET.baseURL : body.baseURL?.trim() || resolved.baseURL || "";
  const isOwner = true;
  const urlCheck = await resolveAndValidateLlmEndpoint(rawBaseURL, {
    blockPrivateAndLoopback: !isOwner,
    requireHttps: !isOwner,
  });
  if (!urlCheck.ok) {
    return NextResponse.json({ error: urlCheck.error }, { status: 400 });
  }

  const apiKey = await resolveLlmProbeApiKey(settings, resolved, urlCheck.url, { ...body, keylessKilo });
  const isKiloGateway = isKiloPresetGateway(urlCheck.url, { allowModelsPath: true });
  const kiloFreeOnly = isKiloGateway && !apiKey;
  const isAnthropic = isAnthropicBaseUrl(urlCheck.url);
  const modelsEndpoint = urlCheck.url.endsWith("/models") ? urlCheck.url : `${urlCheck.url}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (isAnthropic) {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers["api-key"] = apiKey;
  }

  try {
    const res = await fetchPinnedLlmEndpoint(modelsEndpoint, urlCheck.pinned, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) {
      let msg: string;
      if (res.status === 401) {
        msg = "API Key 无效或未填写（HTTP 401）";
      } else if (res.status === 404) {
        msg = "该接口未提供 /models 列表接口，请直接输入 Model ID";
      } else {
        msg = `拉取模型列表失败（HTTP ${res.status}）`;
      }
      return NextResponse.json({ error: msg }, { status: 502 });
    }

    const payload = (await res.json()) as {
      data?: ProviderModel[];
      models?: ProviderModel[];
    };
    const rawItems = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : [];
    const fullCatalog = await fetchDistilledModelCatalogFull();

    const seen = new Set<string>();
    const discovered: DiscoveredModelOption[] = [];
    for (const item of rawItems) {
      const id = (item.id ?? item.name ?? "").trim();
      if (!id || seen.has(id) || (isKiloGateway && isLegacyKiloFreeModelId(id))) continue;
      if (kiloFreeOnly && !isKiloFreeModelId(id)) {
        // Zero prices alone do not make an ID eligible on the keyless tab.
        if (keylessKilo || !isZeroPrice(item.pricing?.prompt) || !isZeroPrice(item.pricing?.completion)) continue;
      }
      seen.add(id);
      const catalogMeta = lookupModelInCatalog(id, fullCatalog.models);
      discovered.push({
        id,
        name: catalogMeta?.name || item.display_name || item.name || id,
        catalogMeta,
      });
      if (!kiloFreeOnly && discovered.length >= 200) break;
    }

    // Pin Kilo's free router above the usual newest-first catalog ordering.
    discovered.sort((a, b) => {
      if (kiloFreeOnly) {
        const routerFirst = Number(b.id === FREE_LLM_PRESET.modelId) - Number(a.id === FREE_LLM_PRESET.modelId);
        if (routerFirst) return routerFirst;
        const eligibleFirst = Number(isKiloFreeModelId(b.id)) - Number(isKiloFreeModelId(a.id));
        if (eligibleFirst) return eligibleFirst;
      }
      const aDate = a.catalogMeta?.releaseDate ?? "";
      const bDate = b.catalogMeta?.releaseDate ?? "";
      if (aDate !== bDate) return bDate.localeCompare(aDate);
      return a.id.localeCompare(b.id);
    });

    const models = discovered.slice(0, 200);
    return NextResponse.json(
      { ok: true, count: models.length, models },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return NextResponse.json(
      {
        error: isTimeout
          ? "拉取模型列表超时（>6 秒），请检查网络或代理"
          : `无法连接 ${modelsEndpoint}：${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 502 },
    );
  }
}
