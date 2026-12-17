import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import fc from "fast-check";
import { expect, it } from "vitest";
import { hostOrigin, request } from "../../../skills/mediary-sources/scripts/host.mjs";
import { isSourceSetupHost } from "./source-setup-host";

const port = fc.integer({ min: 1, max: 65535 });
const octet = fc.integer({ min: 0, max: 255 });

it("a desktop manifest cannot redirect its local credential to a LAN deployment or public HTTPS host", () => {
  fc.assert(fc.property(octet, octet, port, (a, b, n) => {
    const lan = `http://192.168.${a}.${b}:${n}`;
    expect(hostOrigin(lan, "ticket")).toBe(new URL(lan).origin);
    expect(() => hostOrigin(lan, "desktop")).toThrow();
    expect(() => hostOrigin(`https://${a}.example.org:${n}`, "desktop")).toThrow();
    const desktop = `http://127.0.${a}.${b}:${n}`;
    expect(hostOrigin(desktop, "desktop")).toBe(new URL(desktop).origin);
  }));
});

it("ticket targets stay on the physical LAN and must be root URLs even when URL parsing would normalize the input", () => {
  fc.assert(fc.property(port, octet, fc.constantFrom("?", "#", "/..", "/.", "/%2E", "/%2e%2e/", "\\", "/a/../", "/?k=v", "/#ok", "/\n"), (n, a, suffix) => {
    const host = `127.0.0.1:${n}`;
    for (const raw of [
      `http://${host}${suffix}`, `http://@${host}`, `http://bad.example.org@${host}`,
      `http://100.64.0.${a}`, `http://169.254.169.${a}`, `https://8.8.8.${a}`,
      "https://[fd7a:115c:a1e0::1]", "https://[fd00:ec2::254]", "http://[::ffff:8.8.8.8]",
      "https://legitimate.example", "http://localhost.example", "http://127.1", "http://0x7f000001",
    ]) expect(() => hostOrigin(raw, "ticket")).toThrow();
  }));
});

it("the portable agent and the browser agree on literal host eligibility", () => {
  fc.assert(fc.property(fc.oneof(fc.ipV4(), fc.ipV6().map(ip => "[" + ip + "]"),
    fc.constantFrom("localhost", "10.0.0.1", "[::1]", "[fc00::1]", "100.65.3.2", "172.17.0.4", "172.32.0.1")),
  host => {
    const u = new URL("http://" + host);
    const resolve = () => hostOrigin(u.origin, "ticket");
    if (isSourceSetupHost(u.hostname)) expect(resolve()).toBe(u.origin);
    else expect(resolve).toThrow();
  }));
});

it("a one-bit change to a desktop proof never unlocks a credential", async () => {
  const token = randomBytes(32).toString("hex");
  let bit = 0, sentBearer = 0, challenges = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization) sentBearer++;
    const challenge = new URL(req.url!, "http://localhost").searchParams.get("challenge");
    if (!challenge) return res.end("{}");
    challenges++;
    const proof = createHmac("sha256", token).update("mediary-desktop-source-v1:" + challenge).digest();
    proof[bit >> 3] = proof[bit >> 3]! ^ (1 << (bit & 7));
    res.end(JSON.stringify({ proof: proof.toString("base64url") }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("No listener");
    const host = { desktop: true, token, baseUrl: "http://127.0.0.1:" + addr.port };
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 255 }), async index => {
      bit = index;
      await expect(request(host, "/api/agent/discovery", undefined)).rejects.toThrow("desktop_unconfirmed");
      expect(sentBearer).toBe(0);
    }), { numRuns: 32, examples: [[0], [255]] });
    expect(challenges).toBe(32);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);
