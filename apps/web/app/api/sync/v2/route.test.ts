import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { base64UrlToBytes, cinemaProofFields, createInstallationProof, installationNonce, MediarySyncV2Client, sha256Hex } from "@media-track/workflow/sync";
import { managedFixture } from "../../../../lib/sync/test-worker";
import { ManagedCinema } from "../../../../lib/sync/v2";
import { protectedFiles } from "../../../../lib/sync/v2-protection";
import { GET, POST } from "./route";

let repo: WorkflowRepository;
let owner = true;
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/workflow-runtime", async original => ({
  ...await original<typeof import("../../../../lib/workflow-runtime")>(), getWorkflowRepository: () => repo,
}));
vi.mock("../../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => owner }));
afterEach(() => { owner = true; vi.unstubAllEnvs(); });
const origin = "http://127.0.0.1:3400";
const request = (body: object, source = origin) => new NextRequest(origin + "/api/sync/v2", {
  method: "POST", headers: { host: "127.0.0.1:3400", origin: source, "content-type": "application/json" }, body: JSON.stringify(body),
});

it("keeps standalone status local and checks owner, platform, origin and strictly delimited actions before any cloud request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mediary-s4-route-"));
  const local = createSqliteWorkflowRepository({ path: join(directory, "profile.sqlite") });
  const transport = vi.fn<typeof fetch>(() => Promise.reject(new Error("not authorized")));
  const service = new ManagedCinema({ local, profile: DEFAULT_ACCOUNT_ID, dataDir: directory, surface: "nas",
    keys: protectedFiles(join(directory, "keys")), audience: "sync-test", publicKeys: { test: "test" },
    transport, clock: () => ({ elapsed: 1, boot: "test", includesSleep: true, clock: "fixture" }) });
  repo = service.repository;
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  try {
    for (let n = 0; n < 4; n++) {
      const response = await GET();
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toMatchObject({ ok: true, status: { role: "standalone", enabled: false,
        access: { view: "solo", scope: "local" }, mayBill: false, mayRunCinemaJobs: false } });
    }
    owner = false;
    expect((await GET()).status).toBe(401);
    const send = { op: "send", email: "test@example.org" };
    expect((await POST(request(send))).status).toBe(401);
    owner = true;
    expect((await POST(request(send, "https://example.net"))).status).toBe(403);
    for (const unsafe of [{ ...send, role: "host" }, { ...send, serverUrl: "https://example.test" },
      { ...send, masterKey: "x" }, { op: "drive", storageId: "s", mode: "local_override", origin: "local" }]) {
      expect((await POST(request(unsafe))).status).toBe(400);
    }
    for (const platform of ["portal", "mobile"]) {
      vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", platform);
      expect((await POST(request(send))).status).toBe(403);
    }
    vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "server");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect((await POST(request(send))).status).toBe(403);
    expect(transport).not.toHaveBeenCalled();
  } finally {
    await service.close();
    local.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(["nas", "desktop"] as const)("signs TV reviews only in the current %s host view and keeps credentials off the wire", async surface => {
  const fixture = await managedFixture();
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "server");
  try {
    const host = fixture.device(surface);
    repo = host.repo;
    const { scope } = await host.start();
    const holderView = await host.s.accountView();
    expect(holderView.email).toBeTruthy();
    const preview = { op: "tv-preview", userCode: "BCDFGHJK" };
    const post = (body: object, view = scope) => {
      const req = request(body);
      req.headers.set("X-Mediary-View", view);
      return POST(req);
    };
    const pairId = installationNonce(), reviewTag = await sha256Hex(installationNonce());
    const slot = await host.slot();
    const at = fixture.f.clock.now;
    const decision = { pairId, reviewTag, decision: "approve", replaceSlot: null };
    expect((await POST(request(preview))).status).toBe(409);
    expect((await post(preview, "stale")).status).toBe(409);
    expect((await post({ ...preview, sessionToken: "untrusted" })).status).toBe(400);
    expect((await post({ op: "tv-decide", ...decision, decision: "deny", replaceSlot: slot })).status).toBe(400);
    expect((await POST(request(preview, "https://example.org"))).status).toBe(403);
    owner = false;
    expect((await post(preview)).status).toBe(401);
    owner = true;
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect((await post(preview)).status).toBe(403);
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    let signed = 0;
    fixture.transport.mockImplementation(async (url, init) => {
      const req = new Request(url, init);
      const { pathname, origin } = new URL(req.url);
      if (!pathname.startsWith("/v2/tv-pairings/")) return fixture.f.transport(url, init);
      const h = req.headers, body = await req.text();
      expect(/^Bearer ms2_[\w-]{43}$/.test(h.get("Authorization") ?? "")).toBe(true);
      expect(h.get("X-Mediary-Digest") === await sha256Hex(body)).toBe(true);
      const key = await crypto.subtle.importKey("raw", base64UrlToBytes(h.get("X-Mediary-Client-Proof")!),
        { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const fields = await cinemaProofFields(req.method, pathname, h);
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
        base64UrlToBytes(h.get("X-Mediary-Signature")!), new TextEncoder().encode(
          JSON.stringify(["mediary-sync-v2", origin, ...fields])))).toBe(true);
      signed++;
      if (pathname.endsWith("/preview")) {
        expect(JSON.parse(body)).toEqual({ userCode: preview.userCode });
        return Response.json({ pairId, reviewTag, serverTime: at, expiresAt: at + 120000,
          checkDigits: "0072", deviceName: "客厅电视", existingSlot: null, maxDevices: 5,
          devices: [{ slot, kind: surface, role: "host", createdAt: at, lastSeenAt: at, replaceable: false, proof_tag: "private" }],
          masterKey: "private" });
      }
      expect(JSON.parse(body)).toEqual(decision);
      return Response.json({ state: "approved", sessionToken: "private" });
    });
    const denyRejected = await post({ op: "tv-decide", ...decision, decision: "deny", replaceSlot: slot });
    expect(denyRejected.status).toBe(400);
    expect(signed).toBe(0);
    const reply = await post(preview);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Cache-Control")).toContain("no-store");
    const data = await reply.json();
    expect(data.status.tvPreview.checkDigits === "0072").toBe(true);
    expect(data.status).not.toHaveProperty("account");
    expect(data.status).not.toHaveProperty("email");
    expect(data.status).not.toHaveProperty("drives");
    expect(data.status).not.toHaveProperty("orders");
    expect(JSON.stringify(data)).not.toContain(holderView.email!);
    expect(JSON.stringify(data)).not.toMatch(/sessionToken|ms2_|masterKey|deviceSessionToken|proof_tag|privateKey|Bearer /);
    const decideReply = await post({ op: "tv-decide", ...decision });
    expect(decideReply.status).toBe(200);
    const decideData = await decideReply.json();
    expect(decideData.status.tvDecision).toBe("approved");
    expect(decideData.status).not.toHaveProperty("account");
    expect(decideData.status).not.toHaveProperty("email");
    expect(decideData.status).not.toHaveProperty("drives");
    expect(decideData.status).not.toHaveProperty("orders");
    expect(JSON.stringify(decideData)).not.toContain(holderView.email!);
    expect(JSON.stringify(decideData)).not.toMatch(/sessionToken|ms2_|masterKey|deviceSessionToken|proof_tag|privateKey|Bearer /);
    expect(signed).toBe(2);
    expect(await host.s.accountView()).not.toHaveProperty("tvPreview");
    fixture.f.advance(30 * 60_000);
    expect((await host.s.summary()).needsEmail).toBe(false);
    // Keep the pass and data lease active while the untouched control session expires.
    fixture.f.state.passEnd += 86_400_000;
    fixture.f.advance(30 * 86_400_000 - 30 * 60_000);
    expect(await host.s.action({ op: "check" })).toMatchObject({ needsEmail: true, access: { view: "cinema" } });
    expect((await post(preview)).status).toBe(401);
    expect(signed).toBe(2);
  } finally { await fixture.close(); }
});

it("rejects non-object entries in previewTvPairing devices with malformed error instead of destructuring TypeError", async () => {
  const pairId = installationNonce();
  const reviewTag = await sha256Hex(installationNonce());
  const now = 1_800_000_000_000;
  const dynamicClient = new MediarySyncV2Client({
    installation: await createInstallationProof(),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: { test: "test" },
    transport: async (url, init) => {
      if (String(url).endsWith("/v2/devices/challenge")) {
        const nonce = new Headers(init?.headers).get("X-Mediary-Nonce")!;
        return Response.json({ challenge: "v1." + nonce });
      }
      return Response.json({
        pairId, deviceName: "客厅电视", checkDigits: "0072",
        serverTime: now, expiresAt: now + 120_000, reviewTag, maxDevices: 5, existingSlot: null,
        devices: [null],
      });
    },
  });
  const account = {
    surface: "desktop" as const, accountState: "active", serverTime: now, passEnd: now + 60_000,
    rights: { mayBill: true, mayRequestOwnDeletion: true }, sessionToken: "ms2_" + installationNonce(),
  };
  await expect(dynamicClient.previewTvPairing(account, { userCode: "BCDFGHJK" }))
    .rejects.toThrow("Invalid cinema response");
});
