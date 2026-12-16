import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository } from "@media-track/workflow";
import {
  addOrUpdateConnector, listConnectorsForUi, recordConnectorSearchHealth, reprobeConnector, resetConnectorProbeRateLimitForTests,
} from "./connector-registry";
import { getAccountScopedSettings, getWorkerResourceProvider } from "./workflow-runtime";

vi.mock("server-only", () => ({}));
const baseUrl = "http://127.0.0.1:9888";
const probe = { fetchImpl: async () => Response.json({
  protocol: "mediary-connector", protocolVersion: 1, name: "Library", version: "1.0.2",
  capabilities: { media: ["quark"], subtitles: "text-v1" },
}) };
afterEach(() => { vi.unstubAllEnvs(); resetConnectorProbeRateLimitForTests(); });

async function fixture() {
  resetConnectorProbeRateLimitForTests();
  const repo = new InMemoryWorkflowRepository();
  const result = await addOrUpdateConnector(repo, accountId, { baseUrl, bearerToken: "fixture" }, probe);
  if (!result.ok) throw new Error(result.message);
  return { repo, id: result.item.id, rev: result.item.rev };
}

it("a successful manifest refresh cannot erase the last real media query", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("fault", "degraded") as fc.Arbitrary<"fault" | "degraded">, fc.integer({ min: 1, max: 4 }), async (status, repeats) => {
    const { repo, id, rev } = await fixture();
    await recordConnectorSearchHealth(repo, accountId, id, rev, status, "timeout");
    const before = (await listConnectorsForUi(repo, accountId))[0]!.lastHealth;
    for (let count = 0; count < repeats; count++) {
      const result = await reprobeConnector(repo, accountId, id, probe);
      expect(result).toMatchObject({ ok: true, item: { rev, lastHealth: before } });
    }
  }), { numRuns: 10 });
});

it("a read-only query cannot repair or write registry health when a credential is unavailable", async () => {
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  await fc.assert(fc.asyncProperty(fc.constantFrom("", "broken", '{"v":1,"token":"other","origin":"https://other.example"}'), async value => {
    const { repo, id } = await fixture();
    await repo.setAccountSetting(accountId, "discovery:v1:secret:" + id, value);
    const writes = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
    const provider = await getWorkerResourceProvider(getAccountScopedSettings(accountId, repo), "quark", accountId, repo, { readOnly: true });
    const snapshot = await provider.search({ keyword: "test" });
    expect(writes).not.toHaveBeenCalled();
    expect(snapshot.sourceHealth).toMatchObject({ errorCode: "CONNECTOR_AUTH" });
    expect(snapshot.candidates).toEqual([]);
  }), { numRuns: 6 });
});
