import { JsonSourceDefinitionSchema, MAX_SOURCE_PACKAGE_BYTES, mapJsonSourceReply, type JsonSourceDefinition } from "./json-source.js";
import { inspectConnectorReply } from "./external-connector-provider.js";
import { discoveryStatus } from "./discovery-evidence.js";

const examples = new Map<string, string>([
  ["$title", "示例短片"], ["$hash", "0".repeat(40)], ["$code", "1234"], ["$date", "2026-01-01"], ["$invalid", "invalid"],
  ...Object.entries({
    "115": "115.com/s", quark: "pan.quark.cn/s", uc: "drive.uc.cn/s", "123": "123pan.com/s",
    guangya: "guangyapan.com/s", tianyi: "cloud.189.cn/t",
  }).map(([channel, path]): [string, string] => ["$share:" + channel, "https://" + path + "/MediarySampleOnly"]),
]);

function expandFixture(value: unknown): unknown {
  if (typeof value === "string") return examples.get(value) ?? value;
  if (Array.isArray(value)) return value.map(expandFixture);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandFixture(v)]));
}

export class SourcePackageError extends Error {}

function decode(value: unknown): JsonSourceDefinition {
  const parsed = JsonSourceDefinitionSchema.safeParse(value);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw new SourcePackageError(path ? `来源定义的 ${path} 不符合规范。` : "请导入符合来源定义 v1 规范的 JSON 文件。");
  }
  const source = parsed.data;
  for (const [i, sample] of (source.samples ?? []).entries()) {
    const mapped = mapJsonSourceReply(source, expandFixture(sample.response));
    const { sourceHealth, facts } = inspectConnectorReply(mapped, source.channels, source.name, { sourceId: source.id });
    const status = discoveryStatus(sourceHealth, facts.length);
    if (status !== sample.expect) throw new SourcePackageError(`第 ${i + 1} 个样例未通过，预期 ${sample.expect}，实际 ${status}。`);
  }
  return source;
}

/** Plain data only. No service address, secret, script, subscription or nested import. */
export function parseSourcePackage(text: string): JsonSourceDefinition[] {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_SOURCE_PACKAGE_BYTES) {
    throw new SourcePackageError("来源定义须为 64 KiB 以内的 JSON。");
  }
  let raw: unknown;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new SourcePackageError("无法读取 JSON，请检查文件格式。"); }
  const items: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (!items.length || items.length > 8) throw new SourcePackageError("每次可导入 1 到 8 个来源定义。");
  const sources = items.map(decode);
  if (new Set(sources.map(s => s.id)).size !== sources.length) throw new SourcePackageError("同一文件内的来源 ID 不可重复。");
  return sources;
}
