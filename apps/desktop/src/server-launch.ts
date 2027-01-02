import net from "node:net";
import path from "node:path";

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

export function buildServerEnv(input: {
  port: number;
  sqlitePath: string;
  baseEnv: NodeJS.ProcessEnv;
  packaged?: boolean;
  appVersion?: string;
}): NodeJS.ProcessEnv {
  const base = { ...input.baseEnv };
  if (input.packaged) {
    delete base.MEDIARY_SYNC_URL;
    delete base.LEASE_PUBLIC_KEYS;
    delete base.MEDIARY_SYNC_TEST_BUILD;
  }
  return {
    // Real-product adapter DEFAULTS (mirror the container's docker-compose env) so a
    // fresh desktop is ready for real integrations rather than fake data. Resource
    // patrols require an installed source. The launching shell can override these
    // defaults via baseEnv (e.g. MEDIA_TRACK_STORAGE_ADAPTER=fake).
    // storage=115 is "live storage mode"; the actual brand (115/quark/guangya) is
    // resolved per-drive from the DB. agent=vercel-ai is required whenever storage=115
    // or workflow=connector (validateRuntimeConfig); the LLM model is built lazily from
    // per-account DB settings, so a keyless/driveless desktop still BOOTS and idles.
    MEDIA_TRACK_SEARCH_PROVIDER: "tmdb",
    MEDIA_TRACK_WORKFLOW_ADAPTER: "connector",
    MEDIA_TRACK_STORAGE_ADAPTER: "115",
    MEDIA_TRACK_AGENT_ADAPTER: "vercel-ai",
    // Personal desktop machines frequently route public domains through Surge / Clash / Mihomo
    // Fake-IP (198.18.0.0/15); safe-external-url still blocks all private/LAN literals & local names.
    MEDIARY_ALLOW_PROXY_FAKE_IP: "1",
    ...base,
    // Desktop-ESSENTIAL keys — always win over baseEnv (a stray env must never
    // redirect the DB path or the chosen port, or break the spawned-as-Node contract).
    ELECTRON_RUN_AS_NODE: "1",
    HOSTNAME: "127.0.0.1",
    PORT: String(input.port),
    MEDIA_TRACK_SQLITE_PATH: input.sqlitePath,
    MEDIA_TRACK_DATA_DIR: path.dirname(input.sqlitePath),
    // Desktop shell identity, including desktop-specific update handling.
    MEDIA_TRACK_DESKTOP: "1",
    MEDIARY_SYNC_DESKTOP_PIPE: "1",
    ...(input.appVersion ? { MEDIA_TRACK_APP_VERSION: input.appVersion } : {}),
  };
}

export async function waitForHealthy(input: { probe: () => Promise<boolean>; timeoutMs: number; intervalMs: number }): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    let ok = false;
    try {
      ok = await input.probe();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() >= deadline) throw new Error("server health check timed out");
    await new Promise((r) => setTimeout(r, input.intervalMs));
  }
}

/** An HTTP probe against the loopback server root; any non-5xx status = healthy. */
export function httpProbe(url: string): () => Promise<boolean> {
  return async () => {
    try {
      const res = await fetch(url);
      return res.status >= 200 && res.status < 500;
    } catch {
      return false;
    }
  };
}

/** Resolve the Next standalone entry: packaged → resources/app path; dev → local build. */
export function resolveServerEntry(input: { isPackaged: boolean; resourcesPath: string; repoRoot: string }): string {
  return input.isPackaged
    ? `${input.resourcesPath}/app/apps/web/server.js`
    : `${input.repoRoot}/apps/web/.next/standalone/apps/web/server.js`;
}

/**
 * On packaged macOS builds, spawning the main GUI executable with ELECTRON_RUN_AS_NODE=1
 * causes LaunchServices to register the background Next.js child as a second Foreground
 * Dock app ("exec" terminal icon). Spawning the bundled LSUIElement Helper executable
 * keeps the exact same Electron-as-Node runtime/ABI while suppressing the stray Dock icon.
 */
export function resolveServerExecutable(input: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  existsSync: (filePath: string) => boolean;
}): string {
  if (input.platform !== "darwin" || !input.isPackaged) return input.execPath;
  const base = path.posix.basename(input.execPath);
  const helper = path.posix.resolve(
    path.posix.dirname(input.execPath),
    "..",
    "Frameworks",
    `${base} Helper.app`,
    "Contents",
    "MacOS",
    `${base} Helper`,
  );
  return input.existsSync(helper) ? helper : input.execPath;
}
