import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository } from "@media-track/workflow";
import { POST as browser } from "../app/api/settings/source-setup/route";
import { GET as desktopProof, POST as pairing } from "../app/api/agent/source-setup/route";
import { POST as configure } from "../app/api/agent/sources/route";
import { GET as inventoryRoute, POST as queryRoute } from "../app/api/agent/discovery/route";

const repo = new InMemoryWorkflowRepository();
vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("./workflow-runtime", async load => ({
  ...await load<typeof import("./workflow-runtime")>(), getWorkflowRepository: () => repo,
  getCurrentAccountId: async () => DEFAULT_ACCOUNT_ID,
}));

const script = fileURLToPath(new URL("../../../skills/mediary-sources/scripts/setup.mjs", import.meta.url));
const discoverScript = fileURLToPath(new URL("../../../skills/mediary-sources/scripts/discover.mjs", import.meta.url));
const id = randomUUID();
const ticket = randomBytes(32).toString("base64url");
const paired = ["--ticket", ticket];
const owner = "a".repeat(64);
const desktopToken = "b".repeat(64);
const secret = "reserved-fixture-secret";
const query = { keyword: "合成样片", channels: ["quark"] };
const capabilities = { media: ["quark", "magnet"], subtitles: "none" };
const source = { id, kind: "pansou", enabled: true, revision: 1, capabilities };
const media = { sourceId: id, status: "found", count: 2, matched: ["quark"] };
const check = { sourceId: id, media, diagnostics: { authEnabled: true, pluginCount: 9, channelCount: 7, tgReachable: false } };
const install = { kind: "pansou", baseUrl: "https://service.invalid", accessKey: secret, test: query };
const calls: Array<{ path: string; auth: string; body: Record<string, unknown> }> = [];
const challenges: Array<{ challenge: string; auth: string; proof: string }> = [];
const inventory = { environment: { desktop: false, role: "standalone" }, channels: ["115", "quark", "magnet", "uc"], sources: [source] };
let home: string, origin: string, manifest: string;
let reply: unknown;
let probe: unknown;
let forgedProof: string | undefined;
let closeChallenge = false;
let status: number;
const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url?.startsWith("/api/agent/source-setup?challenge=")) {
    const challenge = request.url.split("=")[1]!;
    const challengeReply = await desktopProof(new NextRequest(origin + request.url, { headers: request.headers as Record<string, string> }));
    const { proof } = await challengeReply.json();
    challenges.push({ challenge, auth: request.headers.authorization ?? "", proof });
    if (status === 302) return response.writeHead(302, { Location: "/redirect" }).end();
    if (closeChallenge) response.setHeader("Connection", "close");
    return response.end(JSON.stringify({ proof: forgedProof ?? proof }));
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  calls.push({ path: request.method + " " + request.url, auth: request.headers.authorization ?? "", body });
  if (status === 302) response.setHeader("Location", "/redirect");
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(request.method === "GET" && probe ? probe : reply));
});
beforeEach(async () => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", desktopToken);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", undefined);
  home = await mkdtemp(join(tmpdir(), "m2-source-cli-"));
  manifest = join(home, ".mediary", "agent.json");
  await mkdir(join(home, ".mediary"), { mode: 0o700 });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("No listener");
  origin = "http://127.0.0.1:" + addr.port;
  reply = inventory;
  probe = undefined;
  forgedProof = undefined;
  closeChallenge = false;
  challenges.length = 0;
  status = 200;
  calls.length = 0;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

function cli(
  args: string[],
  input?: unknown,
  env: Record<string, string> = { MEDIARY_BASE_URL: origin, MEDIA_TRACK_AGENT_TOKEN: owner },
  extraPrivateValues: string[] = [],
) {
  return new Promise<{ code: number; data: Record<string, unknown>; text: string }>((resolve, reject) => {
    const task = execFile(process.execPath, [script, ...args], {
      timeout: 12_000, encoding: "utf8", env: { NODE_ENV: "test", HOME: home, USERPROFILE: home, ...env },
    }, (error, stdout, stderr) => {
      try {
        if (error && typeof error.code !== "number") throw error;
        const text = stdout + stderr;
        for (const privateValue of [owner, desktopToken, secret, ticket, origin, "ms_setup_", "service.invalid", ...extraPrivateValues]) {
          expect(text).not.toContain(privateValue);
        }
        resolve({ code: Number(error?.code ?? 0), data: JSON.parse(stdout || stderr), text });
      } catch (e) { reject(e); }
    });
    task.stdin!.end(input === undefined ? "" : JSON.stringify(input));
  });
}

it("keeps target and credential paired, omits private host names and never treats declared media as a search hit", async () => {
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: desktopToken }), { mode: 0o600 });
  reply = { ...inventory, environment: { desktop: true, role: "standalone" }, sources: [
    { ...source, name: secret, baseUrl: origin, lastMedia: { status: "fault", outcome: "failed" } },
    { id: "prowlarr", kind: "prowlarr", enabled: true, capabilities: { media: ["magnet"], subtitles: "none" } },
  ] };
  const result = await cli(["doctor"], undefined, {});
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("found");
  expect(result.data).toMatchObject({ environment: { desktop: true }, drives: [
    { channel: "115", configured: ["magnet"] },
    { channel: "quark", issues: expect.arrayContaining(["fault"]) },
    { channel: "uc", configured: [], issues: ["missing"] },
  ] });
  expect(calls).toEqual([{ path: "GET /api/agent/discovery", auth: "Bearer " + desktopToken, body: {} }]);
  expect(await cli(["doctor"])).toMatchObject({ code: 1, data: { error: "ambiguous_target" } });
  expect(await cli(["install"], install)).toMatchObject({ code: 1, data: { error: "ambiguous_target" } });
  expect(calls).toHaveLength(1);
  expect((await cli(["doctor", "--admin"])).code).toBe(0);
  expect(calls[1]!.auth).toBe("Bearer " + owner);
  for (const env of [{ MEDIARY_BASE_URL: origin }, { MEDIA_TRACK_AGENT_TOKEN: owner }, { MEDIA_TRACK_DISCOVERY_TOKEN: "untrusted" }]) {
    expect((await cli(["doctor"], undefined, env)).code).not.toBe(0);
  }
  expect(calls).toHaveLength(2);
}, 30_000);

it("retains a partial query and its actual channels without mistaking declared channels for matches", async () => {
  reply = { ...inventory, sources: [
    { ...source, lastMedia: { status: "degraded", outcome: "partial", matched: ["quark"], note: secret } },
  ] };
  const result = await cli(["doctor", "--admin"]);
  expect(result).toMatchObject({ code: 0, data: {
    sources: [{ lastMedia: "degraded", lastQuery: { outcome: "partial", matched: ["quark"] } }],
    drives: [{ channel: "115", configured: ["magnet"] }, { channel: "quark", issues: ["degraded"] }, { channel: "uc" }],
  } });
  reply = { ...inventory, sources: [{ ...source, lastProbe: "fault", lastMedia: { status: "ok", outcome: "empty" } }] };
  const failedProbe = await cli(["doctor", "--admin"]);
  expect(failedProbe.code).toBe(0);
  expect(failedProbe.data.sources).toMatchObject([{ lastProbe: "fault", lastQuery: { outcome: "empty", matched: [] } }]);
  expect(failedProbe.data.drives).toContainEqual(expect.objectContaining({ channel: "quark", issues: ["fault"] }));
  reply = inventory;
  const clean = await cli(["doctor", "--admin"]);
  expect(clean.code).toBe(0);
  expect(clean.text).not.toContain("lastQuery");
}, 20_000);

it("pins --desktop to the local manifest even with a second configured admin or an invalid ambient URL", async () => {
  expect(await cli(["doctor", "--desktop"])).toMatchObject({ code: 1, data: { error: "desktop_not_found" } });
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: desktopToken }), { mode: 0o600 });
  expect((await cli(["doctor", "--admin"], undefined, {})).code).not.toBe(0);
  for (const args of [["--desktop", ...paired], [...paired, "--desktop"], ["--admin", ...paired],
    ["--desktop", "--admin"], ["--desktop", "--desktop"]]) {
    expect((await cli(["doctor", ...args])).code).toBe(2);
  }
  expect(calls).toHaveLength(0);
  probe = { ...inventory, environment: { role: "standalone", desktop: true } };
  reply = { ok: true, source, check };
  const unrelated = { MEDIARY_BASE_URL: "https://service.invalid", MEDIA_TRACK_AGENT_TOKEN: owner, MEDIA_TRACK_DISCOVERY_TOKEN: secret };
  expect((await cli(["doctor", "--desktop"], undefined, unrelated)).code).toBe(0);
  expect((await cli(["install", "--desktop"], install, unrelated)).code).toBe(0);
  expect(calls.map(c => c.path)).toEqual(["GET /api/agent/discovery", "GET /api/agent/discovery", "POST /api/agent/sources"]);
  expect(calls.every(c => c.auth === "Bearer " + desktopToken)).toBe(true);
  expect(challenges).toHaveLength(3);
  expect(new Set(challenges.map(c => c.challenge)).size).toBe(3);
  expect(challenges.every(c => !c.auth && /^[A-Za-z0-9_-]{43}$/.test(c.challenge))).toBe(true);
}, 30_000);

it("never gives a stale loopback listener a credential, even if it replays a previous desktop proof", async () => {
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: desktopToken }), { mode: 0o600 });
  probe = { ...inventory, environment: { role: "host", desktop: true } };
  reply = { ok: true, source, check };
  forgedProof = "A".repeat(43);
  for (const operation of ["doctor", "install", "enable", "disable", "verify", "search"]) {
    expect(await cli([operation], install, {})).toMatchObject({ code: 1, data: { error: "desktop_unconfirmed" } });
  }
  expect(calls).toHaveLength(0);
  forgedProof = undefined;
  expect((await cli(["doctor", "--desktop"])).code).toBe(0);
  forgedProof = challenges.at(-1)!.proof;
  expect(await cli(["install", "--desktop"], install)).toMatchObject({ code: 1, data: { error: "desktop_unconfirmed" } });
  // A valid proof on a closed socket cannot authorize a new connection.
  forgedProof = undefined;
  closeChallenge = true;
  expect(await cli(["doctor", "--desktop"])).toMatchObject({ code: 1, data: { error: "desktop_unconfirmed" } });
  expect(challenges.every(c => !c.auth)).toBe(true);
  expect(calls.map(c => c.path)).toEqual(["GET /api/agent/discovery"]);
}, 30_000);

it("re-checks the desktop host before every write even after doctor confirmed a previous target", async () => {
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: desktopToken }), { mode: 0o600 });
  probe = { ...inventory, environment: { role: "standalone", desktop: true } };
  expect((await cli(["doctor"], undefined, {})).code).toBe(0);
  // The loopback endpoint can belong to a different app on the next invocation.
  probe = inventory;
  reply = { ok: true, source, check };
  for (const mode of [[], ["--desktop"]]) {
    for (const op of ["install", "enable", "disable", "recheck"]) {
      expect(await cli([op, ...mode], op === "install" ? install : { id, rev: 1 }, {}))
        .toMatchObject({ code: 1, data: { error: "wrong_host" } });
    }
  }
  expect(calls).toHaveLength(9);
  expect(calls.every(c => c.path === "GET /api/agent/discovery")).toBe(true);
}, 30_000);

it("lets the actual owner approve a CLI session that installs and searches through the real route handlers", async () => {
  for (const k of ["MEDIA_TRACK_AGENT_TOKEN", "MEDIA_TRACK_DISCOVERY_TOKEN", "MEDIA_TRACK_DESKTOP", "MEDIA_TRACK_DEMO_MODE",
    "PROWLARR_BASE_URL", "PROWLARR_API_KEY", "MEDIA_TRACK_PLATFORM_KIND"]) vi.stubEnv(k, undefined);
  await repo.createAccount({ id: DEFAULT_ACCOUNT_ID, username: "owner", isOwner: true, passwordHash: "",
    groupId: null, createdAt: new Date().toISOString() });
  await repo.upsertConnectedStorage({ id: "d", accountId: DEFAULT_ACCOUNT_ID, provider: "quark", providerUid: "fixture",
    payload: { cookie: "fixture" }, createdAt: new Date().toISOString() });
  const app = createServer(async (req, res) => {
    const chunks = [];
    for await (const x of req) chunks.push(x);
    const request = new NextRequest("http://" + req.headers.host + req.url, {
      method: req.method!, headers: req.headers as Record<string, string>,
      ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
    });
    const response = await (req.url === "/api/agent/source-setup" ? pairing(request) :
      req.url === "/api/agent/sources" ? configure(request) : req.method === "GET" ? inventoryRoute(request) : queryRoute(request));
    res.writeHead(response.status).end(await response.text());
  });
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  try {
    const addr = app.address();
    if (!addr || typeof addr === "string") throw Error("Missing host");
    const target = "http://127.0.0.1:" + addr.port;
    const ownerRequest = (body: object, cookie = "") => browser(new NextRequest(target + "/api/settings/source-setup", {
      method: "POST", headers: { host: new URL(target).host, origin: target, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    const reserveWorkflowRun = vi.spyOn(repo, "reserveWorkflowRun");
    const start = await ownerRequest({ operation: "begin" });
    expect(start.status).toBe(200);
    const { ticket: sessionTicket } = await start.json();
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const run = (op: string, body?: object) => cli([op, "--ticket", sessionTicket], body, { MEDIARY_BASE_URL: target }, [sessionTicket, target]);
    const input = { kind: "http-json", baseUrl: origin, test: query, definition: {
      protocol: "mediary-source", schemaVersion: 1, id: "cli-local", name: "本地", version: "1.0.0",
      channels: ["quark"], auth: "none", request: { method: "GET", path: "/assets", fields: { keyword: "q" } },
      response: { results: "$", fields: { title: "title", url: "url" } },
    } };
    const { code: claimCode, data } = await run("claim");
    expect(claimCode).toBe(0);
    expect(data.status).toBe("pending");
    expect((await run("doctor")).code).toBe(1);
    expect((await run("install", input)).code).toBe(1);
    expect(calls).toHaveLength(0);
    expect((await ownerRequest({ operation: "approve", ticket: sessionTicket, code: data.code }, cookie)).status).toBe(200);
    expect(await run("doctor")).toMatchObject({ code: 0, data: { drives: [{ channel: "quark", configured: [], available: ["quark"], issues: ["missing"] }] } });
    reply = [{ title: "合成样片", url: "https://pan.quark.cn/s/SAMPLE" }];
    const saved = await run("install", input);
    expect(saved).toMatchObject({ code: 0, data: { saved: true, verified: true, source: { kind: "http-json" } } });
    const source = saved.data.source as { id: string; revision: number };
    expect(await run("verify", { sourceId: source.id, ...query })).toMatchObject({ code: 0, data: { verified: true } });
    expect(await run("recheck", { id: source.id, rev: source.revision, test: query })).toMatchObject({
      code: 0, data: { verified: true, source: { id: source.id, revision: source.revision } },
    });
    expect(await run("search", query)).toMatchObject({ code: 0, data: { status: "found", total: 1, matched: ["quark"] } });
    expect((await run("disable", { id: source.id, rev: source.revision })).code).toBe(0);
    expect(await run("doctor")).toMatchObject({ code: 0, data: { drives: [{ channel: "quark", issues: ["disabled"] }] } });
    expect(await run("finish")).toMatchObject({ code: 0, data: { status: "finished" } });
    expect(reserveWorkflowRun).not.toHaveBeenCalled();
    expect(await repo.listActiveWorkflowRuns(DEFAULT_ACCOUNT_ID)).toEqual([]);
    expect(calls).toHaveLength(4);
    expect(calls.every(c => c.auth === "" && c.path.startsWith("GET /assets?"))).toBe(true);
  } finally {
    app.closeAllConnections();
    await new Promise<void>(resolve => app.close(() => resolve()));
  }
}, 30_000);

it("requires a private local discovery file and refuses path tricks and redirects before sending credentials", async () => {
  const valid = JSON.stringify({ baseUrl: origin, token: desktopToken });
  await writeFile(manifest, valid, { mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(manifest, 0o644);
    expect((await cli(["doctor"], undefined, {})).code).not.toBe(0);
    await rm(manifest);
    await writeFile(join(home, "secret"), valid, { mode: 0o600 });
    await symlink(join(home, "secret"), manifest);
    expect((await cli(["doctor"], undefined, {})).code).not.toBe(0);
    await rm(manifest);
    await writeFile(manifest, valid, { mode: 0o600 });
  }
  for (const args of [["doctor", "--ticket", "../agent.json"], ["doctor", "--ticket", "short"], ["doctor", ...paired], ["acquire"], ["claim"]]) {
    expect((await cli(args)).code).not.toBe(0);
  }
  expect(calls).toHaveLength(0);
  expect(challenges).toHaveLength(0);
  status = 302;
  expect(await cli(["doctor", "--desktop"])).toMatchObject({ code: 1, data: { error: "desktop_unconfirmed" } });
  expect(challenges).toHaveLength(1);
  expect(challenges[0]!.auth).toBe("");
  expect(calls).toHaveLength(0);
}, 30_000);

it("does not forward a private host's authorization to an ambient HTTP proxy", async () => {
  let intercepted = 0;
  const proxy = createServer((_request, res) => { intercepted++; res.writeHead(403).end(); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const addr = proxy.address();
    if (!addr || typeof addr === "string") throw Error("No proxy");
    const result = await cli(["doctor"], undefined, {
      MEDIARY_BASE_URL: origin, MEDIA_TRACK_AGENT_TOKEN: owner,
      NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:" + addr.port,
    });
    expect(intercepted).toBe(0);
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(1);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
}, 20_000);

it("issues a new grant proof locally, reuses it only for this ticket and origin, and never overwrites the desktop", async () => {
  const original = JSON.stringify({ baseUrl: origin, token: desktopToken });
  await writeFile(manifest, original, { mode: 0o600 });
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  reply = { status: "pending", code: "042123", expiresAt, ticket };
  expect((await cli(["claim", ...paired])).data).toMatchObject({ status: "pending", code: "042123" });
  const proof = calls[0]!.auth;
  expect(proof).toMatch(/^Bearer ms_setup_[A-Za-z0-9_-]{43}$/);
  expect(calls[0]).toMatchObject({ path: "POST /api/agent/source-setup", body: { operation: "claim", ticket } });
  const dir = join(home, ".mediary", "source-setup");
  const [file] = await readdir(dir);
  if (process.platform !== "win32") expect((await stat(join(dir, file!))).mode & 0o777).toBe(0o600);
  expect((await cli(["claim", ...paired])).code).toBe(0);
  const other = { MEDIARY_BASE_URL: origin.replace("127.0.0.1", "localhost") };
  expect((await cli(["claim", ...paired], undefined, other)).code).not.toBe(0);
  expect((await cli(["doctor", ...paired], undefined, other)).code).not.toBe(0);
  expect(calls).toHaveLength(2);
  reply = { status: "approved", expiresAt };
  expect((await cli(["status", ...paired], undefined, {})).data.status).toBe("approved");
  reply = inventory;
  expect((await cli(["doctor", ...paired], undefined, {})).code).toBe(0);
  reply = { ok: true, source, check, accessKey: secret };
  expect((await cli(["install", ...paired], install)).code).toBe(0);
  expect(calls.at(-1)).toMatchObject({ path: "POST /api/agent/sources", body: { ...install, operation: "install" } });
  reply = { status: "finished" };
  expect((await cli(["finish", ...paired])).code).toBe(0);
  expect(await readdir(dir)).toEqual([]);
  expect((await cli(["doctor", ...paired])).code).not.toBe(0);
  expect(calls.map(c => c.auth)).toEqual(Array(6).fill(proof));
  expect(await readFile(manifest, "utf8")).toBe(original);
}, 30_000);

it("clears expired grants, never reuses one ticket for another and rejects an untrusted session directory", async () => {
  const root = join(home, ".mediary", "source-setup");
  if (process.platform !== "win32") {
    await symlink(home, root);
    expect((await cli(["claim", ...paired])).code).not.toBe(0);
    expect(calls).toHaveLength(0);
    await rm(root);
  }
  await mkdir(root, { mode: 0o700, recursive: true });
  const corruptTicket = randomBytes(32).toString("base64url");
  const corruptFile = join(root, createHash("sha256").update(corruptTicket).digest("hex") + ".json");
  await writeFile(corruptFile, '{"baseUrl":"http://127.0.0.1:41317"', { mode: 0o600, flag: "wx" });
  expect(await cli(["claim", "--ticket", corruptTicket], undefined, { MEDIARY_BASE_URL: origin }, [corruptTicket]))
    .toMatchObject({ code: 1, data: { error: "grant_corrupt_restart_pairing" } });
  expect(await readFile(corruptFile, "utf8")).toBe('{"baseUrl":"http://127.0.0.1:41317"');
  expect(calls).toHaveLength(0);
  await rm(corruptFile);

  reply = { status: "pending", code: "000011", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const otherTicket = randomBytes(32).toString("base64url");
  const other = ["--ticket", otherTicket];
  for (const args of [paired, other]) expect((await cli(["claim", ...args], undefined, undefined, [otherTicket])).code).toBe(0);
  expect(calls[0]!.auth).not.toBe(calls[1]!.auth);
  status = 410;
  reply = { status: "expired", error: secret };
  expect((await cli(["status", ...paired]))).toMatchObject({ code: 1, data: { status: "expired" } });
  expect((await cli(["doctor", ...paired])).code).not.toBe(0);
  expect(calls).toHaveLength(3);
  status = 200;
  reply = { status: "finished" };
  expect((await cli(["finish", ...other], undefined, undefined, [otherTicket])).code).toBe(0);
  expect(calls[3]!.auth).toEqual(calls[1]!.auth);
}, 30_000);

it("requires a scoped install receipt to match the requested channels exactly", async () => {
  const scoped = { ...install, scope: "tested" };
  reply = { ok: true, source, check };
  expect(await cli(["install"], scoped)).toMatchObject({
    code: 1, data: { saved: true, verified: false, error: "scope_mismatch" },
  });
  reply = { ok: true, source: { ...source, capabilities: { ...capabilities, media: ["quark"] } }, check };
  expect(await cli(["install"], scoped)).toMatchObject({ code: 0, data: { saved: true, verified: true } });
  const n = calls.length;
  for (const patch of [{ replace: { id, rev: 1 } }, { scope: "typo" }, { test: { keyword: "样片" } }]) {
    expect((await cli(["install"], { ...scoped, ...patch })).code).toBe(1);
  }
  expect(calls).toHaveLength(n);
});

it("rejects partial, empty, wrong-channel, wrong-revision, stale, disabled and unverified installs", async () => {
  reply = { ok: true, source, check };
  const result = await cli(["install"], install);
  expect(result.code).toBe(0);
  expect(result.data).toMatchObject({ saved: true, verified: true, check: { media, diagnostics: check.diagnostics } });
  expect((await cli(["install"], { ...install, test: { ...query, channels: ["quark", "magnet"] } }))).toMatchObject({
    code: 1, data: { saved: true, verified: false },
  });
  reply = { ok: true, source, check: { ...check, media: { ...media, matched: ["magnet"] } } };
  expect((await cli(["install"], { ...install, test: { keyword: query.keyword } }))).toMatchObject({
    code: 1, data: { saved: true, verified: false, check: { media: { matched: ["magnet"] } } },
  });
  for (const patch of [
    { check: undefined }, { check: { sourceId: id } }, { check: { ...check, sourceId: randomUUID() } },
    { source: { ...source, enabled: false } }, { check: { ...check, manifest: { status: "changed" } } },
    ...[{ count: 0 }, { matched: ["magnet"] }, { matched: ["quark", "115"] }, { matched: undefined },
      { sourceId: randomUUID() }, { status: "empty", count: 0, matched: [] }, { status: "partial" }]
      .map(change => ({ check: { ...check, media: { ...media, ...change } } })),
  ]) {
    reply = { ok: true, source, check, ...patch };
    expect((await cli(["install"], install)).code).not.toBe(0);
  }
  reply = { ok: true, source, check };
  expect((await cli(["install"], { ...install, replace: { id, rev: 3 } })).code).not.toBe(0);
  reply = { ok: true, source: { ...source, enabled: false, revision: 2 } };
  expect((await cli(["disable"], { id, rev: 1 })).code).toBe(0);
  expect(calls.at(-1)!.body).toEqual({ operation: "setEnabled", id, rev: 1, enabled: false });
  expect((await cli(["enable"], { id, rev: 1 })).code).not.toBe(0);
  status = 409;
  reply = { error: secret, message: secret };
  expect((await cli(["enable"], { id, rev: 1 })).code).not.toBe(0);
  status = 422;
  reply = { error: "unverified", message: secret, check: {
    ...check, media: { ...media, status: "failed", reason: "auth", message: secret, matched: [], count: 0 },
  } };
  const rejected = await cli(["install"], install);
  expect(rejected).toMatchObject({ code: 1, data: { http: 422, error: "unverified", saved: false, verified: false,
    check: { media: { status: "failed", reason: "auth" } } } });
}, 30_000);

it("keeps search private by default and exposes only safe candidate evidence on explicit request", async () => {
  const snapshotId = "connector_1234123412341234";
  reply = { status: "found", searches: [media], snapshotId, total: 1, nextOffset: null,
    candidates: [{ title: "合成样片 S1 " + origin, channel: "quark", password: secret, url: origin, origins: [{ sourceId: id, upstream: secret }] }] };
  const summary = await cli(["search"], query);
  expect(summary.code).toBe(0);
  expect(summary.text).not.toContain("合成样片");
  const details = await cli(["search", "--candidates"], query);
  expect(details.code).toBe(0);
  expect(details.data).toMatchObject({ status: "found", total: 1, snapshotId, candidates: [
    { title: expect.stringContaining("合成样片 S1"), channel: "quark", origins: [{ sourceId: id }] },
  ] });
  expect(calls[1]).toMatchObject({ path: "POST /api/agent/discovery", body: { operation: "search", ...query } });
  reply = { status: "partial", searches: [{ ...media, status: "partial" }], snapshotId, total: 1, nextOffset: null,
    candidates: [{ title: "合成样片 S1 " + origin, channel: "quark", password: secret, url: origin, origins: [{ sourceId: id, upstream: secret }] }] };
  expect(await cli(["search", "--candidates"], query)).toMatchObject({
    code: 1,
    data: { status: "partial", total: 1, matched: ["quark"], candidates: [{ title: expect.stringContaining("合成样片 S1"), channel: "quark", origins: [{ sourceId: id }] }] },
  });
  for (const bad of [
    { status: "found", searches: [media], total: 1, nextOffset: null, candidates: [{ title: "跨通道", channel: "magnet", origins: [{ sourceId: id }] }] },
    { status: "found", searches: [media], total: 1, nextOffset: null, candidates: [] },
  ]) {
    reply = bad;
    expect((await cli(["search"], query)).code).not.toBe(0);
  }
  reply = { status: "empty", searches: [{ ...media, status: "empty", count: 0, matched: [] }], total: 0, nextOffset: null, candidates: [] };
  expect(await cli(["search"], query)).toMatchObject({ code: 0, data: { status: "empty" } });
  reply = { status: "failed", searches: [], total: 0, nextOffset: null, candidates: [], reason: secret };
  expect((await cli(["search"], query)).code).not.toBe(0);
  reply = check;
  expect((await cli(["verify"], { sourceId: id, ...query })).code).toBe(0);
  expect((await cli(["verify"], { sourceId: id, ...query, channels: ["115"] })).code).not.toBe(0);
  for (const bad of [{ sourceId: id }, { ...check, media: { ...media, sourceId: randomUUID() } }]) {
    reply = bad;
    expect(await cli(["verify"], { sourceId: id, ...query })).toMatchObject({ code: 1, data: { verified: false } });
  }
}, 30_000);

it("fails closed when top-level found/empty conflicts with partial or failed searches while allowing unrelated skipped sources", async () => {
  const otherId = randomUUID();
  const thirdId = randomUUID();
  const fourthId = randomUUID();
  const candidate = { title: "合成样片 S1", channel: "quark", origins: [{ sourceId: id }] };
  const skipped = [
    { sourceId: otherId, status: "skipped", count: 0, reason: "disabled" },
    { sourceId: thirdId, status: "skipped", count: 0, reason: "unsupported_type" },
    { sourceId: fourthId, status: "skipped", count: 0, reason: "channel_mismatch" },
  ];

  // Top-level found with partial/truncated source -> partial + exit 1, preserving candidates & per-source receipts.
  reply = {
    status: "found", total: 1, nextOffset: null, candidates: [candidate],
    searches: [{ sourceId: id, status: "partial", count: 1, matched: ["quark"], reason: "truncated" }],
  };
  expect(await cli(["search", "--candidates"], query)).toMatchObject({
    code: 1,
    data: {
      status: "partial", total: 1, matched: ["quark"],
      searches: [{ sourceId: id, status: "partial", count: 1, matched: ["quark"], reason: "truncated" }],
      candidates: [{ channel: "quark", title: "合成样片 S1", origins: [{ sourceId: id }] }],
    },
  });

  // Top-level found with one found + one failed -> partial + exit 1.
  reply = {
    status: "found", total: 1, nextOffset: null, candidates: [candidate],
    searches: [media, { sourceId: otherId, status: "failed", count: 0, reason: "timeout" }],
  };
  expect(await cli(["search", "--candidates"], query)).toMatchObject({
    code: 1,
    data: {
      status: "partial", total: 1, matched: ["quark"],
      searches: [media, { sourceId: otherId, status: "failed", count: 0, reason: "timeout" }],
      candidates: [{ channel: "quark", title: "合成样片 S1", origins: [{ sourceId: id }] }],
    },
  });

  // Top-level found where every non-skipped source failed -> failed + exit 1, preserving candidates & receipts.
  reply = {
    status: "found", total: 1, nextOffset: null, candidates: [candidate],
    searches: [{ sourceId: id, status: "failed", count: 0, reason: "upstream" }, skipped[0]],
  };
  expect(await cli(["search", "--candidates"], query)).toMatchObject({
    code: 1,
    data: {
      status: "failed", total: 1, matched: ["quark"],
      searches: [{ sourceId: id, status: "failed", count: 0, reason: "upstream" }, skipped[0]],
      candidates: [{ channel: "quark", title: "合成样片 S1", origins: [{ sourceId: id }] }],
    },
  });

  // Top-level empty with partial or mixed empty+failed -> partial + exit 1 (no false empty).
  for (const searches of [
    [{ sourceId: id, status: "partial", count: 0, reason: "truncated" }],
    [{ sourceId: id, status: "empty", count: 0, matched: [] }, { sourceId: otherId, status: "failed", count: 0, reason: "timeout" }],
  ]) {
    reply = { status: "empty", total: 0, nextOffset: null, candidates: [], searches };
    expect(await cli(["search"], query)).toMatchObject({ code: 1, data: { status: "partial", total: 0, searches } });
  }

  // Top-level empty where every non-skipped source failed -> failed + exit 1 (no false empty).
  reply = {
    status: "empty", total: 0, nextOffset: null, candidates: [],
    searches: [{ sourceId: id, status: "failed", count: 0, reason: "timeout" }, skipped[0]],
  };
  expect(await cli(["search"], query)).toMatchObject({
    code: 1,
    data: { status: "failed", total: 0, searches: [{ sourceId: id, status: "failed", count: 0, reason: "timeout" }, skipped[0]] },
  });

  // Normal found/empty with unrelated skipped sources (disabled, unsupported_type, channel_mismatch) stay exit 0 with identical JSON.
  reply = { status: "found", total: 1, nextOffset: null, candidates: [candidate], searches: [media, ...skipped] };
  expect(await cli(["search", "--candidates"], query)).toEqual({
    code: 0,
    text: expect.any(String),
    data: {
      status: "found", total: 1, nextOffset: null, matched: ["quark"],
      searches: [media, ...skipped],
      candidates: [{ channel: "quark", title: "合成样片 S1", origins: [{ sourceId: id }] }],
    },
  });

  const emptySearch = { sourceId: id, status: "empty", count: 0, matched: [] };
  reply = { status: "empty", total: 0, nextOffset: null, candidates: [], searches: [emptySearch, ...skipped] };
  expect(await cli(["search"], query)).toEqual({
    code: 0,
    text: expect.any(String),
    data: { status: "empty", total: 0, nextOffset: null, matched: [], searches: [emptySearch, ...skipped] },
  });
}, 30_000);

it("distinguishes a working subtitle search from a source that cannot return inline text", async () => {
  const subtitle = { ...source, kind: "connector", capabilities: { media: [], subtitles: "text-v1" } };
  const input = { ...install, kind: "connector", test: { keyword: "素材" } };
  const search = { sourceId: id, status: "found", count: 1, ref: secret, text: secret };
  reply = { ok: true, source: subtitle, check: { sourceId: id, subtitles: { search, fetch: search } } };
  expect((await cli(["install"], input)).code).toBe(0);
  for (const subtitles of [
    undefined,
    { search, fetch: undefined },
    { search, fetch: { sourceId: id, status: "failed", reason: "incompatible_text", count: 0 } },
    { search: { ...search, sourceId: randomUUID() }, fetch: search },
    { search, fetch: { ...search, sourceId: randomUUID() } },
  ]) {
    reply = { ok: true, source: subtitle, check: { sourceId: id, subtitles } };
    expect((await cli(["install"], input))).toMatchObject({ code: 1, data: { saved: true, verified: false } });
  }
}, 30_000);

it("keeps a repair tied to the tested local installation, revision and channel", async () => {
  const body = { id, rev: 1, test: query };
  for (const response of [
    { source: { ...source, revision: 2 }, check }, { source: { ...source, id: randomUUID() }, check },
    { source: { ...source, enabled: false }, check }, { source, check: { ...check, media: { ...media, matched: ["magnet"] } } },
    { source, check: { ...check, media: { ...media, status: "partial" } } },
  ]) {
    reply = { ok: true, ...response };
    const result = await cli(["recheck", "--admin"], body);
    expect(result.code).toBe(1);
    expect(result.data.verified).not.toBe(true);
  }
  expect(calls).toHaveLength(5);
  for (const c of calls) expect(c).toMatchObject({ path: "POST /api/agent/sources", body: { ...body, operation: "recheck" } });
}, 20_000);

function discoverCli(
  args: string[],
  input?: unknown,
  env: Record<string, string> = {},
  extraPrivateValues: string[] = [],
) {
  return new Promise<{ code: number; stdout: string; stderr: string; text: string }>((resolve, reject) => {
    const task = execFile(process.execPath, [discoverScript, ...args], {
      timeout: 12_000, encoding: "utf8", env: { NODE_ENV: "test", HOME: home, USERPROFILE: home, ...env },
    }, (error, stdout, stderr) => {
      try {
        if (error && typeof error.code !== "number") throw error;
        const text = stdout + stderr;
        for (const privateValue of [owner, desktopToken, secret, ticket, origin, "ms_setup_", "service.invalid", ...extraPrivateValues]) {
          expect(text).not.toContain(privateValue);
        }
        resolve({ code: Number(error?.code ?? 0), stdout, stderr, text });
      } catch (e) { reject(e); }
    });
    task.stdin!.end(input === undefined ? "" : JSON.stringify(input));
  });
}

it("protects discover.mjs --local-agent with the desktop same-socket challenge, manifest permissions and no fallback", async () => {
  const versioned = JSON.stringify({ baseUrl: origin, token: desktopToken, version: "2.0-test" });
  const unversioned = JSON.stringify({ baseUrl: origin, token: desktopToken });
  await writeFile(manifest, versioned, { mode: 0o600 });

  // 1. Server with no challenge support (e.g. stale port / unrelated local app): must NOT send Bearer.
  let unauthenticatedCalls = 0;
  let challengeCalls = 0;
  const plainServer = createServer((req, res) => {
    if (req.url?.startsWith("/api/agent/source-setup")) challengeCalls++;
    if (req.headers.authorization) unauthenticatedCalls++;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ sources: [] }));
  });
  await new Promise<void>(resolve => plainServer.listen(0, "127.0.0.1", resolve));
  try {
    const plainAddr = plainServer.address();
    if (!plainAddr || typeof plainAddr === "string") throw Error("No listener");
    const plainOrigin = "http://127.0.0.1:" + plainAddr.port;
    for (const content of [
      JSON.stringify({ baseUrl: plainOrigin, token: desktopToken, version: "2.0-test" }),
      JSON.stringify({ baseUrl: plainOrigin, token: desktopToken }),
    ]) {
      await writeFile(manifest, content, { mode: 0o600 });
      const failed = await discoverCli(["--local-agent", "list"], undefined, {}, [plainOrigin]);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toContain("desktop_unconfirmed");
    }
    expect(challengeCalls).toBe(2);
    expect(unauthenticatedCalls).toBe(0);
  } finally {
    plainServer.closeAllConnections();
    await new Promise<void>(resolve => plainServer.close(() => resolve()));
  }

  // 2. Normal desktop with valid same-socket challenge works for both versioned & minimal loopback manifests.
  reply = { ...inventory, environment: { desktop: true, role: "standalone" } };
  for (const content of [versioned, unversioned]) {
    await writeFile(manifest, content, { mode: 0o600 });
    const ok = await discoverCli(["--local-agent", "list"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ environment: { desktop: true }, sources: [source] });
  }
  expect(challenges).toHaveLength(2);
  expect(challenges.every(c => !c.auth)).toBe(true);
  expect(calls).toHaveLength(2);
  expect(calls.every(c => c.path === "GET /api/agent/discovery" && c.auth === "Bearer " + desktopToken)).toBe(true);

  // POST operations (search) also challenge on the same socket first.
  reply = { status: "empty", searches: [], total: 0, nextOffset: null, candidates: [] };
  const searchOk = await discoverCli(["--local-agent", "search"], query);
  expect(searchOk.code).toBe(0);
  expect(challenges).toHaveLength(3);
  expect(calls[2]).toMatchObject({ path: "POST /api/agent/discovery", auth: "Bearer " + desktopToken });

  // 3. Redirect on challenge, forged/replayed proof, closed socket, rotated/stale token and dead port never send Bearer.
  status = 302;
  const redirChallenge = await discoverCli(["--local-agent", "list"]);
  expect(redirChallenge.code).toBe(1);
  expect(redirChallenge.stderr).toContain("desktop_unconfirmed");
  status = 200;

  forgedProof = challenges.at(-1)!.proof;
  expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
  forgedProof = undefined;

  closeChallenge = true;
  expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
  closeChallenge = false;

  // Stale discovery file whose token no longer matches the running desktop instance.
  const staleToken = "c".repeat(64);
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: staleToken, version: "2.0-test" }), { mode: 0o600 });
  const staleResult = await discoverCli(["--local-agent", "list"], undefined, {}, [staleToken]);
  expect(staleResult.code).toBe(1);
  expect(staleResult.stderr).toContain("desktop_unconfirmed");

  // Stale discovery file pointing to a closed/dead loopback port.
  const dead = createServer();
  await new Promise<void>(resolve => dead.listen(0, "127.0.0.1", resolve));
  const deadAddr = dead.address();
  if (!deadAddr || typeof deadAddr === "string") throw Error("No listener");
  const deadOrigin = "http://127.0.0.1:" + deadAddr.port;
  await new Promise<void>(resolve => dead.close(() => resolve()));
  await writeFile(manifest, JSON.stringify({ baseUrl: deadOrigin, token: desktopToken, version: "2.0-test" }), { mode: 0o600 });
  const deadResult = await discoverCli(["--local-agent", "list"], undefined, {}, [deadOrigin]);
  expect(deadResult.code).toBe(1);
  expect(deadResult.stderr).toContain("desktop_unconfirmed");

  expect(calls).toHaveLength(3);

  // 4. Desktop challenge passing followed by non-desktop environment or redirect on /api/agent/discovery still fails.
  await writeFile(manifest, versioned, { mode: 0o600 });
  reply = inventory; // environment.desktop === false
  const wrongHost = await discoverCli(["--local-agent", "list"]);
  expect(wrongHost.code).toBe(1);
  expect(wrongHost.stderr).toContain("wrong_host");

  // Challenge passes (200 proof), then /api/agent/discovery redirects (302): must reject without following redirect.
  let postChallengeRedirect = false;
  const redirServer = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/api/agent/source-setup?challenge=")) {
      const challengeReply = await desktopProof(new NextRequest(origin + req.url, { headers: req.headers as Record<string, string> }));
      return res.writeHead(200, { "Content-Type": "application/json" }).end(await challengeReply.text());
    }
    if (req.url === "/api/agent/discovery") {
      postChallengeRedirect = true;
      return res.writeHead(302, { Location: "/elsewhere" }).end();
    }
    res.writeHead(500).end();
  });
  await new Promise<void>(resolve => redirServer.listen(0, "127.0.0.1", resolve));
  try {
    const redirAddr = redirServer.address();
    if (!redirAddr || typeof redirAddr === "string") throw Error("No listener");
    const redirOrigin = "http://127.0.0.1:" + redirAddr.port;
    await writeFile(manifest, JSON.stringify({ baseUrl: redirOrigin, token: desktopToken, version: "2.0-test" }), { mode: 0o600 });
    const postRedir = await discoverCli(["--local-agent", "list"], undefined, {}, [redirOrigin]);
    expect(postRedir.code).toBe(1);
    expect(postRedir.stdout).toBe("");
    expect(postRedir.stderr).toContain("HTTP 302");
    expect(postChallengeRedirect).toBe(true);
  } finally {
    redirServer.closeAllConnections();
    await new Promise<void>(resolve => redirServer.close(() => resolve()));
  }

  // Ambient HTTP_PROXY must never receive desktop credentials on --local-agent.
  let proxyHits = 0;
  const proxy = createServer((_req, res) => { proxyHits++; res.writeHead(403).end(); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxyAddr = proxy.address();
    if (!proxyAddr || typeof proxyAddr === "string") throw Error("No proxy");
    await writeFile(manifest, versioned, { mode: 0o600 });
    reply = { ...inventory, environment: { desktop: true, role: "standalone" } };
    const direct = await discoverCli(["--local-agent", "list"], undefined, {
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:" + proxyAddr.port,
      MEDIARY_BASE_URL: "https://service.invalid",
      MEDIA_TRACK_DISCOVERY_TOKEN: secret,
    });
    expect(direct.code).toBe(0);
    expect(proxyHits).toBe(0);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }

  // 5. Desktop manifest tampered to non-loopback LAN or HTTPS is rejected with zero network traffic.
  for (const tamperedUrl of ["http://192.168.1.10:3000", "http://100.64.1.2:3000", "https://service.invalid"]) {
    await writeFile(manifest, JSON.stringify({ baseUrl: tamperedUrl, token: desktopToken, version: "2.0-test" }), { mode: 0o600 });
    const rejected = await discoverCli(["--local-agent", "list"]);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("target_not_local");
  }

  // 6. Unsafe file/dir permissions, symlink and missing file are rejected before any request.
  await writeFile(manifest, versioned, { mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(manifest, 0o644);
    expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
    await chmod(manifest, 0o600);
    await chmod(join(home, ".mediary"), 0o777);
    expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
    await chmod(join(home, ".mediary"), 0o700);
    await rm(manifest);
    await writeFile(join(home, "secret-manifest"), versioned, { mode: 0o600 });
    await symlink(join(home, "secret-manifest"), manifest);
    expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
    await rm(manifest);
  } else {
    await rm(manifest);
  }
  expect((await discoverCli(["--local-agent", "list"])).code).toBe(1);
  expect(calls).toHaveLength(5);
}, 30_000);

it("keeps standalone read-only discovery env mode working without touching agent.json or following redirects", async () => {
  const readToken = "readonly-fixture-token";
  // Even if a desktop agent.json exists on disk, env mode must stay isolated to MEDIARY_BASE_URL + MEDIA_TRACK_DISCOVERY_TOKEN.
  await writeFile(manifest, JSON.stringify({ baseUrl: origin, token: desktopToken, version: "2.0-test" }), { mode: 0o600 });
  reply = inventory;
  const ok = await discoverCli(
    ["list"],
    undefined,
    { MEDIARY_BASE_URL: origin, MEDIA_TRACK_DISCOVERY_TOKEN: readToken },
    [readToken],
  );
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.stdout)).toMatchObject({ sources: [source] });
  expect(challenges).toHaveLength(0);
  expect(calls).toEqual([{ path: "GET /api/agent/discovery", auth: "Bearer " + readToken, body: {} }]);

  status = 302;
  const redirected = await discoverCli(
    ["list"],
    undefined,
    { MEDIARY_BASE_URL: origin, MEDIA_TRACK_DISCOVERY_TOKEN: readToken },
    [readToken],
  );
  expect(redirected.code).toBe(1);
  expect(redirected.stdout).toBe("");
  expect(redirected.stderr).toContain("HTTP 302");

  // Missing env token or invalid non-local HTTP target returns usage exit code 2 without network calls.
  status = 200;
  expect((await discoverCli(["list"], undefined, { MEDIARY_BASE_URL: origin })).code).toBe(2);
  expect((await discoverCli(["list"], undefined, { MEDIARY_BASE_URL: "http://example.invalid", MEDIA_TRACK_DISCOVERY_TOKEN: readToken }, [readToken])).code).toBe(2);
  expect(calls).toHaveLength(2);
}, 20_000);
