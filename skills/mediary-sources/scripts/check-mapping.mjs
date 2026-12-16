#!/usr/bin/env node
// Check field coverage against a separate, known-positive upstream response.
// The host remains the authority for the full source format and link validation.
import { createReadStream } from "node:fs";

async function read(stream, limit) {
  const parts = [];
  for await (const chunk of stream) {
    limit -= chunk.length;
    if (limit < 0) throw Error();
    parts.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
}

function field(value, path) {
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) return;
    value = value[key];
  }
  return value;
}

const nonempty = value => typeof value === "string" && value.trim().length > 0;
const natural = value => Number.isSafeInteger(value) && value >= 0;
const checks = {
  title: nonempty, channel: nonempty, sizeBytes: natural, seeders: natural,
  password: nonempty, postedAt: nonempty,
  infoHash: value => nonempty(value) && /^(?:[0-9a-f]{40}|[a-z2-7]{32})$/i.test(value),
  url: value => nonempty(value) && /^https?:\/\//i.test(value),
};

function inspect({ protocol, schemaVersion, response, channels }, raw) {
  if (protocol !== "mediary-source" || schemaVersion !== 1 || !Array.isArray(channels) || !channels.length) throw Error();
  const { success, total, results, fields } = response;
  if (results !== "$" && (!success || !Object.hasOwn(success, "equals") || field(raw, success.path) !== success.equals)) return ["success"];
  const rows = results === "$" ? raw : field(raw, results);
  if (!Array.isArray(rows) || !rows.length) return ["results"];
  const count = total ? field(raw, total) : rows.length;
  if (!natural(count) || count < rows.length) return ["total"];
  const keys = Object.keys(fields);
  if (!keys.every(key => Object.hasOwn(checks, key))) throw Error();
  const missing = new Set(keys);
  const invalid = new Set();
  for (const row of rows) {
    const channel = fields.channel ? field(row, fields.channel) : channels.length === 1 ? channels[0] : undefined;
    if (!channels.includes(channel)) invalid.add("channel");
    const magnet = channel === "magnet";
    const required = ["title", magnet ? "infoHash" : "url"];
    for (const key of required) if (!fields[key]) invalid.add(key);
    for (const key of keys) {
      if (magnet ? ["url", "password"].includes(key) : ["infoHash", "seeders"].includes(key)) continue;
      const value = field(row, fields[key]);
      if (value == null && !required.includes(key)) continue;
      if (key === "password" && typeof value === "string" && !value.trim()) continue;
      if (checks[key](value)) missing.delete(key);
      else invalid.add(key);
    }
  }
  return [...new Set([...missing, ...invalid])];
}

try {
  if (process.argv.length !== 3) throw Error();
  const definition = await read(createReadStream(process.argv[2]), 64 * 1024);
  const gaps = inspect(definition, await read(process.stdin, 2 * 1024 * 1024));
  if (gaps.length) {
    console.error("未覆盖或与样本不符的字段", gaps.join("、"));
    process.exitCode = 1;
  } else {
    console.log("在独立响应中核对了", Object.keys(definition.response.fields).join("、"));
  }
} catch {
  console.error("用法 node scripts/check-mapping.mjs 单份定义.json < 脱敏的成功响应.json");
  process.exitCode = 1;
}
