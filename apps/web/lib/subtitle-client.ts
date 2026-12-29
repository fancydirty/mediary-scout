import { installationNonce } from "@media-track/workflow/sync";

type Payload = { pending?: number | boolean; requestId?: string; code?: string };

// Decode complete UTF-8 lines only. A closed stream without a final page is
// a dropped response, never a signal to erase already selectable candidates.
export async function readSubtitlePages<T extends Payload>(response: Response, progress: (page: T) => void) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
    return await response.json() as T;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("subtitle_stream_interrupted");
      const lines = (rest + chunk.value).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const page: T = JSON.parse(line);
        if (!page.pending) return page;
        progress(page);
      }
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", abort);
    resolve();
  }, 1100);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
});

export function pendingSubtitleRequest(storageKey: string) {
  try { return window.sessionStorage.getItem(storageKey); } catch { return null; }
}

export async function subtitleImportResponse<T extends Payload>(storageKey: string, list: string,
  path: string, init: RequestInit, headers: Headers, signal: AbortSignal, recover: boolean, checking: () => void): Promise<{ response: Response; data: T }> {
  const existingPending = pendingSubtitleRequest(storageKey);
  if (!recover && existingPending) {
    const recovered = await subtitleImportResponse<T>(storageKey, list, path, init, headers, signal, true, checking);
    if (recovered.data.code !== "missing_receipt") return recovered;
  }
  const id = recover ? existingPending : installationNonce();
  if (!id) throw new Error("missing_receipt");
  const read = () => fetch(list + "&requestId=" + encodeURIComponent(id), { headers, signal, cache: "no-store" });
  const done = (response: Response, data: T) => {
    try { if (pendingSubtitleRequest(storageKey) === id) window.sessionStorage.removeItem(storageKey); } catch { /* storage disabled */ }
    return { response, data };
  };
  const isTerminalCode = (data: T) => Boolean(data.code && !data.pending);
  if (!recover) {
    try { window.sessionStorage.setItem(storageKey, id); } catch { /* The in-memory id remains usable. */ }
    headers.set("X-Mediary-Subtitle-Request", id);
    try {
      const response = await fetch(path, { ...init, headers, signal, cache: "no-store" });
      const data = await response.json() as T;
      if (!data.pending && (response.status < 500 || isTerminalCode(data))) return done(response, data);
    } catch { signal.throwIfAborted(); }
  }
  checking();
  // After a possible commit, only GET the original receipt, including on a
  // remount. Never resend the import body or post an offline duplicate.
  for (let round = 0; round < 65; round++) {
    if (round) await wait(signal);
    try {
      const response = await read();
      const data = await response.json() as T;
      if (data.code === "missing_receipt" && round < 8) continue;
      if (data.pending || (response.status >= 500 && !isTerminalCode(data))) continue;
      if (response.ok && data.requestId !== id) throw new Error("wrong_receipt");
      return done(response, data);
    } catch { signal.throwIfAborted(); }
  }
  throw new Error("subtitle_receipt_pending");
}
