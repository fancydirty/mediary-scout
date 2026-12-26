import { createServer } from "node:http";
import { once } from "node:events";
import { InMemoryWorkflowRepository, dispatchNotifications, sendPushNotifications } from "@media-track/workflow";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setLlmEndpointTestHooksForTests } from "../lib/llm-endpoint-guard";
import { clearPushChannelAction, savePushSettingsAction, testPushNotificationAction } from "./actions";

const context = vi.hoisted(() => ({ owner: true, site: "same-origin", actor: "acct_owner",
  db: null as InMemoryWorkflowRepository | null, reads: [] as string[] }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({
  host: "cinema.test", origin: context.site === "same-origin" ? "http://cinema.test" : "https://other.test", "sec-fetch-site": context.site,
}) }));
vi.mock("../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => context.owner }));
vi.mock("../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: async () => context.actor, getWorkflowRepository: () => context.db,
  getAccountScopedSettings: () => ({ getSetting: async (key: string) => {
    context.reads.push(key);
    return context.db!.getAccountSetting(context.actor, key);
  } }),
}));

const keys = ["bark", "serverchan", "wecom", "webhook"] as const;
type Key = typeof keys[number];
const env = {
  bark: "MEDIA_TRACK_PUSH_BARK_KEY", serverchan: "MEDIA_TRACK_PUSH_SERVERCHAN_SENDKEY",
  wecom: "MEDIA_TRACK_PUSH_WECOM_WEBHOOK", webhook: "MEDIA_TRACK_PUSH_WEBHOOK_URL",
};
const requests: { key: Key; path: string; body: string; method?: string | undefined }[] = [];
const accepted = new Set<Key>();
const secrets = "DO_NOT_ECHO_CREDENTIAL";
let root = "";
let values: Record<Key, string>;
let special = "";
const receiver = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const path = req.url!;
  const key = path.split("/")[1] as Key;
  requests.push({ key, body, method: req.method, path });
  if (special === "stall") { res.writeHead(200); res.write("{"); return; }
  if (special === "long") { res.end('{"code":200,"payload":"' + "x".repeat(65536) + '"}'); return; }
  if (special === "missing") { res.end("{}"); return; }
  if (special === "invalid") { res.end("not JSON " + secrets); return; }
  if (special === "nested") { res.end(JSON.stringify({ code: 0, data: { errno: 42, error: secrets } })); return; }
  const ok = accepted.has(key);
  res.writeHead(!ok && key === "webhook" ? 503 : 200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(key === "bark" ? { code: ok ? 200 : 400, message: secrets } :
    key === "wecom" ? { errcode: ok ? 0 : 40013, errmsg: secrets } :
    key === "serverchan" ? { code: ok ? 0 : 40001, data: { errno: ok ? 0 : 17, readkey: secrets } } : { note: secrets }));
});

beforeAll(async () => {
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  if (!address || typeof address === "string") throw Error("missing isolated receiver");
  root = "http://127.0.0.1:" + address.port;
  values = { bark: root + "/bark/" + secrets, serverchan: secrets, wecom: root + "/wecom/" + secrets, webhook: root + "/webhook/" + secrets };
});
beforeEach(() => {
  context.db = new InMemoryWorkflowRepository();
  context.owner = true;
  context.site = "same-origin";
  context.reads.length = 0;
  requests.length = 0;
  accepted.clear();
  special = "";
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_PUSH_BARK_BASE_URL", "");
  for (const key of keys) vi.stubEnv(env[key], "");
  // Preserve the production validation and pinned transport. Redirect only
  // the fixed ServerChan host at the existing network test seam.
  setLlmEndpointTestHooksForTests({
    lookupImpl: async () => [{ family: 4, address: "127.0.0.1" }],
    fetchImpl: async (url, init) => {
      const target = new URL(String(url));
      const local = target.origin === "https://sctapi.ftqq.com" ? root + "/serverchan" + target.pathname : target.href;
      if (new URL(local).origin !== root || init?.redirect !== "error") throw Error("unexpected transport");
      return fetch(local, init);
    },
  });
});
afterEach(() => { vi.unstubAllEnvs(); setLlmEndpointTestHooksForTests(null); });
afterAll(async () => { receiver.closeAllConnections(); await new Promise<void>(done => receiver.close(() => done())); });

const subsets = (set: readonly Key[]) => Array.from({ length: 1 << set.length },
  (_, mask) => set.filter((_, i) => (mask & (1 << i)) !== 0));
const notice = { id: "local", kind: "test" as const, title: "Only testing", body: "local", workflowRunId: "run", createdAt: "2026-01-01" };

it("checks all 81 target/success combinations and never reads or contacts unselected DB/env channels", async () => {
  let checked = 0;
  for (const key of keys) {
    vi.stubEnv(env[key], values[key]);
    await context.db!.setAccountSetting(context.actor, "push_" + key, values[key]);
  }
  for (const targets of subsets(keys)) for (const successful of subsets(targets)) {
    requests.length = 0; context.reads.length = 0; accepted.clear();
    successful.forEach(key => accepted.add(key));
    const result = await testPushNotificationAction({}, targets);
    expect(result.success).toBe(targets.length > 0 && successful.length === targets.length);
    expect(result.sentTo).toEqual(successful);
    expect(result.results?.map(r => [r.key, r.accepted])).toEqual(targets.map(key => [key, successful.includes(key)]));
    expect(result.results?.filter(r => !r.accepted).every(r => !!r.reason)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secrets);
    expect(requests.map(r => r.key).sort()).toEqual([...targets].sort());
    expect([...new Set(context.reads)].sort()).toEqual(targets.map(k => "push_" + k).sort());
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.path).toContain(secrets);
      const payload = request.key === "serverchan" ? Object.fromEntries(new URLSearchParams(request.body)) : JSON.parse(request.body);
      expect(JSON.stringify(payload)).toContain("测试通知");
      expect(request.body).not.toContain(secrets);
    }
    checked++;
  }
  expect(checked).toBe(81);
}, 20_000);

it("makes zero requests for no explicit targets, unknown targets, missing credentials, non-owners and cross-site writes", async () => {
  for (const targets of [[], ["unlisted"], ["webhook", "unlisted"]] as string[][]) {
    expect((await testPushNotificationAction(values, targets as Key[])).success).toBe(false);
  }
  expect((await testPushNotificationAction(values)).success).toBe(false);
  expect((await testPushNotificationAction({}, keys)).success).toBe(false);
  for (const mode of ["other", "cross-site"]) {
    context.site = mode === "other" ? "same-origin" : "cross-site";
    context.owner = mode !== "other";
    expect((await testPushNotificationAction(values, keys)).success).toBe(false);
    expect((await savePushSettingsAction(values)).success).toBe(false);
    expect((await clearPushChannelAction("webhook")).success).toBe(false);
  }
  expect(requests).toEqual([]);
  expect(await context.db!.getAccountSetting(context.actor, "push_bark")).toBeNull();
});

it("resolves overrides before storage and env, deduplicates targets and never reports a webhook as read", async () => {
  vi.stubEnv(env.webhook, values.webhook);
  vi.stubEnv(env.wecom, values.wecom);
  accepted.add("webhook");
  const result = await testPushNotificationAction({ bark: values.bark, webhook: "  " }, ["webhook", "webhook"]);
  expect(result.success).toBe(true);
  expect(result.sentTo).toEqual(["webhook"]);
  expect(result.message).toContain("端点已接受");
  expect(result.message).not.toMatch(/已读|已送达/);
  expect(requests.map(r => r.key)).toEqual(["webhook"]);
  expect(context.reads).toEqual(["push_webhook"]);
  expect((await savePushSettingsAction({ webhook: values.webhook })).success).toBe(true);
  await savePushSettingsAction({ webhook: "" });
  expect(await context.db!.getAccountSetting(context.actor, "push_webhook")).toEqual(values.webhook);
  await clearPushChannelAction("webhook");
  expect(await context.db!.getAccountSetting(context.actor, "push_webhook")).toBe("");
});

it.each(["nested", "invalid", "missing", "long", "stall"])("rejects a %s receipt including a stalled body and redacts the error", async problem => {
  special = problem;
  const key = problem === "nested" ? "serverchan" : "bark";
  const result = await testPushNotificationAction(values, [key]);
  expect(result).toMatchObject({ success: false, sentTo: [], results: [{ key, accepted: false, reason: expect.any(String) }] });
  expect(requests.map(r => r.key)).toEqual([key]);
  expect(JSON.stringify(result)).not.toContain(secrets);
  if (problem === "stall") expect(result.results?.[0]?.reason).toContain("超时");
}, 30_000);

it("preserves the background channel ID API and counts notifications separately from accepted channels", async () => {
  const repository = { getSetting: vi.fn(async (name: string) => values[name.slice(5) as Key]) };
  const fetchImpl = vi.fn(async () => Response.json({ code: 200, errcode: 0 }));
  expect(await sendPushNotifications({ repository, notification: notice, targets: ["bark","wecom"], fetchImpl })).toEqual(["bark","wecom"]);
  expect(repository.getSetting.mock.calls.map(c => c[0])).toEqual(["push_bark", "push_wecom"]);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const output = await dispatchNotifications({ channels: ["one","two"].map(id => ({ id, send: async () => {} })), notifications: [notice] });
  expect(output.sent).toBe(1);
});
