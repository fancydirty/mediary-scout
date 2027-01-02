import { describe, expect, it } from "vitest";
import { RealStorageV2 } from "../src/acquisition-v2/real-storage-adapter.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { GuangYaAuthError } from "../src/guangya-client.js";
import { Pan115AuthError } from "../src/pan115-cookie-client.js";
import type { StorageExecutor, UnparsedVideoFile } from "../src/ports.js";
import type { PackageTreeFile, ResourceCandidate, TransferAttempt, VerifiedFile } from "../src/domain.js";

function candidate(id: string): ResourceCandidate {
  return {
    id,
    snapshotId: "snap",
    index: 0,
    title: "Show 全集",
    type: "115",
    source: "pansou",
    providerPayload: { url: "https://115.com/s/abc", receiveCode: "pw" },
  };
}

/** Minimal StorageExecutor that records calls and returns canned data. */
class RecordingExecutor implements StorageExecutor {
  transfers: Array<{ workflowRunId: string; directoryId: string; candidateId: string }> = [];
  deletes: Array<{ directoryId: string; fileIds: string[] }> = [];
  removed: string[] = [];
  subtitleSingleCalls: string[] = [];
  subtitleBatchCalls: Array<{ files: string[]; directoryId: string; workflowRunId: string }> = [];
  /** Present only when opts.subtitleBatch — TS optional METHODS can't be made
   *  per-instance, so it's a property the constructor installs (115 has it, 光鸭 doesn't). */
  transferSubtitleUrls?: (input: { files: Array<{ url: string; filename: string }>; directoryId: string; workflowRunId: string }) => Promise<TransferAttempt[]>;
  constructor(private readonly opts: { status?: TransferAttempt["status"]; message?: string; tree?: PackageTreeFile[]; removeOk?: boolean; subtitleBatch?: boolean; subtitleFail?: (filename: string) => string | null } = {}) {
    if (opts.subtitleBatch) {
      this.transferSubtitleUrls = async (input) => {
        this.subtitleBatchCalls.push({ files: input.files.map((f) => f.filename), directoryId: input.directoryId, workflowRunId: input.workflowRunId });
        return input.files.map((file, index) => {
          const failure = this.opts.subtitleFail?.(file.filename) ?? null;
          return {
            id: `${input.workflowRunId}_subtitle_${index + 1}`,
            workflowRunId: input.workflowRunId,
            candidateId: `subtitle:${file.filename}`,
            status: failure === null ? ("succeeded" as const) : ("no_target_change" as const),
            providerMessage: failure ?? "",
            materializedFileIds: failure === null ? [`sub_${file.filename}`] : [],
          };
        });
      };
    }
  }

  async createDirectory(input: { name: string; parentId: string }): Promise<string> {
    return `dir_${input.name}`;
  }
  async transfer(input: { workflowRunId: string; directoryId: string; candidate: ResourceCandidate }): Promise<TransferAttempt> {
    this.transfers.push({ workflowRunId: input.workflowRunId, directoryId: input.directoryId, candidateId: input.candidate.id });
    return {
      id: "att_1",
      workflowRunId: input.workflowRunId,
      candidateId: input.candidate.id,
      status: this.opts.status ?? "succeeded",
      providerMessage: this.opts.message ?? "",
      materializedFileIds: this.opts.status && this.opts.status !== "succeeded" ? [] : ["f1", "f2"],
    };
  }
  async listTree(): Promise<PackageTreeFile[]> {
    return this.opts.tree ?? [{ path: "Pack/Show - 01.mkv", providerFileId: "f1", sizeBytes: 9 }];
  }
  async listSubdirectories(): Promise<Array<{ id: string; path: string }>> {
    return [{ id: "wrap", path: "Pack" }];
  }
  async listChildDirectories(): Promise<Array<{ id: string; name: string }>> {
    return [{ id: "wrap", name: "Pack" }];
  }
  async moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }> {
    return { moved: input.fileIds };
  }
  async deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }> {
    this.deletes.push(input);
    return { deleted: input.fileIds };
  }
  async removeDirectory(directoryId: string): Promise<{ removed: boolean }> {
    if (this.opts.removeOk ?? true) this.removed.push(directoryId);
    return { removed: this.opts.removeOk ?? true };
  }
  async listVideoFiles(): Promise<VerifiedFile[]> {
    return [];
  }
  async listUnparsedVideoFiles(): Promise<UnparsedVideoFile[]> {
    return [];
  }
  async renameFile(): Promise<void> {}
  async transferSubtitleUrl(input: { url: string; filename: string; directoryId: string; workflowRunId: string }): Promise<TransferAttempt> {
    this.subtitleSingleCalls.push(input.filename);
    const failure = this.opts.subtitleFail?.(input.filename) ?? null;
    return {
      id: `${input.workflowRunId}_subtitle_${this.subtitleSingleCalls.length}`,
      workflowRunId: input.workflowRunId,
      candidateId: `subtitle:${input.filename}`,
      status: failure === null ? "succeeded" : "failed",
      providerMessage: failure ?? "",
      materializedFileIds: failure === null ? [`sub_${input.filename}`] : [],
    };
  }
  async flattenDirectory(): Promise<{ moved: string[]; removed: string[] }> {
    return { moved: [], removed: [] };
  }
}

class FakeDeadLinkStore {
  recorded: Array<{ key: string; kind: string; reason: string; permanent: boolean; ttlMs?: number }> = [];
  async recordDeadLink(input: { key: string; kind: "pan115" | "magnet"; reason: string; permanent: boolean; ttlMs?: number }): Promise<void> {
    this.recorded.push({ key: input.key, kind: input.kind, reason: input.reason, permanent: input.permanent, ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }) });
  }
  async listDeadLinkKeys(): Promise<string[]> {
    return this.recorded.map((r) => r.key);
  }
}

function adapter(executor: StorageExecutor, registry = new CandidateRegistry(), deadLinkStore?: FakeDeadLinkStore) {
  return {
    storage: new RealStorageV2({ executor, registry, workflowRunId: "run-7", ...(deadLinkStore ? { deadLinkStore } : {}) }),
    registry,
  };
}

describe("RealStorageV2.candidateLinkKind — every fail-loud share brand", () => {
  // This gate decides whether transferUntilLanded will accept a candidate at all
  // (SANDBOX_TRANSFER_UNTIL_LANDED_REQUIRES_SHARE_LINK). Forgetting a brand here
  // silently kills the movie path for it even though the executor can transfer
  // it — exactly the UC gap caught by review on 2026-10-23.
  const cases: Array<[string, string]> = [
    ["115", "https://115.com/s/abc"],
    ["quark", "https://pan.quark.cn/s/abc123"],
    ["uc", "https://drive.uc.cn/s/ad26437c945f4"],
    ["tianyi", "https://cloud.189.cn/t/abc"],
    ["123", "https://www.123pan.com/s/abc-def"],
    ["guangya", "https://guangyapan.com/s/abc"],
  ];
  for (const [label, url] of cases) {
    it(`classifies a ${label} share link as "share"`, () => {
      const registry = new CandidateRegistry();
      const { storage } = adapter(new RecordingExecutor(), registry);
      registry.record({ ...candidate("c"), type: label as ResourceCandidate["type"], providerPayload: { url } });
      expect(storage.candidateLinkKind("c")).toBe("share");
    });
  }

  it("still answers magnet / unknown for non-share links", () => {
    const registry = new CandidateRegistry();
    const { storage } = adapter(new RecordingExecutor(), registry);
    registry.record({ ...candidate("m"), type: "magnet", providerPayload: { url: "magnet:?xt=urn:btih:abc" } });
    registry.record({ ...candidate("u"), type: "quark", providerPayload: { url: "https://example.com/nope" } });
    registry.record({ ...candidate("pp"), type: "pikpak", providerPayload: { url: "https://mypikpak.com/s/123" } });
    expect(storage.candidateLinkKind("pp")).toBe("unknown");
    expect(storage.candidateLinkKind("m")).toBe("magnet");
    expect(storage.candidateLinkKind("u")).toBe("unknown");
  });
});

describe("RealStorageV2 — StorageExecutor → StorageV2 adapter", () => {
  it("records thrown storage failures by real candidate ID, rethrows and never marks the share dead", async () => {
    const store = new FakeDeadLinkStore();
    const executor = new RecordingExecutor();
    const failure = new Error("PAN115_RATE_LIMIT: circuit breaker open before listItems: 链接已过期");
    executor.transfer = async () => { throw failure; };
    const { storage, registry } = adapter(executor, new CandidateRegistry(), store);
    registry.record(candidate("share"), "s1-1");
    for (let i = 0; i < 2; i++) {
      await expect(storage.transferCandidate({ candidateId: "s1-1", intoDirectoryId: "staging" })).rejects.toBe(failure);
    }
    const attempts = storage.attempts();
    expect(attempts).toHaveLength(2);
    expect(new Set(attempts.map(a => a.id))).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      workflowRunId: "run-7", candidateId: "share", status: "failed",
      providerMessage: failure.message, materializedFileIds: [],
    });
    expect(store.recorded).toEqual([]);
  });

  it("never treats returned drive errors as proof of a dead link", async () => {
    const store = new FakeDeadLinkStore();
    const executor = new RecordingExecutor({ status: "failed", message: "PAN115_RATE_LIMIT: 链接已过期" });
    const { storage, registry } = adapter(executor, new CandidateRegistry(), store);
    registry.record(candidate("share"));
    await storage.transferCandidate({ candidateId: "share", intoDirectoryId: "staging" });
    expect(store.recorded).toEqual([]);
  });

  it("transfers a registry candidate via the executor with the run id and maps success", async () => {
    const executor = new RecordingExecutor();
    const { storage, registry } = adapter(executor);
    registry.record(candidate("cand"));

    const result = await storage.transferCandidate({ candidateId: "cand", intoDirectoryId: "staging" });

    expect(result.status).toBe("succeeded");
    expect(result.materializedFileIds).toEqual(["f1", "f2"]);
    expect(executor.transfers).toEqual([{ workflowRunId: "run-7", directoryId: "staging", candidateId: "cand" }]);
  });

  it("maps no_target_change to a failed attempt AND surfaces the noTargetChange flag", async () => {
    const executor = new RecordingExecutor({ status: "no_target_change" });
    const { storage, registry } = adapter(executor);
    registry.record(candidate("cand"));

    const result = await storage.transferCandidate({ candidateId: "cand", intoDirectoryId: "staging" });
    expect(result.status).toBe("failed");
    // the flag lets brand-agnostic callers (transferUntilLanded) tell a silent-late
    // async copy (123's settle window — possible FALSE miss) from a loud dead link
    expect(result.noTargetChange).toBe(true);
  });

  it("surfaces the executor's providerMessage on a failed transfer (so the agent sees WHY)", async () => {
    const executor = new RecordingExecutor({ status: "failed", message: "云下载配额不足，请升级VIP获得赠送配额或购买云下载配额！" });
    const { storage, registry } = adapter(executor);
    registry.record(candidate("cand"));

    const result = await storage.transferCandidate({ candidateId: "cand", intoDirectoryId: "staging" });
    expect(result.status).toBe("failed");
    expect(result.providerMessage).toBe("云下载配额不足，请升级VIP获得赠送配额或购买云下载配额！");
    expect(result.noTargetChange).toBeUndefined(); // a loud failure is NOT an ntc
  });

  it("fails loud when the candidate id was never observed (not in the registry)", async () => {
    const { storage } = adapter(new RecordingExecutor());
    await expect(storage.transferCandidate({ candidateId: "ghost", intoDirectoryId: "staging" })).rejects.toThrow(
      /CANDIDATE_NOT_REGISTERED/,
    );
    expect(storage.attempts()).toEqual([]);
  });

  it("maps listTree to SimTreeFile with id=providerFileId and extension-based isVideo/isSubtitle", async () => {
    const executor = new RecordingExecutor({
      tree: [
        { path: "Pack/Show - 01.mkv", providerFileId: "f1", sizeBytes: 9 },
        { path: "Pack/Show - 01.ass", providerFileId: "f2", sizeBytes: 2 },
        { path: "Pack/cover.jpg", providerFileId: "f3", sizeBytes: 1 },
      ],
    });
    const { storage } = adapter(executor);

    const tree = await storage.listTree({ directoryId: "staging" });
    expect(tree).toEqual([
      { id: "f1", path: "Pack/Show - 01.mkv", sizeBytes: 9, isVideo: true, isSubtitle: false },
      { id: "f2", path: "Pack/Show - 01.ass", sizeBytes: 2, isVideo: false, isSubtitle: true },
      { id: "f3", path: "Pack/cover.jpg", sizeBytes: 1, isVideo: false, isSubtitle: false },
    ]);
  });

  it("maps removeDirectory boolean to the removed-id list", async () => {
    const executor = new RecordingExecutor({ removeOk: true });
    const { storage } = adapter(executor);
    const result = await storage.removeDirectory({ directoryId: "wrap" });
    expect(result.removed).toEqual(["wrap"]);
    expect(executor.removed).toEqual(["wrap"]);
  });

  it("scopes deleteFiles to the named directory", async () => {
    const executor = new RecordingExecutor();
    const { storage } = adapter(executor);
    await storage.deleteFiles({ directoryId: "season", fileIds: ["f1"] });
    expect(executor.deletes).toEqual([{ directoryId: "season", fileIds: ["f1"] }]);
  });

  it("classifies candidate link kind from the recorded url (fail-loud share brand / magnet / unknown)", async () => {
    const { storage, registry } = adapter(new RecordingExecutor());
    // every 转存分享 brand (fail-loud) → "share"
    registry.record({ ...candidate("s115"), providerPayload: { url: "https://115cdn.com/s/abc?password=x" } });
    registry.record({ ...candidate("s115b"), providerPayload: { url: "https://115.com/s/def" } });
    registry.record({ ...candidate("squark"), type: "quark", providerPayload: { url: "https://pan.quark.cn/s/zzz?passcode=ab12" } });
    registry.record({ ...candidate("stianyi"), type: "tianyi", providerPayload: { url: "https://cloud.189.cn/t/QzUnmqBvYr2q?accessCode=x8fd" } });
    registry.record({ ...candidate("stianyi_web"), type: "tianyi", providerPayload: { url: "https://cloud.189.cn/web/share?code=AbCd12&pwd=1234" } });
    registry.record({ ...candidate("s123"), type: "123", providerPayload: { url: "https://www.123pan.com/s/abc-1?pwd=x8fd" } });
    registry.record({ ...candidate("s123_mirror"), type: "123", providerPayload: { url: "https://123684.com/s/Kd9-TvBq?password=1234" } });
    // 光鸭分享链 fails loud too (201 分享已失效 / GUANGYA_SHARE_EMPTY come back at once).
    registry.record({ ...candidate("sguangya"), type: "guangya", providerPayload: { url: "https://www.guangyapan.com/s/1947864096514232347_amtV6IXLP9l33m6z" } });
    // silent-fail magnet and unrecognized hosts stay out
    registry.record({ ...candidate("mag"), type: "magnet", providerPayload: { url: "magnet:?xt=urn:btih:deadbeef" } });
    registry.record({ ...candidate("weird"), providerPayload: { url: "https://pan.baidu.com/s/1abcDEF" } });

    for (const id of ["s115", "s115b", "squark", "stianyi", "stianyi_web", "s123", "s123_mirror", "sguangya"]) {
      expect(storage.candidateLinkKind(id)).toBe("share");
    }
    expect(storage.candidateLinkKind("mag")).toBe("magnet");
    expect(storage.candidateLinkKind("weird")).toBe("unknown"); // unrecognized share host
    expect(storage.candidateLinkKind("ghost")).toBe("unknown"); // never recorded
  });

  describe("dead-link recording (#15)", () => {
    it("records a 115 share that failed loud with a death message", async () => {
      const store = new FakeDeadLinkStore();
      const executor = new RecordingExecutor({ status: "failed", message: "链接已过期" });
      const { storage, registry } = adapter(executor, new CandidateRegistry(), store);
      registry.record({ ...candidate("share"), providerPayload: { url: "https://115cdn.com/s/sww96353nl6?password=g876" } });

      await storage.transferCandidate({ candidateId: "share", intoDirectoryId: "staging" });

      expect(store.recorded).toEqual([{ key: "115:sww96353nl6", kind: "pan115", reason: "链接已过期", permanent: true }]);
    });

    it("records a magnet that did NOT 秒传 (no_target_change), keyed by infohash", async () => {
      const store = new FakeDeadLinkStore();
      const executor = new RecordingExecutor({ status: "no_target_change", message: "no target materialized" });
      const { storage, registry } = adapter(executor, new CandidateRegistry(), store);
      registry.record({ ...candidate("mag"), type: "magnet", providerPayload: { url: "magnet:?xt=urn:btih:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5" } });

      await storage.transferCandidate({ candidateId: "mag", intoDirectoryId: "staging" });

      expect(store.recorded).toEqual([
        // a magnet is SOFT (permanent: false) — it may resurrect (see deadLinkKey).
        { key: "magnet:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5", kind: "magnet", reason: "no target materialized", permanent: false },
      ]);
    });

    it("gives an unresolvable magnet (name == infohash) a longer soft TTL (90 days)", async () => {
      const store = new FakeDeadLinkStore();
      const executor = new RecordingExecutor({ status: "no_target_change", message: "offline task unresolved (name == infohash); likely fake/dead" });
      const { storage, registry } = adapter(executor, new CandidateRegistry(), store);
      registry.record({ ...candidate("mag"), type: "magnet", providerPayload: { url: "magnet:?xt=urn:btih:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5" } });

      await storage.transferCandidate({ candidateId: "mag", intoDirectoryId: "staging" });

      expect(store.recorded[0]).toMatchObject({ kind: "magnet", permanent: false, ttlMs: 90 * 24 * 60 * 60 * 1000 });
    });

    it("does NOT record a 任务已存在 magnet (prior good task) nor a successful transfer", async () => {
      const store = new FakeDeadLinkStore();
      const dup = new RecordingExecutor({ status: "no_target_change", message: "任务已存在，请勿输入重复的链接地址" });
      const a = adapter(dup, new CandidateRegistry(), store);
      a.registry.record({ ...candidate("mag"), type: "magnet", providerPayload: { url: "magnet:?xt=urn:btih:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5" } });
      await a.storage.transferCandidate({ candidateId: "mag", intoDirectoryId: "staging" });

      const ok = new RecordingExecutor({ status: "succeeded" });
      const b = adapter(ok, new CandidateRegistry(), store);
      b.registry.record(candidate("share"));
      await b.storage.transferCandidate({ candidateId: "share", intoDirectoryId: "staging" });

      expect(store.recorded).toEqual([]);
    });
  });
});


describe("RealStorageV2 — 光鸭 share dead-links are recorded softly", () => {
  it("a proven-dead 光鸭 share is recorded with the 14-day soft TTL; a pending timeout is not", async () => {
    const recorded: Array<Record<string, unknown>> = [];
    const deadLinkStore = { recordDeadLink: async (input: Record<string, unknown>) => { recorded.push(input); }, listDeadLinkKeys: async () => [] };
    const { CandidateRegistry } = await import("../src/acquisition-v2/candidate-registry.js");
    const { RealStorageV2 } = await import("../src/acquisition-v2/real-storage-adapter.js");
    const { GUANGYA_DEAD_LINK_TTL_MS } = await import("../src/acquisition-v2/dead-links.js");
    const registry = new CandidateRegistry();
    const url = "https://www.guangyapan.com/s/1945376531793305622_aeWnPia0Twth-NLu";
    registry.record({ id: "dead", snapshotId: "s", index: 0, title: "t", type: "guangya", source: "pansou", providerPayload: { url } });
    registry.record({ id: "slow", snapshotId: "s", index: 1, title: "t", type: "guangya", source: "pansou", providerPayload: { url: `${url}2` } });
    const outcomes: Record<string, { status: string; providerMessage: string }> = {
      dead: { status: "failed", providerMessage: "GUANGYA_API_FAILED: /userres/v1/get_share_access_token status=200 msg=分享已失效" },
      slow: { status: "no_target_change", providerMessage: "GUANGYA_RESTORE_TIMEOUT: 转存任务 t 在 60 次轮询内未完成" },
    };
    const executor = {
      transfer: async ({ candidate }: { candidate: { id: string } }) => ({ id: "a", workflowRunId: "r", candidateId: candidate.id, materializedFileIds: [], ...outcomes[candidate.id]! }),
      listTree: async () => [],
    } as never;
    const storage = new RealStorageV2({ executor, registry, workflowRunId: "r", deadLinkStore: deadLinkStore as never });
    await storage.transferCandidate({ candidateId: "dead", intoDirectoryId: "d" });
    await storage.transferCandidate({ candidateId: "slow", intoDirectoryId: "d" });
    expect(recorded).toEqual([
      expect.objectContaining({ key: "guangya:1945376531793305622_aeWnPia0Twth-NLu", kind: "guangya", permanent: false, ttlMs: GUANGYA_DEAD_LINK_TTL_MS }),
    ]);
  });
});
