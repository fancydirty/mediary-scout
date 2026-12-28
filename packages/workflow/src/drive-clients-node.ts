import { generateGuangYaDeviceId, GuangYaAuthError, GuangYaClient as PortableGuangYaClient, type GuangYaClientOptions, type GuangYaTokens } from "./guangya-client.js";
import { fetchWithTimeout } from "./fetch-with-timeout.js";
import { Pan123Client as PortablePan123Client, type Pan123ClientOptions } from "./pan123-client.js";
import { guardedManualGet } from "./safe-external-url.js";
import { TianyiClient as PortableTianyiClient, type TianyiClientOptions } from "./tianyi-client.js";

// Preserve the public server barrel's default; the portable subpath never
// reaches this module, and its host must explicitly supply manual redirects.
export class Pan123Client extends PortablePan123Client {
  constructor(options: Pan123ClientOptions) {
    super({ ...options, manualGet: options.manualGet ?? guardedManualGet });
  }
}

export class TianyiClient extends PortableTianyiClient {
  constructor(options: TianyiClientOptions) {
    super({ ...options, manualGet: options.manualGet ?? guardedManualGet });
  }
}

/** Serialize a bound drive's exchange through its durable write. A concurrent
 * caller can receive the newer persisted pair without spending another grant. */
export interface GuangYaRotation {
  peer(deviceId: string): Promise<GuangYaTokens | null>;
  exchange(refreshToken: string, deviceId: string, request: () => Promise<GuangYaTokens>): Promise<GuangYaTokens & { adopted?: boolean }>;
}

const GUANGYA_TOKEN_PATH = "/v1/auth/token";
const GUANGYA_PROFILE_PATH = "/v1/user/me";

export class GuangYaClient extends PortableGuangYaClient {
  constructor(options: GuangYaClientOptions & { rotate?: GuangYaRotation }) {
    const { rotate, onTokensRefreshed, ...base } = options;
    const request = options.fetchImpl ?? ((url, init) => fetchWithTimeout(url, init, 20_000));
    const deviceId = options.deviceId?.trim() || generateGuangYaDeviceId();
    let activeAccess = options.accessToken.trim();
    let recovery: Promise<boolean> | undefined;
    let exchanges = 0;
    // Share the entire peer lookup, adoption and optional exchange. Awaiting
    // only the token POST lets another failed request spend the adopted grant.
    const recover = async () => {
      const previous = exchanges;
      await this.refreshAccessToken();
      return exchanges !== previous;
    };
    let callbackRotation: Promise<GuangYaTokens> | undefined;
    let unpublished: GuangYaTokens | undefined;
    const fetchImpl: NonNullable<GuangYaClientOptions["fetchImpl"]> = async (url, init) => {
      const endpoint = new URL(url);
      if (endpoint.pathname !== GUANGYA_TOKEN_PATH || init.method !== "POST") {
        let headers = new Headers(init.headers);
        let rotated = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (init.signal?.aborted) throw init.signal.reason;
          const sent = headers.get("Authorization");
          const response = await request(url, { ...init, headers });
          if (!response.ok && response.status !== 401) return response;
          let challenge = response.status === 401;
          if (challenge) {
            void (response as Partial<Response>).body?.cancel().catch(() => undefined);
          } else {
            const body = await response.json().catch((error: unknown) => {
              if (error instanceof SyntaxError) throw new Error("GUANGYA_TRANSIENT: invalid response");
              throw error;
            });
            challenge = [110, 117, 118].includes(Number(body?.code));
            if (!challenge && endpoint.pathname === GUANGYA_PROFILE_PATH && (typeof body?.sub !== "string" || !body.sub.trim())) {
              throw new Error("GUANGYA_TRANSIENT: missing subject");
            }
            if (!challenge) return { ok: true, status: response.status, json: async () => body };
          }
          if (init.signal?.aborted) throw init.signal.reason;
          // Recheck after consuming the envelope. A late challenge may
          // concern the old bearer even when its headers arrived on time.
          if (sent === "Bearer " + activeAccess) {
            if (rotated) throw new GuangYaAuthError("GUANGYA_AUTH_FAILED: rejected after refresh");
            rotated = await (recovery ??= recover().finally(() => { recovery = undefined; }));
          }
          headers = new Headers(init.headers);
          headers.set("Authorization", "Bearer " + activeAccess);
        }
        throw new Error("GUANGYA_TRANSIENT: credentials changing");
      }
      // This payload was built by the portable client. The lock must cover
      // both the network exchange and persistence, not just the callback.
      const grant = JSON.parse(String(init.body));
      if (grant?.grant_type !== "refresh_token" || typeof grant.refresh_token !== "string") {
        throw new Error("GUANGYA_TRANSIENT: unexpected account request");
      }
      const prior: string = grant.refresh_token;
      const exchange = async () => {
        const response = await request(url, init);
        if (response.status === 429 || response.status >= 500) {
          void (response as Partial<Response>).body?.cancel().catch(() => undefined);
          throw new Error("GUANGYA_REFRESH_TRANSIENT: status=" + response.status);
        }
        const body = await response.json().catch(() => null);
        const access = typeof body?.access_token === "string" ? body.access_token.trim() : "";
        if (!response.ok || !access) {
          if ([200, 400, 401].includes(response.status) && body?.error === "invalid_grant") {
            throw new GuangYaAuthError("GUANGYA_REFRESH_FAILED: invalid_grant");
          }
          throw new Error("GUANGYA_REFRESH_TRANSIENT: status=" + response.status);
        }
        return { accessToken: access, deviceId,
          refreshToken: (typeof body.refresh_token === "string" && body.refresh_token.trim()) || prior };
      };
      // First-time binding has no stored drive yet. Even there, keep the
      // writer inside the shared exchange until the new pair is accepted.
      const bind = async () => {
        const pair = unpublished ??= await exchange();
        await onTokensRefreshed?.(pair);
        unpublished = undefined;
        return pair;
      };
      const pair = rotate ? await rotate.exchange(prior, deviceId, exchange)
        : await (callbackRotation ??= bind().finally(() => { callbackRotation = undefined; }));
      if (!("adopted" in pair && pair.adopted)) exchanges++;
      activeAccess = pair.accessToken;
      return { ok: true, status: 200, json: async () => ({ access_token: pair.accessToken, refresh_token: pair.refreshToken }) };
    };
    const peer = rotate ? () => rotate.peer(deviceId) : options.beforeRefresh;
    super({ ...base, deviceId, fetchImpl,
      ...(peer && { beforeRefresh: async () => {
        const pair = await peer();
        if (pair?.accessToken.trim() && pair.refreshToken.trim()) {
          activeAccess = pair.accessToken.trim();
          unpublished = undefined;
        }
        return pair;
      } }),
    });
  }
}
