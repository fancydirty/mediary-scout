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
