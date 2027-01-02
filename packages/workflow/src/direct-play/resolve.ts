import { GuangYaClient, isGuangYaAuthError } from "../guangya-client.js";
import { Pan115CookieClient, isPan115AuthError, parsePan115Json } from "../pan115-cookie-client.js";
import { Pan123Client, isPan123AuthError } from "../pan123-client.js";
import { PIKPAK_API, pikPakDownloadLink, pikPakLinksPath } from "../pikpak-portable.js";
import { isDriveFileNotFoundError } from "../ports.js";
import { QUARK_PROFILE, QuarkCookieClient, UC_PROFILE, isQuarkAuthError } from "../quark-cookie-client.js";
import { assertSafeExternalHttpUrl } from "../safe-url.js";
import type { DriveTokenRotation, SyncedDriveCredential } from "../sync/drive-credentials.js";
import { canonicalJsonStringify } from "../sync/json.js";
import { sha256Hex } from "../sync/key.js";
import { TianyiClient, isTianyiAuthError } from "../tianyi-client.js";
import { publicPlayError, safePlayError } from "./errors.js";
import { bindDriveHttp, responseCookies } from "./http-adapters.js";
import { DirectPlayError, type DirectPlayHttpResponse, type DirectPlayLink, type ResolveDirectLinkOptions, type RotatingDriveCredential, type VolatileOverlay } from "./types.js";

export const credentialFingerprint = (credential: SyncedDriveCredential) => sha256Hex(canonicalJsonStringify(credential));

function cookiePairs(text: string): Map<string, string> {
  const jar = new Map<string, string>();
  for (const pair of text.split(";")) {
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  return jar;
}

function overlayCookie(base: string, changes: NonNullable<VolatileOverlay["cookieJar"]>): string {
  const jar = cookiePairs(base);
  for (const [name, value] of Object.entries(changes)) {
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) continue;
    if (value === null) jar.delete(name);
    else if (typeof value === "string" && !/[;\r\n\0]/.test(value)) jar.set(name, value);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function cookieDelta(base: string, effective: string): NonNullable<VolatileOverlay["cookieJar"]> {
  const before = cookiePairs(base), after = cookiePairs(effective);
  return Object.fromEntries([...new Set([...before.keys(), ...after.keys()])].flatMap(key => {
    const next = after.get(key);
    return next === before.get(key) ? [] : [[key, next ?? null]];
  }));
}

function parseReply(reply: DirectPlayHttpResponse, parse: (text: string) => unknown = JSON.parse): unknown {
  if (reply.status === 401) throw safePlayError("auth", "Drive rejected its credential");
  if (reply.status >= 400) throw safePlayError("protocol", "Drive API refused the request");
  try {
    return parse(reply.text);
  } catch {
    throw safePlayError("protocol", "Drive returned an invalid JSON response");
  }
}

function tokenHooks(options: ResolveDirectLinkOptions, initial: RotatingDriveCredential) {
  let current = initial;
  return {
    current: () => current,
    async beforeRefresh() {
      const peer = await options.beforeRefresh?.();
      if (peer && peer.provider === current.provider && peer.credentialEpoch > current.credentialEpoch) {
        current = peer;
        return peer;
      }
      return null;
    },
    async persist(rotated: DriveTokenRotation) {
      const refreshToken = rotated.refreshToken || current.refreshToken;
      if (rotated.accessToken === current.accessToken && refreshToken === current.refreshToken) return;
      if (!options.onDurableRotation) throw safePlayError("auth", "Drive rotation needs a durable credential writer");
      const epoch = await options.onDurableRotation({ accessToken: rotated.accessToken, ...(refreshToken ? { refreshToken } : {}) }, current.credentialEpoch);
      if (!Number.isSafeInteger(epoch) || epoch !== current.credentialEpoch + 1) {
        throw safePlayError("protocol", "Drive rotation returned an invalid epoch");
      }
      current = { ...current, credentialEpoch: epoch, accessToken: rotated.accessToken,
        ...(refreshToken ? { refreshToken } : {}),
      };
    },
  };
}

async function resolve(options: ResolveDirectLinkOptions): Promise<DirectPlayLink> {
  const { credential, fileId, playerUserAgent, networkTag } = options;
  const { api, manualGet } = bindDriveHttp(options.http, options.signal);
  const rotationApi = bindDriveHttp(options.http).api;
  // Once a token-consuming operation is sent, allow its reply (and the
  // durable write) to finish under its own deadline even if playback stops.
  const rotateRequest: typeof api = (url, init) => {
    if (options.signal?.aborted) throw safePlayError("transport", "Drive request was interrupted");
    return rotationApi(url, init);
  };
  let overlay = options.overlay?.durableEpoch === credential.credentialEpoch ? options.overlay : null;
  if (overlay && (overlay.cookieJar || overlay.credentialHash) && overlay.credentialHash !== await credentialFingerprint(credential)) overlay = null;
  switch (credential.provider) {
    case "quark": case "uc": {
      const profile = credential.provider === "quark" ? QUARK_PROFILE : UC_PROFILE;
      const getLink = async (cookie: string) => {
        if (!cookie) throw safePlayError("auth", "Volatile cookies expired");
        return new QuarkCookieClient({
          cookie, profile, credentials: "omit",
          fetchDownloadResponse: async (url, init) => {
            const reply = await api(url, init);
            return { body: parseReply(reply), setCookies: responseCookies(reply) };
          },
        }).getDownloadUrl({ fileId });
      };
      const effective = overlay?.cookieJar ? overlayCookie(credential.cookie, overlay.cookieJar) : credential.cookie;
      const link = await getLink(effective).catch((error: unknown) => {
        const auth = (isQuarkAuthError(error) && error.code === 31001) || (error instanceof DirectPlayError && error.code === "auth");
        if (effective !== credential.cookie && auth) return getLink(credential.cookie);
        throw error;
      });
      const cookieJar = cookieDelta(credential.cookie, link.headers.Cookie!);
      return { ...link, overlay: Object.keys(cookieJar).length ? {
        durableEpoch: credential.credentialEpoch, credentialHash: await credentialFingerprint(credential), cookieJar,
      } : null };
    }
    case "115": {
      if (!playerUserAgent.trim() || /[\r\n\0]/.test(playerUserAgent)) throw safePlayError("protocol", "A valid player User-Agent is required for 115");
      const client = new Pan115CookieClient({ cookie: credential.cookie, userAgent: playerUserAgent,
        fetchJson: async (url, init) => parseReply(await api(url, init), parsePan115Json),
      });
      const link = await client.getDownloadUrl({ fileId, userAgent: playerUserAgent });
      return { ...link, overlay: null };
    }
    case "123": {
      const client = new Pan123Client({ token: credential.token, manualGet, fetchImpl: async (url, init) => {
        const { status, text } = await api(url, init);
        if (status === 401) throw safePlayError("auth", "123 rejected its credential");
        return { status, text };
      } });
      return { ...await client.getDownloadUrl({ fileId }), overlay: null };
    }
    case "pikpak": {
      const reply = await api(PIKPAK_API + pikPakLinksPath(fileId), {
        method: "GET", headers: { Authorization: "Bearer " + credential.accessToken }, inspectNotFound: true,
      });
      if (reply.status === 401) throw safePlayError("auth", "Drive rejected its credential");
      return { ...pikPakDownloadLink(fileId, reply.status, JSON.parse(reply.text)), overlay: null };
    }
    case "guangya": {
      const hooks = tokenHooks(options, credential);
      const client = new GuangYaClient({ accessToken: credential.accessToken, refreshToken: credential.refreshToken,
        ...(credential.deviceId ? { deviceId: credential.deviceId } : {}),
        fetchImpl: async (url, init) => {
          const refresh = url.endsWith("/v1/auth/token");
          const reply = await (refresh ? rotateRequest : api)(url, { method: init.method === "GET" ? "GET" : "POST", headers: init.headers as Record<string, string>,
            ...(typeof init.body === "string" ? { body: init.body } : {}),
          });
          return { status: reply.status, ok: reply.status >= 200 && reply.status < 300,
            json: async () => reply.status === 401 ? {} : JSON.parse(reply.text) as unknown,
          };
        },
        allowTokenRefresh: !!options.onDurableRotation,
        beforeRefresh: async () => {
          const peer = await hooks.beforeRefresh();
          return peer?.provider === "guangya" ? peer : null;
        },
        onTokensRefreshed: hooks.persist,
      });
      return { ...await client.getDownloadUrl({ fileId }), overlay: null };
    }
    case "tianyi": {
      const hooks = tokenHooks(options, credential);
      const cached = overlay?.tianyi;
      let session = cached?.networkTag === networkTag && cached.mintedForAccessToken === credential.accessToken ? cached : undefined;
      const client = new TianyiClient({ sessionKey: session?.sessionKey ?? "", ...(session ? { sessionSecret: session.sessionSecret } : {}),
        accessToken: credential.accessToken, refreshToken: credential.refreshToken ?? "", manualGet,
        fetchImpl: (url, init) => /\/(?:refreshToken\.do|getSessionForPC\.action)(?:\?|$)/.test(url) ? rotateRequest(url, init) : api(url, init),
        allowTokenRefresh: !!options.onDurableRotation,
        beforeRefresh: hooks.beforeRefresh,
        onTokensRotated: hooks.persist,
        onCredentialRefresh: async creds => {
          await hooks.persist(creds);
          session = creds.sessionSecret ? { sessionKey: creds.sessionKey, sessionSecret: creds.sessionSecret,
            mintedForAccessToken: creds.accessToken, networkTag } : undefined;
        },
      });
      const link = await client.getDownloadUrl({ fileId });
      return { ...link, overlay: session ? { durableEpoch: hooks.current().credentialEpoch,
        credentialHash: await credentialFingerprint(hooks.current()), tianyi: session,
      } : null };
    }
  }
}

// The player must scope these credentials to the returned origin, and drop
// them on cross-origin redirects. Do not hand out cookies for arbitrary URLs.
const cookieDomains = new Map([["quark", "quark.cn"], ["uc", "uc.cn"]]);
function assertCookieDestination(raw: string, provider: ResolveDirectLinkOptions["credential"]["provider"]): void {
  const domain = cookieDomains.get(provider);
  const { protocol, hostname, port } = new URL(raw);
  if (protocol !== "https:" || port || !domain || (hostname !== domain && !hostname.endsWith(`.${domain}`))) {
    throw safePlayError("protocol", "Drive download URL is outside the credential's HTTPS scope");
  }
}

export async function resolveDirectLink(options: ResolveDirectLinkOptions): Promise<DirectPlayLink> {
  if (typeof options.fileId !== "string" || !options.fileId || /[\r\n\0]/.test(options.fileId)) {
    throw new DirectPlayError("protocol", "A string drive file ID is required");
  }
  try {
    const link = await resolve(options);
    if (options.signal?.aborted) throw safePlayError("transport", "Drive request was interrupted");
    const url = assertSafeExternalHttpUrl(link.url, "DIRECT_PLAY");
    if (link.headers.Cookie) assertCookieDestination(url, options.credential.provider);
    return { ...link, url };
  } catch (error) {
    // Only the known safe messages below cross the boundary. Provider errors
    // may echo signed URLs, headers or credential material.
    if (error instanceof DirectPlayError) throw publicPlayError(error);
    if (error instanceof Error && error.cause instanceof DirectPlayError) throw publicPlayError(error.cause);
    if (isQuarkAuthError(error) || isPan115AuthError(error) || isGuangYaAuthError(error) || isPan123AuthError(error) || isTianyiAuthError(error)) {
      throw new DirectPlayError("auth", "Drive rejected its credential");
    }
    if (isDriveFileNotFoundError(error) && error.fileId === options.fileId) {
      throw new DirectPlayError("file_not_found", "Drive file no longer exists", error.confirmedAbsent);
    }
    throw new DirectPlayError("protocol", "Could not resolve a playable drive link");
  }
}
