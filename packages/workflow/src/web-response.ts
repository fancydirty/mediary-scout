type BoundedByteSource = Pick<Response, "headers" | "arrayBuffer"> & { body?: ReadableStream<Uint8Array> | null };

/** Only an identity-encoded length can bound decoded bytes. */
export function declaredByteLength(headers: Pick<Headers, "get">): number | null {
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return null;
  const raw = headers.get("content-length");
  if (!raw || !/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return Number.isSafeInteger(size) ? size : null;
}

/** Web-only body read, without relying on newer Response.bytes support. */
export async function readResponseBytes(response: BoundedByteSource, maxBytes: number, options?: {
  allowSizedControl?: boolean; signal?: AbortSignal;
}): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid response size limit");
  const length = declaredByteLength(response.headers);
  const body = response.body;
  const tooLarge = () => new RangeError("Response body exceeds its size limit");
  if (length !== null && length > maxBytes) {
    void body?.cancel?.().catch(() => undefined);
    throw tooLarge();
  }
  if (typeof body?.getReader !== "function") {
    // Never buffer a subtitle without a streaming bound. Old native adapters
    // may expose already-buffered control responses with an identity length.
    if (!options?.allowSizedControl || length === null) throw new TypeError("Bounded response requires a streaming transport or a sized control body");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== length) throw tooLarge();
    return bytes;
  }
  const reader = body.getReader();
  const signal = options?.signal;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    let total = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      if (signal?.aborted) throw signal.reason;
      const { value, done } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) throw tooLarge();
      chunks.push(value);
    }
    if (signal?.aborted) throw signal.reason;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
