import { describe, expect, it, vi } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import type { AssrtCandidate, AssrtProviderPort, AssrtSubtitleFile } from "../src/subtitle-provider.js";
import type { LocalSubtitleLandResult, LocalSubtitleLandingPort } from "../src/local-subtitles.js";

function makeProvider(options: {
  candidates?: AssrtCandidate[];
  filesById?: Record<number, AssrtSubtitleFile[]>;
  detailThrows?: boolean;
}): AssrtProviderPort {
  return {
    search: vi.fn(async () => options.candidates ?? []),
    detail: vi.fn(async (id: number) => {
      if (options.detailThrows) throw new Error("assrt detail down");
      return options.filesById?.[id] ?? [];
    }),
  };
}

function makeLocalPort(
  handler?: (input: { candidateId: number; files: AssrtSubtitleFile[] }) => Promise<LocalSubtitleLandResult>,
): { port: LocalSubtitleLandingPort; calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> } {
  const calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> = [];
  const port: LocalSubtitleLandingPort = {
    landAssrtFiles: async (input) => {
      calls.push(input);
      if (handler) return handler(input);
      return {
        status: "succeeded",
        landedCount: input.files.length,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: input.files.map((f) => f.filename),
        episodes: ["S01E01"],
        savedSubtitles: [],
      };
    },
  };
  return { port, calls };
}

describe("TaskSandbox — local persistent-volume subtitle flow", () => {
  it("primes and renders subtitle snapshot with community evidence", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [
        { id: 101, title: "绝命毒师 · Breaking.Bad.S01", lang: "简英 双语", voteScore: 95, releaseSite: "人人影视", uploadTime: "2026-01-01" },
      ],
    });
    await sandbox.primeSubtitleSnapshot("绝命毒师", assrt);
    const view = sandbox.viewSubtitleSnapshot();
    expect(view.candidateCount).toBe(1);
    expect(view.document).toContain("[101]");
    expect(view.document).toContain("★95");
    expect(view.document).toContain("组:人人影视");
  });

  it("transfers assrt subtitle package (including zip fallback) straight to localSubtitlePort without touching cloud storage", async () => {
    const { port, calls } = makeLocalPort(async (input) => ({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
      savedSubtitles: [],
    }));
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [{ id: 202, title: "Show S01 ZIP", lang: "简体" }],
      filesById: {
        202: [{ filename: "Show.S01.zip", url: "https://assrt.test/download/202.zip" }],
      },
    });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const res = await sandbox.transferSubtitle({ candidateId: 202 });
    expect(res).toEqual({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidateId).toBe(202);
    // Local subtitle landing does not fabricate cloud staging transfer evidence.
    expect(await sandbox.hasTransferEvidence()).toBe(false);
  });

  it("refuses unknown candidateId not in snapshot", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 101, title: "A", lang: "简" }] }));
    await expect(sandbox.transferSubtitle({ candidateId: 999 })).rejects.toThrow("SANDBOX_SUBTITLE_NOT_IN_SNAPSHOT");
  });

  it("soft-fails cleanly on empty detail, provider error, or landing error", async () => {
    const { port } = makeLocalPort(async () => {
      throw new Error("zip corrupt");
    });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 1, title: "A", lang: "简" }], detailThrows: true }));
    expect((await sandbox.transferSubtitle({ candidateId: 1 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 2, title: "B", lang: "简" }], filesById: { 2: [] } }));
    expect((await sandbox.transferSubtitle({ candidateId: 2 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot(
      "Show",
      makeProvider({
        candidates: [{ id: 3, title: "C", lang: "简" }],
        filesById: { 3: [{ filename: "bad.zip", url: "https://assrt.test/bad.zip" }] },
      }),
    );
    const bad = await sandbox.transferSubtitle({ candidateId: 3 });
    expect(bad.status).toBe("failed");
    expect(bad.error).toContain("zip corrupt");
  });

  it("registers viewSubtitleSnapshot + transferSubtitle and omits obsolete renameSubtitle", () => {
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
    });
    const toolsWithSub = buildSandboxToolSet(sandbox, { subtitle: true });
    expect("viewSubtitleSnapshot" in toolsWithSub).toBe(true);
    expect("transferSubtitle" in toolsWithSub).toBe(true);
    expect("renameSubtitle" in toolsWithSub).toBe(false);

    const toolsWithoutSub = buildSandboxToolSet(sandbox, { subtitle: false });
    expect("viewSubtitleSnapshot" in toolsWithoutSub).toBe(false);
    expect("transferSubtitle" in toolsWithoutSub).toBe(false);
    expect("renameSubtitle" in toolsWithoutSub).toBe(false);
  });
});
