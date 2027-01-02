import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proxy } from "./proxy";
import type { NextRequest } from "next/server";

beforeAll(() => {
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
});
afterAll(() => vi.unstubAllEnvs());

const makeRequest = (opts: {
  path?: string;
  rawUrlPath?: string;
  method?: string;
  authorization?: string;
  cf?: boolean;
  staleAuthCookie?: boolean;
  session?: boolean;
}): NextRequest => {
  const headers = new Headers({host:"localhost:3000"});
  if (opts.cf) headers.set("cf-ray", "8f3abc-LAX");
  if (opts.authorization) headers.set("authorization", opts.authorization);
  const cookies = new Map<string, { name: string; value: string }>();
  // `mt_auth_required` is no longer written by anything and no longer read by
  // proxy — the gate is (multi-user || remote) + session, full stop. It is kept
  // here ONLY as a representative stale cookie, to pin that a leftover cookie on
  // a long-lived browser cannot change a gate decision in either direction.
  // Setting it does NOT mean "a password is set"; proxy has no notion of that.
  if (opts.staleAuthCookie)
    cookies.set("mt_auth_required", { name: "mt_auth_required", value: "1" });
  if (opts.session) headers.set("cookie", "__Host-mt_session=sess.sig");
  const url = new URL(`http://localhost:3000${opts.path ?? "/"}`);
  // Preserve raw pathname (before WHATWG URL dot-segment normalization) when testing traversal paths.
  const rawPath = (opts.path ?? "/").split("?")[0] ?? "/";
  return {
    method: opts.method ?? "GET",
    url: `http://localhost:3000${opts.rawUrlPath ?? opts.path ?? "/"}`,
    headers,
    cookies: { get: (name: string) => cookies.get(name) },
    nextUrl: {
      pathname: rawPath,
      clone: () => new URL(url.toString()),
      search: url.search,
    },
  } as unknown as NextRequest;
};

/** 判定结果：是否被重定向到 /login。 */
const redirectsToLogin = async (req: NextRequest): Promise<boolean> => {
  const res = await proxy(req);
  return res.status >= 300 && res.status < 400 && (res.headers.get("location") ?? "").includes("/login");
};

const rewriteTarget = async (req: NextRequest): Promise<string | null> => {
  const res = await proxy(req);
  return res.headers.get("x-middleware-rewrite");
};

describe("proxy gate — single-user mode (multi-user off)", () => {
  it("局域网（无 CF 头）→ 直通，零摩擦（任何 cookie 状态下都一样）", async () => {
    expect((await proxy(makeRequest({}))).status).toBe(200);
    // 局域网直通与 cookie 无关：带一个残留 cookie 也不得凭空多出一道门。
    expect(await redirectsToLogin(makeRequest({ staleAuthCookie: true }))).toBe(false);
  });

  it("未设密码 + 远程 → 仍要重定向到 /login（那里只显示首设指引）", async () => {
    // 旧规则是 passwordSet && isRemote，未设密码的实例对公网匿名访客直接放行。
    // 服务端修复后会返回 acct_unauthenticated，若 proxy 还放行，远程站主只会
    // 看到一个没有出口的空页面。两侧同规则：远程一律要 session。
    expect(await redirectsToLogin(makeRequest({ cf: true }))).toBe(true);
  });

  it("远程 + 无 session → 重定向到登录（残留 cookie 不得放行）", async () => {
    expect(await redirectsToLogin(makeRequest({ staleAuthCookie: true, cf: true }))).toBe(true);
  });

  it("远程 + 伪造会话与残留 cookie → 回门禁", async () => {
    expect(await redirectsToLogin(makeRequest({ staleAuthCookie: true, cf: true, session: true }))).toBe(
      true,
    );
  });

  it("远程 + 伪造会话 → 回门禁", async () => {
    expect(await redirectsToLogin(makeRequest({ cf: true, session: true }))).toBe(true);
  });

  it("三个 CF 头任一存在都算远程", async () => {
    for (const header of ["cf-ray", "cdn-loop", "cf-connecting-ip"]) {
      const req = makeRequest({});
      req.headers.set(header, "x");
      expect(await redirectsToLogin(req)).toBe(true);
    }
  });

  it("handler 自守的 API 前缀不被重定向（否则会把 JSON 端点变成 HTML 跳转）", async () => {
    for (const path of [
      "/api/health",
      "/api/workflows/run",
      "/api/agent/step",
      "/emby",
      "/emby/System/Info/Public",
      "/emby/Users/AuthenticateByName",
      "/emby/Videos/mov_550/stream",
    ]) {
      expect(await redirectsToLogin(makeRequest({ cf: true, path }))).toBe(false);
    }
    // Path boundary check: /emby-unrelated must still be gated.
    expect(await redirectsToLogin(makeRequest({ cf: true, path: "/emby-other" }))).toBe(true);
  });

  it("无 /emby 前缀的标准 Emby/Jellyfin 根路径（网易爆米花等）在局域网与远程均内部重写到 /emby/... 且保留查询参数", async () => {
    const cases: Array<[string, string]> = [
      ["/System/Info/Public", "http://localhost:3000/emby/System/Info/Public"],
      ["/system/ping", "http://localhost:3000/emby/system/ping"],
      ["/Users/AuthenticateByName", "http://localhost:3000/emby/Users/AuthenticateByName"],
      ["/Users/u1/Views?IncludeExternalContent=false", "http://localhost:3000/emby/Users/u1/Views?IncludeExternalContent=false"],
      ["/Users", "http://localhost:3000/emby/Users"],
      ["/Items?ParentId=lib_movies&Limit=20", "http://localhost:3000/emby/Items?ParentId=lib_movies&Limit=20"],
      ["/Items/mov_550/PlaybackInfo", "http://localhost:3000/emby/Items/mov_550/PlaybackInfo"],
      ["/Items/mov_550/Images/Primary?tag=abc", "http://localhost:3000/emby/Items/mov_550/Images/Primary?tag=abc"],
      ["/Shows/tv_1399/Episodes?Season=1", "http://localhost:3000/emby/Shows/tv_1399/Episodes?Season=1"],
      ["/Videos/mov_550/stream?Static=true&api_key=pt_1", "http://localhost:3000/emby/Videos/mov_550/stream?Static=true&api_key=pt_1"],
      ["/Videos/mov_550/ms_1/Subtitles/1/0/Stream.ass?api_key=pt_1", "http://localhost:3000/emby/Videos/mov_550/ms_1/Subtitles/1/0/Stream.ass?api_key=pt_1"],
      ["/Sessions/Capabilities/Full", "http://localhost:3000/emby/Sessions/Capabilities/Full"],
      ["/Library/MediaFolders", "http://localhost:3000/emby/Library/MediaFolders"],
      ["/DisplayPreferences/usersettings?client=emby", "http://localhost:3000/emby/DisplayPreferences/usersettings?client=emby"],
      ["/Search/Hints?SearchTerm=dune", "http://localhost:3000/emby/Search/Hints?SearchTerm=dune"],
      ["/Branding/Configuration", "http://localhost:3000/emby/Branding/Configuration"],
      ["/Movies/Recommendations", "http://localhost:3000/emby/Movies/Recommendations"],
      ["/Genres", "http://localhost:3000/emby/Genres"],
      ["/mediabrowser/System/Info/Public", "http://localhost:3000/emby/System/Info/Public"],
      ["/jellyfin/System/Info/Public", "http://localhost:3000/emby/System/Info/Public"],
      ["/EMBY/System/Info/Public", "http://localhost:3000/emby/System/Info/Public"],
    ];
    for (const [input, expected] of cases) {
      // LAN (no CF header) must rewrite so local players don't hit Next.js 404.
      expect(await rewriteTarget(makeRequest({ path: input }))).toBe(expected);
      // Remote (CF header, no session) must rewrite instead of redirecting to /login.
      expect(await rewriteTarget(makeRequest({ cf: true, path: input }))).toBe(expected);
      expect(await redirectsToLogin(makeRequest({ cf: true, path: input }))).toBe(false);
    }

    // Strict boundaries: Next.js app routes & subpath-only bare segments stay gated on remote!
    for (const nonEmbyPath of [
      "/",
      "/settings",
      "/show/550",
      "/system",
      "/system/",
      "/shows",
      "/videos",
      "/search",
      "/movies",
      "/users-other",
      "/items-other",
    ]) {
      expect(await rewriteTarget(makeRequest({ cf: true, path: nonEmbyPath }))).toBeNull();
      expect(await redirectsToLogin(makeRequest({ cf: true, path: nonEmbyPath }))).toBe(true);
    }

    // Security: path-traversal / single- or double-encoded dot-segment attempts NEVER escape /emby or bypass auth.
    for (const traversal of [
      "/Users/../../settings",
      "/Users/%2e%2e/%2e%2e/settings",
      "/Users/%252e%252e/%252e%252e/settings",
      "/emby/../settings",
      "/emby/%2e%2e/settings",
      "/System/..%2f..%2fsettings",
      "/System/Info\\..\\settings",
    ]) {
      expect(await rewriteTarget(makeRequest({ cf: true, path: traversal }))).toBeNull();
      expect(await redirectsToLogin(makeRequest({ cf: true, path: traversal }))).toBe(true);
    }
    // Even if Next.js already normalized nextUrl.pathname while raw request.url kept dot-segments,
    // remote unauthenticated requests still hit the normal /login gate (never rewritten).
    expect(
      await rewriteTarget(makeRequest({ cf: true, path: "/settings", rawUrlPath: "/Users/../../settings" })),
    ).toBeNull();
    expect(
      await redirectsToLogin(makeRequest({ cf: true, path: "/settings", rawUrlPath: "/Users/../../settings" })),
    ).toBe(true);
    expect(
      await rewriteTarget(makeRequest({ cf: true, path: "/emby/settings", rawUrlPath: "/emby/Users/../../settings" })),
    ).toBeNull();
    expect(
      await redirectsToLogin(makeRequest({ cf: true, path: "/emby/settings", rawUrlPath: "/emby/Users/../../settings" })),
    ).toBe(true);

    // On LAN (ungated) or authenticated remote sessions, dot-segment traversal paths return 400 (never 200!).
    for (const traversal of ["/Users/%2e%2e/settings", "/emby/../settings", "/System/%2e%2e/settings"]) {
      expect((await proxy(makeRequest({ path: traversal }))).status).toBe(400);
      expect((await proxy(makeRequest({ cf: true, session: true, path: traversal }))).status).toBe(400);
    }

    // Loopback PikPak PKCE callback GET reaches its handler without stripping query parameters to /login,
    // while POST on the same path stays session-gated.
    expect(await redirectsToLogin(makeRequest({ cf: true, path: "/api/auth/pikpak/callback?code=abc&state=xyz" }))).toBe(false);
    expect((await proxy(makeRequest({ cf: true, method: "POST", path: "/api/auth/pikpak/callback" }))).status).toBe(401);
  });
});
