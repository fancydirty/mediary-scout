import { isHostEndpointKind, parseHostEndpoints, type HostEndpointKind } from "@media-track/workflow/sync";

const path = "/api/sync/host-endpoints";
const preferenceKey = "mediary.host-entrance";
let memoryPreference: { scope: string; kind: HostEndpointKind } | null = null;

/** One browser-local choice. Never leave a URL or a previous partition's
 * preference in browser storage. Desktop persistence lives in the sealed seat. */
export function hostPreference(scope: string | null): HostEndpointKind | undefined {
  if (!scope) {
    memoryPreference = null;
    try { localStorage.removeItem(preferenceKey); } catch { /* Private browsing may deny storage. */ }
    return;
  }
  try {
    const raw = localStorage.getItem(preferenceKey);
    if (raw) {
      const [owner, kind, extra] = raw.split(":");
      if (scope === owner && extra === undefined && isHostEndpointKind(kind)) {
        memoryPreference = null;
        return kind;
      }
      memoryPreference = null;
      localStorage.removeItem(preferenceKey);
      return;
    }
  } catch { /* Private browsing may deny storage. */ }
  if (memoryPreference?.scope === scope) return memoryPreference.kind;
  memoryPreference = null;
}

export function rememberHostPreference(scope: string, kind: HostEndpointKind) {
  try {
    localStorage.setItem(preferenceKey, scope + ":" + kind);
    memoryPreference = null;
  } catch {
    memoryPreference = { scope, kind };
  }
}

export async function loadHostLinks(scope: string, signal: AbortSignal) {
  try {
    const res = await fetch(path, { cache: "no-store", credentials: "same-origin", redirect: "error", signal,
      headers: { "X-Mediary-View": scope } });
    if (!res.ok) return null;
    const result = await res.json();
    if (signal.aborted) return null;
    return { endpoints: parseHostEndpoints(result.endpoints),
      preferred: isHostEndpointKind(result.preferred) ? result.preferred : undefined };
  } catch { return null; }
}

export async function rememberDesktopEndpoint(scope: string, kind: HostEndpointKind) {
  const res = await fetch(path, { method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
    headers: { "X-Mediary-View": scope, "X-Mediary-Endpoint-Kind": kind } });
  return res.ok;
}
