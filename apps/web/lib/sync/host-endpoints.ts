import { resolveAndValidateEndpointUrl, type LlmDnsLookup } from "@media-track/workflow";
import { hostEndpointOrigin, parseHostEndpoints, type HostEndpoint, type HostEndpointKind } from "@media-track/workflow/sync";
import { readModelStatus } from "../llm-providers";
import type { RemoteStatus } from "../remote-access";
import { advertisedLanOrigin } from "../remote-identity";
import type { TailnetStatus } from "../tailnet-access";

interface Entrances {
  remote?: RemoteStatus | null;
  tailnet?: TailnetStatus | null;
  lan?: string | null | undefined;
  proxy?: string | undefined;
}

/** Only the installation's own ingress configuration is authoritative. Never
 * derive a published address from a browser Host or forwarded header. */
export async function collectHostEndpoints({ remote, tailnet, lan, proxy }: Entrances, lookupImpl?: LlmDnsLookup) {
  const endpoints: HostEndpoint[] = [];
  function add(kind: HostEndpointKind, raw?: string | null, reconnecting = false) {
    const origin = hostEndpointOrigin(kind, raw);
    if (origin && !endpoints.some(e => e.origin === origin)) endpoints.push({ kind, origin, ...(reconnecting && { reconnecting: true }) });
  }
  if (remote?.enabled === true && (remote.phase === "online" || remote.phase === "reconnecting")) {
    add("opentunnel", remote.address, remote.phase === "reconnecting");
  }
  if (tailnet?.enabled === true && (tailnet.phase === "online" || tailnet.phase === "needs-https")) {
    if (tailnet.phase === "online" && tailnet.address?.startsWith(tailnet.https ? "https://" : "http://")) {
      add("tailscale", tailnet.address);
    }
    if (tailnet.ipAddress?.startsWith("http://")) add("tailscale", tailnet.ipAddress);
  }
  for (const raw of [lan, remote?.enabled ? remote.lan : null, tailnet?.enabled ? tailnet.lan : null]) {
    const origin = advertisedLanOrigin(raw);
    if (!hostEndpointOrigin("lan", origin)) continue;
    add("lan", origin);
    break;
  }
  // Only a DNS check, no probe of the site or its login page. Mixed, private
  // or unverifiable answers withdraw this entry without suppressing the rest.
  const origin = hostEndpointOrigin("proxy", proxy);
  if (origin) {
    const check = await readModelStatus(resolveAndValidateEndpointUrl(origin, {
      requireHttps: true, blockPrivateAndLoopback: true, ...(lookupImpl && { lookupImpl }),
    }));
    if (check?.ok && check.scope === "public") add("proxy", origin);
  }
  return parseHostEndpoints(endpoints);
}

export async function localHostEndpoints(requestLan?: string | null) {
  const remote = process.env.MEDIA_TRACK_REMOTE_ACCESS === "1"
    ? await import("../remote-access").then(m => m.remoteAccess()?.status() ?? null).catch(() => null) : null;
  const tailnet = process.env.MEDIA_TRACK_TAILNET === "1"
    ? await import("../tailnet-access").then(m => m.tailnetAccess()?.status() ?? null).catch(() => null) : null;
  const list = await collectHostEndpoints({ remote, tailnet, lan: process.env.MEDIA_TRACK_LAN_ORIGIN, proxy: process.env.MEDIA_TRACK_PROXY_ORIGIN });
  // A direct LAN browser can copy its own current URL even on a fresh NAS.
  // The publishing path has no request context and cannot persist this hint.
  const origin = hostEndpointOrigin("lan", advertisedLanOrigin(requestLan));
  if (origin && !list.some(e => e.kind === "lan")) list.push({ kind: "lan", origin });
  return parseHostEndpoints(list);
}
