import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { discoveryHost, hostOrigin, request, setupHost } from "../../../skills/mediary-sources/scripts/host.mjs";
import { isSourceSetupHost } from "./source-setup-host";

const port = fc.integer({ min: 1, max: 65535 });
const octet = fc.integer({ min: 0, max: 255 });

it("a desktop manifest cannot redirect its local credential to a LAN deployment or public HTTPS host", () => {
  expect(hostOrigin("http://[::1]", "desktop")).toBe("http://[::1]");
  expect(hostOrigin("http://[fc00::1]", "ticket")).toBe("http://[fc00::1]");
  expect(() => hostOrigin("http://[fc00::1]", "desktop")).toThrow();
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

it("separates desktop manifests from handwritten Docker connection files without weakening local-only rules", async () => {
  const home = await mkdtemp(join(tmpdir(), "m2-pbt-discover-"));
  const dir = join(home, ".mediary");
  const file = join(dir, "agent.json");
  await mkdir(dir, { mode: 0o700 });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  try {
    const token = "d".repeat(64);
    await fc.assert(fc.asyncProperty(octet, octet, port, async (a, b, n) => {
      const loopback = `http://127.0.${a}.${b}:${n}`;
      const lan = `http://192.168.${a}.${b}:${n}`;
      const tailscale = `http://100.${64 + (a % 64)}.${b}.1:${n}`;
      const httpsHost = `https://host-${a}-${b}.example.invalid:${n}`;

      // Any loopback agent.json (with or without version) is always classified as desktop (challenge required).
      for (const record of [{ baseUrl: loopback, token, version: "2.0.0" }, { baseUrl: loopback, token }]) {
        await writeFile(file, JSON.stringify(record), { mode: 0o600 });
        expect(await discoveryHost(true)).toEqual({ baseUrl: new URL(loopback).origin, token, desktop: true });
      }

      // Any versioned desktop manifest pointing off loopback is rejected, never downgraded to a container record.
      for (const nonLoopback of [lan, tailscale, httpsHost]) {
        await writeFile(file, JSON.stringify({ baseUrl: nonLoopback, token, version: "2.0.0" }), { mode: 0o600 });
        await expect(discoveryHost(true)).rejects.toThrow("target_not_local");
        await writeFile(file, JSON.stringify({ baseUrl: nonLoopback, token, version: null }), { mode: 0o600 });
        await expect(discoveryHost(true)).rejects.toThrow("invalid_desktop_manifest");
      }

      // Handwritten Docker connection files (no version, non-loopback LAN / Tailscale HTTP or HTTPS) work without desktop challenge.
      for (const dockerUrl of [lan, tailscale, httpsHost]) {
        await writeFile(file, JSON.stringify({ baseUrl: dockerUrl, token }), { mode: 0o600 });
        expect(await discoveryHost(true)).toEqual({ baseUrl: new URL(dockerUrl).origin, token, desktop: false });
      }

      // Public HTTP and cloud metadata targets remain rejected for both local-agent and discovery env modes.
      for (const bad of [`http://8.8.${a}.${b}:${n}`, `http://169.254.${a}.${b}:${n}`, "http://[fd00:ec2::254]", "http://public.example.invalid"]) {
        await writeFile(file, JSON.stringify({ baseUrl: bad, token }), { mode: 0o600 });
        await expect(discoveryHost(true)).rejects.toThrow("target_not_local");
        expect(() => hostOrigin(bad, "discovery")).toThrow("target_not_local");
      }
    }), { numRuns: 20 });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}, 20_000);

it("publishes paired grant proofs atomically without overwriting existing, untrusted or corrupt files", async () => {
  const home = await mkdtemp(join(tmpdir(), "m2-pbt-claim-"));
  const dir = join(home, ".mediary", "source-setup");
  const target = "http://127.0.0.1:41317";
  const grantFile = (t: string) => join(dir, createHash("sha256").update(t).digest("hex") + ".json");
  await mkdir(dir, { mode: 0o700, recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MEDIARY_BASE_URL", target);
  try {
    // 1. Legacy incomplete/corrupt files fail closed with an actionable re-pair error and stay untouched.
    for (const corrupt of ["", '{"baseUrl":"http://127.0.0.1:41317","token":"ms_setup_', "null", '{"baseUrl":"http://127.0.0.1:41317"}']) {
      const t = randomBytes(32).toString("base64url");
      const file = grantFile(t);
      await writeFile(file, corrupt, { mode: 0o600, flag: "wx" });
      await expect(setupHost("--ticket", t, true)).rejects.toThrow("grant_corrupt_restart_pairing");
      await expect(setupHost("--ticket", t, false)).rejects.toThrow("grant_corrupt_restart_pairing");
      expect(await readFile(file, "utf8")).toBe(corrupt);
      await rm(file);
    }

    // 2. Existing symlink, dangling symlink, hardlink and wide-mode files are never overwritten.
    if (process.platform !== "win32") {
      const sentinel = join(home, "sentinel.json");
      await writeFile(sentinel, "keep-me", { mode: 0o600 });

      const symTicket = randomBytes(32).toString("base64url");
      await symlink(sentinel, grantFile(symTicket));
      await expect(setupHost("--ticket", symTicket, true)).rejects.toThrow("unsafe_file");
      expect((await lstat(grantFile(symTicket))).isSymbolicLink()).toBe(true);
      expect(await readFile(sentinel, "utf8")).toBe("keep-me");
      await rm(grantFile(symTicket));

      const danglingTicket = randomBytes(32).toString("base64url");
      await symlink(join(home, "missing.json"), grantFile(danglingTicket));
      await expect(setupHost("--ticket", danglingTicket, true)).rejects.toThrow("unsafe_file");
      expect((await lstat(grantFile(danglingTicket))).isSymbolicLink()).toBe(true);
      await rm(grantFile(danglingTicket));

      const hardTicket = randomBytes(32).toString("base64url");
      const hardPayload = JSON.stringify({ baseUrl: target, token: "ms_setup_" + "A".repeat(43) });
      const other = join(dir, "other.json");
      await writeFile(other, hardPayload, { mode: 0o600 });
      await link(other, grantFile(hardTicket));
      await expect(setupHost("--ticket", hardTicket, true)).rejects.toThrow("unsafe_file");
      expect(await readFile(other, "utf8")).toBe(hardPayload);
      await rm(grantFile(hardTicket));
      await rm(other);

      const wideTicket = randomBytes(32).toString("base64url");
      const widePayload = JSON.stringify({ baseUrl: target, token: "ms_setup_" + "B".repeat(43) });
      await writeFile(grantFile(wideTicket), widePayload, { mode: 0o600 });
      await chmod(grantFile(wideTicket), 0o644);
      await expect(setupHost("--ticket", wideTicket, true)).rejects.toThrow("unsafe_permissions");
      expect(await readFile(grantFile(wideTicket), "utf8")).toBe(widePayload);
      await rm(grantFile(wideTicket));
    }

    // 3. Concurrent claims always converge on one winner with complete JSON, strict mode and no leftover temp files.
    await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), async seed => {
      const t = Buffer.from(seed).toString("base64url");
      const file = grantFile(t);
      let sawPartial = false;
      let done = false;
      const watcher = (async () => {
        while (!done) {
          try {
            const raw = await readFile(file, "utf8");
            const parsed = JSON.parse(raw);
            if (!parsed?.token) sawPartial = true;
          } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") sawPartial = true;
          }
          await new Promise(resolve => setImmediate(resolve));
        }
      })();
      const results = await Promise.all(Array.from({ length: 6 }, () => setupHost("--ticket", t, true)))
        .finally(async () => { done = true; await watcher; });
      expect(sawPartial).toBe(false);
      const tokens = new Set(results.map(r => r.token));
      expect(tokens.size).toBe(1);
      expect(results.every(r => r.baseUrl === target)).toBe(true);
      const info = await lstat(file);
      expect(info.isFile()).toBe(true);
      expect(info.nlink).toBe(1);
      if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o600);
      expect(await readdir(dir)).toEqual([createHash("sha256").update(t).digest("hex") + ".json"]);
      const winner = results[0]!;
      if (!("clear" in winner)) throw Error("Expected a paired host");
      await winner.clear();
    }), { numRuns: 16 });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}, 20_000);
