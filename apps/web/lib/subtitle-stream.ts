import { subtitleMessages } from "./subtitle-service";

export type SubtitleProgress = (page: { candidates: unknown[]; pending: number }) => void;

// Same authenticated route and final JSON contract for old callers. This is
// a bounded browser response, never an open connection to the Sync Worker.
export function subtitleSearchResponse(stream: boolean, signal: AbortSignal,
  search: (signal: AbortSignal, progress?: SubtitleProgress) => Promise<Response>) {
  if (!stream) return search(signal);
  const cancel = new AbortController();
  const bound = AbortSignal.any([signal, cancel.signal]);
  const bytes = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown, allowAborted = false) => {
        if (cancel.signal.aborted) return;
        if (!bound.aborted || allowAborted) controller.enqueue(bytes.encode(JSON.stringify(value) + "\n"));
      };
      try {
        const final = await search(bound, send);
        const payload = await final.json() as { code?: unknown };
        send(payload, payload?.code === "partition_changed");
      } catch {
        if (signal.aborted && !cancel.signal.aborted) {
          send({ ok: false, code: "partition_changed", error: subtitleMessages.partition_changed }, true);
        } else {
          send({ ok: false, code: "source_failed", error: subtitleMessages.source_failed });
        }
      } finally {
        if (!cancel.signal.aborted) controller.close();
      }
    },
    cancel() { cancel.abort(); },
  }), { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "private, no-store, no-transform",
    "X-Accel-Buffering": "no" } });
}
