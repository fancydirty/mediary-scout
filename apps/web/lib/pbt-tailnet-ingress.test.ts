import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { openRemoteIngress, type RemoteIngressHandle } from "./remote-ingress";
import { localControlOrigin } from "./remote-identity";
import { isRemoteRequest } from "./request-boundary";
import { allowsTailnetMedia, tailnetPath } from "./tailnet-media";

const handles: RemoteIngressHandle[] = [];
const servers: http.Server[] = [];
const secret = randomBytes(32).toString("base64url");
const ip = "http://100.88.1.2";
const dns = "https://mediary.home.ts.net";
const target = "/%73ettings?q=%2f%2B&v=1&v=2";
afterEach(async () => {
  await Promise.all(handles.splice(0).map(h => h.close()));
  for (const server of servers.splice(0)) server.close();
});

function sign(origin = ip, path = "direct", method = "GET", body = Buffer.alloc(0), time = Date.now(), url = target) {
  const timestamp = String(time), nonce = randomBytes(16).toString("hex"), peer = "100.90.1.42";
  const hash = ["GET","HEAD","OPTIONS"].includes(method) ? "-" : createHash("sha256").update(body).digest("hex");
  const signature = createHmac("sha256", secret).update(
    ["mediary-tailnet-v1", origin, method, url, peer, path, timestamp, nonce, hash].join("\n")).digest("hex");
  return { "x-mediary-origin": origin, "x-mediary-path": path, "x-mediary-peer": peer,
    "x-mediary-timestamp": timestamp, "x-mediary-nonce": nonce, "x-mediary-body-sha256": hash, "x-mediary-signature": signature };
}

async function start() {
  const calls: { headers: Headers; url: string; body: Buffer }[] = [];
  const origins = new Set([ip]);
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ headers: new Headers(req.headers as Record<string,string>), url: req.url!, body: Buffer.concat(chunks) });
    res.end("ok");
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const ingress = await openRemoteIngress({
    port: (server.address() as { port: number }).port,
    tailnet: { secret, accepts: origin => origins.has(origin) },
    authorize: async () => true,
  });
  handles.push(ingress);
  const send = (headers: Record<string,string|string[]>, method = "GET", body?: Buffer, url = target, origin = ip) =>
    new Promise<number>((resolve, reject) => {
      const call = http.request({ host:"127.0.0.1", port:ingress.port, method, path:url,
        headers:{ host:new URL(origin).host, origin, ...headers } }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode!));
      });
      call.once("error", reject);
      if (body) call.write(body);
      call.end();
    });
  return { calls, send, origins };
}

it("authenticates the original target and both current listeners, independent of media capability", async () => {
  const { calls, send, origins } = await start();
  expect(await send(sign(dns), "GET", undefined, target, dns)).toBe(403);
  expect(await send(sign())).toBe(200);
  origins.add(dns);
  await fc.assert(fc.asyncProperty(fc.constantFrom(ip,dns),
    fc.constantFrom("direct","peer-relay","private-derp","derp","unknown"), async (origin, path) => {
      const fields = sign(origin, path);
      expect(await send(fields, "GET", undefined, target, origin)).toBe(200);
      const {headers, url} = calls.at(-1)!;
      expect(url).toBe(target.replace("%73", "s"));
      for (const key of Object.keys(fields)) expect(headers.has(key)).toBe(false);
      expect(isRemoteRequest(headers)).toBe(true);
      expect(localControlOrigin(headers)).toBeNull();
      expect(tailnetPath(headers)).toBe(path);
      expect(allowsTailnetMedia(headers)).toBe(["direct","peer-relay","private-derp"].includes(path));
    }), { examples: [[ip,"derp"],[dns,"unknown"],[ip,"direct"],[dns,"private-derp"],[ip,"peer-relay"]] });
  origins.delete(dns);
  expect(await send(sign(dns), "GET", undefined, target, dns)).toBe(403);
  expect(await send(sign())).toBe(200);
});

it("requires all seven fields exactly once, rejects mismatches and consumes a nonce only after verification", async () => {
  const {calls, send} = await start();
  for (const key of Object.keys(sign())) {
    const fields: Record<string,string> = sign();
    const value = fields[key]!;
    delete fields[key];
    expect(await send(fields)).toBe(403);
    expect(await send({...fields,[key]:[value,value]})).toBe(403);
    expect(await send({...fields,[key]:value+"0"})).toBe(403);
  }
  for (const delta of [-31000,31000]) expect(await send(sign(ip,"direct","GET",undefined,Date.now()+delta))).toBe(403);
  expect(await send(sign(ip,"DIRECT"))).toBe(403);
  expect(await send({...sign(),host:"external.example"})).toBe(421);
  expect(await send({...sign(),origin:dns})).toBe(403);
  const signed = sign();
  expect(await send(signed,"GET",undefined,target+"x")).toBe(403);
  expect(await send(signed,"HEAD")).toBe(403);
  expect(calls).toHaveLength(0);
  expect((await Promise.all([send(signed),send(signed)])).sort()).toEqual([200,403]);
  expect(calls).toHaveLength(1);
});

it("verifies chunked entities including empty writes before upstream, with a hard 32 MiB cap", async () => {
  const {calls,send} = await start();
  for (const method of ["GET","HEAD","OPTIONS"]) {
    expect(await send({...sign(ip,"direct",method),"content-length":"1"},method,Buffer.from("1"))).toBe(400);
  }
  expect(await send({...sign(ip,"direct","POST"),"content-length":String(32*1024*1024+1)},"POST")).toBe(413);
  expect(calls).toHaveLength(0);
  for (const method of ["POST","PATCH","PUT","DELETE"]) {
    const body = randomBytes(131073);
    const signed = sign(ip,"unknown",method,body);
    const before = calls.length;
    const headers = {...signed, "transfer-encoding":"chunked"};
    expect(await send(headers,method,Buffer.from("different"))).toBe(403);
    expect(calls).toHaveLength(before);
    expect(await send(headers,method,body)).toBe(200);
    expect(calls.at(-1)!.body.equals(body)).toBe(true);
    expect(await send(sign(ip,"derp",method),method)).toBe(200);
  }
});

it("retains a nonce through the inclusive end of a future stamp's validity window", async () => {
  const { send, calls } = await start();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const future = sign(ip, "direct", "GET", undefined, now + 30000);
    expect(await send(future)).toBe(200);
    expect(await send(sign(ip, "direct", "GET", undefined, now - 30000))).toBe(200);
    clock.mockReturnValue(now + 60000);
    expect(await send(future)).toBe(403);
    expect(await send(sign(ip, "direct", "GET", undefined, now + 30000))).toBe(200);
    expect(await send(sign(ip, "direct", "GET", undefined, now + 29999))).toBe(403);
    expect(calls).toHaveLength(3);
  } finally { clock.mockRestore(); }
});

it("bounds streamed uploads even without Content-Length", async () => {
  const {send, calls} = await start();
  const bytes = Buffer.alloc(32 * 1024 * 1024 + 1, 65);
  const payload = bytes.subarray(0,-1);
  const fields = { ...sign(ip, "direct", "POST", payload), "transfer-encoding":"chunked" };
  expect(await send(fields, "POST", bytes)).toBe(413);
  expect(calls).toHaveLength(0);
  expect(await send(fields, "POST", payload)).toBe(200);
  expect(calls[0]!.body.equals(payload)).toBe(true);
}, 15000);
