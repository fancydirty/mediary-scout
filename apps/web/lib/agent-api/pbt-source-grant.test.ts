import { randomBytes } from "node:crypto";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository } from "@media-track/workflow";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { POST as agent } from "../../app/api/agent/source-setup/route";
import { POST as browser } from "../../app/api/settings/source-setup/route";
import { agentApiGuard } from "./guard";

const repo = new InMemoryWorkflowRepository();
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../workflow-runtime", () => ({
  getWorkflowRepository: () => repo,
  getCurrentAccountId: async () => DEFAULT_ACCOUNT_ID,
}));

const origin = "http://localhost:3300";
const request = (path: string, headers: Record<string, string>, body?: object) => new NextRequest(origin + path, {
  method: body ? "POST" : "GET", headers: { host: "localhost:3300", "content-type": "application/json", ...headers },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const secret = () => "Bearer ms_setup_" + randomBytes(32).toString("base64url");
const settings = (cookie: string, payload: object) => browser(request("/api/settings/source-setup", { origin, cookie }, payload));
const script = (authorization: string, ticket: string, operation = "claim") =>
  agent(request("/api/agent/source-setup", { authorization }, { operation, ticket }));
const allowed = async (authorization: string) =>
  await agentApiGuard(request("/api/agent/sources", { authorization }), "sources") === null;

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
it("binds concurrent claims to exactly one proof and never resurrects it on a stale approval", async () => {
  for (const env of ["MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_DESKTOP", "MEDIA_TRACK_PLATFORM_KIND", "MEDIA_TRACK_DISCOVERY_TOKEN", "MEDIA_TRACK_AGENT_TOKEN"]) {
    vi.stubEnv(env, undefined);
  }
  await repo.createAccount({ id: DEFAULT_ACCOUNT_ID, username: "owner", isOwner: true, groupId: null, passwordHash: "", createdAt: new Date().toISOString() });
  vi.useFakeTimers({ toFake: ["Date"] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 7 }), fc.integer({ min: 0, max: 599_999 }),
    fc.constantFrom("cancel", "finish", "replace", "expire"), async (count, delay, end) => {
      vi.setSystemTime(Date.now() + 3600_000);
      const first = await settings("", { operation: "begin" });
      expect(first.status).toBe(200);
      const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
      const { ticket } = await first.json();
      const clients = Array.from({ length: count }, secret);
      const results = await Promise.all(clients.map(authorization => script(authorization, ticket)));
      expect(results.filter(r => r.ok)).toHaveLength(1);
      const winner = results.findIndex(r => r.ok);
      const { code } = await results[winner]!.json();
      expect((await Promise.all(clients.map(allowed))).some(Boolean)).toBe(false);
      vi.setSystemTime(Date.now() + delay);
      const confirm = { operation: "approve", ticket, code };
      expect((await settings(cookie, confirm)).status).toBe(200);
      expect(await Promise.all(clients.map(allowed))).toEqual(clients.map((_, i) => i === winner));
      if (end === "cancel") expect((await settings(cookie, { operation: "cancel", ticket })).ok).toBe(true);
      if (end === "finish") expect((await script(clients[winner]!, ticket, "finish")).ok).toBe(true);
      if (end === "replace") expect((await settings(cookie, { operation: "begin" })).ok).toBe(true);
      if (end === "expire") vi.setSystemTime(Date.now() + 1800_000);
      expect((await settings(cookie, confirm)).ok).toBe(false);
      expect((await script(clients[winner]!, ticket)).ok).toBe(false);
      expect((await Promise.all(clients.map(allowed))).some(Boolean)).toBe(false);
    }), { numRuns: 32 });
});
