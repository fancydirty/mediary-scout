import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { normalizeEmbyOrigin } from "./emby-endpoints";
import { isDemoMode } from "./demo-mode";
import { resolveIsDesktop } from "./playback-mode";
import { advertisedLanOrigin } from "./remote-identity";
import { openRemoteIngress } from "./remote-ingress";
import { canManageRemoteAccess } from "./sync/access";
import { managedFor } from "./sync/v2-access";
import type { TailnetPath } from "./tailnet-media";
import { getWorkflowRepository } from "./workflow-runtime";

type Phase = "off" | "starting" | "login" | "approval" | "online" | "needs-https" | "reconnecting" | "error";
type Config = { enabled: boolean; https: boolean; lan?: string };
type State = { phase: Phase; authUrl?: string; address?: string; ipAddress?: string; canHttps?: boolean };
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
      return { phase: data.phase };
    case "login":
      if (data.authUrl && /^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]{8,128}$/.test(data.authUrl))
        return { phase: "login", authUrl: data.authUrl };
      break;
    case "needs-https":
    case "reconnecting":
    case "online": {
      const { address, ipAddress, phase } = data;
      if (ipAddress !== undefined && (!ipAddress?.startsWith("http://") ||
          normalizeEmbyOrigin(ipAddress, "tailscale") !== ipAddress)) break;
      if (address !== undefined && (!address?.startsWith(https ? "https://" : "http://") ||
          normalizeEmbyOrigin(address, "tailscale") !== address)) break;
      if (phase === "needs-https" && (!https || address)) break;
      if (phase === "online" && !address || !https && ipAddress && address !== ipAddress) break;
      return { phase, ...(ipAddress && { ipAddress }), ...(address && { address }), canHttps: data.canHttps === true };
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
    const lan = advertisedLanOrigin(c.lan);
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
      ...((this.state.address || this.state.ipAddress) &&
        this.last &&
        Date.now() - this.last.at < 90000 && { lastPath: this.last.path }),
    };
  }
  private async authorized() {
    return !!await this.deps.repo.getAccountById(owner) && await canManageRemoteAccess(owner, this.deps.repo);
  }
  private setState(next: State) {
    const prior = this.state;
    this.state = next;
    if (prior.phase !== next.phase || prior.address !== next.address || prior.ipAddress !== next.ipAddress) {
      managedFor(this.deps.repo)?.hostEndpointsChanged();
    }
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
    this.setState({ phase: "starting" });
    void this.connect(gen).catch(() => {
      if (gen !== this.generation || !this.config.enabled) return;
      this.setState({ phase: "error" });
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
      port,
      tailnet: { secret, accepts: origin => current() &&
        (origin === this.state.ipAddress || origin === this.state.address) },
      authorize: async req => {
        if (!current()) return false;
        if (!await this.authorized()) {
          await this.reconcile();
          return false;
        }
        if (!current()) return false;
        this.last = { path: req.headers["x-mediary-route"] as TailnetPath, at: Date.now() };
        return true;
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
    control.on("line", (line) => {
      if (!current()) return;
      try {
        const next = decodeTailnetState(line, https);
        if (next.address || next.ipAddress) this.failures = 0;
        this.setState(next);
      } catch {
        this.setState({ phase: "error" });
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

  enable(origin: string | null, https = false) {
    return this.serial(async () => {
      const lan = advertisedLanOrigin(origin) ?? this.config.lan;
      if (!await this.authorized()) throw new Error("Host required");
      const retry = this.config.enabled && this.config.https === https;
      if (retry && (this.active || this.state.phase === "starting")) return;
      if (https && !this.config.https && !this.state.canHttps) throw new Error("Enable HTTPS in Tailscale first");
      const wasEnabled = this.config.enabled;
      this.store({ enabled: true, https, ...(lan && { lan }) });
      if (this.active || wasEnabled) await this.shutdown();
      this.restore();
    });
  }

  async shutdown() {
    this.generation++;
    clearTimeout(this.retry);
    this.last = undefined;
    this.setState({ phase: "off" });
    const active = this.active;
    this.active = undefined;
    await active?.stop();
  }
  private async turnOff() {
    try {
      if (this.config.enabled) this.store({ ...this.config, enabled: false });
    } finally {
      this.config.enabled = false;
      await this.shutdown();
    }
  }
  disable() {
    return this.serial(() => this.turnOff());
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
