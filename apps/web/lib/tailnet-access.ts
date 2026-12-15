import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { normalizeEmbyOrigin } from "./emby-endpoints";
import { isDemoMode } from "./demo-mode";
import { resolveIsDesktop } from "./playback-mode";
import {
  authorizeRemoteRequest,
  BrowserPairing,
  browserLabel,
  revokeRemoteBrowsers,
  setGeneratedPasswordIfNeeded,
} from "./remote-identity";
import { openRemoteIngress } from "./remote-ingress";
import { TAILNET_DEVICE_PREFIX } from "./request-boundary";
import { canManageCinema } from "./sync/access";
import type { TailnetPath } from "./tailnet-media";
import {
  createLoginSession,
  getWorkflowRepository,
  loginAccount,
  logoutSession,
  resolveSessionAccountId,
} from "./workflow-runtime";

type Phase = "off" | "starting" | "login" | "approval" | "online" | "needs-https" | "reconnecting" | "error";
type Config = { enabled: boolean; https: boolean; lan?: string };
type State = { phase: Phase; authUrl?: string; address?: string; canHttps?: boolean };
export interface TailnetStatus extends Config, State {
  lastPath?: TailnetPath;
}
const SERVICE = Symbol.for("mediary.tailnet.v1");
const owner = DEFAULT_ACCOUNT_ID;

export function supportsTailnet() {
  return (
    process.env.MEDIA_TRACK_TAILNET === "1" &&
    !!process.env.MEDIA_TRACK_DATA_DIR &&
    !!process.env.MEDIA_TRACK_TAILNET_BIN &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    !resolveIsDesktop() &&
    !isDemoMode()
  );
}

// Validate the narrow helper protocol before a control URL can reach a browser.
// No opaque SDK errors, identity files, peer addresses or tokens are logged.
export function decodeTailnetState(line: string, https: boolean): State {
  const data = JSON.parse(line) as State;
  switch (data.phase) {
    case "starting":
    case "approval":
    case "needs-https":
      return { phase: data.phase };
    case "login":
      if (data.authUrl && /^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]{8,128}$/.test(data.authUrl))
        return { phase: "login", authUrl: data.authUrl };
      break;
    case "reconnecting":
    case "online": {
      if (data.phase === "reconnecting" && !data.address) return { phase: "reconnecting" };
      const address = normalizeEmbyOrigin(data.address, "tailscale");
      if (address && address.startsWith(https ? "https://" : "http://") && address === data.address)
        return { phase: data.phase, address, canHttps: data.canHttps === true };
      break;
    }
  }
  throw new Error("Unexpected Tailscale state");
}

interface Deps {
  repo: WorkflowRepository;
  port: number;
  binary: string;
  directory: string;
  start?: (binary: string, dir: string) => ChildProcessWithoutNullStreams;
  ingress?: typeof openRemoteIngress;
}
function startHelper(binary: string, dir: string) {
  // Deliberately exclude the host's TS_AUTHKEY, credentials and account setup.
  return spawn(binary, [], {
    env: { HOME: dir, PATH: "/usr/bin:/bin", NODE_ENV: "production" },
    stdio: ["pipe", "pipe", "pipe"],
  });
}
function restoreConfig(file: string): Config {
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as Config;
    if (typeof c.enabled !== "boolean" || typeof c.https !== "boolean")
      throw new Error("Invalid Tailscale configuration");
    const lan = normalizeEmbyOrigin(c.lan, "lan");
    return { enabled: c.enabled, https: c.https, ...(lan && { lan }) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { enabled: false, https: false };
    throw e;
  }
}

export class TailnetAccess {
  private config: Config;
  private state: State = { phase: "off" };
  private readonly file: string;
  private readonly pairing = new BrowserPairing();
  private pending: Promise<void> = Promise.resolve();
  private generation = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private active?: { stop(): Promise<void> } | undefined;
  private last?: { path: TailnetPath; at: number } | undefined;

  constructor(private readonly deps: Deps) {
    this.file = path.join(deps.directory, "access.json");
    this.config = restoreConfig(this.file);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const result = this.pending.then(op);
    this.pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private store(next: Config) {
    mkdirSync(this.deps.directory, { recursive: true, mode: 0o700 });
    const tmp = this.file + "." + randomBytes(6).toString("hex");
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    try {
      renameSync(tmp, this.file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    this.config = next;
  }

  status(): TailnetStatus {
    return {
      ...this.config,
      ...this.state,
      ...(this.state.phase === "online" &&
        this.last &&
        Date.now() - this.last.at < 90000 && { lastPath: this.last.path }),
    };
  }
  private async authorized() {
    const user = await this.deps.repo.getAccountById(owner);
    return user?.passwordHash && (await canManageCinema(owner, this.deps.repo)) ? user : null;
  }
  async reconcile() {
    return this.serial(async () => {
      if (this.config.enabled && !(await this.authorized())) await this.turnOff();
      return this.status();
    });
  }

  restore() {
    if (!this.config.enabled || this.active || this.state.phase === "starting") return;
    clearTimeout(this.retry);
    const gen = ++this.generation;
    this.state = { phase: "starting" };
    void this.connect(gen).catch(() => {
      if (gen !== this.generation || !this.config.enabled) return;
      this.state = { phase: "error" };
      this.retry = setTimeout(() => this.restore(), Math.min(120000, 3000 * 2 ** this.failures++));
      this.retry.unref?.();
    });
  }

  private async connect(gen: number) {
    const current = () => this.config.enabled && gen === this.generation;
    await this.reconcile();
    if (!current()) return;
    const { directory, binary, port } = this.deps;
    const secret = randomBytes(32).toString("base64url");
    const https = this.config.https;
    const gate = await (this.deps.ingress ?? openRemoteIngress)({
      hostname: () => (this.state.address ? new URL(this.state.address).hostname : undefined),
      port,
      tailnet: { secret, protocol: https ? "https" : "http" },
      authorize: async (req) => {
        if (!current() || !this.online()) return false;
        if (!(await this.authorized())) {
          await this.reconcile();
          return false;
        }
        const allowed = await authorizeRemoteRequest(
          req,
          async (cookie) => (await resolveSessionAccountId(cookie, "tailscale")) === owner,
        );
        if (!current() || !this.online()) return false;
        if (allowed === true) this.last = { path: req.headers["x-mediary-path"] as TailnetPath, at: Date.now() };
        return allowed;
      },
    });
    if (!current()) {
      await gate.close();
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = (this.deps.start ?? startHelper)(binary, directory);
    } catch (e) {
      await gate.close();
      throw e;
    }
    const closed = new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
    child.stderr.resume();
    child.stdin.on("error", () => {
      child.kill();
    });
    const control = createInterface({ input: child.stdout });
    const stop = async () => {
      control.close();
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      kill.unref?.();
      try {
        await Promise.all([gate.close(), closed]);
      } finally {
        clearTimeout(kill);
      }
    };
    const active = { stop };
    this.active = active;
    let address: string | undefined;
    control.on("line", (line) => {
      if (!current()) return;
      try {
        const next = decodeTailnetState(line, https);
        if (next.address) {
          if (address && address !== next.address) throw new Error("private address changed");
          address = next.address;
          this.failures = 0;
        } else this.pairing.clear();
        this.state = next;
      } catch {
        this.state = { phase: "error" };
        child.kill();
      }
    });
    child.stdin.write(
      JSON.stringify({ directory: path.join(directory, "node"), port: gate.port, secret, https }) + "\n",
    );
    await closed;
    if (this.active === active) this.active = undefined;
    await gate.close();
    if (current()) throw new Error("Tailscale helper stopped");
  }

  enable(origin: string, https = false) {
    return this.serial(async () => {
      const lan = normalizeEmbyOrigin(origin, "lan");
      if (!lan || !(await canManageCinema(owner, this.deps.repo))) throw new Error("Host required");
      const retry = this.config.enabled && this.config.https === https;
      if (retry && (this.active || this.state.phase === "starting")) return null;
      if (https && !this.config.https && !this.state.canHttps) throw new Error("Enable HTTPS in Tailscale first");
      const previous = this.config;
      if (this.active || this.config.enabled) await this.shutdown();
      if (!retry) await revokeRemoteBrowsers(this.deps.repo, undefined, true);
      const localOnly = /^(?:localhost$|.*\.localhost$|127\.|\[::1\]$)/.test(new URL(lan).hostname);
      this.store({ enabled: true, https, ...(!localOnly && { lan }) });
      try {
        const password = await setGeneratedPasswordIfNeeded(this.deps.repo);
        this.restore();
        return password;
      } catch (e) {
        this.store({ ...previous, enabled: false });
        throw e;
      }
    });
  }

  async shutdown() {
    this.generation++;
    clearTimeout(this.retry);
    this.pairing.clear();
    this.last = undefined;
    this.state = { phase: "off" };
    const active = this.active;
    this.active = undefined;
    await active?.stop();
  }
  private async turnOff() {
    try {
      if (this.config.enabled) this.store({ ...this.config, enabled: false });
    } finally {
      this.config.enabled = false;
      try {
        await this.shutdown();
      } finally {
        await revokeRemoteBrowsers(this.deps.repo, undefined, true);
      }
    }
  }
  disable() {
    return this.serial(() => this.turnOff());
  }
  whileDisabled(run: () => Promise<boolean>) {
    return this.serial(async () => !this.config.enabled && run());
  }

  private online(origin?: string | null) {
    return (
      this.config.enabled &&
      (this.state.phase === "online" || this.state.phase === "reconnecting") &&
      !!this.state.address &&
      (origin === undefined || this.state.address === origin)
    );
  }
  login(password: string, throttleKey: string, origin: string | null, agent: string) {
    return this.serial(async () => {
      if (!origin || !this.online(origin) || !(await this.authorized())) return null;
      return loginAccount("", password, throttleKey, TAILNET_DEVICE_PREFIX + browserLabel(agent));
    });
  }
  issuePairing() {
    return this.serial(async () => {
      const user = await this.authorized();
      if (!this.online() || !user?.passwordHash) throw new Error("Not available");
      return this.pairing.issue(this.state.address!, user.passwordHash);
    });
  }
  pairingStatus() {
    return this.pairing.status();
  }
  cancelPairing(key: string) {
    return this.serial(async () => this.pairing.clear(key));
  }
  pair(code: string, origin: string, agent: string) {
    return this.serial(async () => {
      const user = await this.authorized();
      if (!this.online(origin) || !user?.passwordHash || !this.pairing.take(code, origin, user.passwordHash))
        return null;
      const signed = await createLoginSession(owner, TAILNET_DEVICE_PREFIX + browserLabel(agent));
      if (!this.online(origin) || (await this.authorized())?.passwordHash !== user.passwordHash) {
        await logoutSession(signed);
        return null;
      }
      this.pairing.confirm(code);
      return signed;
    });
  }
}

export function tailnetAccess() {
  if (!supportsTailnet()) return null;
  const g = globalThis as typeof globalThis & { [SERVICE]?: TailnetAccess };
  if (!g[SERVICE]) {
    const service = new TailnetAccess({
      repo: getWorkflowRepository(),
      port: Number(process.env.PORT || 3000),
      binary: process.env.MEDIA_TRACK_TAILNET_BIN!,
      directory: path.join(process.env.MEDIA_TRACK_DATA_DIR!, "tailnet"),
    });
    g[SERVICE] = service;
    process.once("SIGTERM", () => {
      void service.shutdown().catch(() => {});
    });
    service.restore();
  }
  return g[SERVICE]!;
}
