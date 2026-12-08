/** Server-side DNS pinning for external media requests. Keep Node built-ins
 * lazy so Turbopack's client bundling of the workflow barrel stays clean. */
import type * as DnsModule from "node:dns";
import type * as HttpModule from "node:http";
import type * as HttpsModule from "node:https";
import type { DriveManualGetInput, DriveManualGetResponse } from "./drive-http.js";
import { assertSafeExternalHttpUrl, isPrivateOrReservedIp, isPublicFqdnHostname, isTransparentProxyFakeIp } from "./safe-url.js";

export * from "./safe-url.js";
export type GuardedHttpResponse = DriveManualGetResponse;

const MAX_GUARDED_BODY_BYTES = 64 * 1024;

function loadNodeBuiltin<T>(id: string, errorPrefix: string): T {
  const getter = (process as unknown as { getBuiltinModule?: (name: string) => unknown }).getBuiltinModule;
  const mod = typeof getter === "function" ? getter(id) : undefined;
  if (!mod) {
    throw new Error(`${errorPrefix}: Node builtin ${id} unavailable in this runtime`);
  }
  return mod as T;
}

function isProxyFakeIpEnvEnabled(): boolean {
  const raw = (typeof process !== "undefined" ? process.env?.MEDIARY_ALLOW_PROXY_FAKE_IP : "")?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** Build a Node `dns.lookup`-compatible callback that validates every resolved IP address
 *  against `isPrivateOrReservedIp` before allowing any TCP connection. */
export function createGuardedDnsLookup(errorPrefix: string): typeof DnsModule.lookup {
  const dns = loadNodeBuiltin<typeof DnsModule>("node:dns", errorPrefix);
  return ((
    hostname: string,
    options: unknown,
    callback?: unknown,
  ) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | DnsModule.LookupAddress[],
      family?: number,
    ) => void;
    const opts: DnsModule.LookupOptions =
      typeof options === "number"
        ? { family: options }
        : typeof options === "object" && options !== null
          ? (options as DnsModule.LookupOptions)
          : {};
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) {
        cb(err, "");
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        cb(new Error(`${errorPrefix}: DNS lookup returned no addresses for ${hostname}`), "");
        return;
      }
      // The opt-in applies only to DNS results for public names, never literal URLs or local names.
      const allowFakeIp = isProxyFakeIpEnvEnabled() && isPublicFqdnHostname(hostname);
      for (const entry of list) {
        if (isPrivateOrReservedIp(entry.address) && !(allowFakeIp && isTransparentProxyFakeIp(entry.address))) {
          cb(
            new Error(
              `${errorPrefix}: disallowed private/internal resolved address ${entry.address} for ${hostname}`,
            ),
            "",
          );
          return;
        }
      }
      if (opts.all) {
        cb(null, list);
      } else {
        const first = list[0]!;
        cb(null, first.address, first.family);
      }
    });
  }) as typeof DnsModule.lookup;
}

/**
 * Perform a single manual-redirect HTTP(S) GET with connection-time DNS/IP SSRF enforcement:
 *  - Uses `agent: false` so every request opens a fresh connection through `createGuardedDnsLookup`
 *    (never reusing pooled sockets from Node's global HTTP(S) agent).
 *  - Enforces a total wall-clock deadline covering DNS lookup + headers + body read.
 *  - Caps text/JSON body reads to `maxBodyBytes`, and handles untyped (`contentType === null`)
 *    small JSON dispatch bodies safely while destroying non-JSON binary streams immediately.
 */
export async function guardedManualGet(input: DriveManualGetInput): Promise<GuardedHttpResponse> {
  const safeUrl = assertSafeExternalHttpUrl(input.url, input.errorPrefix);
  const parsed = new URL(safeUrl);
  const guardedLookup = createGuardedDnsLookup(input.errorPrefix);
  const transport =
    parsed.protocol === "https:"
      ? loadNodeBuiltin<typeof HttpsModule>("node:https", input.errorPrefix)
      : loadNodeBuiltin<typeof HttpModule>("node:http", input.errorPrefix);
  const maxBytes = input.maxBodyBytes ?? MAX_GUARDED_BODY_BYTES;

  return new Promise<GuardedHttpResponse>((resolve, reject) => {
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      fn();
    };

    const req = transport.request(
      parsed,
      {
        method: "GET",
        headers: input.headers,
        agent: false,
        lookup: guardedLookup,
        timeout: input.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const rawLoc = res.headers["location"];
        const location = Array.isArray(rawLoc) ? (rawLoc[0] ?? null) : (rawLoc ?? null);
        const rawCt = res.headers["content-type"];
        const contentType = Array.isArray(rawCt) ? (rawCt[0] ?? null) : (rawCt ?? null);
        const ctLower = (contentType ?? "").toLowerCase();
        const isExplicitTextOrJson = ctLower.includes("json") || ctLower.includes("text");
        const isUntyped = contentType === null;

        if (!input.readTextBody || (status >= 300 && status < 400) || (!isExplicitTextOrJson && !isUntyped)) {
          res.destroy();
          finish(() => resolve({ status, location, contentType, text: "" }));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        let untypedVerifiedJsonStart = !isUntyped;
        res.on("data", (chunk: Buffer) => {
          // For untyped responses, sniff across chunks until the first non-whitespace byte:
          // if it is NOT `{` (0x7b), treat as binary media stream and abort without buffering.
          if (!untypedVerifiedJsonStart) {
            for (let i = 0; i < chunk.length; i += 1) {
              const b = chunk[i]!;
              if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
                continue;
              }
              if (b !== 0x7b) {
                res.destroy();
                finish(() => resolve({ status, location, contentType, text: "" }));
                return;
              }
              untypedVerifiedJsonStart = true;
              break;
            }
          }
          total += chunk.byteLength;
          if (total > maxBytes) {
            res.destroy();
            finish(() =>
              reject(new Error(`${input.errorPrefix}: dispatch response body exceeded ${maxBytes} bytes`)),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks, total).toString("utf8");
          finish(() => resolve({ status, location, contentType, text }));
        });
        res.on("error", (err) => {
          finish(() => reject(err));
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      req.destroy(new Error(`${input.errorPrefix}: redirect resolution timed out`));
    }, input.timeoutMs);

    req.on("timeout", () => {
      req.destroy(new Error(`${input.errorPrefix}: redirect resolution timed out`));
    });
    req.on("error", (err) => {
      finish(() => reject(err));
    });
    req.end();
  });
}
