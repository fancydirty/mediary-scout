const deadlineError = (name: "TimeoutError" | "AbortError", message: string): Error => Object.assign(new Error(message), { name });

/** Also works in native clients which lack AbortSignal.throwIfAborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason === undefined ? deadlineError("AbortError", "The operation was aborted") : signal.reason;
  }
}

type WebFetch = (url: string, init: RequestInit) => Promise<Response>;

function startDeadline(timeoutMs: number, external?: AbortSignal | null) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new RangeError("Invalid request timeout");
  const controller = new AbortController();
  const { signal } = controller;
  let reason: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (timer !== undefined) clearTimeout(timer);
    external?.removeEventListener("abort", onExternal);
  };
  const abort = (why: unknown) => {
    reason = why;
    close();
    controller.abort(why);
  };
  const onExternal = () => abort(external?.reason === undefined ? deadlineError("AbortError", "The operation was aborted") : external.reason);
  if (external?.aborted) onExternal();
  else {
    external?.addEventListener("abort", onExternal, { once: true });
    timer = setTimeout(() => abort(deadlineError("TimeoutError", "The operation was aborted due to timeout")), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  }
  return {
    signal, close,
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (signal.aborted) throw reason;
      let onAbort: () => void = () => undefined;
      try {
        // Some native fetch adapters either discard AbortSignal.reason or fail
        // to reject an in-progress body read when the request is aborted.
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        let pending: Promise<T>;
        try { pending = operation(); } catch (error) { pending = Promise.reject(error); }
        return await Promise.race([aborted, pending]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

/** One total deadline, including any response reads or native adapter work. */
export async function withRequestTimeout<T>(timeoutMs: number, external: AbortSignal | null | undefined,
  operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = startDeadline(timeoutMs, external);
  try {
    return await deadline.run(() => operation(deadline.signal));
  } finally {
    deadline.close();
  }
}

function cancelUnreadBody(response: Response): void {
  const body = response.body;
  if (body && !body.locked) {
    try { void body.cancel().catch(() => undefined); } catch { /* cancellation is best effort */ }
  }
}

export function withResponseBodyTimeout<T>(url: string, init: RequestInit, timeoutMs: number,
  read: (response: Response) => Promise<T>, transport: WebFetch = (target, request) => fetch(target, request)): Promise<T> {
  return withRequestTimeout(timeoutMs, init.signal, async signal => {
    const response = await transport(url, { ...init, signal });
    const cancel = () => cancelUnreadBody(response);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) throw signal.reason;
      return await read(response);
    } catch (error) {
      cancel();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  });
}

const RESPONSE_READS = new Set(["arrayBuffer", "blob", "bytes", "formData", "json", "text"]);

/** Like fetch, with a deadline spanning headers and buffered body methods.
 * Native streams rely on fetch's abort support. Use withResponseBodyTimeout
 * to bound a custom reader even if its transport ignores abort. */
export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const deadline = startDeadline(timeoutMs, init.signal);
  let pendingBranches = 1;
  const wrap = (response: Response): Response => {
    let finished = false;
    return new Proxy(response, { get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "clone") return () => {
        const copy = target.clone();
        pendingBranches++;
        return wrap(copy);
      };
      if (typeof prop === "string" && RESPONSE_READS.has(prop)) return async () => {
        let ownsDeadline = false;
        try {
          return await deadline.run(() => {
            ownsDeadline = !target.bodyUsed && target.body?.locked !== true;
            return value.call(target) as Promise<unknown>;
          });
        } finally {
          // A different reader/clone already using the native stream still
          // needs its deadline. Unconsumed/streamed bodies are bounded by it.
          if (ownsDeadline && !finished && (target.bodyUsed || !target.body)) {
            finished = true;
            if (--pendingBranches === 0) deadline.close();
          }
        }
      };
      return value.bind(target);
    } });
  };
  try {
    return wrap(await deadline.run(() => fetch(url, { ...init, signal: deadline.signal }).then(response => {
      if (deadline.signal.aborted) {
        cancelUnreadBody(response);
        throw deadline.signal.reason;
      }
      return response;
    })));
  } catch (error) {
    deadline.close();
    throw error;
  }
}
