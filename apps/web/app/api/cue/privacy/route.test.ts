import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
vi.mock("server-only", () => ({}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => {},
}));
let demo = false,
  id = "account-a",
  repo = new InMemoryWorkflowRepository();
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => demo }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => id,
  getWorkflowRepository: () => repo,
}));
vi.mock("../../../../lib/sync", () => ({ isMediarySyncEnabled: async () => true }));
import { loadCueWorkspace, updateWorkspacePreferences } from "../../../../lib/cue/cue-workspace";
import { GET, PUT } from "./route";
const url = "http://localhost:3300/api/cue/privacy";
function req(
  method: string,
  body?: unknown,
  path?: string,
  origin = "http://localhost:3300",
  mime = "application/json",
) {
  return new NextRequest(url + (path ? `?path=${encodeURIComponent(path)}` : ""), {
    method,
    headers: { host: "localhost:3300", origin, "content-type": mime },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const change = (input: object) => PUT(req("PUT", input));
const read = async () => (await GET()).json();
beforeEach(() => { demo = false; id = "account-a"; repo = new InMemoryWorkflowRepository(); });

describe("memory and privacy", () => {
  it("edits the preference a user saw, protects new changes, and clears no chats, language or persona", async () => {
    const first = await read();
    expect(first).toMatchObject({ preferences: [], synced: true });
    expect(JSON.stringify(first)).not.toMatch(/SOUL|MEMORY|readToken/);
    await repo.appendMuseMessage({ accountId: id, id: "local-only", role: "user", channel: "web",
      partsJson: JSON.stringify([{ type: "text", text: "只在原设备上" }]), createdAt: new Date().toISOString() });
    await updateWorkspacePreferences(repo, id, { preferredLanguage: "日本語" });
    const persona = (await loadCueWorkspace(repo, id)).find(d => d.path === "SOUL.md")!;
    const add = async (kind: string, text: string) => {
      const res = await change({ op: "save", kind, text });
      expect(res.status).toBe(200);
      return (await res.json()).preferences.find((p: { text: string }) => p.text === text);
    };
    const target = await add("avoid", "不要推荐血腥片");
    const fields = { id: target.id, revision: target.revision };
    expect((await change({ ...fields, op: "correct", text: "不看身体恐怖片" })).status).toBe(200);
    expect((await change({ ...fields, op: "forget" })).status).toBe(409);
    const current = (await read()).preferences[0];
    expect(current.text).toBe("不看身体恐怖片");
    expect((await change({ op: "forget", id: current.id, revision: current.revision })).status).toBe(200);
    const interest = await add("taste", "爱看法语片");
    const topic = { id: interest.id, revision: interest.revision };
    expect((await change({ ...topic, op: "lock", locked: true })).status).toBe(200);
    expect((await change({ ...topic, op: "forget" })).status).toBe(409);
    expect((await change({ ...topic, op: "lock", locked: false })).status).toBe(200);
    expect((await change({ op: "clear", revision: first.revision })).status).toBe(409);
    const all = await read();
    expect(all.preferences).toHaveLength(1);
    expect((await change({ op: "clear", revision: all.revision })).status).toBe(200);
    expect((await read()).preferences).toEqual([]);
    expect((await loadCueWorkspace(repo, id)).find(d => d.path === "SOUL.md")).toEqual(persona);
    expect(await repo.getAccountSetting(id, "preferred_language")).toBe("日本語");
    expect((await repo.listMuseMessages(id, { limit: 10 }))[0]?.id).toBe("local-only");
  });

  it("denies other origins, demos, unauthenticated requests and changes to personality", async () => {
    const input = { op: "save", kind: "taste", text: "动画" };
    expect((await PUT(req("PUT", input, undefined, "https://elsewhere.test"))).status).toBe(403);
    expect((await PUT(req("PUT", input, undefined, undefined, "text/plain"))).status).toBe(415);
    expect((await change({ op: "clear" })).status).toBe(400);
    expect((await change({ op: "forget", id: "SOUL.md", revision: "1234567890123456" })).status).toBe(409);
    demo = true;
    expect((await change(input)).status).toBe(403);
    demo = false;
    id = "acct_unauthenticated";
    expect((await GET()).status).toBe(401);
    expect((await change(input)).status).toBe(401);
  });
});
