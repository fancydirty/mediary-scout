// Node >=22.13. Tokens are always read or created together with their target.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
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

function parseTarget(raw) {
  // Inspect the raw value too: URL normalizes dot segments, empty userinfo and numeric IPv4 aliases.
  if (typeof raw !== "string" || !/^https?:\/\/[^/?#@%\\\s]+\/?$/i.test(raw) || /\p{Cc}/u.test(raw)) {
    throw new HostError("invalid_target");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostError("invalid_target");
  }
  const { protocol, hostname, origin } = parsed;
  const [a, b] = isIPv4(hostname) ? hostname.split(".").map(Number) : [];
  if (a !== undefined && raw.split("//")[1].split(/[:/]/)[0] !== hostname) throw new HostError("invalid_target");
  const loopback = hostname === "localhost" || hostname === "[::1]" || a === 127;
  const tailscale = (a === 100 && b >= 64 && b <= 127) || /^\[fd7a:115c:a1e0:/.test(hostname);
  const privateV6 = /^\[f[cd][0-9a-f]{2}:/.test(hostname) &&
    !/^\[(?:fd7a:115c:a1e0:|fd00:ec2::(?:254|23)\])/.test(hostname);
  const local = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || privateV6;
  return { protocol, origin, loopback, local, tailscale };
}

export function hostOrigin(raw, mode) {
  const { protocol, origin, loopback, local, tailscale } = parseTarget(raw);
  if (mode === "discovery") {
    if (!(protocol === "https:" || loopback || local || tailscale)) throw new HostError("target_not_local");
    return origin;
  }
  if (!loopback && !(mode !== "desktop" && local)) throw new HostError("target_not_local");
  return origin;
}

function mediaryHome() {
  return join(homedir(), ".mediary");
}
function checkAccess(info, mask) {
  if (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & mask))) {
    throw new HostError("unsafe_permissions");
  }
}

async function directory(path, create = false, mask = 0o077) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
  const info = await lstat(path);
  if (!info.isDirectory()) throw new HostError("unsafe_directory");
  checkAccess(info, mask);
}

async function readPrivate(file, waitForSingleLink = false) {
  let info;
  for (const delay of waitForSingleLink ? [2, 5, 10, 15, 20, 25, 30, 40, 0] : [0]) {
    info = await lstat(file);
    if (!info.isFile() || info.size > 16_384) throw new HostError("unsafe_file");
    checkAccess(info, 0o077);
    if (info.nlink === 1) break;
    if (!waitForSingleLink || info.nlink !== 2 || !delay) throw new HostError("unsafe_file");
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat();
    if (actual.dev !== info.dev || actual.ino !== info.ino) throw new HostError("file_changed");
    if (!actual.isFile() || actual.nlink !== 1 || actual.size > 16_384) throw new HostError("unsafe_file");
    checkAccess(actual, 0o077);
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function publishPrivateJson(dir, file, data) {
  const existing = await lstat(file).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (existing) return false;
  const tmp = join(dir, "." + randomBytes(16).toString("hex") + ".tmp");
  let handle;
  let created = false;
  try {
    handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1) throw new HostError("unsafe_file");
    checkAccess(st, 0o077);
    await handle.writeFile(JSON.stringify(data), "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await link(tmp, file);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      return false;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) await unlink(tmp).catch(() => {});
  }
}

async function readLocalManifest() {
  const home = mediaryHome();
  await directory(home, false, 0o022);
  const record = await readPrivate(join(home, "agent.json"));
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new HostError("invalid_desktop_manifest");
  return record;
}

async function pairedHost(ticket, claim, target) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new HostError("invalid_ticket");
  const requested = claim || target !== undefined ? hostOrigin(target, "ticket") : undefined;
  const home = mediaryHome();
  const dir = join(home, "source-setup");
  await directory(home, claim, 0o022);
  await directory(dir, claim, 0o077);
  const file = join(dir, createHash("sha256").update(ticket).digest("hex") + ".json");
  let published = false;
  if (claim) {
    // A lost claim response must be retryable using the same proof.
    // Write complete JSON to a private temp file and publish atomically without overwriting.
    const token = "ms_setup_" + randomBytes(32).toString("base64url");
    published = await publishPrivateJson(dir, file, { baseUrl: requested, token });
  }
  let record;
  try {
    record = await readPrivate(file, claim && !published);
  } catch (error) {
    // Legacy incomplete files cannot be safely overwritten; fail closed and prompt re-pairing.
    if (error instanceof SyntaxError) throw new HostError("grant_corrupt_restart_pairing");
    throw error;
  }
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      typeof record.baseUrl !== "string" || typeof record.token !== "string" ||
      !/^ms_setup_[A-Za-z0-9_-]{43}$/.test(record.token)) {
    throw new HostError("grant_corrupt_restart_pairing");
  }
  const { baseUrl, token } = record;
  if (requested && requested !== baseUrl) {
    throw new HostError("grant_mismatch");
  }
  return { baseUrl: hostOrigin(baseUrl, "ticket"), token, clear: () => unlink(file) };
}

export async function setupHost(selector, ticket, claim) {
  const { MEDIARY_BASE_URL: target, MEDIA_TRACK_AGENT_TOKEN: admin, MEDIA_TRACK_DISCOVERY_TOKEN: reader } = process.env;
  try {
    if (ticket !== undefined) return await pairedHost(ticket, claim, target);
    const manifest = join(mediaryHome(), "agent.json");
    const hasEnv = target !== undefined || admin !== undefined || reader !== undefined;
    if (selector === "--admin" || (!selector && hasEnv)) {
      if (!target || !admin?.trim()) throw new HostError("admin_pair_required");
      // Never let ambient credentials silently override an installed desktop.
      if (!selector && await lstat(manifest).catch(e => { if (e.code !== "ENOENT") throw e; })) {
        throw new HostError("ambiguous_target");
      }
      return { baseUrl: hostOrigin(target, "admin"), token: admin.trim() };
    }
    const { baseUrl, token } = await readLocalManifest();
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new HostError("invalid_desktop_manifest");
    return { baseUrl: hostOrigin(baseUrl, "desktop"), token, desktop: true };
  } catch (error) {
    if (error.code === "ENOENT") throw new HostError(ticket ? "grant_missing" : "desktop_not_found");
    throw error;
  }
}

export async function discoveryHost(useLocalFile) {
  if (!useLocalFile) {
    const baseUrl = process.env.MEDIARY_BASE_URL;
    const token = process.env.MEDIA_TRACK_DISCOVERY_TOKEN;
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!baseUrl || !trimmed || /[\p{Cc}]/u.test(trimmed)) throw new HostError("discovery_env_required");
    return { baseUrl: hostOrigin(baseUrl, "discovery"), token: trimmed, desktop: false };
  }
  try {
    const record = await readLocalManifest();
    const { baseUrl, token } = record;
    const target = parseTarget(baseUrl);
    const hasVersion = Object.hasOwn(record, "version");
    if (hasVersion || target.loopback) {
      if (hasVersion && (typeof record.version !== "string" || !record.version.trim())) {
        throw new HostError("invalid_desktop_manifest");
      }
      if (!target.loopback) throw new HostError("target_not_local");
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new HostError("invalid_desktop_manifest");
      return { baseUrl: target.origin, token, desktop: true };
    }
    // Explicitly authorized handwritten Docker connection file (docs/agent-api.md):
    // no version field, non-loopback HTTPS or LAN/Tailscale HTTP root origin, 0600 file.
    if (!(target.protocol === "https:" || target.local || target.tailscale)) throw new HostError("target_not_local");
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!trimmed || /[\p{Cc}]/u.test(trimmed)) throw new HostError("invalid_local_agent");
    return { baseUrl: target.origin, token: trimmed, desktop: false };
  } catch (error) {
    if (error.code === "ENOENT") throw new HostError("desktop_not_found");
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
