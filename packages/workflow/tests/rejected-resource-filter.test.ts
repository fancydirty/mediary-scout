import { describe, expect, it } from "vitest";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import type { ResourceProvider } from "../src/ports.js";
import type { ResourceSnapshot } from "../src/domain.js";

function snapshotOf(id: string, rows: Array<{ id: string; title: string; url: string }>): ResourceSnapshot {
  return {
    id, provider: "pansou", keyword: "k", createdAt: "2026-09-26T00:00:00.000Z",
    candidates: rows.map((r, index) => ({ id: r.id, snapshotId: id, index, title: r.title, type: "115", source: "pansou", providerPayload: { url: r.url } })),
  };
}

describe("RealResourceProviderV2 — rejected resources", () => {
  it("drops exact rejected linkKeys while keeping fuzzy label+size matches with a V2 warning suffix and raw persisted title", async () => {
    let rejected: Array<{ linkKey: string | null; label: string; sizeBytes: number | null }> = [];
    let n = 0;
    const provider: ResourceProvider = {
      search: async () => snapshotOf(`snap_${n++}`, [
        { id: "same_link", title: "奥德赛 2026", url: "https://115.com/s/fake1" },
        { id: "same_file", title: "The Odyssey 2026 [2.3G]", url: "https://115.com/s/fake2" },
        { id: "real", title: "奥德赛 诺兰 2026 IMAX [30.5G]", url: "https://115.com/s/real" },
      ]),
    };
    const registry = new CandidateRegistry();
    const adapter = new RealResourceProviderV2({
      provider, registry, workflowRunId: "r",
      rejectedResources: { list: async () => rejected },
    });
    expect((await adapter.search("奥德赛")).candidates).toHaveLength(3);

    rejected = [{ linkKey: "115:fake1", label: "The.Odyssey.2026.1080p.WEB-DL.mkv", sizeBytes: Math.round(2.3 * 1024 ** 3) }];
    const view = await adapter.search("奥德赛");
    // Exact link `same_link` is dropped; fuzzy look-alike `same_file` stays with a risk warning suffix!
    expect(view.candidates.map((c) => c.id)).toEqual(["s2-2", "s2-3"]);
    expect(view.candidates[0]?.title).toContain("The Odyssey 2026 [2.3G]［⚠ 疑似与已拒绝的旧源同版本：");
    expect(view.candidates[1]?.title).toBe("奥德赛 诺兰 2026 IMAX [30.5G]");

    // Persisted snapshot and registry MUST keep the original unannotated title!
    const persisted = adapter.snapshots().at(-1)!;
    expect(persisted.candidates.map((c) => c.id)).toEqual(["same_file", "real"]);
    expect(persisted.candidates[0]?.title).toBe("The Odyssey 2026 [2.3G]");
    expect(registry.get("s2-2")?.title).toBe("The Odyssey 2026 [2.3G]");
  });

  it("a rejected 夸克 / 天翼 share is dropped by its share id — under any passcode — and other shares of the same title stay", async () => {
    const adapter = new RealResourceProviderV2({
      provider: {
        search: async () => snapshotOf("snap_q", [
          { id: "quark_same", title: "奥德赛 2026 4K", url: "https://pan.quark.cn/s/1a2B3c4D?pwd=zzzz" },
          { id: "quark_other", title: "奥德赛 2026 4K", url: "https://pan.quark.cn/s/9z8Y7x6W" },
          { id: "tianyi_same", title: "奥德赛 2026", url: "https://cloud.189.cn/web/share?code=QvEjYz3m&pwd=8fd2" },
        ]),
      },
      registry: new CandidateRegistry(), workflowRunId: "r",
      rejectedResources: {
        list: async () => [
          { linkKey: "quark:1a2B3c4D", label: "The.Odyssey.2026.2160p.mkv", sizeBytes: null },
          { linkKey: "tianyi:QvEjYz3m", label: "The.Odyssey.2026.1080p.mkv", sizeBytes: null },
        ],
      },
    });
    expect((await adapter.search("奥德赛")).candidates.map((c) => c.id)).toEqual(["s1-2"]);
  });

  it("a failing rejected list never breaks the search", async () => {
    const adapter = new RealResourceProviderV2({
      provider: { search: async () => snapshotOf("snap_a", [{ id: "a", title: "x", url: "https://115.com/s/a" }]) },
      registry: new CandidateRegistry(), workflowRunId: "r",
      rejectedResources: { list: async () => { throw new Error("db down"); } },
    });
    expect((await adapter.search("x")).candidates).toHaveLength(1);
  });

  it("strict (a user replace run): a failing rejected list fails the search instead of showing what the user rejected", async () => {
    const adapter = new RealResourceProviderV2({
      provider: { search: async () => snapshotOf("snap_a", [{ id: "a", title: "x", url: "https://115.com/s/a" }]) },
      registry: new CandidateRegistry(), workflowRunId: "r",
      rejectedResources: { list: async () => { throw new Error("db down"); }, strict: true },
    });
    await expect(adapter.search("x")).rejects.toThrow(/db down/);
    expect(adapter.snapshots()).toEqual([]);
  });

  it("unions persisted snapshots by candidate id instead of overwriting — a candidate already surfaced (and possibly transferred) stays persisted even after a later rejection filters it from view", async () => {
    let rejected: Array<{ linkKey: string | null; label: string; sizeBytes: number | null }> = [];
    // Same snapshot id on every call, like a real content-addressed provider
    // repeating results across searches within one run.
    const snapshot = snapshotOf("snap_same", [{ id: "a", title: "A", url: "https://115.com/s/a" }]);
    const adapter = new RealResourceProviderV2({
      provider: { search: async () => snapshot },
      registry: new CandidateRegistry(), workflowRunId: "r",
      rejectedResources: { list: async () => rejected },
    });
    // First search: A is kept and visible — the agent could transfer it now,
    // recording a transfer attempt against candidate "a" in snapshot "snap_same".
    expect((await adapter.search("k")).candidates.map((c) => c.id)).toEqual(["s1-1"]);

    // A rejection made mid-run now filters A out of what the agent sees...
    rejected = [{ linkKey: "115:a", label: "A", sizeBytes: null }];
    const view = await adapter.search("k");
    expect(view.candidates).toHaveLength(0);

    // ...but the persisted snapshot (same id) must still contain A — dropping it
    // would make persist() throw "Transfer attempt … referenced an unknown
    // candidate" (validateWorkflowRunSnapshot in repository.ts) for the earlier
    // transfer attempt.
    expect(adapter.snapshots()).toHaveLength(1);
    expect(adapter.snapshots()[0]!.candidates.map((c) => c.id)).toEqual(["a"]);
  });
});
