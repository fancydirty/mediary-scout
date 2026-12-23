import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRequestOrigin } from "./request-origin";
import {
  REMOTE_INGRESS_HEADER,
  REMOTE_INGRESS_VALUE,
  openRemoteIngress,
  type RemoteIngressHandle,
} from "./remote-ingress";
import { isSameOriginMutation } from "./subtitle-api-auth";

const HOSTNAME = "cinema.example.com";
const PUBLIC_ORIGIN = `https://${HOSTNAME}`;

interface LoopbackResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function sendHttpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  body?: string | Buffer;
}): Promise<LoopbackResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function sendRawTcp(port: number, rawPayload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawPayload);
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, 1500);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        reject(err);
      }
    });
  });
}

async function startLoopbackUpstream(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Upstream did not bind TCP port"));
        return;
      }
      resolve(addr.port);
    });
  });
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      }),
  };
}

describe("openRemoteIngress — loopback integration & security", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function mountIngress(
    upstreamHandler: http.RequestListener,
    authorize: (req: IncomingMessage) => Promise<boolean> = async () => true,
  ): Promise<{ ingress: RemoteIngressHandle; upstreamPort: number }> {
    const upstream = await startLoopbackUpstream(upstreamHandler);
    cleanups.push(upstream.close);
    const ingress = await openRemoteIngress({
      hostname: HOSTNAME,
      port: upstream.port,
      authorize,
    });
    cleanups.push(ingress.close);
    return { ingress, upstreamPort: upstream.port };
  }

  it("validates startup options fail-closed and binds exclusively on 127.0.0.1 ephemeral port", async () => {
    for (const badHost of [
      "",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "https://cinema.example.com",
      "cinema.example.com:443",
      "cinema.example.com/path",
      "cinema.example.com.",
      "bad host.com",
    ]) {
      await expect(
        openRemoteIngress({ hostname: badHost, port: 3300, authorize: async () => false }),
      ).rejects.toThrow();
    }
    for (const badPort of [0, -1, 65536, 1.5, Number.NaN]) {
      await expect(
        openRemoteIngress({ hostname: HOSTNAME, port: badPort, authorize: async () => false }),
      ).rejects.toThrow();
    }

    const { ingress, upstreamPort } = await mountIngress((_req, res) => res.end("ok"));
    expect(Number.isInteger(ingress.port)).toBe(true);
    expect(ingress.port).toBeGreaterThan(0);
    expect(ingress.port).not.toBe(upstreamPort);
  });

  it("calls authorize only for valid requests, returns 403 on denial and 503 on throw without leaking errors, and resists post-auth header mutation", async () => {
    const upstreamSpy = vi.fn();
    const authSpy = vi.fn(async (req: IncomingMessage) => {
      // Authorize sees exact canonical URL and sanitized headers
      if (req.url === "/api/deny") return false;
      if (req.url === "/api/throw") throw new Error("sensitive db error at 127.0.0.1:5432");
      // Attempt to tamper with req.headers inside authorize — must NOT affect forwarded headers
      delete req.headers[REMOTE_INGRESS_HEADER];
      req.headers["host"] = "tampered.local";
      return true;
    });

    const { ingress } = await mountIngress((req, res) => {
      upstreamSpy(req.url, req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          url: req.url,
          host: req.headers["host"],
          remote: req.headers[REMOTE_INGRESS_HEADER],
          xfHost: req.headers["x-forwarded-host"],
          xfProto: req.headers["x-forwarded-proto"],
        }),
      );
    }, authSpy);

    // Invalid Host -> rejected BEFORE authorize
    const wrongHost = await sendHttpRequest({
      port: ingress.port,
      path: "/api/ok",
      headers: { Host: "localhost:3300" },
    });
    expect(wrongHost.status).toBe(421);
    expect(authSpy).not.toHaveBeenCalled();
    expect(upstreamSpy).not.toHaveBeenCalled();

    // authorize returns false -> 403, upstream untouched
    const denied = await sendHttpRequest({
      port: ingress.port,
      path: "/api/deny",
      headers: { Host: HOSTNAME },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.toString("utf8")).toBe("Forbidden");
    expect(denied.headers["connection"]).toBe("close");
    expect(upstreamSpy).not.toHaveBeenCalled();

    // authorize throws -> 503 + generic body, zero error/address leakage
    const threw = await sendHttpRequest({
      port: ingress.port,
      path: "/api/throw",
      headers: { Host: HOSTNAME },
    });
    expect(threw.status).toBe(503);
    expect(threw.body.toString("utf8")).toBe("Service Unavailable");
    expect(threw.body.toString("utf8")).not.toContain("127.0.0.1");
    expect(threw.body.toString("utf8")).not.toContain("5432");
    expect(threw.body.toString("utf8")).not.toContain("sensitive");
    expect(upstreamSpy).not.toHaveBeenCalled();

    // Encoded unreserved pathname `/%61pi/ok` canonicalized to `/api/ok` for BOTH authorize & upstream
    const ok = await sendHttpRequest({
      port: ingress.port,
      path: "/%61pi/ok",
      headers: {
        Host: `${HOSTNAME.toUpperCase()}:443`,
        "X-Mediary-Remote": "spoofed-lan",
        "CF-Ray": "fake-cf",
        "X-Forwarded-For": "1.2.3.4",
        "X-Middleware-Subrequest": "proxy:proxy",
      },
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body.toString("utf8"))).toEqual({
      url: "/api/ok",
      host: HOSTNAME,
      remote: REMOTE_INGRESS_VALUE,
      xfHost: HOSTNAME,
      xfProto: "https",
    });
  });

  it("keeps the gate sealed until the SDK returns a verified host and then pins it", async () => {
    const upstream = await startLoopbackUpstream((_req, res) => res.end("ok"));
    cleanups.push(upstream.close);
    let expected: string | undefined;
    const authorize = vi.fn(async () => true);
    const gate = await openRemoteIngress({ hostname: () => expected, port: upstream.port, authorize });
    cleanups.push(gate.close);
    const request = (host: string) => sendHttpRequest({ port: gate.port, headers: { Host: host } });
    expect((await request(HOSTNAME)).status).toBe(503);
    expect(authorize).not.toHaveBeenCalled();
    expected = HOSTNAME;
    expect((await request(HOSTNAME)).status).toBe(200);
    expected = "other.example";
    expect((await request(expected)).status).toBe(421);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("blocks raw TCP smuggling, duplicate headers, h2c/websocket upgrade, CONNECT, TRACE, header flooding, and pipelining after rejection", async () => {
    const upstreamHits = vi.fn();
    const authSpy = vi.fn(async () => true);

    const { ingress } = await mountIngress((_req, res) => {
      upstreamHits();
      res.writeHead(200);
      res.end("ok");
    }, authSpy);

    const rawCases: Array<[string, string, RegExp]> = [
      [
        "CL.TE smuggling",
        `POST /api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "Duplicate Content-Length",
        `POST /api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nhi`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "Duplicate Host",
        `GET /api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\nHost: localhost:3300\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "Obfuscated Transfer-Encoding",
        `POST /api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "GET with body",
        `GET /api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\nContent-Length: 4\r\n\r\ntest`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "Absolute-form request target",
        `GET http://127.0.0.1:3300/api/test HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "Path traversal",
        `GET /Users/%252e%252e/settings HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "CONNECT method",
        `CONNECT 127.0.0.1:3300 HTTP/1.1\r\nHost: 127.0.0.1:3300\r\n\r\n`,
        /^HTTP\/1\.1 405 /,
      ],
      [
        "h2c Upgrade smuggling",
        `GET / HTTP/1.1\r\nHost: ${HOSTNAME}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "WebSocket Upgrade",
        `GET /embywebsocket HTTP/1.1\r\nHost: ${HOSTNAME}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
      [
        "TRACE method",
        `TRACE / HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\n`,
        /^HTTP\/1\.1 405 /,
      ],
      [
        "Pipelined valid request after rejected request",
        `GET /../secret HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\nGET /api/ok HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\n`,
        /^HTTP\/1\.1 400 /,
      ],
    ];

    for (const [label, payload, expectedStatusRe] of rawCases) {
      const response = await sendRawTcp(ingress.port, payload);
      expect(response, label).toMatch(expectedStatusRe);
      expect(response, `${label} must close connection`).toMatch(/Connection: close/i);
    }

    // > 100 headers MUST reject with 431 (proving Node does not silently truncate trailing Origin)
    const manyHeaders = [
      `POST /api/auth/login HTTP/1.1`,
      `Host: ${HOSTNAME}`,
      ...Array.from({ length: 105 }, (_, i) => `X-Pad-${i}: v`),
      `Origin: https://evil.example`,
      `Content-Length: 0`,
      "",
      "",
    ].join("\r\n");
    const floodRes = await sendRawTcp(ingress.port, manyHeaders);
    expect(floodRes).toMatch(/^HTTP\/1\.1 431 /);

    expect(authSpy).not.toHaveBeenCalled();
    expect(upstreamHits).not.toHaveBeenCalled();
  });

  it("gates Expect: 100-continue behind authorize so unauthorized uploads never receive 100 Continue", async () => {
    const upstreamBodies: string[] = [];
    const { ingress } = await mountIngress(
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          upstreamBodies.push(text);
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`got:${text}`);
        });
      },
      async (req) => req.url === "/api/upload-ok",
    );

    const deniedRaw = await sendRawTcp(
      ingress.port,
      `POST /api/upload-denied HTTP/1.1\r\nHost: ${HOSTNAME}\r\nOrigin: ${PUBLIC_ORIGIN}\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n`,
    );
    expect(deniedRaw).not.toContain("100 Continue");
    expect(deniedRaw).toMatch(/^HTTP\/1\.1 403 /);

    const allowedRaw = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingress.port }, () => {
        socket.write(
          `POST /api/upload-ok HTTP/1.1\r\nHost: ${HOSTNAME}\r\nOrigin: ${PUBLIC_ORIGIN}\r\nExpect: 100-continue\r\nContent-Length: 5\r\nConnection: close\r\n\r\n`,
        );
      });
      let acc = "";
      let sentBody = false;
      socket.on("data", (chunk: Buffer) => {
        acc += chunk.toString("utf8");
        if (!sentBody && acc.includes("100 Continue")) {
          sentBody = true;
          socket.write("hello");
        }
      });
      socket.on("end", () => resolve(acc));
      socket.on("error", reject);
    });
    expect(allowedRaw).toContain("HTTP/1.1 100 Continue");
    expect(allowedRaw).toContain("HTTP/1.1 200 OK");
    expect(allowedRaw).toContain("got:hello");
    expect(upstreamBodies).toEqual(["hello"]);
  });

  it("supports Next.js Server Actions, same-origin APIs (resolveRequestOrigin + isSameOriginMutation), and multiple Set-Cookie headers", async () => {
    const observedHeaders: Headers[] = [];
    const { ingress, upstreamPort } = await mountIngress((req, res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") h.set(k, v);
      }
      observedHeaders.push(h);

      if (req.headers["next-action"]) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(303, {
            "content-type": "text/x-component",
            "x-action-redirect": `http://127.0.0.1:${upstreamPort}/settings?saved=1;push`,
            "x-action-revalidated": '[[],0,0]',
            "x-powered-by": "Next.js",
            "set-cookie": [
              "mt_session=tok1.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
              "mt_pref=dark; Path=/; Secure; SameSite=Lax",
            ],
          });
          res.end(`action:${Buffer.concat(chunks).toString("utf8")}`);
        });
        return;
      }

      const nextReq = new NextRequest(`http://127.0.0.1:${upstreamPort}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: h,
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "x-powered-by": "Next.js",
        server: "internal-node",
      });
      res.end(
        JSON.stringify({
          origin: resolveRequestOrigin(h),
          sameOrigin: isSameOriginMutation(nextReq),
        }),
      );
    });

    // 1. Same-origin Next Server Action succeeds & rewrites loopback x-action-redirect
    const actionRes = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/settings",
      headers: {
        Host: HOSTNAME,
        Origin: PUBLIC_ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "Next-Action": "7f1234567890abcdef",
        "Next-Router-State-Tree": "%5B%22%22%5D",
        RSC: "1",
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: '["save"]',
    });
    expect(actionRes.status).toBe(303);
    expect(actionRes.headers["x-action-redirect"]).toBe(`${PUBLIC_ORIGIN}/settings?saved=1;push`);
    expect(actionRes.headers["x-action-revalidated"]).toBe('[[],0,0]');
    expect(actionRes.headers["x-powered-by"]).toBeUndefined();
    expect(actionRes.headers["set-cookie"]).toEqual([
      "mt_session=tok1.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
      "mt_pref=dark; Path=/; Secure; SameSite=Lax",
    ]);
    expect(actionRes.body.toString("utf8")).toBe('action:["save"]');

    // 2. Cross-origin Next Server Action blocked at ingress
    const evilAction = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/settings",
      headers: {
        Host: HOSTNAME,
        Origin: "https://evil.example",
        "Next-Action": "7f1234567890abcdef",
      },
      body: '["pwn"]',
    });
    expect(evilAction.status).toBe(403);

    // 3. Same-origin API integrates cleanly with resolveRequestOrigin & isSameOriginMutation
    const apiRes = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/api/auth/login",
      headers: {
        Host: HOSTNAME,
        Origin: `${PUBLIC_ORIGIN}:443`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: "secret" }),
    });
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers["server"]).toBeUndefined();
    expect(apiRes.headers["x-powered-by"]).toBeUndefined();
    expect(JSON.parse(apiRes.body.toString("utf8"))).toEqual({
      origin: PUBLIC_ORIGIN,
      sameOrigin: true,
    });
    expect(observedHeaders[observedHeaders.length - 1]?.get(REMOTE_INGRESS_HEADER)).toBe(
      REMOTE_INGRESS_VALUE,
    );
  });

  it("supports Virtual Emby CORS (preflight + cross-origin auth without cookies) while blocking cross-origin non-Emby routes", async () => {
    const receivedCookies: Array<string | undefined> = [];
    const { ingress } = await mountIngress((req, res) => {
      receivedCookies.push(req.headers["cookie"]);
      const origin = req.headers["origin"] ?? "";
      const corsHeaders: Record<string, string> = {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, X-Emby-Authorization, X-Emby-Token, X-MediaBrowser-Token, Content-Type, Range",
        "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, ETag",
        Vary: "Origin",
      };
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      res.writeHead(200, { ...corsHeaders, "content-type": "application/json" });
      res.end(
        JSON.stringify({
          path: req.url,
          origin,
          embyAuth: req.headers["x-emby-authorization"] ?? null,
        }),
      );
    });

    const root = await sendHttpRequest({
      port: ingress.port, method: "GET", path: "/System/Info/Public?a=%2F%2b",
      headers: { Host: HOSTNAME },
    });
    expect(JSON.parse(root.body.toString()).path).toBe("/emby/System/Info/Public?a=%2F%2b");

    // Preflight on root-aliased Virtual Emby route
    const preflight = await sendHttpRequest({
      port: ingress.port,
      method: "OPTIONS",
      path: "/Users/AuthenticateByName",
      headers: {
        Host: HOSTNAME,
        Origin: "https://app.emby.media",
        "Sec-Fetch-Site": "cross-site",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "x-emby-authorization, content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("https://app.emby.media");
    expect(preflight.headers["access-control-expose-headers"]).toContain("Content-Range");
    expect(preflight.headers["vary"]).toBe("Origin");

    // Cross-origin Emby POST passes through AND strips Cookie
    const embyPost = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/emby/Users/AuthenticateByName",
      headers: {
        Host: HOSTNAME,
        Origin: "https://app.emby.media",
        "Sec-Fetch-Site": "cross-site",
        "X-Emby-Authorization": 'MediaBrowser Client="Infuse"',
        Cookie: "mt_session=must-not-leak-cross-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ Username: "owner" }),
    });
    expect(embyPost.status).toBe(200);
    expect(receivedCookies[receivedCookies.length - 1]).toBeUndefined();
    expect(JSON.parse(embyPost.body.toString("utf8"))).toEqual({
      path: "/emby/Users/AuthenticateByName",
      origin: "https://app.emby.media",
      embyAuth: 'MediaBrowser Client="Infuse"',
    });

    // Cross-origin non-Emby route is strictly blocked
    const nonEmbyCrossOrigin = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/api/auth/password",
      headers: {
        Host: HOSTNAME,
        Origin: "https://app.emby.media",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(nonEmbyCrossOrigin.status).toBe(403);

    // Origin: null and HTTP downgrade of our hostname are rejected even on /emby/*
    for (const badOrigin of ["null", `http://${HOSTNAME}`]) {
      const bad = await sendHttpRequest({
        port: ingress.port,
        method: "GET",
        path: "/emby/System/Info/Public",
        headers: { Host: HOSTNAME, Origin: badOrigin },
      });
      expect(bad.status).toBe(403);
    }

    // Disallowed CORS preflight method on Virtual Emby is rejected
    const badPreflightMethod = await sendHttpRequest({
      port: ingress.port,
      method: "OPTIONS",
      path: "/emby/Items",
      headers: {
        Host: HOSTNAME,
        Origin: "https://app.emby.media",
        "Access-Control-Request-Method": "PUT",
      },
    });
    expect(badPreflightMethod.status).toBe(403);
  });

  it("handles 302 redirects (external CDN verbatim, upstream loopback rewritten, other loopback port blocked)", async () => {
    const externalCdnUrl = "https://cdnfdfs.115.com/dl/movie.mkv?t=1700000000&sign=abc%2B123%3D";
    const { ingress, upstreamPort } = await mountIngress((req, res) => {
      if (req.url === "/emby/Videos/mov_1/stream") {
        res.writeHead(302, { Location: externalCdnUrl, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (req.url === "/internal-redirect") {
        res.writeHead(307, { Location: `http://127.0.0.1:${upstreamPort}/login?from=%2F` });
        res.end();
        return;
      }
      if (req.url === "/leak-other-port") {
        res.writeHead(302, { Location: "http://127.0.0.1:5432/admin" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cdnRes = await sendHttpRequest({
      port: ingress.port,
      path: "/emby/Videos/mov_1/stream",
      headers: { Host: HOSTNAME },
    });
    expect(cdnRes.status).toBe(302);
    expect(cdnRes.headers["location"]).toBe(externalCdnUrl);

    const rewrittenRes = await sendHttpRequest({
      port: ingress.port,
      path: "/internal-redirect",
      headers: { Host: HOSTNAME },
    });
    expect(rewrittenRes.status).toBe(307);
    expect(rewrittenRes.headers["location"]).toBe(`${PUBLIC_ORIGIN}/login?from=%2F`);

    const blockedLeak = await sendHttpRequest({
      port: ingress.port,
      path: "/leak-other-port",
      headers: { Host: HOSTNAME },
    });
    expect(blockedLeak.status).toBe(502);
    expect(blockedLeak.headers["location"]).toBeUndefined();
    expect(blockedLeak.body.toString("utf8")).not.toContain("5432");
  });

  it("streams video Range (206 Partial Content) and HEAD metadata without buffering or corruption", async () => {
    const fullVideo = Buffer.alloc(64 * 1024);
    for (let i = 0; i < fullVideo.length; i += 1) {
      fullVideo[i] = (i * 31) & 0xff;
    }

    const { ingress } = await mountIngress((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(fullVideo.length),
          "Accept-Ranges": "bytes",
          ETag: '"vid-etag-1"',
        });
        res.end();
        return;
      }
      const range = req.headers["range"];
      const match = typeof range === "string" ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
      if (match) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = fullVideo.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${start}-${end}/${fullVideo.length}`,
          "Content-Length": String(slice.length),
          "Accept-Ranges": "bytes",
          ETag: '"vid-etag-1"',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(fullVideo.length) });
      res.end(fullVideo);
    });

    const headRes = await sendHttpRequest({
      port: ingress.port,
      method: "HEAD",
      path: "/emby/Videos/mov_550/stream",
      headers: { Host: HOSTNAME },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers["content-length"]).toBe(String(fullVideo.length));
    expect(headRes.headers["accept-ranges"]).toBe("bytes");
    expect(headRes.body.length).toBe(0);

    const rangeRes = await sendHttpRequest({
      port: ingress.port,
      method: "GET",
      path: "/emby/Videos/mov_550/stream",
      headers: { Host: HOSTNAME, Range: "bytes=4096-12287" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe(`bytes 4096-12287/${fullVideo.length}`);
    expect(rangeRes.headers["etag"]).toBe('"vid-etag-1"');
    expect(rangeRes.body.equals(fullVideo.subarray(4096, 12288))).toBe(true);
  });

  it("streams SSE incrementally without buffering, propagates client cancel to upstream, and signals mid-stream upstream aborts", async () => {
    let upstreamCancelled = false;
    let releaseSecondEvent: (() => void) | null = null;
    let notifyUpstreamClosed: (() => void) | null = null;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      notifyUpstreamClosed = resolve;
    });

    const { ingress } = await mountIngress((req, res) => {
      if (req.url === "/api/sse") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
        });
        res.flushHeaders();
        res.write("data: event-1\n\n");
        releaseSecondEvent = () => {
          if (!res.destroyed) {
            res.write("data: event-2\n\n");
            res.end();
          }
        };
        return;
      }
      if (req.url === "/api/sse-cancel") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.flushHeaders();
        res.write("data: open\n\n");
        res.on("close", () => {
          if (!res.writableFinished) {
            upstreamCancelled = true;
            notifyUpstreamClosed?.();
          }
        });
        return;
      }
      if (req.url === "/api/sse-drop") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.flushHeaders();
        res.write("data: partial\n\n");
        setTimeout(() => res.socket?.destroy(), 25);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // 1. Incremental SSE delivery BEFORE upstream finishes
    const sseEvents: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: ingress.port, path: "/api/sse", headers: { Host: HOSTNAME } },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            sseEvents.push(chunk);
            if (sseEvents.length === 1) {
              // Event 1 arrived BEFORE releaseSecondEvent() was even called -> proves zero buffering!
              expect(chunk).toContain("data: event-1");
              releaseSecondEvent?.();
            }
          });
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(sseEvents.join("")).toBe("data: event-1\n\ndata: event-2\n\n");

    // 2. Client cancellation immediately aborts upstream SSE handler
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: ingress.port, path: "/api/sse-cancel", headers: { Host: HOSTNAME } },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => undefined);
      req.end();
      setTimeout(() => reject(new Error("Timed out waiting for SSE open")), 2000).unref();
    });
    await Promise.race([
      upstreamClosedPromise,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("Upstream was not cancelled")), 1500)),
    ]);
    expect(upstreamCancelled).toBe(true);

    // 3. Abrupt upstream mid-stream socket kill destroys client stream (not clean EOF)
    const droppedCleanly = await new Promise<boolean>((resolve) => {
      let endedCleanly = false;
      const req = http.request(
        { host: "127.0.0.1", port: ingress.port, path: "/api/sse-drop", headers: { Host: HOSTNAME } },
        (res) => {
          res.resume();
          res.on("end", () => {
            endedCleanly = true;
          });
          res.on("error", () => resolve(false));
          res.on("close", () => resolve(endedCleanly && res.complete));
        },
      );
      req.on("error", () => resolve(false));
      req.end();
    });
    expect(droppedCleanly).toBe(false);
  });

  it("returns non-leaking 502 when upstream is down and closes promptly & idempotently even with live SSE streams", async () => {
    // Allocate then immediately free a port so upstream refuses connections deterministically
    const deadServer = await startLoopbackUpstream((_req, res) => res.end());
    const deadPort = deadServer.port;
    await deadServer.close();

    const downIngress = await openRemoteIngress({
      hostname: HOSTNAME,
      port: deadPort,
      authorize: async () => true,
    });
    cleanups.push(downIngress.close);

    const badGw = await sendHttpRequest({
      port: downIngress.port,
      path: "/api/health",
      headers: { Host: HOSTNAME },
    });
    expect(badGw.status).toBe(502);
    const bodyText = badGw.body.toString("utf8");
    expect(bodyText).toBe("Bad Gateway");
    expect(bodyText).not.toContain("127.0.0.1");
    expect(bodyText).not.toContain(String(deadPort));
    expect(bodyText).not.toContain("ECONNREFUSED");

    // Live SSE stream during close(): close() aborts upstream and resolves promptly & idempotently
    let upstreamAbortedOnClose = false;
    const { ingress } = await mountIngress((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      res.write("data: alive\n\n");
      res.on("close", () => {
        if (!res.writableFinished) upstreamAbortedOnClose = true;
      });
    });

    const sseOpen = new Promise<http.ClientRequest>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: ingress.port, path: "/api/sse", headers: { Host: HOSTNAME } },
        (res) => {
          res.on("error", () => undefined);
          res.once("data", () => resolve(req));
        },
      );
      req.on("error", () => undefined);
      req.end();
      setTimeout(() => reject(new Error("SSE did not open")), 1500).unref();
    });
    const liveReq = await sseOpen;

    const startMs = Date.now();
    await Promise.all([ingress.close(), ingress.close()]);
    expect(Date.now() - startMs).toBeLessThan(1000);
    liveReq.destroy();

    // Give Node event loop a tick to observe upstream socket teardown
    await new Promise((r) => setTimeout(r, 40));
    expect(upstreamAbortedOnClose).toBe(true);

    // Subsequent connection attempts fail after close()
    await expect(
      sendHttpRequest({ port: ingress.port, path: "/", headers: { Host: HOSTNAME } }),
    ).rejects.toThrow();
  });

  it("handles chunked POST, large POST (>64 KiB) across async authorize, client abort during authorize, 204/304, keep-alive reuse, and malformed upstream responses", async () => {
    const upstreamHits: string[] = [];
    const { ingress } = await mountIngress(
      (req, res) => {
        upstreamHits.push(`${req.method} ${req.url}`);
        if (req.url === "/api/no-content") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url === "/api/not-modified") {
          res.writeHead(304, { ETag: '"v1"' });
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const buf = Buffer.concat(chunks);
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(buf.length) });
          res.end(buf);
        });
      },
      async (req) => {
        await new Promise((r) => setTimeout(r, 25));
        return req.url !== "/api/deny-after-ka";
      },
    );

    // 1. Chunked POST body with async authorize
    const chunkedRaw = await sendRawTcp(
      ingress.port,
      [
        `POST /api/chunked HTTP/1.1`,
        `Host: ${HOSTNAME}`,
        `Origin: ${PUBLIC_ORIGIN}`,
        `Transfer-Encoding: chunked`,
        `Connection: close`,
        "",
        `5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`,
      ].join("\r\n"),
    );
    expect(chunkedRaw).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(chunkedRaw).toContain("hello world");

    // 2. Large (>64 KiB) Content-Length POST body with async authorize
    const bigPayload = Buffer.alloc(96 * 1024, 0x61);
    const bigRes = await sendHttpRequest({
      port: ingress.port,
      method: "POST",
      path: "/api/big",
      headers: {
        Host: HOSTNAME,
        Origin: PUBLIC_ORIGIN,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bigPayload.length),
      },
      body: bigPayload,
    });
    expect(bigRes.status).toBe(200);
    expect(bigRes.body.equals(bigPayload)).toBe(true);

    // 3. Client aborts while authorize is still pending -> upstream NEVER called
    const hitsBeforeAbort = upstreamHits.length;
    await new Promise<void>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingress.port }, () => {
        socket.write(`GET /api/abort-during-auth HTTP/1.1\r\nHost: ${HOSTNAME}\r\n\r\n`);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 5);
      });
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(upstreamHits.length).toBe(hitsBeforeAbort);

    // 4. 204 No Content and 304 Not Modified preserve status with empty body
    const res204 = await sendHttpRequest({
      port: ingress.port,
      path: "/api/no-content",
      headers: { Host: HOSTNAME },
    });
    expect(res204.status).toBe(204);
    expect(res204.body.length).toBe(0);

    const res304 = await sendHttpRequest({
      port: ingress.port,
      path: "/api/not-modified",
      headers: { Host: HOSTNAME },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers["etag"]).toBe('"v1"');
    expect(res304.body.length).toBe(0);

    // 5. Keep-alive connection handles sequential valid requests cleanly
    const kaAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (const p of ["/api/ka1", "/api/ka2"]) {
        const kaRes = await new Promise<LoopbackResponse>((resolve, reject) => {
          const req = http.request(
            { host: "127.0.0.1", port: ingress.port, path: p, headers: { Host: HOSTNAME }, agent: kaAgent },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(kaRes.status).toBe(200);
      }
    } finally {
      kaAgent.destroy();
    }

    // 6. Ambiguous upstream response (duplicate Location) -> 502 Bad Gateway without leakage
    const rawUpstream = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end(
          [
            "HTTP/1.1 302 Found",
            "Location: https://a.example/1",
            "Location: https://b.example/2",
            "Content-Length: 0",
            "Connection: close",
            "",
            "",
          ].join("\r\n"),
        );
      });
    });
    const rawPort = await new Promise<number>((resolve, reject) => {
      rawUpstream.once("error", reject);
      rawUpstream.listen(0, "127.0.0.1", () => {
        const addr = rawUpstream.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("raw upstream failed"));
          return;
        }
        resolve(addr.port);
      });
    });
    cleanups.push(() => new Promise<void>((resolve) => rawUpstream.close(() => resolve())));

    const rawIngress = await openRemoteIngress({
      hostname: HOSTNAME,
      port: rawPort,
      authorize: async () => true,
    });
    cleanups.push(rawIngress.close);

    const ambigRes = await sendHttpRequest({
      port: rawIngress.port,
      path: "/redirect",
      headers: { Host: HOSTNAME },
    });
    expect(ambigRes.status).toBe(502);
    expect(ambigRes.headers["location"]).toBeUndefined();
    expect(ambigRes.body.toString("utf8")).toBe("Bad Gateway");
  });
});
