import { describe, expect, it, vi } from "vitest";
import { PikPakApiError, PikPakAuthError, PikPakClient, type PikPakItem, type PikPakTask } from "./pikpak-client.js";
import { PikPakStorageExecutor } from "./pikpak-storage-executor.js";
import { isSystemicTransferBlockMessage } from "./acquisition-v2/transfer-block.js";
import { provisionCategoryDirs } from "./account-credentials.js";

const folder = (id: string, parentId = "", name = id): PikPakItem =>
  ({ id, kind: "drive#folder", parentId, name, complete: true, trashed: false, sizeBytes: 0 });
const file = (id: string, parent: string, name = id + ".mkv"): PikPakItem =>
  ({ ...folder(id, parent, name), kind: "drive#file", sizeBytes: 1024 ** 3, hash: "gcid-" + id });
const magnet = "magnet:?xt=urn:btih:" + "a".repeat(40);
const candidate = (url: string) => ({ id: "c", snapshotId: "s", index: 0, source: "test", title: "film",
  type: url.startsWith("magnet:") ? "magnet" as const : "manual" as const, providerPayload: { url } });
const phase = (value: string, fileId?: string): PikPakTask =>
  ({ id: "task", phase: "PHASE_TYPE_" + value, ...(fileId && { fileId }) });

function setup(initial: PikPakItem[] = [], scope = ["library"]) {
  const nodes = new Map([folder("library"), folder("stage", "library"), ...initial].map(row => [row.id, row]));
  const client = {
    listFiles: vi.fn(async (id: string, options?: { includeIncomplete?: boolean }) =>
      [...nodes.values()].filter(row => row.parentId === id && !row.trashed && (row.complete || options?.includeIncomplete))),
    getFile: vi.fn(async (id: string) => {
      const row = nodes.get(id);
      if (!row) throw new PikPakApiError(404, "not_found", "file_not_found", new Headers());
      return row;
    }),
    createFolder: vi.fn(async (parent: string, name: string) => { nodes.set(name, folder(name, parent)); return name; }),
    moveFiles: vi.fn(async (ids: string[], target: string) => { for (const id of ids) nodes.get(id)!.parentId = target; }),
    renameFile: vi.fn(async (id: string, name: string) => { nodes.get(id)!.name = name; }),
    trashFiles: vi.fn(async (ids: string[]) => { for (const id of ids) nodes.delete(id); }),
    getTask: vi.fn(async (_id: string) => phase("RUNNING")),
    createCloudDownload: vi.fn(async (_url: string, _target: string) => phase("PENDING")),
    deleteTasks: vi.fn(async (_ids: string[], _deleteFiles?: boolean) => {}),
    getDownloadUrl: vi.fn(), getSpace: vi.fn(), probeInventoryFile: vi.fn(),
  };
  const executor = new PikPakStorageExecutor({ client, writeScopeDirectoryIds: scope,
    taskPollIntervalMs: 0, taskPollMaxPolls: 3, settleAttempts: 3 });
  const transfer = (url = magnet) => executor.transfer({ candidate: candidate(url), directoryId: "stage", workflowRunId: "run" });
  return { client, executor, nodes, transfer };
}

describe("PikPakStorageExecutor", () => {
  it("only identifies a 503 on directory trash as a cleanup outage", async () => {
    const { client, executor } = setup([file("film", "stage")]);
    const outage = new PikPakApiError(503, "service_unavailable", "", new Headers());
    client.getFile.mockRejectedValueOnce(outage);
    await expect(executor.removeDirectory("stage")).rejects.toBe(outage);
    expect(client.trashFiles).not.toHaveBeenCalled();
    client.trashFiles.mockRejectedValue(outage);
    await expect(executor.deleteFiles({ directoryId: "stage", fileIds: ["film"] })).rejects.toBe(outage);
    await expect(executor.removeDirectory("stage")).rejects.toMatchObject({
      name: "DirectoryCleanupUnavailableError", message: expect.stringContaining("503"), cause: outage,
    });
    const denied = new PikPakApiError(403, "permission_denied", "", new Headers());
    client.trashFiles.mockRejectedValueOnce(denied);
    await expect(executor.removeDirectory("stage")).rejects.toBe(denied);
  });

  it("provisions the empty-string root idempotently and refuses destructive bootstrap operations", async () => {
    const { executor, client } = setup([], []);
    const provision = () => provisionCategoryDirs({ baseParentId: "", storage: {
      listChildDirs: id => executor.listChildDirectories(id), createDirectory: input => executor.createDirectory(input),
    } });
    expect(await provision()).toEqual({ rootCid: "Mediary Scout", moviesCid: "Movies", tvCid: "TV", animeCid: "Anime" });
    await provision();
    expect(client.createFolder).toHaveBeenCalledTimes(4);
    await expect(executor.removeDirectory("library")).rejects.toThrow();
    await expect(executor.listTree({ directoryId: "" })).rejects.toThrow("SAFETY_VIOLATION");
  });

  it("walks a bounded tree with video, episode, subtitle and hash evidence, then preserves subtitles on flatten", async () => {
    const { executor, nodes } = setup([folder("pack", "stage"), folder("disc", "pack"),
      file("video", "disc", "Film.S01E02.MKV"), file("sub", "disc", "Film.S01E02.zh.ass"),
      file("movie", "stage"), { ...file("partial", "stage"), complete: false }]);
    expect(await executor.listTree({ directoryId: "stage", maxDepth: 1 })).toMatchObject([{ providerFileId: "movie" }]);
    expect(await executor.listSubdirectories({ directoryId: "stage" })).toEqual([{ id: "pack", path: "pack" }, { id: "disc", path: "pack/disc" }]);
    expect(await executor.listVideoFiles("stage")).toMatchObject([{ id: "video", episodeCode: "S01E02", hash: "gcid-video" },
      { id: "movie", episodeCode: null }]);
    expect(await executor.listUnparsedVideoFiles("stage")).toEqual([{ providerFileId: "movie", name: "movie.mkv", sizeBytes: 1024 ** 3 }]);
    expect(await executor.flattenDirectory("stage")).toMatchObject({ moved: ["video", "sub"] });
    expect(nodes.get("sub")?.parentId).toBe("stage");
    expect(nodes.has("pack")).toBe(false);
    expect(nodes.has("partial")).toBe(true);
    await executor.renameFile({ directoryId: "stage", fileId: "movie", newName: "renamed.mkv" });
    expect(nodes.get("movie")?.name).toBe("renamed.mkv");
    expect(await executor.deleteFiles({ directoryId: "stage", fileIds: ["sub"] })).toEqual({ deleted: ["sub"] });
  });

  it("protects scope roots, validates source parents on every write, and rejects parent cycles", async () => {
    const { executor, client } = setup([folder("other"), file("foreign", "other"), folder("cycle", "cycle")]);
    await executor.listChildDirectories("other");
    await expect(executor.removeDirectory("library")).rejects.toThrow("SAFETY_VIOLATION");
    await expect(executor.removeDirectory("other")).rejects.toThrow("WRITE_SCOPE_VIOLATION");
    await expect(executor.createDirectory({ parentId: "cycle", name: "nested" })).rejects.toThrow("WRITE_SCOPE_VIOLATION");
    await expect(executor.deleteFiles({ directoryId: "stage", fileIds: ["foreign"] })).rejects.toThrow();
    await expect(executor.moveFiles({ targetDirectoryId: "stage", fileIds: ["foreign"] })).rejects.toThrow();
    await expect(executor.renameFile({ directoryId: "stage", fileId: "foreign", newName: "x" })).rejects.toThrow();
    expect(client.trashFiles).not.toHaveBeenCalled();
    expect(client.renameFile).not.toHaveBeenCalled();
    expect(client.moveFiles).not.toHaveBeenCalled();
  });

  it.each([magnet, "https://files.example.com/sample.mp4"])("requires task completion and a new, attributable video for %s", async url => {
    const { transfer, nodes, client } = setup([file("prior", "stage")]);
    client.getTask.mockResolvedValueOnce(phase("PENDING")).mockResolvedValueOnce(phase("RUNNING")).mockImplementationOnce(async () => {
      nodes.set("unrelated", file("unrelated", "stage"));
      nodes.set("pack", folder("pack", "stage"));
      nodes.set("new", file("new", "pack"));
      return phase("COMPLETE", "pack");
    });
    expect(await transfer(url)).toMatchObject({ status: "succeeded", materializedFileIds: ["new"] });
    expect(client.createCloudDownload).toHaveBeenCalledWith(url, "stage");
    expect(client.getTask).toHaveBeenCalledTimes(3);
    expect(client.deleteTasks).toHaveBeenCalledWith(["task"], false);
  });

  it("does not mistake pre-existing content, incomplete files or an empty task result for a landing", async () => {
    const { transfer, client, nodes } = setup([file("prior", "stage"), { ...file("partial", "stage"), complete: false }]);
    client.getTask.mockResolvedValue(phase("COMPLETE", "prior"));
    expect(await transfer()).toMatchObject({ status: "failed", materializedFileIds: [] });
    expect(client.deleteTasks).toHaveBeenCalledWith(["task"], false);
    expect(nodes.has("prior")).toBe(true);
    client.getTask.mockResolvedValue(phase("COMPLETE"));
    expect((await transfer()).status).toBe("failed");
    expect(nodes.has("partial")).toBe(true);
  });

  it.each(["missing", "changed", "existing-folder"])("does not claim concurrent arrivals for a %s task output", async scenario => {
    const { transfer, client, nodes } = setup([folder("existing", "stage")]);
    if (scenario === "changed") client.createCloudDownload.mockResolvedValueOnce(phase("PENDING", "different"));
    client.getTask.mockImplementationOnce(async () => {
      nodes.set("other", file("other", scenario === "existing-folder" ? "existing" : "stage"));
      return phase("COMPLETE", scenario === "missing" ? undefined : scenario === "changed" ? "other" : "existing");
    });
    expect(await transfer()).toMatchObject({ status: "failed", materializedFileIds: [] });
    expect(client.deleteTasks).toHaveBeenCalledWith(["task"], false);
    expect(client.trashFiles).not.toHaveBeenCalled();
  });

  it("uses the wire contract, retries a transient task read and waits for the completed file to appear", async () => {
    const calls: string[] = [];
    let polls = 0, listings = 0;
    const client = new PikPakClient({ accessToken: "access", refreshToken: "unused", fetchImpl: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      calls.push(init.method + " " + pathname);
      if (pathname === "/api/v1/files") {
        expect(searchParams.get("parent_id")).toBe("stage");
        return Response.json({ items: ++listings < 3 ? [] : [{ kind: "drive#file", id: "landed", parent_id: "stage",
          name: "finished.mp4", size: "1024", phase: "PHASE_TYPE_COMPLETE" }] });
      }
      if (pathname === "/api/v1/cloud-downloads") {
        expect(JSON.parse(String(init.body))).toEqual({ url: magnet, parent_id: "stage" });
        return Response.json({ task: { id: "mine", phase: "PHASE_TYPE_PENDING" } }, { status: 201 });
      }
      if (pathname === "/api/v1/tasks/mine") {
        if (!polls++) return Response.json({ error: { code: "upstream_timeout" } }, { status: 504 });
        return Response.json({ id: "mine", phase: "PHASE_TYPE_COMPLETE", file_id: "landed" });
      }
      expect(searchParams.getAll("task_id")).toEqual(["mine"]);
      expect(searchParams.get("delete_files")).toBe("false");
      return new Response(null, { status: 204 });
    } });
    const executor = new PikPakStorageExecutor({ client, writeScopeDirectoryIds: ["stage"], taskPollIntervalMs: 0 });
    const result = await executor.transfer({ candidate: candidate(magnet), directoryId: "stage", workflowRunId: "run" });
    expect(result).toMatchObject({ status: "succeeded", materializedFileIds: ["landed"] });
    expect(calls).toEqual(["GET /api/v1/files", "POST /api/v1/cloud-downloads", "GET /api/v1/tasks/mine",
      "GET /api/v1/tasks/mine", "GET /api/v1/files", "GET /api/v1/files", "DELETE /api/v1/tasks"]);
  });

  it.each(["ERROR", "PAUSED", "RUNNING"])("bounds %s and cleans only its own failed task", async status => {
    const { transfer, client } = setup();
    client.getTask.mockResolvedValue(phase(status));
    const result = await transfer();
    expect(result).toMatchObject({ status: "failed", materializedFileIds: [] });
    expect(client.getTask).toHaveBeenCalledTimes(status === "RUNNING" ? 3 : 1);
    expect(client.deleteTasks).toHaveBeenCalledWith(["task"], true);
    expect(client.trashFiles).not.toHaveBeenCalled();
  });

  it.each([[429, "rate_limited"], [429, "quota_exceeded"], [403, "insufficient_scope"]] as const)(
    "stops further candidate submissions for a gateway-wide %s %s", async (status, code) => {
      const { client, transfer } = setup();
      client.createCloudDownload.mockRejectedValueOnce(new PikPakApiError(status, code, "", new Headers({ "Retry-After": "60" })));
      const result = await transfer();
      expect(result.status).toBe("failed");
      expect(result.providerMessage).toContain("60 秒");
      expect(isSystemicTransferBlockMessage(result.providerMessage)).toBe(true);
      expect(client.deleteTasks).not.toHaveBeenCalled();
      expect(client.createCloudDownload).toHaveBeenCalledTimes(1);
    });

  it("reports destructive-route refusal without resubmitting or misreporting an already verified video", async () => {
    const { client, transfer, nodes } = setup();
    client.getTask.mockImplementationOnce(async () => {
      nodes.set("mine", file("mine", "stage"));
      return phase("COMPLETE", "mine");
    });
    client.deleteTasks.mockRejectedValue(new PikPakApiError(503, "service_unavailable", "", new Headers()));
    const result = await transfer();
    expect(result).toMatchObject({ status: "succeeded", materializedFileIds: ["mine"] });
    expect(result.providerMessage).toMatch(/PIKPAK_OFFLINE_CLEANUP_FAILED.*503/);
    expect(client.deleteTasks).toHaveBeenCalledExactlyOnceWith(["task"], false);
    expect(client.createCloudDownload).toHaveBeenCalledTimes(1);
    expect(client.trashFiles).not.toHaveBeenCalled();
  });

  it("never deletes an output outside the staging scope during failed-task cleanup", async () => {
    const { client, transfer } = setup([folder("other"), file("foreign", "other")]);
    client.getTask.mockResolvedValueOnce(phase("ERROR", "foreign"));
    expect((await transfer()).status).toBe("failed");
    expect(client.deleteTasks).toHaveBeenCalledExactlyOnceWith(["task"], false);
  });

  it("treats unindexed completed outputs that cannot be discarded as systemic while keeping discarded non-video archives candidate-local", async () => {
    // 1. Late/unindexed completed output: getFile fails (404 unindexed or 502) -> deleteTasks(false) preserves late output -> systemic block stops duplicate downloads
    const unindexed = setup();
    unindexed.client.getTask.mockResolvedValueOnce(phase("COMPLETE", "late-unindexed"));
    const systemicRes = await unindexed.transfer();
    expect(systemicRes.status).toBe("failed");
    expect(unindexed.client.deleteTasks).toHaveBeenCalledExactlyOnceWith(["task"], false);
    expect(systemicRes.providerMessage).toMatch(/^PIKPAK_OFFLINE_CLEANUP_FAILED:/);
    expect(isSystemicTransferBlockMessage(systemicRes.providerMessage)).toBe(true);

    // 2. Indexed non-video archive inside stage: getFile confirms scope -> deleteTasks(true) discards output -> candidate-local PIKPAK_NO_VIDEO
    const archive = setup();
    archive.client.getTask.mockImplementationOnce(async () => {
      archive.nodes.set("rar1", file("rar1", "stage", "archive.rar"));
      return phase("COMPLETE", "rar1");
    });
    const localRes = await archive.transfer();
    expect(localRes.status).toBe("failed");
    expect(archive.client.deleteTasks).toHaveBeenCalledExactlyOnceWith(["task"], true);
    expect(localRes.providerMessage).toMatch(/^PIKPAK_NO_VIDEO:/);
    expect(isSystemicTransferBlockMessage(localRes.providerMessage)).toBe(false);
  });

  it("surfaces auth errors, treats failed cancellation as systemic, never logs raw provider data", async () => {
    const { client, transfer } = setup();
    client.getTask.mockRejectedValueOnce(new PikPakAuthError());
    await expect(transfer()).rejects.toBeInstanceOf(PikPakAuthError);
    client.deleteTasks.mockRejectedValue(new Error("secret"));
    const result = await transfer();
    expect(result.providerMessage).toMatch(/PIKPAK_OFFLINE_CLEANUP_FAILED/);
    expect(result.providerMessage).not.toContain("secret");
    expect(isSystemicTransferBlockMessage(result.providerMessage)).toBe(true);
  });

  it("explains unavailable share scope and refuses unrelated share pages, private URLs and unsupported protocols", async () => {
    const { transfer, client } = setup();
    for (const url of ["https://mypikpak.com/s/xyz", "https://pikpak.ai/drive/s/xy", "https://www.mypikpak.com/s/demo"]) {
      await expect(transfer(url)).rejects.toThrow(/分享.*磁力.*直链/);
    }
    for (const url of ["https://pan.quark.cn/s/demo", "http://localhost/a", "ed2k://test", "file:///tmp/video"]) {
      await expect(transfer(url)).rejects.toThrow();
    }
    expect(client.createCloudDownload).not.toHaveBeenCalled();
  });
});
