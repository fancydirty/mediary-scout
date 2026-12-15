import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OpenTunnelPromiseClient } from "@opentunnel/client";
import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { normalizeEmbyOrigin } from "./emby-endpoints";
import { isDemoMode } from "./demo-mode";
import { resolveIsDesktop } from "./playback-mode";
import { authorizeRemoteRequest, BrowserPairing, browserLabel, revokeRemoteBrowsers, setGeneratedPasswordIfNeeded } from "./remote-identity";
import { openRemoteIngress } from "./remote-ingress";
import { canManageCinema } from "./sync/access";
import { clearSingleUserPassword, createLoginSession, getWorkflowRepository, loginAccount, logoutSession, resolveSessionAccountId } from "./workflow-runtime";

export type RemotePhase = "off" | "starting" | "online" | "reconnecting" | "error";
export interface RemoteStatus {
  phase: RemotePhase;
  address: string | null;
  lan: string | null;
  enabled: boolean;
}
interface LocalConfig {
  enabled: boolean;
  route: string;
  hostname?: string;
  lan?: string;
}
const PROFILE = "mediary";
const TUNNEL_HOST = /^[a-z0-9]{12}\.opentunnel\.xyz$/;
const RUNTIME = Symbol.for("mediary.remote-access.v1");

export function supportsRemoteAccess() {
  return process.env.MEDIA_TRACK_REMOTE_ACCESS === "1" && !!process.env.MEDIA_TRACK_DATA_DIR &&
    !resolveIsDesktop() && !isDemoMode() && process.env.NEXT_PHASE !== "phase-production-build";
}

async function loadClient(directory: string) {
  const { create, OpenTunnelStorage } = await import("@opentunnel/client");
  const store = OpenTunnelStorage.xdg({ env: { NODE_ENV: process.env.NODE_ENV, XDG_DATA_HOME: directory } });
  return create({ store, api: "https://opentunnel.xyz" });
}

/** Credentials and route belong to one installation, never to its sync group. */
function loadConfig(file: string): LocalConfig | undefined {
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as LocalConfig;
    if (!config || typeof config.enabled !== "boolean" || !/^[0-9a-f]{32}$/.test(config.route) ||
        (config.hostname !== undefined && !TUNNEL_HOST.test(config.hostname))) {
      throw new Error("Invalid local remote access configuration");
    }
    return config;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

interface ConnectorDeps {
  directory: string;
  port: number;
  repo: WorkflowRepository;
  client?: typeof loadClient;
  ingress?: typeof openRemoteIngress;
}

export class RemoteAccess {
  private phase: RemotePhase = "off";
  private config: LocalConfig | undefined;
  private readonly file: string;
  private readonly pairing = new BrowserPairing();
  private work: Promise<void> = Promise.resolve();
  private live: { dismiss: () => Promise<void> } | null = null;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private generation = 0;

  constructor(private readonly deps: ConnectorDeps) {
    this.file = path.join(deps.directory, "access.json");
    this.config = loadConfig(this.file);
  }

  private store(next: LocalConfig) {
    mkdirSync(this.deps.directory, { recursive: true, mode: 0o700 });
    const pending = this.file + "." + randomBytes(6).toString("hex");
    writeFileSync(pending, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    try { renameSync(pending, this.file); }
    catch (error) { rmSync(pending, { force: true }); throw error; }
    this.config = next;
  }

  status(): RemoteStatus {
    const c = this.config;
    return {
      enabled: c?.enabled === true,
      phase: this.phase,
      address: c?.enabled && c.hostname ? `https://${c.route}.${c.hostname}` : null,
      lan: normalizeEmbyOrigin(process.env.MEDIA_TRACK_LAN_ORIGIN, "lan") ?? normalizeEmbyOrigin(c?.lan, "lan"),
    };
  }

  private async authorizedOwner() {
    const { repo } = this.deps;
    const owner = await repo.getAccountById(DEFAULT_ACCOUNT_ID);
    return owner?.passwordHash && await canManageCinema(DEFAULT_ACCOUNT_ID, repo) ? owner : null;
  }

  // Run inside serial(). Losing the host role ends consent permanently.
  // A failed read throws instead, preserving consent during a temporary outage.
  private async checkOwner() {
    if (!this.config?.enabled) return null;
    const owner = await this.authorizedOwner();
    if (!owner) await this.turnOff();
    return owner;
  }

  reconcile() {
    return this.serial(async () => {
      await this.checkOwner();
      return this.status();
    });
  }

  // Never block startup or the settings request on network / ACME work. Disabling
  // invalidates the previous generation immediately, even during key provisioning.
  restore() {
    if (!this.config?.enabled || this.live || this.phase === "starting") return;
    clearTimeout(this.retryTimer);
    const gen = ++this.generation;
    this.phase = "starting";
    this.work = this.work.then(() => this.connect(gen)).catch(() => {
      if (gen !== this.generation || !this.config?.enabled) return;
      this.phase = "error";
      this.retryTimer = setTimeout(() => this.restore(), Math.min(300_000, 15_000 * 2 ** this.failures++));
      this.retryTimer.unref?.();
    });
  }

  private async connect(gen: number) {
    const { directory, port } = this.deps;
    const current = () => this.generation === gen && this.config?.enabled === true;
    if (!current()) return;
    await this.reconcile();
    if (!current()) return;
    const c = this.config!;
    let client: OpenTunnelPromiseClient | undefined;
    let gate: Awaited<ReturnType<typeof openRemoteIngress>> | undefined;
    let connection: Awaited<ReturnType<OpenTunnelPromiseClient["tunnel"]["connect"]>> | undefined;
    let hostname: string | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();
    const active = {
      dismiss: async () => {
        // Close the loopback server first; no new request can enter while the SDK stops.
        await gate?.close();
        if (connection) await connection.close();
        else ctrl.abort();
      },
    };
    try {
      if (!current()) return;
      client = await (this.deps.client ?? loadClient)(directory);
      if (!current()) return;
      const saved = await client.tunnel.get({ profile: PROFILE });
      if (c.hostname && c.hostname !== saved?.hostname) throw new Error("stored tunnel identity unavailable");
      if (!current()) return;
      // connect() itself ensures the certificate and accepts AbortSignal. Keep
      // the loopback listener sealed until the returned identity is verified.
      gate = await (this.deps.ingress ?? openRemoteIngress)({
        hostname: () => hostname, port,
        authorize: async req => {
          if (!current()) return false;
          if (!await this.authorizedOwner()) {
            await this.reconcile();
            return false;
          }
          const verdict = await authorizeRemoteRequest(req, async cookie =>
            (await resolveSessionAccountId(cookie, true)) === DEFAULT_ACCOUNT_ID);
          return current() && verdict;
        },
      });
      if (!current()) return;
      this.live = active;
      deadline = setTimeout(() => ctrl.abort(), 180_000);
      deadline.unref?.();
      connection = await client.tunnel.connect({
        profile: PROFILE, routes: { [c.route]: "127.0.0.1:" + gate.port },
        signal: ctrl.signal,
      });
      // The SDK eagerly creates this promise. Observe it also on early exits,
      // including cancellation and a failed identity check below.
      void connection.closed.catch(() => {});
      clearTimeout(deadline);
      if (!current()) return;
      await this.reconcile();
      if (!current()) return;
      const identity = connection.tunnel.hostname;
      const target = c.route + "." + identity;
      if (!TUNNEL_HOST.test(identity) || (saved && saved.hostname !== identity) ||
          connection.urls[c.route] !== "https://" + target) throw new Error("unexpected tunnel identity");
      if (!c.hostname) this.store({ ...this.config!, hostname: identity });
      hostname = target;
      this.phase = "online";
      this.failures = 0;
      // v0.7 queues every per-connection event even when onEvent is provided.
      // Consume its stream so a long-lived server doesn't retain the queue.
      const monitor = async () => {
        for await (const event of connection!.events) {
          if (!current()) break;
          if (event.type === "disconnected" || event.type === "reconnecting") this.phase = "reconnecting";
          if (event.type === "connected") this.phase = "online";
        }
      };
      await Promise.all([connection.closed, monitor()]);
      if (current()) throw new Error("connection ended");
    } finally {
      clearTimeout(deadline);
      if (this.live === active) this.live = null;
      await gate?.close().catch(() => {});
      await connection?.close().catch(() => {});
      await client?.dispose().catch(() => {});
    }
  }

  private operations: Promise<void> = Promise.resolve();
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const answer = this.operations.then(run);
    this.operations = answer.then(() => {}, () => {});
    return answer;
  }

  enable(origin: string) {
    return this.serial(async () => {
      const lan = normalizeEmbyOrigin(origin, "lan");
      if (!lan || !await canManageCinema(DEFAULT_ACCOUNT_ID, this.deps.repo)) throw new Error("local owner required");
      // A power failure between persisting "off" and deleting old sessions
      // must never re-authorize those browsers on the next explicit enable.
      if (!this.config?.enabled) await revokeRemoteBrowsers(this.deps.repo);
      const next = this.config ?? { enabled: false, route: randomBytes(16).toString("hex") };
      const localOnly = /^(?:localhost$|.*\.localhost$|127\.|\[::1\]$)/.test(new URL(lan).hostname);
      // Commit the operator's explicit choice before touching the password.
      // No listener opens before the database succeeds. On an interrupted
      // first setup, restore() sees no password and retires this consent.
      this.store({ ...next, enabled: true, ...(localOnly ? {} : { lan }) });
      let password;
      try { password = await setGeneratedPasswordIfNeeded(this.deps.repo); }
      catch (error) {
        if (!next.enabled) await this.turnOff();
        throw error;
      }
      this.restore();
      return password;
    });
  }

  login(password: string, throttleKey: string, origin: string | null, userAgent: string) {
    // Serialize session creation with consent and revocation. A slow password
    // check must not create a new trusted session after the switch is turned off.
    return this.serial(async () => {
      const { address, phase } = this.status();
      if (!origin || origin !== address || phase !== "online" || !await this.checkOwner()) return null;
      return loginAccount("", password, throttleKey, browserLabel(userAgent));
    });
  }

  clearPasswordIfOff() {
    return this.serial(async () => {
      if (this.config?.enabled) return false;
      await clearSingleUserPassword();
      return true;
    });
  }

  disable() { return this.serial(() => this.turnOff()); }

  private async turnOff() {
    try {
      if (this.config?.enabled) this.store({ ...this.config, enabled: false });
    } finally {
      // Even a read-only volume must not leave a running bridge exposed.
      if (this.config) this.config.enabled = false;
      try { await this.shutdown(); }
      finally { await revokeRemoteBrowsers(this.deps.repo); }
    }
  }

  async shutdown() {
    this.generation++;
    this.pairing.clear();
    clearTimeout(this.retryTimer);
    this.phase = "off";
    const live = this.live;
    this.live = null;
    await live?.dismiss();
  }

  issuePairing() {
    return this.serial(async () => {
      const { address, phase } = this.status();
      const owner = await this.checkOwner();
      if (!address || phase !== "online" || !owner?.passwordHash) throw new Error("unavailable");
      return this.pairing.issue(address, owner.passwordHash);
    });
  }

  pairingStatus() { return this.pairing.status(); }

  cancelPairing(key: string) {
    return this.serial(async () => this.pairing.clear(key));
  }

  pair(code: string, origin: string, userAgent: string) {
    return this.serial(async () => {
      const { address, phase } = this.status();
      const owner = await this.checkOwner();
      if (address !== origin || phase !== "online" || !owner?.passwordHash ||
          !this.pairing.take(code, origin, owner.passwordHash)) return null;
      const cookie = await createLoginSession(DEFAULT_ACCOUNT_ID, browserLabel(userAgent));
      if ((await this.deps.repo.getAccountById(DEFAULT_ACCOUNT_ID))?.passwordHash !== owner.passwordHash) {
        await logoutSession(cookie);
        return null;
      }
      this.pairing.confirm(code);
      return cookie;
    });
  }
}

// Next bundles instrumentation, route handlers and Server Components separately.
export function remoteAccess() {
  if (!supportsRemoteAccess()) return null;
  const app = globalThis as typeof globalThis & { [RUNTIME]?: RemoteAccess };
  if (!app[RUNTIME]) {
    const service = new RemoteAccess({
      directory: path.join(process.env.MEDIA_TRACK_DATA_DIR!, "remote-access"),
      port: Number(process.env.PORT || 3000),
      repo: getWorkflowRepository(),
    });
    app[RUNTIME] = service;
    process.once("SIGTERM", () => { void service.shutdown().catch(() => {}); });
    service.restore();
  }
  return app[RUNTIME]!;
}
