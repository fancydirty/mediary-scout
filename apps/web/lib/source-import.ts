import {
  fetchDiscoveryJson, isRetiredDiscoveryBaseUrl, MAX_SOURCE_PACKAGE_BYTES, normalizeDiscoveryBaseUrl,
  parseSourcePackage, SourcePackageError, type DiscoveryEndpointOptions, type JsonSourceDefinition,
} from "@media-track/workflow";

export type SourceImport = { kind: "text" | "url"; value: string };
export type SourcePreview = { ok: true; definitions: JsonSourceDefinition[] } | { ok: false; message: string };

export async function readSourceImport(input: SourceImport, opts: Pick<DiscoveryEndpointOptions, "fetchImpl" | "lookupImpl"> = {}): Promise<SourcePreview> {
  try {
    let text: string;
    if (input.kind === "text") text = input.value;
    else if (input.kind === "url" && typeof input.value === "string" && input.value.length <= 2048) {
      const url = normalizeDiscoveryBaseUrl(input.value.trim());
      if (isRetiredDiscoveryBaseUrl(url)) return { ok: false, message: "该地址已停用。" };
      // A definition URL never borrows authentication from an installed service.
      const raw = await fetchDiscoveryJson(url, {
        ...opts, timeoutMs: 8000, maxBytes: MAX_SOURCE_PACKAGE_BYTES,
        ...(new URL(url).protocol === "http:" ? { expectedNetworkClass: "private" } : {}),
      });
      text = JSON.stringify(raw);
    } else return { ok: false, message: "请提供 JSON 文件或定义链接。" };
    return { ok: true, definitions: parseSourcePackage(text) };
  } catch (err) {
    return { ok: false, message: err instanceof SourcePackageError ? err.message
      : "无法读取定义。请使用直接返回 JSON 的地址，公网需使用 HTTPS，不含密钥、参数或重定向。" };
  }
}
