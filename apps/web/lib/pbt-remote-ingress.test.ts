import http from "node:http";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REMOTE_INGRESS_HEADER,
  REMOTE_INGRESS_VALUE,
  isVirtualEmbyPathname,
  normalizeAllowedHostname,
  openRemoteIngress,
  parseStrictOriginHeader,
  sanitizeRedirectTarget,
  sanitizeUpstreamResponseHeaders,
  validateAndNormalizeRequestTarget,
  validateAndSanitizeRequest,
  validateHostHeader,
} from "./remote-ingress";

const PBT_OPTIONS = { numRuns: 150, seed: 0x5249_4e47 };
const HOSTNAME = "cinema.example.com";
const EXPECTED_ORIGIN = `https://${HOSTNAME}`;
const UPSTREAM_PORT = 3300;

const labelArb = fc
  .stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,12}[a-z0-9])?$/)
  .filter((s) => s.length >= 1);

const publicHostnameArb = fc
  .tuple(labelArb, labelArb, fc.constantFrom("com", "app", "dev", "net", "org", "test"))
  .map(([a, b, tld]) => `${a}.${b}.${tld}`);

function randomCase(text: string, mask: number): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    out += (mask >>> (i % 30)) & 1 ? ch.toUpperCase() : ch.toLowerCase();
  }
  return out;
}

describe("remote-ingress property invariants", () => {
  it("Host validation accepts ONLY exact case-insensitive hostname or :443 and always canonicalizes", () => {
    fc.assert(
      fc.property(
        publicHostnameArb,
        fc.integer({ min: 0, max: 0x3fffffff }),
        fc.constantFrom<string>("", ":443"),
        (hostname, caseMask, portSuffix) => {
          const canonical = normalizeAllowedHostname(hostname);
          const candidate = `${randomCase(canonical, caseMask)}${portSuffix}`;
          const res = validateHostHeader(candidate, canonical);
          expect(res).toEqual({ ok: true, host: canonical });
        },
      ),
      PBT_OPTIONS,
    );

    const badHostArb = fc.oneof(
      fc.constantFrom(
        "",
        "localhost",
        "localhost:3300",
        "127.0.0.1",
        "127.0.0.1:3300",
        "[::1]",
        "[::1]:3300",
        `${HOSTNAME}.`,
        `${HOSTNAME}:80`,
        `${HOSTNAME}:3300`,
        `${HOSTNAME}:8443`,
        `${HOSTNAME}:0443`,
        `${HOSTNAME}:0`,
        `${HOSTNAME}:65536`,
        `${HOSTNAME}:`,
        `sub.${HOSTNAME}`,
        `${HOSTNAME}.evil.com`,
        `evil-${HOSTNAME}`,
        `user@${HOSTNAME}`,
        `${HOSTNAME}/path`,
        `${HOSTNAME} evil.com`,
        `${HOSTNAME}, ${HOSTNAME}`,
      ),
      fc
        .integer({ min: 1, max: 65535 })
        .filter((p) => p !== 443)
        .map((p) => `${HOSTNAME}:${p}`),
      publicHostnameArb.filter((h) => h !== HOSTNAME),
    );

    fc.assert(
      fc.property(badHostArb, (badHost) => {
        const res = validateHostHeader(badHost, HOSTNAME);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect([400, 421]).toContain(res.status);
        }
      }),
      PBT_OPTIONS,
    );
  });

  it("Request target normalization rejects every traversal/encoding/separator ambiguity and agrees with WHATWG URL", () => {
    const safeSegmentArb = fc.stringMatching(/^[A-Za-z0-9_~-]{1,16}$/);
    const encodedUnreservedArb = fc
      .stringMatching(/^[A-Za-z0-9_-]{1,8}$/)
      .map((s) =>
        [...s].map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""),
      );

    fc.assert(
      fc.property(
        fc.array(fc.oneof(safeSegmentArb, encodedUnreservedArb), { minLength: 0, maxLength: 6 }),
        fc.option(fc.stringMatching(/^[A-Za-z0-9_=&.%+-]{1,32}$/), { nil: undefined }),
        (segments, query) => {
          const rawPath = segments.length === 0 ? "/" : `/${segments.join("/")}`;
          const rawUrl = query ? `${rawPath}?${query}` : rawPath;
          const res = validateAndNormalizeRequestTarget(rawUrl, HOSTNAME);
          expect(res.ok).toBe(true);
          if (res.ok) {
            const parsed = new URL(res.target, EXPECTED_ORIGIN);
            expect(parsed.origin).toBe(EXPECTED_ORIGIN);
            expect(parsed.pathname).toBe(res.pathname);
            expect(res.pathname.startsWith("/")).toBe(true);
            expect(res.pathname.includes("//")).toBe(false);
            expect(res.pathname.includes("\\")).toBe(false);
            // All RFC 3986 unreserved percent-encodings in pathname were canonicalized.
            expect(res.pathname).not.toMatch(/%(?:4[1-9A-F]|5[0-9A]|6[1-9A-F]|7[0-9A]|3[0-9]|2[DE]|5F|7E)/i);
          }
        },
      ),
      PBT_OPTIONS,
    );

    const maliciousTargetArb = fc.oneof(
      fc.constantFrom(
        "",
        "*",
        `https://${HOSTNAME}/`,
        `http://127.0.0.1:${UPSTREAM_PORT}/`,
        `//${HOSTNAME}/login`,
        "//evil.com/path",
        "/api//auth/password",
        "/emby//Items",
        "/./login",
        "/../settings",
        "/Users/../../settings",
        "/Users/%2e%2e/settings",
        "/Users/%2E%2E/settings",
        "/Users/%252e%252e/settings",
        "/Users/%25252e%25252e/settings",
        "/Users/.%2e/settings",
        "/emby/Items%2f..%2fsettings",
        "/emby/Items%2F..%2Fsettings",
        "/emby/Items%5c..%5csettings",
        "/emby/Items\\..\\settings",
        "/api/%00/health",
        "/api/%0d%0aSet-Cookie:a=b",
        "/api/health#frag",
        "/api/health?a=1#frag",
        "/api/health?a=%00",
        "/api/%GG/bad",
        "/api/%C0%AF/overlong",
        "/api/has space",
        "/api/bad<char>",
        "/api/bad{brace}",
      ),
      fc.tuple(
        fc.constantFrom("/emby", "/Users", "/api", ""),
        fc.constantFrom(".", "..", "%2e", "%2e%2e", "%252e%252e", "a%2fb", "a%5cb", "a\\b"),
        fc.constantFrom("/settings", "/api/auth/password", ""),
      ).map(([prefix, poison, suffix]) => `${prefix}/${poison}${suffix}`),
    );

    fc.assert(
      fc.property(maliciousTargetArb, (badTarget) => {
        const res = validateAndNormalizeRequestTarget(badTarget, HOSTNAME);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(400);
        }
      }),
      PBT_OPTIONS,
    );
  });

  it("Untrusted proxy/CDN/Next internal/hop-by-hop headers are ALWAYS stripped and trusted headers unconditionally rebuilt", () => {
    const spoofedHeaderNameArb = fc.constantFrom(
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-forwarded-port",
      "x-forwarded-prefix",
      "x-real-ip",
      "true-client-ip",
      "cf-ray",
      "cf-connecting-ip",
      "cf-ipcountry",
      "cdn-loop",
      "via",
      "x-original-url",
      "x-rewrite-url",
      "x-http-method-override",
      "x-mediary-remote",
      "x-media-track-worker-secret",
      "x-middleware-subrequest",
      "x-middleware-override-headers",
      "x-middleware-request-x-mediary-remote",
      "x-middleware-rewrite",
      "x-invoke-path",
      "x-invoke-query",
      "x-nextjs-data",
      "x-nextjs-matched-path",
      "x-next-cache-tags",
      "x-prerender-revalidate",
      "x-action-forwarded",
      "x-matched-path",
      "x-now-route-matches",
      "x-vercel-forwarded-for",
      "proxy-authorization",
      "keep-alive",
      "te",
      "trailer",
      "upgrade",
    );

    const headerValueArb = fc.stringMatching(/^[A-Za-z0-9._:/=,+; -]{1,32}$/);

    fc.assert(
      fc.property(
        fc.array(fc.tuple(spoofedHeaderNameArb, headerValueArb), { minLength: 1, maxLength: 15 }),
        fc.constantFrom(
          "x-mediary-remote",
          "host, x-forwarded-proto, x-forwarded-host",
          "x-custom-hop, x-mediary-remote",
          "keep-alive",
        ),
        (spoofedPairs, connValue) => {
          const rawHeaders: string[] = [
            "Host",
            `${HOSTNAME.toUpperCase()}:443`,
            "Connection",
            connValue,
            "X-Custom-Hop",
            "should-be-stripped",
            "X-Mediary-Session",
            "player-session-1",
            "User-Agent",
            "MediaryClient/2.0",
          ];
          for (const [k, v] of spoofedPairs) {
            rawHeaders.push(k, v);
          }

          const res = validateAndSanitizeRequest({
            method: "GET",
            httpVersionMajor: 1,
            httpVersionMinor: 1,
            rawUrl: "/api/playback/progress",
            rawHeaders,
            expectedHostname: HOSTNAME,
          });

          expect(res.ok).toBe(true);
          if (!res.ok) return;

          // Trusted headers unconditionally reconstructed to exact values
          expect(res.forwardHeaders["host"]).toBe(HOSTNAME);
          expect(res.forwardHeaders["x-forwarded-host"]).toBe(HOSTNAME);
          expect(res.forwardHeaders["x-forwarded-proto"]).toBe("https");
          expect(res.forwardHeaders[REMOTE_INGRESS_HEADER]).toBe(REMOTE_INGRESS_VALUE);

          // Legitimate non-hop headers preserved
          expect(res.forwardHeaders["x-mediary-session"]).toBe("player-session-1");
          expect(res.forwardHeaders["user-agent"]).toBe("MediaryClient/2.0");

          // Dynamic Connection-nominated hop header stripped when nominated in Connection
          if (connValue.includes("x-custom-hop")) {
            expect(res.forwardHeaders["x-custom-hop"]).toBeUndefined();
          } else {
            expect(res.forwardHeaders["x-custom-hop"]).toBe("should-be-stripped");
          }
          expect(res.forwardHeaders["connection"]).toBeUndefined();

          // No spoofed header survived (except the 4 reconstructed ones, checked above)
          const reconstructed = new Set(["host", "x-forwarded-host", "x-forwarded-proto", REMOTE_INGRESS_HEADER]);
          for (const [k] of spoofedPairs) {
            const lower = k.toLowerCase();
            if (!reconstructed.has(lower)) {
              expect(res.forwardHeaders[lower]).toBeUndefined();
            }
          }

          // sanitizedRawHeaders matches forwardHeaders 1-to-1
          const pairs = new Map<string, string>();
          for (let i = 0; i < res.sanitizedRawHeaders.length; i += 2) {
            pairs.set(res.sanitizedRawHeaders[i]!, res.sanitizedRawHeaders[i + 1]!);
          }
          expect(Object.fromEntries(pairs)).toEqual(res.forwardHeaders);
        },
      ),
      PBT_OPTIONS,
    );
  });

  it("Framing and duplicate singleton header ambiguities ALWAYS fail closed", () => {
    const ambiguousScenarioArb = fc.oneof(
      // CL + TE smuggling
      fc.constant({ method: "POST", minor: 1, extra: ["Content-Length", "5", "Transfer-Encoding", "chunked"] }),
      // Duplicate Content-Length
      fc.constant({ method: "POST", minor: 1, extra: ["Content-Length", "5", "Content-Length", "5"] }),
      fc.constant({ method: "POST", minor: 1, extra: ["Content-Length", "5", "Content-Length", "10"] }),
      // Non-canonical Content-Length
      fc.constantFrom("+5", "-1", "5, 5", "1.5", "abc", "").map((cl) => ({
        method: "POST",
        minor: 1,
        extra: ["Content-Length", cl],
      })),
      // Obfuscated Transfer-Encoding
      fc.constantFrom("gzip, chunked", "chunked, chunked", "identity", "xchunked", "chunked;q=1").map((te) => ({
        method: "POST",
        minor: 1,
        extra: ["Transfer-Encoding", te],
      })),
      // HTTP/1.0 + Transfer-Encoding
      fc.constant({ method: "POST", minor: 0, extra: ["Transfer-Encoding", "chunked"] }),
      // Body on GET/HEAD/OPTIONS
      fc.constantFrom("GET", "HEAD", "OPTIONS").map((method) => ({
        method,
        minor: 1,
        extra: ["Content-Length", "4"],
      })),
      fc.constantFrom("GET", "HEAD", "OPTIONS").map((method) => ({
        method,
        minor: 1,
        extra: ["Transfer-Encoding", "chunked"],
      })),
      // Duplicate singleton security headers
      fc.constantFrom(
        "Host",
        "Origin",
        "Referer",
        "Authorization",
        "Sec-Fetch-Site",
        "Next-Action",
        "X-Emby-Token",
        "X-Emby-Authorization",
        "X-MediaBrowser-Token",
        "Range",
      ).map((hdr) => ({
        method: "GET",
        minor: 1,
        extra: [hdr, "value-1", hdr, "value-2"],
      })),
    );

    fc.assert(
      fc.property(ambiguousScenarioArb, ({ method, minor, extra }) => {
        const rawHeaders = extra[0] === "Host" ? extra : ["Host", HOSTNAME, ...extra];
        const res = validateAndSanitizeRequest({
          method,
          httpVersionMajor: 1,
          httpVersionMinor: minor,
          rawUrl: "/api/test",
          rawHeaders,
          expectedHostname: HOSTNAME,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(400);
        }
      }),
      PBT_OPTIONS,
    );
  });

  it("Source (Origin / Referer / Sec-Fetch-Site / Next-Action) & Virtual Emby CORS policy obeys exact security boundary", () => {
    const scenarioArb = fc.record({
      path: fc.constantFrom(
        "/",
        "/login",
        "/settings",
        "/api/auth/login",
        "/api/auth/password",
        "/api/cue/chat",
        "/system",
        "/movies",
        "/emby/System/Info/Public",
        "/emby/Users/AuthenticateByName",
        "/Users/AuthenticateByName",
        "/Items",
        "/Videos/mov_550/stream",
        "/jellyfin/Items",
      ),
      method: fc.constantFrom("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"),
      originKind: fc.constantFrom(
        "absent",
        "same",
        "same-443",
        "downgrade-http",
        "foreign-https",
        "foreign-http",
        "null",
        "malformed",
      ),
      secFetchSite: fc.constantFrom(undefined, "same-origin", "same-site", "cross-site", "none"),
      refererKind: fc.constantFrom("absent", "same", "foreign"),
      hasNextAction: fc.boolean(),
      hasRsc: fc.boolean(),
      hasCookie: fc.boolean(),
    });

    fc.assert(
      fc.property(scenarioArb, (s) => {
        const rawHeaders: string[] = ["Host", HOSTNAME];
        const originVal = {
          absent: undefined,
          same: EXPECTED_ORIGIN,
          "same-443": `${EXPECTED_ORIGIN}:443`,
          "downgrade-http": `http://${HOSTNAME}`,
          "foreign-https": "https://app.emby.media",
          "foreign-http": "http://player.local:8096",
          null: "null",
          malformed: "https://evil.com/with-path",
        }[s.originKind];
        if (originVal !== undefined) rawHeaders.push("Origin", originVal);
        if (s.secFetchSite !== undefined) rawHeaders.push("Sec-Fetch-Site", s.secFetchSite);
        if (s.refererKind === "same") rawHeaders.push("Referer", `${EXPECTED_ORIGIN}/page`);
        if (s.refererKind === "foreign") rawHeaders.push("Referer", "https://attacker.example/csrf");
        if (s.hasNextAction) rawHeaders.push("Next-Action", "action_deadbeef");
        if (s.hasRsc) rawHeaders.push("RSC", "1");
        if (s.hasCookie) rawHeaders.push("Cookie", "mt_session=secret.sig");

        const res = validateAndSanitizeRequest({
          method: s.method,
          httpVersionMajor: 1,
          httpVersionMinor: 1,
          rawUrl: s.path,
          rawHeaders,
          expectedHostname: HOSTNAME,
        });

        const isEmby = isVirtualEmbyPathname(s.path);
        const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(s.method);
        const isSameOrigin = s.originKind === "same" || s.originKind === "same-443";
        const isForeignValidOrigin = s.originKind === "foreign-https" || s.originKind === "foreign-http";

        let expectedOk = true;
        if (s.originKind === "null" || s.originKind === "malformed" || s.originKind === "downgrade-http") {
          expectedOk = false;
        } else if (isForeignValidOrigin) {
          if (!isEmby || !["GET", "HEAD", "POST", "DELETE", "OPTIONS"].includes(s.method) || s.hasNextAction || s.hasRsc) {
            expectedOk = false;
          }
        } else if (isSameOrigin && s.secFetchSite === "cross-site") {
          expectedOk = false;
        }

        if (expectedOk && s.hasNextAction) {
          if (s.method !== "POST" || !isSameOrigin || (s.secFetchSite !== undefined && s.secFetchSite !== "same-origin")) {
            expectedOk = false;
          }
        }

        if (expectedOk && isMutating && !isEmby) {
          if (!isSameOrigin || s.secFetchSite === "cross-site" || s.secFetchSite === "same-site" || s.refererKind === "foreign") {
            expectedOk = false;
          }
        } else if (expectedOk && isMutating && isEmby && s.originKind === "absent") {
          if (s.secFetchSite === "cross-site" || s.secFetchSite === "same-site") {
            expectedOk = false;
          }
        }

        expect(res.ok).toBe(expectedOk);
        if (res.ok) {
          if (isForeignValidOrigin) {
            expect(res.isEmbyRoute).toBe(true);
            expect(res.isCrossOriginEmby).toBe(true);
            // Cross-origin Emby MUST NEVER carry browser session cookies
            expect(res.forwardHeaders["cookie"]).toBeUndefined();
          } else if (s.hasCookie) {
            expect(res.forwardHeaders["cookie"]).toBe("mt_session=secret.sig");
          }
          if (isSameOrigin) {
            expect(res.forwardHeaders["origin"]).toBe(EXPECTED_ORIGIN);
          }
        }
      }),
      PBT_OPTIONS,
    );
  });

  it("Response header sanitization rewrites upstream loopback Location, blocks other loopback ports, preserves external 302 & Set-Cookie array", () => {
    const loopbackHostArb = fc.constantFrom("127.0.0.1", "localhost", "[::1]", "0.0.0.0", "127.0.0.2");
    const safePathArb = fc.stringMatching(/^\/[A-Za-z0-9/_-]{0,24}$/);

    // Loopback targeting upstreamPort -> rewritten to https://<expectedHostname>
    fc.assert(
      fc.property(loopbackHostArb, safePathArb, (loopHost, path) => {
        const raw = `http://${loopHost}:${UPSTREAM_PORT}${path}?next=%2F`;
        const sanitized = sanitizeRedirectTarget(raw, HOSTNAME, UPSTREAM_PORT);
        expect(sanitized).toBe(`https://${HOSTNAME}${path}?next=%2F`);
      }),
      PBT_OPTIONS,
    );

    // Loopback targeting ANY OTHER port -> blocked (null -> 502)
    fc.assert(
      fc.property(
        loopbackHostArb,
        fc.integer({ min: 1, max: 65535 }).filter((p) => p !== UPSTREAM_PORT),
        safePathArb,
        (loopHost, otherPort, path) => {
          const raw = `http://${loopHost}:${otherPort}${path}`;
          expect(sanitizeRedirectTarget(raw, HOSTNAME, UPSTREAM_PORT)).toBeNull();
        },
      ),
      PBT_OPTIONS,
    );

    // External HTTPS CDN 302 URLs preserved verbatim (signature-safe!)
    fc.assert(
      fc.property(
        publicHostnameArb.filter((h) => h !== HOSTNAME),
        safePathArb,
        fc.stringMatching(/^[A-Za-z0-9%=&+_-]{1,32}$/),
        (cdnHost, path, qs) => {
          const raw = `https://${cdnHost}${path}?sig=${qs}`;
          expect(sanitizeRedirectTarget(raw, HOSTNAME, UPSTREAM_PORT)).toBe(raw);
        },
      ),
      PBT_OPTIONS,
    );

    // Response sanitization strips sensitive/hop headers and preserves multiple Set-Cookie headers
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,8}=[a-z0-9]{1,12}; Path=\/; HttpOnly; Secure$/), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.constantFrom("x-powered-by", "server", "via", "x-middleware-rewrite", "x-invoke-path", REMOTE_INGRESS_HEADER),
        (cookies, leakHeader) => {
          const rawHeaders: string[] = [
            "Content-Type",
            "application/json",
            "Connection",
            "keep-alive, x-upstream-secret",
            "X-Upstream-Secret",
            "internal-only",
            "Transfer-Encoding",
            "chunked",
            leakHeader,
            "sensitive-value",
          ];
          for (const c of cookies) {
            rawHeaders.push("Set-Cookie", c);
          }

          const res = sanitizeUpstreamResponseHeaders({
            statusCode: 200,
            method: "POST",
            rawHeaders,
            expectedHostname: HOSTNAME,
            upstreamPort: UPSTREAM_PORT,
          });

          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.headers["set-cookie"]).toEqual(cookies);
          expect(res.headers[leakHeader]).toBeUndefined();
          expect(res.headers["x-upstream-secret"]).toBeUndefined();
          expect(res.headers["transfer-encoding"]).toBeUndefined();
          expect(res.headers["connection"]).toBeUndefined();
        },
      ),
      PBT_OPTIONS,
    );
  });

  it("Strict Origin parser rejects non-origin strings, null, and malformed schemes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "",
          "null",
          "NULL",
          "file://",
          "javascript:alert(1)",
          "capacitor://localhost",
          `https://${HOSTNAME}/path`,
          `https://${HOSTNAME}?q=1`,
          `https://${HOSTNAME}#h`,
          `https://user:pass@${HOSTNAME}`,
          "not-an-origin",
          ` https://${HOSTNAME}`,
        ),
        (bad) => {
          expect(parseStrictOriginHeader(bad).ok).toBe(false);
        },
      ),
      PBT_OPTIONS,
    );
  });
});

describe("remote-ingress loopback end-to-end property", () => {
  let upstream: http.Server;
  let upstreamPort = 0;
  let upstreamHits = 0;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      upstreamHits += 1;
      res.writeHead(200, {
        "content-type": "application/json",
        "x-powered-by": "Next.js",
        "x-middleware-rewrite": "/internal",
      });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers["host"],
          xfHost: req.headers["x-forwarded-host"],
          xfProto: req.headers["x-forwarded-proto"],
          remote: req.headers[REMOTE_INGRESS_HEADER],
          cfRay: req.headers["cf-ray"] ?? null,
          mwSubreq: req.headers["x-middleware-subrequest"] ?? null,
        }),
      );
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, "127.0.0.1", () => {
        const addr = upstream.address();
        if (addr && typeof addr !== "string") upstreamPort = addr.port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("uniformly enforces authorize(true/false/throw), strips spoofed headers, and never leaks secrets over real loopback", async () => {
    let decision: "allow" | "deny" | "throw" = "deny";
    const ingress = await openRemoteIngress({
      hostname: HOSTNAME,
      port: upstreamPort,
      authorize: async (req) => {
        expect(req.headers[REMOTE_INGRESS_HEADER]).toBe(REMOTE_INGRESS_VALUE);
        expect(req.headers["host"]).toBe(HOSTNAME);
        expect(req.headers["cf-ray"]).toBeUndefined();
        if (decision === "throw") {
          throw new Error(`DB secret failure at 127.0.0.1:${upstreamPort}`);
        }
        return decision === "allow";
      },
    });

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<"allow" | "deny" | "throw">("allow", "deny", "throw"),
          fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
          async (mode, seg) => {
            decision = mode;
            const hitsBefore = upstreamHits;
            const resp = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
              (resolve, reject) => {
                const req = http.request(
                  {
                    host: "127.0.0.1",
                    port: ingress.port,
                    method: "GET",
                    path: `/api/${seg}`,
                    headers: {
                      Host: HOSTNAME,
                      "CF-Ray": "spoofed-cf",
                      "X-Middleware-Subrequest": "proxy:proxy",
                      "X-Mediary-Remote": "lan",
                      "X-Forwarded-Proto": "http",
                    },
                  },
                  (res) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (c: Buffer) => chunks.push(c));
                    res.on("end", () =>
                      resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString("utf8"),
                      }),
                    );
                  },
                );
                req.on("error", reject);
                req.end();
              },
            );

            if (mode === "allow") {
              expect(resp.status).toBe(200);
              expect(upstreamHits).toBe(hitsBefore + 1);
              expect(resp.headers["x-powered-by"]).toBeUndefined();
              expect(resp.headers["x-middleware-rewrite"]).toBeUndefined();
              const data = JSON.parse(resp.body) as Record<string, unknown>;
              expect(data).toEqual({
                method: "GET",
                url: `/api/${seg}`,
                host: HOSTNAME,
                xfHost: HOSTNAME,
                xfProto: "https",
                remote: REMOTE_INGRESS_VALUE,
                cfRay: null,
                mwSubreq: null,
              });
            } else {
              const expectedStatus = mode === "throw" ? 503 : 403;
              const expectedBody = mode === "throw" ? "Service Unavailable" : "Forbidden";
              expect(resp.status).toBe(expectedStatus);
              expect(resp.body).toBe(expectedBody);
              expect(resp.body).not.toContain("127.0.0.1");
              expect(resp.body).not.toContain(String(upstreamPort));
              expect(resp.body).not.toContain("DB secret");
              expect(upstreamHits).toBe(hitsBefore);
            }
          },
        ),
        { numRuns: 30, seed: 0x2026 },
      );
    } finally {
      await ingress.close();
    }
  });
});
