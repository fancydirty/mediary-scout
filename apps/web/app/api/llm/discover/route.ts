import { connection, NextResponse, type NextRequest } from "next/server";
import {
  fetchDistilledModelCatalogFull,
  lookupModelInCatalog,
  type ModelCatalogItem,
} from "@media-track/workflow";
import {
  FREE_LLM_PRESET,
  isKiloFreeModelId,
  isKiloPresetGateway,
  isLegacyKiloFreeModelId,
  sanitizeCustomHeaders,
} from "@media-track/workflow/model-gate-shared";
import { containsApiKey } from "../../../../lib/llm-providers";
import { fetchPinnedLlmEndpoint } from "../../../../lib/llm-endpoint-guard";
import { prepareLlmRequest } from "../../../../lib/llm-request";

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

function isOfficialAnthropicV1Endpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname.replace(/\/+$/, "");
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "api.anthropic.com" &&
      (!parsed.port || parsed.port === "443") &&
      (path === "/v1" || path === "/v1/models")
    );
  } catch {
    return false;
  }
}

function containsAnySecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => containsApiKey(text, secret));
}

/**
 * Live `/models` discovery endpoint:
 * lets Ollama, LM Studio, Volcengine Ark endpoints, and private OpenAI-compatible relays
 * populate the searchable Model Center Combobox without hand-typing model IDs.
 */
export async function POST(request: NextRequest) {
  await connection();
  const prepared = await prepareLlmRequest(request);
  if (prepared instanceof Response) return prepared;
  const { checked: urlCheck, apiKey, customHeaders, keylessKilo } = prepared;
  const isKiloGateway = isKiloPresetGateway(urlCheck.url, { allowModelsPath: true });
  const kiloFreeOnly = isKiloGateway && !apiKey;
  const modelsEndpoint = urlCheck.url.endsWith("/models") ? urlCheck.url : `${urlCheck.url}/models`;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers["api-key"] = apiKey;
  }
  if (isOfficialAnthropicV1Endpoint(urlCheck.url)) {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  }
  const safeCustomHeaders = sanitizeCustomHeaders(customHeaders);
  for (const [key, value] of Object.entries(safeCustomHeaders)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing];
    }
    headers[key] = value;
  }
  const redactedSecrets = [apiKey, ...Object.values(safeCustomHeaders)].filter(Boolean);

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
      error?: unknown;
      data?: ProviderModel[];
      models?: ProviderModel[];
    };
    if (payload.error !== undefined && payload.error !== null) {
      return NextResponse.json({ error: "服务商返回错误，未更新模型列表。请检查凭据和账号权限。" }, { status: 502 });
    }
    const rawItems = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : [];
    const fullCatalog = await fetchDistilledModelCatalogFull();

    const seen = new Set<string>();
    const discovered: DiscoveredModelOption[] = [];
    for (const item of rawItems) {
      const rawId = item?.id ?? item?.name;
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (id.length > 256 || /[\x00-\x1f\x7f]/.test(id) || containsAnySecret(id, redactedSecrets)) continue;
      if (!id || seen.has(id) || (isKiloGateway && isLegacyKiloFreeModelId(id))) continue;
      if (kiloFreeOnly && !isKiloFreeModelId(id)) {
        // Zero prices alone do not make an ID eligible on the keyless tab.
        if (keylessKilo || !isZeroPrice(item.pricing?.prompt) || !isZeroPrice(item.pricing?.completion)) continue;
      }
      seen.add(id);
      const catalogMeta = lookupModelInCatalog(id, fullCatalog.models);
      const name = catalogMeta?.name || item.display_name || item.name || id;
      discovered.push({
        id,
        name: typeof name === "string" && !containsAnySecret(name, redactedSecrets) ? name.slice(0, 256) : id,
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
          : "无法拉取模型列表，请检查接口地址和网络。",
      },
      { status: 502 },
    );
  }
}
