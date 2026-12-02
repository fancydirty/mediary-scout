import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

let authenticated = true;
let demoMode = false;
let repo = new InMemoryWorkflowRepository();
const ACCOUNT_ID = "acct_skills_1";

vi.mock("server-only", () => ({}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => demoMode,
}));

vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    ...actual,
    ensureDemoSeeded: async () => undefined,
    getWorkflowRepository: () => repo,
    getCurrentAccountId: async () => (authenticated ? ACCOUNT_ID : "acct_unauthenticated"),
    requireAuthenticatedAccountId: async () => {
      if (!authenticated) {
        throw new actual.UnauthenticatedAccountError();
      }
      return ACCOUNT_ID;
    },
  };
});

import { DELETE, GET, PUT } from "./route";

const SAME_ORIGIN_JSON = {
  origin: "http://localhost:3300",
  host: "localhost:3300",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

describe("/api/cue/skills", () => {
  beforeEach(() => {
    authenticated = true;
    demoMode = false;
    repo = new InMemoryWorkflowRepository();
  });

  it("enforces authentication (401), CSRF origin check (403), demo read-only (403), and Zod validation (400)", async () => {
    authenticated = false;
    const unauthGet = await GET();
    expect(unauthGet.status).toBe(401);

    const unauthPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation", locked: true }),
      }),
    );
    expect(unauthPut.status).toBe(401);

    authenticated = true;
    const csrfPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: {
          origin: "https://evil.example.com",
          host: "localhost:3300",
          "content-type": "application/json",
        },
        body: JSON.stringify({ slug: "taste-curation", locked: true }),
      }),
    );
    expect(csrfPut.status).toBe(403);

    demoMode = true;
    const demoPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation", locked: true }),
      }),
    );
    expect(demoPut.status).toBe(403);
    demoMode = false;

    const badSlugPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "unknown-skill", content: "hello" }),
      }),
    );
    expect(badSlugPut.status).toBe(400);

    const emptyUpdatePut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation" }),
      }),
    );
    expect(emptyUpdatePut.status).toBe(400);
  });

  it("supports GET, PUT content, PUT lock toggle (409 edit while locked), and DELETE reset", async () => {
    const getRes = await GET();
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as { skills: Array<{ slug: string; locked: boolean }> };
    expect(initial.skills).toHaveLength(2);

    // Save custom content
    const saveRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({
          slug: "taste-curation",
          content: "# 选片与策展手艺\n\n- 推荐悬疑片连『有反转』也不提，先给一句节奏判断。",
        }),
      }),
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { ok: boolean; skill: { content: string; locked: boolean } };
    expect(saved.skill.content).toContain("连『有反转』也不提");

    // Lock skill -> subsequent content edit without unlocking returns 409
    const lockRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation", locked: true }),
      }),
    );
    expect(lockRes.status).toBe(200);

    const blockedEdit = await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation", content: "# 新内容\n\n测试锁定拦截规则。" }),
      }),
    );
    expect(blockedEdit.status).toBe(409);

    // Unlock and reset via DELETE
    await PUT(
      new NextRequest("http://localhost:3300/api/cue/skills", {
        method: "PUT",
        headers: SAME_ORIGIN_JSON,
        body: JSON.stringify({ slug: "taste-curation", locked: false }),
      }),
    );
    const delRes = await DELETE(
      new NextRequest("http://localhost:3300/api/cue/skills?slug=taste-curation", {
        method: "DELETE",
        headers: {
          origin: "http://localhost:3300",
          host: "localhost:3300",
          "sec-fetch-site": "same-origin",
        },
      }),
    );
    expect(delRes.status).toBe(200);
    const resetJson = (await delRes.json()) as { skill: { updatedAt: string | null } };
    expect(resetJson.skill.updatedAt).toBeNull();
  });
});
