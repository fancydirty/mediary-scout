#!/usr/bin/env node
// Node >=22.13. Only the host's read-only discovery route can be called.
import { discovery, discoveryHost, HostError, readInput } from "./host.mjs";

const httpMessages = {
  400: "输入或定义无效",
  401: "请核对令牌",
  403: "当前设备无权查源",
  404: "未启用接口或找不到目标",
  409: "结果已变化，请从第一页重新查询",
  413: "输入过大",
  429: "检测过于频繁",
};

const hostMessages = {
  desktop_unconfirmed: "无法确认本机桌面身份，未发送凭据。",
  desktop_not_found: "找不到本机连接文件。",
  invalid_desktop_manifest: "本机桌面发现文件格式无效。",
  invalid_local_agent: "本机连接文件格式无效。",
  wrong_host: "目标主机身份与本机配置不符。",
  unsafe_permissions: "本机连接文件或目录权限不安全。",
  unsafe_file: "本机连接文件无效或不受信任。",
  unsafe_directory: "本机配置目录无效或不受信任。",
  file_changed: "读取本机连接文件时发生变更。",
  target_not_local: "主机地址应为 HTTPS 或本机、内网 IP 的 HTTP 根地址，桌面发现文件仅限本机环回地址。",
  invalid_target: "主机地址应为根地址，不能包含凭据、路径或参数。",
  discovery_env_required: "缺少主机地址或只读令牌。",
};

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
  let host;
  try {
    host = await discoveryHost(useLocalFile);
  } catch (error) {
    if (!useLocalFile && error instanceof HostError &&
        ["discovery_env_required", "invalid_target", "target_not_local"].includes(error.message)) {
      console.error(hostMessages[error.message]);
      return 2;
    }
    throw error;
  }
  const value = operation === "list" || operation === "trace" ? runId : await readInput();
  const result = await discovery(host, operation, value);
  if ((operation === "list" && !Array.isArray(result.sources)) ||
    (operation === "validate" && !result.definitions?.length) ||
    (operation === "trace" && !Array.isArray(result.attempts)) ||
    (operation === "search" && !Array.isArray(result.candidates)) ||
    (operation === "verify" && !result.sourceId)) throw Error();
  if (useLocalFile && operation === "list" && (
    (host.desktop && result.environment !== undefined && result.environment?.desktop !== true) ||
    (!host.desktop && result.environment?.desktop === true)
  )) {
    throw new HostError("wrong_host");
  }
  console.log(JSON.stringify(result, null, 2));
  if (operation === "verify") {
    if (result.manifest && result.manifest.status !== "ok") return 1;
    const checks = [result.media, result.subtitles?.search, result.subtitles?.fetch].filter(Boolean);
    if (!checks.length || checks.some(c => !["found", "empty"].includes(c.status))) return 1;
  }
  return operation === "search" && !["found", "empty"].includes(result.status) ? 1 : 0;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  if (error instanceof HostError && error.status) {
    console.error("HTTP " + error.status + " · " + (httpMessages[error.status] ?? "主机请求失败"));
  } else if (error instanceof HostError && hostMessages[error.message]) {
    console.error(error.message + " · " + hostMessages[error.message]);
  } else {
    console.error("无法读取输入、连接主机或确认响应。请检查本机配置和 JSON 格式。");
  }
  process.exitCode = 1;
});
