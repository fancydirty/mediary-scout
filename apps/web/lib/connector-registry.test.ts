import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteWorkflowRepository,
  InMemoryWorkflowRepository,
  signConnectorSubtitleTicket,
  verifyConnectorSubtitleTicket,
  type ConnectorManifest,
} from "@media-track/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addOrUpdateConnector,
  CONNECTOR_REGISTRY_KEY,
  getOrCreateSubtitleTicketSecret,
  listConnectorsForUi,
  loadEnabledConnectorsWithSecrets,
  recordConnectorSearchHealth,
  removeConnector,
  reprobeConnector,
  resetConnectorProbeRateLimitForTests,
  setConnectorEnabled,
} from "./connector-registry";

const manifest: ConnectorManifest = {
  protocol: "mediary-connector", protocolVersion: 1, name: "Test connector", version: "1.0.0",
  capabilities: { media: ["115", "magnet"], subtitles: "text-v1" },
};
const secretKey = (id: string) => `discovery:v1:secret:${id}`;
const account = "acct_a";
const baseUrl = "https://source.example/v1";

function probe(name = manifest.name) {
  return {
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: vi.fn<typeof fetch>(async () => Response.json({ ...manifest, name })),
  };
}

function tokenSent(opts: ReturnType<typeof probe>) {
  return new Headers(opts.fetchImpl.mock.calls.at(-1)?.[1]?.headers).get("Authorization");
}

describe("connector registry", () => {
  let repo: InMemoryWorkflowRepository;
  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
    resetConnectorProbeRateLimitForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("refuses the retired default without probing or storing it", async () => {
    const opts = probe();
    await expect(addOrUpdateConnector(repo, account, { baseUrl: "https://SO.252035.XYZ./v1" }, opts))
      .resolves.toEqual({ ok: false, message: "已退役的旧默认地址不能用作资源连接器。" });
    expect(opts.fetchImpl).not.toHaveBeenCalled();
    expect(await listConnectorsForUi(repo, account)).toEqual([]);
  });

  it("normalizes and commits registry and scoped token in the same CAS without exposing it", async () => {
    const cas = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
    const opts = probe();
    const added = await addOrUpdateConnector(repo, account, { baseUrl: ` HTTPS://SOURCE.EXAMPLE/v1/// `, bearerToken: " key-123 " }, opts);
    if (!added.ok) throw new Error(added.message);
    const { item } = added;
    expect(item).toMatchObject({ baseUrl, origin: "https://source.example", rev: 1, hasToken: true, enabled: true, manifest, networkClass: "public" });
    expect(tokenSent(opts)).toBe("Bearer key-123");
    expect(cas).toHaveBeenCalledExactlyOnceWith(account, CONNECTOR_REGISTRY_KEY, null, [
      { key: CONNECTOR_REGISTRY_KEY, value: JSON.stringify({ v: 1, rev: 1, items: [item] }) },
      { key: secretKey(item.id), value: JSON.stringify({ v: 1, origin: item.origin, token: "key-123" }) },
    ]);
    expect(await listConnectorsForUi(repo, account)).toEqual([item]);
    expect(JSON.stringify(added)).not.toContain("key-123");
    expect(await loadEnabledConnectorsWithSecrets(repo, account)).toEqual([{ item, bearerToken: "key-123" }]);

    const raw = (await repo.getAccountSetting(account, CONNECTOR_REGISTRY_KEY))!;
    await repo.setSetting(CONNECTOR_REGISTRY_KEY, raw);
    await repo.setSetting(secretKey(item.id), (await repo.getAccountSetting(account, secretKey(item.id)))!);
    expect(await listConnectorsForUi(repo, "acct_b")).toEqual([]);
    expect(await loadEnabledConnectorsWithSecrets(repo, "acct_b")).toEqual([]);
    await repo.setAccountSetting(account, secretKey(item.id), JSON.stringify({ v: 1, origin: "https://other.example", token: "key-123" }));
    expect(await loadEnabledConnectorsWithSecrets(repo, account)).toEqual([]);
    expect(await listConnectorsForUi(repo, account)).toMatchObject([{ id: item.id, lastHealth: { status: "fault", message: expect.stringContaining("访问密钥缺失") } }]);
  });

  it("sanitizes stored records before returning them even if unknown secret fields were appended", async () => {
    const added = await addOrUpdateConnector(repo, account, { baseUrl }, probe());
    if (!added.ok) throw new Error(added.message);
    await repo.setAccountSetting(account, CONNECTOR_REGISTRY_KEY, JSON.stringify({
      v: 1, rev: 1, items: [{ ...added.item, bearerToken: "unexpected", manifest: { ...manifest, token: "unexpected" } }],
    }));
    expect(await listConnectorsForUi(repo, account)).toEqual([added.item]);
  });

  it("neutralizes a service-supplied vendor name in public data without changing its protocol identity", async () => {
    const opts = probe("My PanSou mirror");
    const result = await addOrUpdateConnector(repo, account, { baseUrl }, opts);
    if (!result.ok) throw Error(result.message);
    expect((await listConnectorsForUi(repo, account))[0]?.manifest.name).toBe("自定义搜索服务");
    expect((await reprobeConnector(repo, account, result.item.id, opts))).toMatchObject({ ok: true, item: { rev: 1 } });
  });

  it("refuses a manifest that reflects a secret into persistent or synced metadata", async () => {
    const bearerToken = "echoed-token";
    const options = probe(bearerToken);
    const input = { baseUrl, bearerToken };
    expect((await addOrUpdateConnector(repo, account, input, options)).ok).toBe(false);
    expect(await listConnectorsForUi(repo, account)).toEqual([]);
    const added = await addOrUpdateConnector(repo, account, input, probe());
    if (!added.ok) throw Error(added.message);
    options.fetchImpl.mockResolvedValueOnce(Response.json({ ...manifest, version: "1.0.0+" + bearerToken }));
    expect((await reprobeConnector(repo, account, added.item.id, options)).ok).toBe(false);
    await setConnectorEnabled(repo, account, added.item.id, false);
    expect(JSON.stringify(await listConnectorsForUi(repo, account))).not.toContain(bearerToken);
  });

  it("preserves omitted credentials, clears explicitly blank credentials, and never lends them to another origin", async () => {
    const added = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "retained" }, probe());
    if (!added.ok) throw new Error(added.message);
    const opts = probe("Updated");
    const updated = await addOrUpdateConnector(repo, account, { baseUrl: `${baseUrl}/` }, opts);
    expect(updated).toMatchObject({ ok: true, item: { id: added.item.id, rev: 2, hasToken: true, manifest: { name: "Updated" } } });
    expect(tokenSent(opts)).toBe("Bearer retained");
    await addOrUpdateConnector(repo, account, { baseUrl: "https://other.example/v1" }, opts);
    expect(tokenSent(opts)).toBeNull();
    expect(await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "   " }, opts)).toMatchObject({ ok: true, item: { rev: 3, hasToken: false } });
    expect(tokenSent(opts)).toBeNull();
    expect(await repo.getAccountSetting(account, secretKey(added.item.id))).toBe("");
  });

  it("guards token syntax and rejects public plaintext before making a request, but allows a private HTTP token", async () => {
    const opts = probe();
    for (const bearerToken of ["line\nbreak", "a b", "sëcret", "x".repeat(2049), "bad\x7f"]) {
      expect(await addOrUpdateConnector(repo, account, { baseUrl, bearerToken }, opts)).toMatchObject({ ok: false, message: expect.stringContaining("ASCII") });
    }
    expect(await addOrUpdateConnector(repo, account, { baseUrl: "http://source.example", bearerToken: "secret" }, opts)).toMatchObject({ ok: false, message: expect.stringContaining("HTTPS") });
    expect(opts.fetchImpl).not.toHaveBeenCalled();
    const privateOpts = { ...opts, lookupImpl: async () => [{ address: "192.168.1.2", family: 4 }] };
    expect(await addOrUpdateConnector(repo, account, { baseUrl: "http://connector:8787", bearerToken: "secret" }, privateOpts)).toMatchObject({ ok: true });
    expect(tokenSent(opts)).toBe("Bearer secret");
  });

  it("limits account probes in a sliding window shared between connect and reprobe; caps connector count", async () => {
    vi.useFakeTimers();
    const opts = probe();
    const add = (index: number, id = account) => addOrUpdateConnector(repo, id, { baseUrl: `${baseUrl}/${index}` }, opts);
    const initial = await add(0);
    if (!initial.ok) throw new Error(initial.message);
    expect(await reprobeConnector(repo, account, initial.item.id, opts)).toMatchObject({ ok: true, item: { rev: 1 } });
    for (let i = 1; i < 4; i++) expect(await add(i)).toMatchObject({ ok: true });
    expect(await add(4)).toMatchObject({ ok: false, message: expect.stringContaining("频繁") });
    expect(await add(4, "acct_b")).toMatchObject({ ok: true });
    vi.advanceTimersByTime(59_999);
    expect(await reprobeConnector(repo, account, initial.item.id, opts)).toMatchObject({ ok: false });
    vi.advanceTimersByTime(1);
    for (let i = 4; i < 8; i++) expect(await add(i)).toMatchObject({ ok: true });
    expect(await add(8)).toMatchObject({ ok: false, message: expect.stringContaining("最多添加 8 个") });
    expect(opts.fetchImpl).toHaveBeenCalledTimes(10);
  });

  it("changes revisions only when reprobe changes the manifest or network class", async () => {
    const initial = await addOrUpdateConnector(repo, account, { baseUrl }, probe());
    if (!initial.ok) throw new Error(initial.message);
    const id = initial.item.id;
    await recordConnectorSearchHealth(repo, account, id, 1, "fault", "timeout");
    await expect(reprobeConnector(repo, account, id, probe())).resolves.toMatchObject({ ok: true, item: { rev: 1, lastHealth: { status: "fault", message: "timeout" }, lastProbe: { status: "ok" } } });
    const lanProbe = { ...probe(), lookupImpl: async () => [{ address: "192.168.10.2", family: 4 }] };
    await expect(reprobeConnector(repo, account, id, lanProbe)).resolves.toMatchObject({ ok: true, item: { rev: 2, networkClass: "private" } });
    await expect(reprobeConnector(repo, account, id, { ...lanProbe, fetchImpl: probe("New name").fetchImpl })).resolves.toMatchObject({ ok: true, item: { rev: 3 } });
  });

  it("reports CAS read exhaustion rather than treating a changing registry as empty", async () => {
    const initial = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "key" }, probe());
    if (!initial.ok) throw new Error(initial.message);
    const getSetting = repo.getAccountSetting.bind(repo);
    let rev = 0;
    vi.spyOn(repo, "getAccountSetting").mockImplementation((accountId, key) => key === CONNECTOR_REGISTRY_KEY
      ? Promise.resolve(JSON.stringify({ v: 1, rev: ++rev, items: [initial.item] }))
      : getSetting(accountId, key));
    await expect(loadEnabledConnectorsWithSecrets(repo, account)).rejects.toThrow("configuration kept changing");
  });

  it("can recover a corrupt registry by adding a connector", async () => {
    await repo.setAccountSetting(account, CONNECTOR_REGISTRY_KEY, "{unparseable");
    await expect(addOrUpdateConnector(repo, account, { baseUrl }, probe())).resolves.toMatchObject({ ok: true });
    await expect(listConnectorsForUi(repo, account)).resolves.toMatchObject([{ baseUrl }]);
  });

  it("fences stale health, reprobes with the bound token, and tombstones removed connectors", async () => {
    const opts = probe();
    const added = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "secret" }, opts);
    if (!added.ok) throw new Error(added.message);
    const { id } = added.item;
    await recordConnectorSearchHealth(repo, account, id, 1, "degraded", "timeout");
    expect(await listConnectorsForUi(repo, account)).toMatchObject([{ rev: 1, lastHealth: { status: "degraded", message: "timeout" } }]);
    expect(await setConnectorEnabled(repo, account, id, false)).toMatchObject({ ok: true, item: { enabled: false, rev: 2 } });
    expect(await loadEnabledConnectorsWithSecrets(repo, account)).toEqual([]);
    await recordConnectorSearchHealth(repo, account, id, 1, "fault", "stale");
    expect(await listConnectorsForUi(repo, account)).toMatchObject([{ rev: 2, lastHealth: { status: "degraded" } }]);
    opts.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await reprobeConnector(repo, account, id, opts)).toMatchObject({ ok: false });
    expect(tokenSent(opts)).toBe("Bearer secret");
    expect(await listConnectorsForUi(repo, account)).toMatchObject([{ rev: 2, lastHealth: { status: "degraded" }, lastProbe: { status: "fault" }, enabled: false }]);
    expect(await removeConnector(repo, "acct_b", id)).toMatchObject({ ok: false });
    expect(await removeConnector(repo, account, id)).toEqual({ ok: true });
    expect(await repo.getAccountSetting(account, secretKey(id))).toBe("");
    await recordConnectorSearchHealth(repo, account, id, 2, "ok");
    expect(await listConnectorsForUi(repo, account)).toEqual([]);
  });

  it("rejects an update racing deletion without leaving a secret or resurrecting an item", async () => {
    const opts = probe();
    const added = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "old" }, opts);
    if (!added.ok) throw new Error(added.message);
    opts.fetchImpl.mockImplementationOnce(async () => {
      await removeConnector(repo, account, added.item.id);
      return Response.json(manifest);
    });
    expect(await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "stale" }, opts)).toMatchObject({ ok: false });
    expect(await repo.getAccountSetting(account, secretKey(added.item.id))).toBe("");
    expect(await listConnectorsForUi(repo, account)).toEqual([]);
  });

  it("concurrent independent additions rebase, and no token is written if CAS never succeeds", async () => {
    const additions = await Promise.all(["a", "b"].map((suffix) => addOrUpdateConnector(repo, account, { baseUrl: `${baseUrl}/${suffix}`, bearerToken: suffix }, probe())));
    expect(additions.map(({ ok }) => ok)).toEqual([true, true]);
    expect((await loadEnabledConnectorsWithSecrets(repo, account)).map(({ bearerToken }) => bearerToken).sort()).toEqual(["a", "b"]);
    const cas = vi.spyOn(repo, "compareAndSetAccountSettingsBatch").mockResolvedValue(false);
    expect(await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "never-committed" }, probe())).toMatchObject({ ok: false });
    const attemptedSecret = cas.mock.calls[0]?.[3]?.[1]?.key;
    expect(attemptedSecret).toMatch(/^discovery:v1:secret:/);
    expect(await repo.getAccountSetting(account, attemptedSecret!)).toBeNull();
  });

  it("uses one database HMAC key across concurrent initializers and a reopened database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mediary-connector-"));
    const path = join(dir, "db.sqlite");
    const first = createSqliteWorkflowRepository({ path });
    const second = createSqliteWorkflowRepository({ path });
    try {
      const [a, b] = await Promise.all([getOrCreateSubtitleTicketSecret(first), getOrCreateSubtitleTicketSecret(second)]);
      expect(a).toMatch(/^[a-f\d]{64}$/);
      expect(b).toBe(a);
      const scope = { accountId: account, connectorId: "connector-a", configRev: 1 };
      const ticket = signConnectorSubtitleTicket({ ...scope, ref: "subtitle" }, a);
      first.close();
      const reopened = createSqliteWorkflowRepository({ path });
      try {
        expect(verifyConnectorSubtitleTicket(ticket, await getOrCreateSubtitleTicketSecret(reopened), scope)).toMatchObject({ ref: "subtitle" });
      } finally { reopened.close(); }
    } finally {
      second.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports explicit interface format selection to bypass 401/403 manifest probes or disable fallback", async () => {
    const routes: string[] = [];
    const lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }];
    const compatFetch: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      routes.push(path);
      if (path.endsWith(".json")) return new Response(null, { status: 401 });
      if (path.endsWith("/api/health")) return Response.json({ status: "ok", auth_enabled: true, channels_count: 2 });
      if (path.endsWith("/api/auth/verify")) {
        return new Headers(init?.headers).get("authorization") === "Bearer tok-1"
          ? Response.json({ valid: true })
          : new Response(null, { status: 401 });
      }
      return new Response(null, { status: 404 });
    };
    const added = await addOrUpdateConnector(repo, account, {
      baseUrl: "https://compat.example",
      driver: "compat-search",
      bearerToken: "tok-1",
    }, { lookupImpl, fetchImpl: compatFetch });
    expect(added.ok).toBe(true);
    expect(routes).toEqual(["/api/health", "/api/auth/verify"]);

    routes.length = 0;
    const strictV1 = await addOrUpdateConnector(repo, account, {
      baseUrl: "https://strict-v1.example",
      driver: "connector",
    }, {
      lookupImpl,
      fetchImpl: async url => {
        const path = new URL(String(url)).pathname;
        routes.push(path);
        if (path.endsWith("/api/health")) return Response.json({ status: "ok", auth_enabled: false, channels_count: 1 });
        return new Response(null, { status: 404 });
      },
    });
    expect(strictV1.ok).toBe(false);
    expect(routes).toEqual(["/manifest.json", "/.well-known/mediary-connector.json"]);

    const rejected = await addOrUpdateConnector(repo, account, {
      baseUrl: "https://strict-v1.example",
      driver: "connector",
      account: { username: "u", password: "p" },
    }, { lookupImpl, fetchImpl: compatFetch });
    expect(rejected).toMatchObject({ ok: false, message: expect.stringContaining("账号和密码") });
  });
});
