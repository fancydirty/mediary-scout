import http from "node:http";
import fc from "fast-check";
import { buildThrottleKey } from "./login-throttle";
import { afterEach, expect, it } from "vitest";
import { openRemoteIngress, type RemoteIngressHandle } from "./remote-ingress";
import { authorizeRemoteRequest, localControlOrigin } from "./remote-identity";
import { isRemoteRequest, sessionCookieName } from "./request-boundary";
import { allowsTailnetMedia, tailnetPath } from "./tailnet-media";

const handles: RemoteIngressHandle[] = [];
const servers: http.Server[] = [];
const secret = "n".repeat(43);
const ip = "100.88.1.2";
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  for (const server of servers.splice(0)) server.close();
});

async function start(tailnet: boolean) {
  const host = tailnet ? ip : "test.example.org";
  const calls: Headers[] = [];
  const server = http.createServer((req, res) => {
    calls.push(new Headers(req.headers as Record<string, string>));
    if (req.url === "/move")
      res.setHeader("location", "http://127.0.0.1:" + (server.address() as { port: number }).port + "/home");
    res.end("ok");
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const ingress = await openRemoteIngress({
    port: (server.address() as { port: number }).port,
    hostname: host,
    ...(tailnet ? { tailnet: { secret, protocol: "http" as const } } : {}),
    authorize: (req) => authorizeRemoteRequest(req, async () => true),
  });
  handles.push(ingress);
  const send = (headers: Record<string, string>, path = "/emby/Items/Counts") =>
    new Promise<{ status: number; location?: string | undefined }>((resolve, reject) => {
      const call = http.get(
        { host: "127.0.0.1", port: ingress.port, path, headers: { host, ...headers } },
        (res) => {
          res.resume();
          res.once("end", () => resolve({ status: res.statusCode!, location: res.headers.location }));
        },
      );
      call.once("error", reject);
    });
  return { send, calls };
}

it("private media capability never grants LAN control, even through an existing public gateway", async () => {
  const tail = await start(true),
    publicGate = await start(false);
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("direct", "peer-relay", "private-derp", "derp", "unknown", "DIRECT", "direct, derp"),
      async (path) => {
        const headers = {
          "x-mediary-link": secret,
          "x-mediary-path": path,
          "x-mediary-remote": "tailscale",
          "x-mediary-proof": "forged",
        };
        expect(allowsTailnetMedia(new Headers(headers))).toBe(false);
        expect((await publicGate.send(headers)).status).toBe(200);
        const ordinary = publicGate.calls.at(-1)!;
        expect(tailnetPath(ordinary)).toBeNull();
        expect(ordinary.has("x-mediary-link")).toBe(false);
        expect((await tail.send(headers)).status).toBe(200);
        const reached = tail.calls.at(-1)!;
        expect(reached.has("x-mediary-link")).toBe(false);
        expect(reached.get("x-forwarded-proto")).toBe("http");
        expect(isRemoteRequest(reached)).toBe(true);
        expect(sessionCookieName(reached)).toBe("mt_tailnet_session");
        expect(localControlOrigin(reached)).toBeNull();
        expect(allowsTailnetMedia(reached)).toBe(["direct", "peer-relay", "private-derp"].includes(path));
      },
    ),
    {
      examples: [["direct"], ["peer-relay"], ["private-derp"], ["derp"], ["unknown"], ["direct, derp"]],
      numRuns: 18,
    },
  );
});

it("only the parent bridge forwards authenticated requests for its own host and scheme", async () => {
  const { send, calls } = await start(true);
  const headers = { "x-mediary-link": secret, "x-mediary-path": "direct" };
  expect((await send({ "x-mediary-link": "bad" })).status).toBe(403);
  expect((await send({})).status).toBe(403);
  expect((await send({ ...headers, host: "third.example" })).status).toBe(421);
  expect((await send({ ...headers, origin: "https://" + ip }, "/api/auth/bootstrap")).status).toBe(403);
  expect((await send(headers, "/settings")).status).toBe(303);
  expect((await send({ ...headers, cookie: "__Host-mt_session=from-tunnel" }, "/settings")).status).toBe(303);
  const signed = { ...headers, cookie: "mt_tailnet_session=private", origin: "http://" + ip };
  for (const path of ["/api/auth/password", "/api/remote-access", "/api/tailnet", "/api/sync/reveal"]) {
    expect((await send(signed, path)).status).toBe(403);
  }
  expect(calls).toHaveLength(0);
  expect(await send(signed, "/move")).toMatchObject({ status: 200, location: "http://" + ip + "/home" });
  expect(localControlOrigin(new Headers({ host: ip }))).toBeNull();
});

it("uses only the trusted bridge peer for the private login bucket", async () => {
  const { send, calls } = await start(true);
  for (const peer of ["100.88.1.43", "100.88.1.44", "100.88.1.43"]) {
    await send({ "x-mediary-link": secret, "x-mediary-peer": peer, "x-forwarded-for": "203.0.113.10" });
  }
  const keys = calls.map((h) => buildThrottleKey(h, ""));
  expect(keys).toHaveLength(3);
  expect(keys[0]).toBe(keys[2]);
  expect(keys[0]).not.toEqual(keys[1]);
  expect(keys[0]).not.toContain("100.88");
  expect(buildThrottleKey(new Headers({ "x-mediary-peer": "invented" }), "")).toBe("|unknown");
});
