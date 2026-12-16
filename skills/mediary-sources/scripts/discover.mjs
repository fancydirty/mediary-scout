#!/usr/bin/env node
// Node >=22.13. Only the host's read-only discovery route can be called.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isIPv4 } from "node:net";

function local(name) {
  if (name === "localhost" || name === "[::1]") return true;
  if (!isIPv4(name)) return false;
  const [a, b] = name.split(".").map(Number);
  return a === 127 || a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 100 && b >= 64 && b <= 127;
}

async function readInput() {
  const parts = [];
  let bytes = 0;
  for await (const piece of process.stdin) {
    bytes += piece.length;
    if (bytes > 65536) throw Error();
    parts.push(piece);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
}

async function main() {
  const args = process.argv.slice(2);
  const useLocalFile = args[0] === "--local-agent";
  if (useLocalFile) args.shift();
  const [operation, runId] = args;
  if (!["list", "search", "verify", "validate", "trace"].includes(operation) ||
      (operation === "trace" ? args.length !== 2 || !runId : args.length !== 1)) {
    console.error("Usage: node discover.mjs [--local-agent] list | search | verify | validate | trace RUN_ID");
    return 2;
  }
  const { baseUrl, token } = useLocalFile
    ? JSON.parse(await readFile(join(homedir(), ".mediary", "agent.json"), "utf8"))
    : { baseUrl: process.env.MEDIARY_BASE_URL, token: process.env.MEDIA_TRACK_DISCOVERY_TOKEN };
  if (!baseUrl || typeof token !== "string" || !token.trim()) {
    console.error("缺少主机地址或只读令牌。");
    return 2;
  }
  const base = new URL(baseUrl);
  if (base.username || base.password || base.search || base.hash || base.pathname !== "/" ||
      !(base.protocol === "https:" || base.protocol === "http:" && local(base.hostname))) {
    console.error("主机地址应为 HTTPS 或本机、内网 IP 的 HTTP 根地址，不能包含凭据或参数。");
    return 2;
  }
  const url = new URL("/api/agent/discovery", base.origin);
  if (operation === "trace") url.searchParams.set("runId", runId);
  const headers = { Authorization: "Bearer " + token.trim() };
  const init = { headers, redirect: "error", signal: AbortSignal.timeout(95_000) };
  if (operation !== "list" && operation !== "trace") {
    const value = await readInput();
    if (operation !== "validate" && (!value || typeof value !== "object" || Array.isArray(value))) throw Error();
    init.method = "POST";
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(operation === "validate" ? { operation, definition: value } : { ...value, operation });
  }
  const response = await fetch(url, init);
  const raw = await response.text();
  if (!response.ok) {
    const messages = { 400: "输入或定义无效", 401: "请核对令牌", 403: "当前设备无权查源", 404: "未启用接口或找不到目标",
      409: "结果已变化，请从第一页重新查询", 413: "输入过大", 429: "检测过于频繁" };
    console.error("HTTP " + response.status + " · " + (messages[response.status] ?? "主机请求失败"));
    return 1;
  }
  const result = JSON.parse(raw);
  if (raw.includes(token.trim()) || !result || typeof result !== "object" ||
    (operation === "list" && !Array.isArray(result.sources)) ||
    (operation === "validate" && !result.definitions?.length) ||
    (operation === "trace" && !Array.isArray(result.attempts)) ||
    (operation === "search" && !Array.isArray(result.candidates)) ||
    (operation === "verify" && !result.sourceId)) throw Error();
  console.log(JSON.stringify(result, null, 2));
  if (operation === "verify") {
    if (result.manifest && result.manifest.status !== "ok") return 1;
    const checks = [result.media, result.subtitles?.search, result.subtitles?.fetch].filter(Boolean);
    if (!checks.length || checks.some(c => !["found", "empty"].includes(c.status))) return 1;
  }
  return operation === "search" && !["found", "empty"].includes(result.status) ? 1 : 0;
}

main().then(code => { process.exitCode = code; }).catch(() => {
  console.error("无法读取输入、连接主机或确认响应。请检查本机配置和 JSON 格式。");
  process.exitCode = 1;
});
