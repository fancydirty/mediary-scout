import { authorizeRemoteRequest } from "./remote-identity";
import { normalizeAllowedHostname, openRemoteIngress } from "./remote-ingress";
import { isDemoMode } from "./demo-mode";
import { resolveIsDesktop } from "./playback-mode";
import { isProxyIngressConfigured } from "./request-boundary";
import { resolveSessionAccountId } from "./workflow-runtime";

export { isProxyIngressConfigured };

// Opt-in dedicated upstream. Never expose the application's LAN port to the proxy.
export async function startProxyIngress() {
  if (!isProxyIngressConfigured() || process.env.NEXT_PHASE === "phase-production-build" || isDemoMode() || resolveIsDesktop()) return;
  const origin = process.env.MEDIA_TRACK_PROXY_ORIGIN!.trim();
  const hostname = normalizeAllowedHostname(new URL(origin).hostname);
  const upstream = Number(process.env.PORT || 3000);
  const port = Number(process.env.MEDIA_TRACK_PROXY_PORT || 3301);
  if (origin !== "https://" + hostname || !Number.isInteger(port) || port < 1 || port > 65535 || port === upstream)
    throw new Error("Invalid proxy upstream");
  const scope = { remoteEntry: "proxy" as const, remoteOrigin: origin };
  const gate = await openRemoteIngress({
    hostname, port: upstream, proxy: { port, bind: process.env.MEDIA_TRACK_PROXY_BIND === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1" },
    authorize: req => authorizeRemoteRequest(req, async signed => !!await resolveSessionAccountId(signed, scope)),
  });
  process.once("SIGTERM", () => { void gate.close(); });
  return gate;
}
