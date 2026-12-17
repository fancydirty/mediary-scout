// Node >=22.13. Tokens are always read or created together with their target.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { Agent as HttpAgent, request as http } from "node:http";
import { Agent as HttpsAgent, request as https } from "node:https";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export class HostError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

export function hostOrigin(raw, mode) {
  // Inspect the raw value too: URL normalizes dot segments, empty userinfo and numeric IPv4 aliases.
  if (typeof raw !== "string" || !/^https?:\/\/[^/?#@%\\\s]+\/?$/i.test(raw) || /\p{Cc}/u.test(raw)) {
    throw new HostError("invalid_target");
  }
  const { hostname, origin } = new URL(raw);
  const [a, b] = isIPv4(hostname) ? hostname.split(".").map(Number) : [];
  if (a !== undefined && raw.split("//")[1].split(/[:/]/)[0] !== hostname) throw new HostError("invalid_target");
  const loopback = hostname === "localhost" || hostname === "[::1]" || a === 127;
  const privateV6 = /^\[f[cd][0-9a-f]{2}:/.test(hostname) &&
    !/^\[(?:fd7a:115c:a1e0:|fd00:ec2::(?:254|23)\])/.test(hostname);
  const local = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || privateV6;
  if (!loopback && !(mode !== "desktop" && local)) throw new HostError("target_not_local");
  return origin;
}

const home = join(homedir(), ".mediary");
function checkAccess(info, mask) {
  if (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & mask))) {
    throw new HostError("unsafe_permissions");
  }
}

async function directory(path, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
  const info = await lstat(path);
  if (!info.isDirectory()) throw new HostError("unsafe_directory");
  checkAccess(info, path === home ? 0o022 : 0o077);
}

async function readPrivate(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 16_384) throw new HostError("unsafe_file");
  checkAccess(info, 0o077);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    if (actual.dev !== info.dev || actual.ino !== info.ino) throw new HostError("file_changed");
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function pairedHost(ticket, claim, target) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new HostError("invalid_ticket");
  const requested = claim || target !== undefined ? hostOrigin(target, "ticket") : undefined;
  const dir = join(home, "source-setup");
  await directory(home, claim);
  await directory(dir, claim);
  const file = join(dir, createHash("sha256").update(ticket).digest("hex") + ".json");
  if (claim) {
    // A lost claim response must be retryable using the same proof.
    const token = "ms_setup_" + randomBytes(32).toString("base64url");
    try {
      await writeFile(file, JSON.stringify({ baseUrl: requested, token }), { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const { baseUrl, token } = await readPrivate(file);
  if (!/^ms_setup_[A-Za-z0-9_-]{43}$/.test(token) || (requested && requested !== baseUrl)) {
    throw new HostError("grant_mismatch");
  }
  return { baseUrl: hostOrigin(baseUrl, "ticket"), token, clear: () => unlink(file) };
}

export async function setupHost(selector, ticket, claim) {
  const { MEDIARY_BASE_URL: target, MEDIA_TRACK_AGENT_TOKEN: admin, MEDIA_TRACK_DISCOVERY_TOKEN: reader } = process.env;
  try {
    if (ticket !== undefined) return await pairedHost(ticket, claim, target);
    const manifest = join(home, "agent.json");
    const hasEnv = target !== undefined || admin !== undefined || reader !== undefined;
    if (selector === "--admin" || (!selector && hasEnv)) {
      if (!target || !admin?.trim()) throw new HostError("admin_pair_required");
      // Never let ambient credentials silently override an installed desktop.
      if (!selector && await lstat(manifest).catch(e => { if (e.code !== "ENOENT") throw e; })) {
        throw new HostError("ambiguous_target");
      }
      return { baseUrl: hostOrigin(target, "admin"), token: admin.trim() };
    }
    await directory(home);
    const { baseUrl, token } = await readPrivate(manifest);
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new HostError("invalid_desktop_manifest");
    return { baseUrl: hostOrigin(baseUrl, "desktop"), token, desktop: true };
  } catch (error) {
    if (error.code === "ENOENT") throw new HostError(ticket ? "grant_missing" : "desktop_not_found");
    throw error;
  }
}

async function readJson(stream, limit) {
  const parts = [];
  let bytes = 0;
  for await (const piece of stream) {
    bytes += piece.length;
    if (bytes > limit) throw new HostError("too_large");
    parts.push(piece);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
}

export function readInput(limit = 65536) {
  if (process.stdin.isTTY) throw new HostError("stdin_required");
  return readJson(process.stdin, limit);
}

export async function request(host, path, body) {
  if (!host.desktop) return sendJson(host, path, body);
  // A desktop's discovery file can outlive its listener. Prove possession of the
  // token without sending it, then use only the very same loopback connection.
  const { baseUrl, token } = host;
  const Agent = baseUrl.startsWith("https:") ? HttpsAgent : HttpAgent;
  const link = { agent: new Agent({ keepAlive: true, maxSockets: 1 }) };
  try {
    const challenge = randomBytes(32).toString("base64url");
    const { proof } = await sendJson({ baseUrl }, "/api/agent/source-setup?challenge=" + challenge, undefined, link)
      .catch(() => { throw new HostError("desktop_unconfirmed"); });
    const expected = createHmac("sha256", token).update("mediary-desktop-source-v1:" + challenge).digest("base64url");
    if (typeof proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
        !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) throw new HostError("desktop_unconfirmed");
    return await sendJson(host, path, body, link);
  } finally {
    link.agent.destroy();
  }
}

async function sendJson({ baseUrl, token }, path, body, link) {
  const url = new URL(path, baseUrl);
  if (url.origin !== baseUrl || !["/api/agent/discovery", "/api/agent/sources", "/api/agent/source-setup"].includes(url.pathname)) {
    throw new HostError("invalid_target");
  }
  const headers = { Accept: "application/json", "Accept-Encoding": "identity" };
  if (token) headers.Authorization = "Bearer " + token;
  const payload = body && JSON.stringify(body);
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(payload));
  }
  // Do not hand a loopback or LAN credential to Node's global environment proxy.
  // Direct connection, no redirects, even when NODE_USE_ENV_PROXY is enabled.
  const response = await new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? https : http;
    const req = send(url, {
      method: payload ? "POST" : "GET", headers, agent: link?.agent ?? false, rejectUnauthorized: true,
      signal: AbortSignal.timeout(payload && path !== "/api/agent/source-setup" ? 95_000 : 10_000),
      ...(url.hostname === "localhost" ? {
        lookup: (_host, options, callback) => options.all
          ? callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }])
          : callback(null, "127.0.0.1", 4),
      } : {}),
    }, resolve);
    req.on("error", reject);
    if (!link) req.end(payload);
    else req.once("socket", socket => {
      if (token && socket !== link.socket) return req.destroy(new HostError("desktop_unconfirmed"));
      link.socket = socket;
      req.end(payload);
    });
  });
  if (response.statusCode !== 200) {
    const details = path === "/api/agent/sources" && response.statusCode >= 400
      ? await readJson(response, 16384).catch(() => null) : null;
    response.destroy();
    const safe = ["forbidden", "conflict", "rate_limited", "unverified", "invalid_source", "invalid_command",
      "invalid_credential", "setup_failed", "host_required", "demo"];
    const error = new HostError(safe.includes(details?.error) ? details.error : "host_rejected", response.statusCode);
    if (error.message === "unverified" && !JSON.stringify(details).includes(JSON.stringify(token).slice(1, -1))) error.check = details.check;
    throw error;
  }
  const result = await readJson(response, token ? 2097152 : 1024);
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      token && JSON.stringify(result).includes(JSON.stringify(token).slice(1, -1))) throw new HostError("invalid_response");
  return result;
}

export async function discovery(host, operation, value) {
  const path = "/api/agent/discovery";
  if (operation === "list") return request(host, path);
  if (operation === "trace") return request(host, path + "?" + new URLSearchParams({ runId: value }));
  if (operation === "validate") return request(host, path, { operation, definition: value });
  if (!["search", "verify"].includes(operation) || !value || typeof value !== "object" || Array.isArray(value)) throw new HostError("invalid_input");
  return request(host, path, { ...value, operation });
}
