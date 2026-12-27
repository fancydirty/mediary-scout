export const CHUNK_RELOAD_KEY = "mediary.error.chunkReloadAt";
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export function isStaleBuildError(error: Error | null | undefined): boolean {
  if (!error) return false;
  const hay = `${error.name ?? ""} ${error.message ?? ""}`;
  return /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Failed to find Server Action|Server Action(?:\s+["'][^"']*["'])?\s+was not found on the server/i.test(hay);
}

type ReloadMark = { signature: string; at: number };

function buildReloadSignature(error: Error, pathname: string): string {
  const message = (error.message ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  return `${pathname}|${error.name ?? "Error"}:${message}`;
}

function readReloadMark(raw: string | null): ReloadMark | null {
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const at = Number(raw);
    return Number.isFinite(at) && at > 0 ? { signature: "", at } : null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadMark>;
    if (typeof parsed.signature === "string" && typeof parsed.at === "number" && Number.isFinite(parsed.at) && parsed.at > 0) {
      return { signature: parsed.signature, at: parsed.at };
    }
  } catch {
    // Ignore malformed marks.
  }
  return null;
}

function resolveSessionStorage(
  explicit?: Pick<Storage, "getItem" | "setItem"> | null,
): Pick<Storage, "getItem" | "setItem"> | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function clearStaleBuildReloadMark(
  storage?: Pick<Storage, "removeItem"> | null,
): void {
  try {
    const target = storage === undefined
      ? (typeof window !== "undefined" ? window.sessionStorage : null)
      : storage;
    target?.removeItem(CHUNK_RELOAD_KEY);
  } catch {
    // Storage may be unavailable in private or sandboxed contexts.
  }
}

export function tryReloadOnceForStaleBuild(
  error: Error | null | undefined,
  options?: {
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
    reload?: () => void;
    now?: number;
    pathname?: string;
  },
): boolean {
  if (!error || !isStaleBuildError(error)) return false;
  const storage = resolveSessionStorage(options?.storage);
  if (!storage) return false;
  const reload = options?.reload ?? (() => {
    if (typeof window !== "undefined") window.location.reload();
  });
  const now = options?.now ?? Date.now();
  const pathname = options?.pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const signature = buildReloadSignature(error, pathname);
  try {
    const prev = readReloadMark(storage.getItem(CHUNK_RELOAD_KEY));
    if (prev) {
      if (prev.signature === signature) return false;
      if (now - prev.at < CHUNK_RELOAD_COOLDOWN_MS) return false;
    }
    storage.setItem(CHUNK_RELOAD_KEY, JSON.stringify({ signature, at: now }));
  } catch {
    return false;
  }
  reload();
  return true;
}
