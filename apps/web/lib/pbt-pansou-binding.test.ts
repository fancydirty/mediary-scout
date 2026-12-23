import { afterEach, beforeEach, expect, it } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID as owner, InMemoryWorkflowRepository } from "@media-track/workflow";
import {
  addOrUpdateConnector, CONNECTOR_REGISTRY_KEY, listConnectorsForUi, readConnectorBindings,
  removeConnector, reprobeConnector, resetConnectorProbeRateLimitForTests, setConnectorEnabled,
} from "./connector-registry";
import { isShareablePublicConnector } from "./sync/projection";

const baseUrl = "https://index.example/solo";
const driver = "pansou" as const;
const account = { username: "user-private", password: "private-fixture" };
const bearer = "fixture-only-token";
const lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }];
const secret = (id: string) => "discovery:v1:secret:" + id;
let repo: InMemoryWorkflowRepository;
const transport = {
  lookupImpl,
  fetchImpl: async (url: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const token = new Headers(init?.headers).get("authorization");
    if (path === "/solo/api/health" && !token) return Response.json({ status: "ok", auth_enabled: true, channels_count: 3, plugins_enabled: true, plugin_count: 4 });
    if (path === "/solo/api/auth/login" && !token && init?.body === JSON.stringify(account)) return Response.json({
      token: bearer, expires_at: 4000000000, username: account.username,
    });
    if (path === "/solo/api/auth/verify" && token === "Bearer " + bearer) return Response.json({ valid: true });
    return new Response(null, { status: 401 });
  },
};
beforeEach(() => { repo = new InMemoryWorkflowRepository(); resetConnectorProbeRateLimitForTests(); });
afterEach(resetConnectorProbeRateLimitForTests);

it("does not publish PanSou accounts or tokens to another device, a V1 service, or a disabled binding", async () => {
  const result = await addOrUpdateConnector(repo, owner, { baseUrl, driver, panSouAccount: account }, transport);
  if (!result.ok) throw Error(result.message);
  const { id } = result.item;
  expect(result.item).toMatchObject({ driver, networkClass: "public", hasToken: true });
  expect(isShareablePublicConnector({ ...result.item })).toBe(false);
  expect(JSON.stringify(result)).not.toMatch(/user-private|private-fixture|fixture-only-token/);
  expect(await readConnectorBindings(repo, owner)).toEqual([{ item: result.item, panSouAccount: account }]);
  expect(await repo.getAccountSetting(owner, secret(id))).not.toContain(bearer);
  const wrongProtocol: string[] = [];
  const other = await addOrUpdateConnector(repo, owner, { baseUrl }, {
    lookupImpl, fetchImpl: async (url, init) => {
      wrongProtocol.push(new URL(String(url)).pathname);
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ protocol: "mediary-connector", protocolVersion: 1, name: "On site", version: "1.0.0",
        capabilities: { media: ["quark"], subtitles: "none" } });
    },
  });
  expect(other.ok).toBe(true);
  expect(wrongProtocol).toEqual(["/solo/manifest.json"]);
  await setConnectorEnabled(repo, owner, id, false);
  expect(JSON.stringify(await readConnectorBindings(repo, owner))).not.toContain(account.password);
  const rotated = await addOrUpdateConnector(repo, owner, { baseUrl, driver, bearerToken: bearer }, transport);
  expect(rotated).toMatchObject({ ok: true, item: { id, rev: 3, enabled: false, hasToken: true } });
  await setConnectorEnabled(repo, owner, id, true);
  expect((await readConnectorBindings(repo, owner))[0]).toMatchObject({ bearerToken: bearer });
  expect(await repo.getAccountSetting(owner, secret(id))).not.toContain(account.password);
  await removeConnector(repo, owner, id);
  expect(await repo.getAccountSetting(owner, secret(id))).toBe("");
});

it("does not overwrite the last working login after a probe, driver or address failure", async () => {
  const saved = await addOrUpdateConnector(repo, owner, { baseUrl, driver, panSouAccount: account }, transport);
  if (!saved.ok) throw new Error(saved.message);
  const before = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  await fc.assert(fc.asyncProperty(fc.constantFrom("account", "mixed", "bearer", "scheme", "private", "retired"), async fault => {
    resetConnectorProbeRateLimitForTests();
    const input = { baseUrl, driver, ...(
      fault === "account" ? { panSouAccount: { ...account, password: "wrong" } } :
      fault === "mixed" ? { panSouAccount: account, bearerToken: bearer } :
      fault === "bearer" ? { bearerToken: "bad" } :
      fault === "scheme" ? { baseUrl: baseUrl.replace("https:", "http:"), panSouAccount: account } :
      fault === "retired" ? { baseUrl: "https://so.252035.xyz" } : {}
    ) };
    let sent = 0;
    const failed = await addOrUpdateConnector(repo, owner, input, {
      lookupImpl: fault === "private" ? async () => [{ address: "192.168.5.2", family: 4 }] : lookupImpl,
      fetchImpl: async (url, init) => { sent++; return transport.fetchImpl(url, init); },
    });
    expect(failed.ok, fault).toBe(false);
    if (fault !== "bearer" && fault !== "account") expect(sent).toBe(0);
    expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(before);
    expect(await readConnectorBindings(repo, owner)).toMatchObject([{ panSouAccount: account }]);
    expect(JSON.stringify(await listConnectorsForUi(repo, owner))).not.toContain(account.password);
  }), { examples: [["account"], ["mixed"], ["bearer"], ["scheme"], ["private"], ["retired"]], numRuns: 18 });
  expect((await reprobeConnector(repo, owner, saved.item.id, transport)).ok).toBe(true);
});

it.each([404, 200])("resolves both v1 manifest locations before accepting a compatible service (%i)", async status => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    calls.push(route);
    if (route.endsWith(".json")) return new Response("<html>service</html>", { status });
    if (route.endsWith("/health")) {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ status: "ok", auth_enabled: false, channels_count: 5 });
    }
    throw Error("unexpected request");
  };
  const result = await addOrUpdateConnector(repo, owner, { baseUrl }, { fetchImpl, lookupImpl });
  expect(result).toMatchObject({ ok: true, item: { driver, hasToken: false, manifest: { name: "自定义搜索服务" } } });
  expect(calls).toEqual(["/solo/manifest.json", "/solo/.well-known/mediary-connector.json", "/solo/api/health"]);
  expect(JSON.stringify(await listConnectorsForUi(repo, owner))).not.toMatch(/pansou|haisou/i);
});

it("prefers a well-known v1 manifest and does not cross a failed authorization or network boundary", async () => {
  const routes: string[] = [];
  const fetchImpl: typeof fetch = async url => {
    const route = new URL(String(url)).pathname;
    routes.push(route);
    if (route === "/solo/.well-known/mediary-connector.json") return Response.json({
      protocol: "mediary-connector", protocolVersion: 1, name: "标准服务", version: "1.0.0",
      capabilities: { media: ["115"], subtitles: "none" },
    });
    return new Response(null, { status: 404 });
  };
  const result = await addOrUpdateConnector(repo, owner, { baseUrl }, { lookupImpl, fetchImpl });
  expect(result).toMatchObject({ ok: true, item: { manifest: { name: "标准服务" } } });
  expect(routes).toEqual(["/solo/manifest.json", "/solo/.well-known/mediary-connector.json"]);
  for (const status of [401, 307, 500]) {
    routes.length = 0;
    const failed = await addOrUpdateConnector(repo, owner, { baseUrl: baseUrl + status, bearerToken: bearer }, {
      lookupImpl, fetchImpl: async url => { routes.push(String(url)); return new Response(null, { status }); },
    });
    expect(failed.ok).toBe(false);
    expect(routes).toHaveLength(1);
  }
  routes.length = 0;
  let rebound = false;
  const fail = await addOrUpdateConnector(repo, owner, { baseUrl: baseUrl + "-rebound", bearerToken: bearer }, {
    lookupImpl: async () => rebound ? [{ address: "192.168.0.8", family: 4 }] : lookupImpl(),
    fetchImpl: async url => { routes.push(String(url)); rebound = true; return new Response(null, { status: 404 }); },
  });
  expect(fail.ok).toBe(false);
  expect(routes).toHaveLength(1);
});

it("detects account and access key authentication, then reads, reprobes, rotates and removes an unmodified legacy registry", async () => {
  const calls: string[] = [];
  const options = { lookupImpl, fetchImpl: (async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path.endsWith(".json")) return new Response(null, { status: 404 });
    return transport.fetchImpl(url, init);
  }) as typeof fetch };
  const saved = await addOrUpdateConnector(repo, owner, { baseUrl, account }, options);
  if (!saved.ok) throw Error(saved.message);
  expect(calls).toEqual(["/solo/api/health", "/solo/api/auth/login", "/solo/api/auth/verify"]);
  const { id } = saved.item;
  const raw = JSON.stringify({ v: 1, rev: 1, items: [{ ...saved.item, driver: "pansou",
    manifest: { ...saved.item.manifest, id: "pansou", name: "PanSou" },
    lastProbe: { status: "fault", observedAt: "2024-01-01", message: "PanSou 身份验证未通过。" } }] });
  await repo.setAccountSetting(owner, CONNECTOR_REGISTRY_KEY, raw);
  const ui = await listConnectorsForUi(repo, owner);
  expect(ui).toMatchObject([{ id, compatible: true, manifest: { name: "自定义搜索服务" } }]);
  expect(JSON.stringify(ui)).not.toMatch(/pansou|haisou|private-fixture/i);
  expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toBe(raw);
  expect(await readConnectorBindings(repo, owner)).toMatchObject([{ item: { driver }, panSouAccount: account }]);
  expect(await reprobeConnector(repo, owner, id, options)).toMatchObject({ ok: true, item: { rev: 1 } });
  calls.length = 0;
  expect(await addOrUpdateConnector(repo, owner, { baseUrl, bearerToken: bearer }, options))
    .toMatchObject({ ok: true, item: { id, driver, rev: 2 } });
  expect(calls).toEqual(["/solo/manifest.json", "/solo/.well-known/mediary-connector.json", "/solo/api/health", "/solo/api/auth/verify"]);
  expect(await readConnectorBindings(repo, owner)).toMatchObject([{ item: { id, driver }, bearerToken: bearer }]);
  expect(await removeConnector(repo, owner, id)).toEqual({ ok: true });
  expect(await repo.getAccountSetting(owner, secret(id))).toBe("");
});
