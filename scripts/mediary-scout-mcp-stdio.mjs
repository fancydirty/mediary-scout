#!/usr/bin/env node
/**
 * Zero-dependency stdio-to-Streamable-HTTP MCP bridge for Mediary Scout.
 * Dynamically resolves ~/.mediary/agent.json (or MEDIARY_MCP_URL / MEDIARY_AGENT_TOKEN)
 * per message so Desktop port changes across restarts work seamlessly.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const MANIFEST_PATH = process.env.MEDIARY_AGENT_JSON?.trim() || path.join(os.homedir(), ".mediary", "agent.json");
let negotiatedProtocolVersion = null;

async function resolveTarget() {
  const envUrl = process.env.MEDIARY_MCP_URL?.trim() || "";
  const envToken = process.env.MEDIARY_AGENT_TOKEN?.trim() || "";
  if (envUrl && envToken) {
    return { mcpUrl: envUrl, token: envToken, fromFile: false };
  }
  let fileData = {};
  try {
    fileData = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  } catch (err) {
    if (!envUrl || !envToken) {
      throw new Error(`Cannot read ${MANIFEST_PATH}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const baseUrl = typeof fileData.baseUrl === "string" ? fileData.baseUrl.trim().replace(/\/+$/, "") : "";
  const fileMcpUrl = typeof fileData.mcpUrl === "string" ? fileData.mcpUrl.trim() : "";
  const mcpUrl = envUrl || fileMcpUrl || (baseUrl ? `${baseUrl}/api/mcp` : "");
  const token = envToken || (typeof fileData.token === "string" ? fileData.token.trim() : "");
  if (!mcpUrl) throw new Error(`Missing mcpUrl/baseUrl in ${MANIFEST_PATH} (or MEDIARY_MCP_URL)`);
  if (!token) throw new Error(`Missing token in ${MANIFEST_PATH} (or MEDIARY_AGENT_TOKEN)`);
  return { mcpUrl, token, fromFile: !envUrl || !envToken };
}

function writeOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function emitRpcError(id, code, message) {
  if (id === undefined) return;
  writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}

async function postJsonRpc(mcpUrl, token, rawLine) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (negotiatedProtocolVersion) headers["MCP-Protocol-Version"] = negotiatedProtocolVersion;
  return fetch(mcpUrl, {
    method: "POST",
    headers,
    body: rawLine,
    signal: AbortSignal.timeout(60_000),
  });
}

async function handleLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    emitRpcError(null, -32700, "Parse error: invalid JSON");
    return;
  }
  const requestId = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "id" in parsed ? parsed.id : undefined;

  try {
    let target = await resolveTarget();
    let res;
    try {
      res = await postJsonRpc(target.mcpUrl, target.token, trimmed);
    } catch (netErr) {
      if (!target.fromFile) throw netErr;
      const fresh = await resolveTarget();
      if (fresh.mcpUrl === target.mcpUrl && fresh.token === target.token) throw netErr;
      target = fresh;
      res = await postJsonRpc(target.mcpUrl, target.token, trimmed);
    }

    if (res.status === 202) {
      await res.arrayBuffer().catch(() => {});
      return;
    }

    const bodyText = await res.text();
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(bodyText);
        if (errJson?.error?.message) detail = `${detail}: ${errJson.error.message}`;
        else if (errJson?.message) detail = `${detail}: ${errJson.message}`;
      } catch {
        if (bodyText.trim()) detail = `${detail}: ${bodyText.trim().slice(0, 200)}`;
      }
      emitRpcError(requestId, -32000, detail);
      return;
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      for (const block of bodyText.split(/\r?\n\r?\n/)) {
        const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
        if (dataLines.length === 0) continue;
        const payload = dataLines.join("\n").trim();
        if (!payload || payload === "[DONE]") continue;
        const msg = JSON.parse(payload);
        if (msg?.result?.protocolVersion) negotiatedProtocolVersion = String(msg.result.protocolVersion);
        writeOut(msg);
      }
      return;
    }

    if (!bodyText.trim()) return;
    const msg = JSON.parse(bodyText);
    if (msg?.result?.protocolVersion) negotiatedProtocolVersion = String(msg.result.protocolVersion);
    writeOut(msg);
  } catch (err) {
    emitRpcError(requestId, -32000, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  chain = chain.then(() => handleLine(line));
});
rl.on("close", () => {
  void chain.finally(() => process.exit(0));
});
