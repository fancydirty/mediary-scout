import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID as owner, InMemoryWorkflowRepository } from "@media-track/workflow";
import {
  addOrUpdateConnector, CONNECTOR_REGISTRY_KEY, listConnectorsForUi, readConnectorBindings,
  removeConnector, resetConnectorProbeRateLimitForTests, saveJsonSource, setConnectorEnabled,
} from "./connector-registry";
import { mediaProvider } from "./discovery-sources";
import { isShareablePublicConnector } from "./sync/projection";
import { readSourceImport } from "./source-import";

const definition = {
  protocol: "mediary-source", schemaVersion: 1, id: "museum", version: "1.0.0", name: "影像馆",
  channels: ["quark"], auth: "bearer",
  request: { method: "GET", path: "/list", fields: { keyword: "q" } },
  response: { results: "rows", success: { path: "ok", equals: true }, fields: { title: "name", url: "link" } },
  samples: [{ expect: "found", response: { ok: true, rows: [{ name: "$title", link: "$share:quark" }] } }],
};
const baseUrl = "https://fixture.example/index";
const accessKey = "dedicated-fixture-key";
const test = { keyword: "片目" };
const payload = { definition: JSON.stringify(definition), baseUrl, accessKey, test };
const secretKey = (id: string) => "discovery:v1:secret:" + id;
const lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }];
const good = () => Response.json({ ok: true, rows: [{ name: "片目", link: "https://pan.quark.cn/s/Fixture" }] });
function transport(send: typeof fetch = async () => good()) { return { lookupImpl, fetchImpl: vi.fn(send) }; }
async function fixture() {
  resetConnectorProbeRateLimitForTests();
  const repo = new InMemoryWorkflowRepository();
  const opts = transport();
  const result = await saveJsonSource(repo, owner, payload, opts);
  if (!result.ok) throw new Error(result.message);
  const item = result.item;
  return { repo, opts, item, replace: { id: item.id, rev: item.rev } };
}
afterEach(() => { resetConnectorProbeRateLimitForTests(); vi.restoreAllMocks(); });

it("installs from a real hit, exports no settings and keeps public and private JSON sources on the installing device", async () => {
  const { repo, opts, item } = await fixture();
  expect(opts.fetchImpl.mock.calls[0]?.[0]).toBe(baseUrl + "/list?q=%E7%89%87%E7%9B%AE");
  expect(new Headers(opts.fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer " + accessKey);
  expect(item).toMatchObject({ rev: 1, enabled: true, networkClass: "public", lastHealth: { status: "ok", outcome: "found" } });
  expect(item.definition).toEqual(definition);
  expect(JSON.stringify(item.definition)).not.toMatch(/fixture\.example|dedicated-fixture|authorization/i);
  expect(isShareablePublicConnector({ ...item })).toBe(false);
  expect(JSON.stringify(await listConnectorsForUi(repo, owner))).not.toContain(accessKey);
  expect(await readConnectorBindings(repo, "other")).toEqual([]);
  expect((await readConnectorBindings(repo, owner))[0]?.bearerToken).toBe(accessKey);
  expect(mediaProvider({ connectors: await readConnectorBindings(repo, owner) }, ["115"])).toBeUndefined();
  await setConnectorEnabled(repo, owner, item.id, false);
  expect(mediaProvider({ connectors: await readConnectorBindings(repo, owner) }, ["quark"])).toBeUndefined();
  await removeConnector(repo, owner, item.id);
  expect(await repo.getAccountSetting(owner, secretKey(item.id))).toBe("");
  expect(await listConnectorsForUi(repo, owner)).toEqual([]);
});

it("rejects an invalid, stale, downgraded, mismatched, or failed update without changing the prior working installation", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("bad", "stale", "downgrade", "mismatch", "redirect", "empty", "partial", "auth", "shape", "network", "origin"),
    async kind => {
      const { repo, item, replace } = await fixture();
      const state = () => Promise.all([CONNECTOR_REGISTRY_KEY, secretKey(item.id)].map(key => repo.getAccountSetting(owner, key)));
      const before = await state();
      const opts = transport(async () => {
        if (kind === "redirect") return new Response(null, { status: 302 });
        if (kind === "auth") return new Response(null, { status: 403 });
        if (kind === "shape") return Response.json({ ok: true, renamed: [] });
        if (kind === "partial") return Response.json({ ok: true, rows: [null, { name: "x", link: "https://pan.quark.cn/s/One" }] });
        if (kind === "empty") return Response.json({ ok: true, rows: [] });
        return good();
      });
      if (kind === "network") opts.lookupImpl = async () => [{ address: "10.0.0.2", family: 4 }];
      const next = { ...definition, version: kind === "downgrade" ? "0.9.9" : "1.1.0",
        ...(kind === "bad" ? { exec: "script" } : {}), ...(kind === "mismatch" ? { id: "another" } : {}) };
      const result = await saveJsonSource(repo, owner, { ...payload, baseUrl: kind === "origin" ? "https://other.example" : baseUrl,
        definition: JSON.stringify(next), accessKey: "new-key", replace: { ...replace, rev: kind === "stale" ? 2 : 1 } }, opts);
      expect(result.ok, kind).toBe(false);
      if (["bad", "stale", "downgrade", "mismatch", "origin", "network"].includes(kind)) expect(opts.fetchImpl).not.toHaveBeenCalled();
      expect(await state()).toEqual(before);
    }), { numRuns: 22, examples: [["bad"], ["stale"], ["downgrade"], ["mismatch"], ["redirect"], ["empty"], ["partial"], ["auth"], ["shape"], ["network"], ["origin"]] });
});

it("can update a disabled installation without re-enabling it and keeps credentials scoped to the route", async () => {
  const { repo, item } = await fixture();
  await setConnectorEnabled(repo, owner, item.id, false);
  const replace = { id: item.id, rev: 2 };
  const next = JSON.stringify({ ...definition, version: "1.1.0", request: { ...definition.request, path: "/new" } });
  const opts = transport();
  const input = { baseUrl, definition: next, test, replace };
  expect(await saveJsonSource(repo, owner, input, opts)).toMatchObject({ ok: false });
  expect(opts.fetchImpl).not.toHaveBeenCalled();
  const update = await saveJsonSource(repo, owner, { ...input, accessKey: "new-key" }, opts);
  expect(update).toMatchObject({ ok: true, item: { id: item.id, enabled: false, rev: 3, manifest: { version: "1.1.0" } } });
  expect(new Headers(opts.fetchImpl.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer new-key");
  expect(await repo.getAccountSetting(owner, secretKey(item.id))).not.toContain(accessKey);
  const v1 = transport(async () => Response.json({ ...item.manifest, name: "V1" }));
  expect((await addOrUpdateConnector(repo, owner, { baseUrl }, v1)).ok).toBe(true);
  expect(new Headers(v1.fetchImpl.mock.calls[0]![1]!.headers).has("authorization")).toBe(false);
  expect(await listConnectorsForUi(repo, owner)).toHaveLength(2);
});

it("never resurrects a removed source or secret after an in-flight update", async () => {
  const { repo, item, replace } = await fixture();
  const opts = transport(async () => { await removeConnector(repo, owner, item.id); return good(); });
  const next = JSON.stringify({ ...definition, version: "1.0.1" });
  expect(await saveJsonSource(repo, owner, { ...payload, definition: next, replace }, opts)).toMatchObject({ ok: false });
  expect(await listConnectorsForUi(repo, owner)).toEqual([]);
  expect(await repo.getAccountSetting(owner, secretKey(item.id))).toBe("");
});

it("previews packages by URL without requesting any listed service or sending credentials", async () => {
  const opts = transport(async () => Response.json([definition, { ...definition, id: "another" }]));
  const result = await readSourceImport({ kind: "url", value: baseUrl + "/sources.json" }, opts);
  expect(result).toMatchObject({ ok: true, definitions: [{ id: "museum" }, { id: "another" }] });
  expect(opts.fetchImpl).toHaveBeenCalledOnce();
  expect(new Headers(opts.fetchImpl.mock.calls[0]![1]?.headers).has("authorization")).toBe(false);
  const inline = await readSourceImport({ kind: "text", value: JSON.stringify(definition) }, opts);
  expect(inline).toMatchObject({ ok: true, definitions: [definition] });
  expect(opts.fetchImpl).toHaveBeenCalledOnce();
  for (const url of ["http://fixture.example/source.json", "https://fixture.example/source.json?secret=private"]) {
    expect((await readSourceImport({ kind: "url", value: url }, opts)).ok).toBe(false);
  }
  expect(opts.fetchImpl).toHaveBeenCalledOnce();
});

it("rechecks the installed version before pairing an existing route with a saved credential", async () => {
  const { repo, item, replace } = await fixture();
  const read = repo.getAccountSetting.bind(repo);
  let changed = false;
  vi.spyOn(repo, "getAccountSetting").mockImplementation(async (accountId, key) => {
    if (!changed && key === secretKey(item.id)) {
      changed = true;
      const update = await saveJsonSource(repo, owner, { ...payload, accessKey: "rotated", replace }, transport());
      if (!update.ok) throw new Error(update.message);
    }
    return read(accountId, key);
  });
  const opts = transport();
  const next = JSON.stringify({ ...definition, version: "2.0.0" });
  expect(await saveJsonSource(repo, owner, { baseUrl, definition: next, test, replace }, opts)).toMatchObject({ ok: false });
  expect(changed).toBe(true);
  expect(opts.fetchImpl).not.toHaveBeenCalled();
  expect((await readConnectorBindings(repo, owner))[0]?.bearerToken).toBe("rotated");
});

it("permits real empty only with a validated positive sample for first install, preserving an existing version on empty update", async () => {
  const repo = new InMemoryWorkflowRepository();
  const opts = transport(async () => Response.json({ ok: true, rows: [] }));
  const withoutExamples = JSON.stringify({ ...definition, samples: [] });
  expect(await saveJsonSource(repo, owner, { ...payload, definition: withoutExamples }, opts)).toMatchObject({ ok: false });
  expect(await saveJsonSource(repo, owner, payload, opts)).toMatchObject({ ok: true, item: { lastHealth: { outcome: "empty" } } });
});

it.each(["x-api-key", "bearer"])("never sends a %s key to public HTTP", async auth => {
  const repo = new InMemoryWorkflowRepository();
  const opts = transport();
  expect(await saveJsonSource(repo, owner, { ...payload, baseUrl: "http://fixture.example", definition: JSON.stringify({ ...definition, auth }) }, opts))
    .toMatchObject({ ok: false, message: expect.stringContaining("HTTPS") });
  expect(opts.fetchImpl).not.toHaveBeenCalled();
  expect(await listConnectorsForUi(repo, owner)).toEqual([]);
});
