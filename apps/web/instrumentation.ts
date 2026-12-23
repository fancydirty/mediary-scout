/**
 * Next.js instrumentation: runs once when the server process starts. We use it
 * to start the in-process queue worker so that a browser "获取" click actually
 * runs the workflow end-to-end (claim → run → persist → UI updates) without any
 * external poke. Node runtime only — the Edge runtime can't run the workflow.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  // Opt-in outbound proxy: Node's built-in fetch (undici) ignores HTTP_PROXY /
  // HTTPS_PROXY on its own, so a self-hoster behind the GFW who sets them in
  // docker-compose still couldn't reach api.themoviedb.org directly (#68).
  // Install the env-driven dispatcher FIRST (before any outbound fetch) so TMDB /
  // PanSou / Prowlarr calls honor the proxy. No proxy env → installs nothing.
  const { configureHttpProxyFromEnv } = await import("./lib/http-proxy");
  const proxy = configureHttpProxyFromEnv();
  if (proxy.enabled) {
    console.log(`[instrumentation] outbound proxy enabled via env (${proxy.proxyDisplay})`);
  }
  // Fail fast + loud on a runtime misconfig (e.g. MEDIA_TRACK_AGENT_ADAPTER=real)
  // instead of booting a worker that can never drain the queue. Throwing here
  // aborts startup with a clear reason.
  const { validateRuntimeConfig } = await import("@media-track/workflow");
  validateRuntimeConfig(process.env);

  console.log("[instrumentation] register() — running startup migrations + worker");
  const { runStartupMigrations } = await import("./lib/workflow-runtime");
  await runStartupMigrations();
  const { startBackgroundWorker } = await import("./lib/background-worker");
  startBackgroundWorker();
  const { startChannelSupervisor } = await import("./lib/channel-supervisor");
  startChannelSupervisor();
  // A broken or offline optional tunnel must never prevent local access.
  if (process.env.MEDIA_TRACK_PROXY_ORIGIN) {
    try {
      await (await import("./lib/proxy-ingress")).startProxyIngress();
    } catch {
      console.warn("[proxy-ingress] Could not start the dedicated HTTPS proxy upstream");
    }
  }
  if (process.env.MEDIA_TRACK_REMOTE_ACCESS === "1") {
    try {
      (await import("./lib/remote-access")).remoteAccess();
    } catch {
      console.warn("[remote-access] Could not restore the local access configuration");
    }
  }
  if (process.env.MEDIA_TRACK_TAILNET === "1") {
    try {
      (await import("./lib/tailnet-access")).tailnetAccess();
    } catch {
      console.warn("[tailnet] Could not restore the private connection");
    }
  }
}
