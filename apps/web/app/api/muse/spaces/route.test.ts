import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

class TrackingSpacesRepo extends InMemoryWorkflowRepository {
  public upsertCalls = 0;
  public deleteCalls = 0;

  override async upsertMuseSpace(entry: Parameters<InMemoryWorkflowRepository["upsertMuseSpace"]>[0]) {
    this.upsertCalls += 1;
    return super.upsertMuseSpace(entry);
  }

  override async deleteMuseSpace(accountId: string, slug: string) {
    this.deleteCalls += 1;
    return super.deleteMuseSpace(accountId, slug);
  }
}

let repo: TrackingSpacesRepo;
let currentAccountId = "acct_default";
let demoMode = false;
let failLibrarySampling = false;
let mockLlmBaseUrl = "http://127.0.0.1:1/v1";
let llmReplies: string[] = [];
let llmReplyIdx = 0;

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

vi.mock("../../../../lib/cinema-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/cinema-library")>();
  return {
    ...actual,
    getCinemaLibraryData: async () => {
      if (failLibrarySampling) {
        throw new Error("Transient DB sample error");
      }
      return {
        libraryCount: 2,
        continueWatching: [],
        posterEntries: [
          {
            tmdbId: 157336,
            title: "星际穿越",
            year: 2014,
            type: "movie",
            overview: "硬科幻",
          },
        ],
      };
    },
  };
});

vi.mock("../../../../lib/workflow-runtime", () => ({
  ensureDemoSeeded: async () => undefined,
  isAccountOwner: async () => true,
  getCurrentAccountId: async () => currentAccountId,
  getWorkflowRepository: () => repo,
  getAccountScopedSettings: () => repo,
  getActiveWorkspaceScope: async (storageId?: string) => ({
    accountId: currentAccountId,
    connectedStorageId: storageId ?? null,
  }),
  getQualityPreference: async () => undefined,
  getSelectionPreference: async () => undefined,
  getPausedAutoChaseIds: async () => [],
  getDailySweepTimes: async () => ["06:00"],
  notificationWindowSince: () => "2026-11-01T00:00:00.000Z",
  resolveAgentModelConfig: async () => ({
    baseURL: mockLlmBaseUrl,
    modelId: "test-space-model",
    apiKey: "test-key",
    source: "db",
  }),
}));

import { DELETE, GET, POST } from "./route";

describe("/api/muse/spaces route (CSRF, Auth, Validation, Built-in Kind/Reset, LLM Resilience)", () => {
  let closeServer: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        const text = llmReplies[llmReplyIdx] ?? llmReplies[llmReplies.length - 1] ?? "{}";
        llmReplyIdx += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl_space",
            object: "chat.completion",
            created: 1700000200,
            model: "test-space-model",
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
            usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          mockLlmBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
        }
        resolve();
      });
    });
    closeServer = () => new Promise((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
  });

  beforeEach(() => {
    repo = new TrackingSpacesRepo();
    currentAccountId = "acct_default";
    demoMode = false;
    failLibrarySampling = false;
    llmReplies = [];
    llmReplyIdx = 0;
  });

  it("blocks cross-origin POST and DELETE with 403 CSRF, rejects non-JSON POST with 415, and rejects unauthenticated requests with 401", async () => {
    const csrfPost = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: {
          host: "localhost:3300",
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ slug: "tonight", instruction: "改成海报墙" }),
      }),
    );
    expect(csrfPost.status).toBe(403);

    const csrfDelete = await DELETE(
      new NextRequest("http://localhost:3300/api/muse/spaces?slug=my-space", {
        method: "DELETE",
        headers: { host: "localhost:3300", origin: "https://evil.example" },
      }),
    );
    expect(csrfDelete.status).toBe(403);

    const wrongType = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "text/plain" },
        body: "plain text",
      }),
    );
    expect(wrongType.status).toBe(415);

    currentAccountId = "acct_unauthenticated";
    const unauthGet = await GET();
    expect(unauthGet.status).toBe(401);

    const unauthPost = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "tonight", instruction: "改成海报墙" }),
      }),
    );
    expect(unauthPost.status).toBe(401);
  });

  it("rejects invalid/traversal explicit slugs, persists true kind for schedule/health, deletes override on built-in reset, and refuses reset on custom spaces", async () => {
    const badSlugRes = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "../escape", instruction: "测试" }),
      }),
    );
    expect(badSlugRes.status).toBe(400);

    // Tune built-in `schedule` space -> must persist `kind: "schedule"` (NOT `"custom"`)
    llmReplies = [
      JSON.stringify({ layout: "screening", headline: "追更日历 Plus", note: "带巡检", filters: {} }),
      '{"op":"replace","path":"/elements/header/props/headline","value":"追更日历 Plus"}',
    ];
    const tuneSchedule = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "schedule", instruction: "改成追更日历 Plus" }),
      }),
    );
    expect(tuneSchedule.status).toBe(200);
    expect(repo.upsertCalls).toBe(1);
    const saved = await repo.listMuseSpaces("acct_default");
    expect(saved[0]?.kind).toBe("schedule");

    // Reset built-in `schedule` -> deletes override row & returns authentic preset note
    const resetRes = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "schedule", reset: true }),
      }),
    );
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as { source: string; doc: { spec: { elements: Record<string, { props?: { note?: string } }> } } };
    expect(resetJson.source).toBe("reset");
    expect(resetJson.doc.spec.elements["header"]?.props?.note).toContain("播出日期");
    expect(repo.deleteCalls).toBe(1);
    expect(await repo.listMuseSpaces("acct_default")).toHaveLength(0);

    // Reset on custom space MUST return 400 (never wipe custom filters!)
    const customReset = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "sci-fi-night", reset: true }),
      }),
    );
    expect(customReset.status).toBe(400);

    // Built-in DELETE rejected; Chinese custom slug create -> tune -> delete succeeds!
    const delBuiltin = await DELETE(
      new NextRequest("http://localhost:3300/api/muse/spaces?slug=health", {
        method: "DELETE",
        headers: { host: "localhost:3300", origin: "http://localhost:3300" },
      }),
    );
    expect(delBuiltin.status).toBe(400);

    llmReplyIdx = 0;
    llmReplies = [
      JSON.stringify({ layout: "shelf", headline: "周末陪家人看", note: "合家欢高分电影", filters: { mediaTypes: ["movie"] } }),
      '{"op":"replace","path":"/elements/header/props/headline","value":"周末陪家人看"}',
    ];
    const zhCreate = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "周末陪家人看", title: "周末陪家人看", instruction: "改成合家欢海报墙" }),
      }),
    );
    expect(zhCreate.status).toBe(200);
    expect((await repo.listMuseSpaces("acct_default")).some((s) => s.slug === "周末陪家人看")).toBe(true);

    const zhDelete = await DELETE(
      new NextRequest(`http://localhost:3300/api/muse/spaces?slug=${encodeURIComponent("周末陪家人看")}`, {
        method: "DELETE",
        headers: { host: "localhost:3300", origin: "http://localhost:3300" },
      }),
    );
    expect(zhDelete.status).toBe(200);
    expect((await repo.listMuseSpaces("acct_default")).some((s) => s.slug === "周末陪家人看")).toBe(false);
  });

  it("keeps LLM model alive even when cinema library sampling throws transiently", async () => {
    failLibrarySampling = true;
    llmReplies = [
      JSON.stringify({ layout: "shelf", headline: "离线采样也走LLM", note: "正常编排", filters: {} }),
      '{"op":"replace","path":"/elements/header/props/headline","value":"离线采样也走LLM"}',
    ];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await POST(
        new NextRequest("http://localhost:3300/api/muse/spaces", {
          method: "POST",
          headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
          body: JSON.stringify({ slug: "tonight", instruction: "改成离线采样也走LLM" }),
        }),
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { source: string; doc: { spec: { elements: Record<string, { props?: { headline?: string } }> } } };
      expect(json.source).toBe("llm");
      expect(json.doc.spec.elements["header"]?.props?.headline).toBe("离线采样也走LLM");
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns live stateFingerprint on GET (changing on Emby progress & drive freeze), skips DB write on source=unchanged, and enforces 64KB specJson cap", async () => {
    // 1. Live stateFingerprint detects Emby watch progress & drive freeze
    await repo.upsertConnectedStorage({
      id: "cs_live",
      accountId: "acct_default",
      provider: "pan115",
      providerUid: "uid_1",
      label: "115主力盘",
      payload: {},
      createdAt: "2026-11-30T00:00:00.000Z",
    });
    const g1 = (await (await GET(new NextRequest("http://localhost:3300/api/muse/spaces"))).json()) as {
      stateFingerprint: string;
      hasSpaceAttention: boolean;
    };
    expect(g1.stateFingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(g1.hasSpaceAttention).toBe(false);

    await repo.upsertPlaybackProgress({
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 0,
      durationTicks: 10000_0000000,
      played: true,
      playCount: 1,
      lastPlayedAt: "2026-11-30T12:00:00.000Z",
    });
    const g2 = (await (await GET(new NextRequest("http://localhost:3300/api/muse/spaces"))).json()) as {
      stateFingerprint: string;
      hasSpaceAttention: boolean;
    };
    expect(g2.stateFingerprint).not.toBe(g1.stateFingerprint);

    await repo.setConnectedStorageStatus("cs_live", "frozen", "登录失效", "2026-11-30T12:05:00.000Z");
    const g3 = (await (await GET(new NextRequest("http://localhost:3300/api/muse/spaces"))).json()) as {
      stateFingerprint: string;
      hasSpaceAttention: boolean;
    };
    expect(g3.stateFingerprint).not.toBe(g2.stateFingerprint);
    expect(g3.hasSpaceAttention).toBe(true);

    // 2. When LLM fails AND zero deterministic rules match -> source="unchanged" & ZERO upsert calls
    llmReplies = ["无解析文本", "无补丁", "依然无补丁"];
    const unchangedRes = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "tonight", instruction: "随便搞搞更有艺术感" }),
      }),
    );
    expect(unchangedRes.status).toBe(200);
    const unchangedJson = (await unchangedRes.json()) as {
      ok: boolean;
      unchanged?: boolean;
      source: string;
      message?: string;
    };
    expect(unchangedJson.unchanged).toBe(true);
    expect(unchangedJson.source).toBe("unchanged");
    expect(unchangedJson.message).toBe("AI 模型这次没能给出可用的调整，已保留当前空间，请稍后重试或换个说法");
    expect(repo.upsertCalls).toBe(0);

    // 2b. Creating a BRAND-NEW custom slug when source="unchanged" MUST fail with 422 (never fake ok:true!)
    llmReplyIdx = 0;
    llmReplies = ["无解析文本", "无补丁", "依然无补丁"];
    const brandNewUnchanged = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "ghost-space", title: "幽灵空间", instruction: "随便搞搞更有艺术感" }),
      }),
    );
    expect(brandNewUnchanged.status).toBe(422);
    const brandNewJson = (await brandNewUnchanged.json()) as { ok: boolean; unchanged?: boolean; error?: string };
    expect(brandNewJson.ok).toBe(false);
    expect(brandNewJson.unchanged).toBe(true);
    expect(repo.upsertCalls).toBe(0);

    // 3. 64KB specJson cap rejects oversized LLM-generated state bloat with HTTP 400 and ZERO DB writes
    llmReplyIdx = 0;
    const hugeBlob = "x".repeat(70_000);
    llmReplies = [
      JSON.stringify({ layout: "screening", headline: "超大空间", note: "测试上限", filters: {} }),
      JSON.stringify({
        op: "add",
        path: "/state/bloat",
        value: hugeBlob,
      }),
    ];
    const oversizedRes = await POST(
      new NextRequest("http://localhost:3300/api/muse/spaces", {
        method: "POST",
        headers: { host: "localhost:3300", origin: "http://localhost:3300", "content-type": "application/json" },
        body: JSON.stringify({ slug: "bloat-test", instruction: "测试64KB限制" }),
      }),
    );
    expect(oversizedRes.status).toBe(400);
    const oversizedJson = (await oversizedRes.json()) as { error?: string };
    expect(oversizedJson.error).toContain("64 KB");
    expect(repo.upsertCalls).toBe(0);
  });
});
