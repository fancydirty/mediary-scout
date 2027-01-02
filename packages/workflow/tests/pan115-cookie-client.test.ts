import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBootstrapPan115CookieStorageExecutor,
  createPan115CookieClientFromEnv,
  createProtectedPan115CookieStorageExecutorFromEnv,
  Pan115CookieClient,
  Storage115Executor,
} from "../src/index.js";
import { ensureMediaLibraryDirectory } from "../src/media-library-folder.js";

/** A /files mock that pages a synthetic dataset by the URL's offset/limit. */
function paginatedFetch(totalCount: number, cid = "dir_big") {
  const dataset = Array.from({ length: totalCount }, (_, i) => ({ fid: `file_${i}`, n: `E${i}.mkv`, s: "1" }));
  return async (url: string) => {
    const params = new URL(url).searchParams;
    const offset = Number(params.get("offset") ?? "0");
    const limit = Number(params.get("limit") ?? "200");
    return { state: true, cid, count: totalCount, offset, data: dataset.slice(offset, offset + limit) };
  };
}

describe("Pan115CookieClient", () => {
  it("creates folders with the authenticated 115 web API", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "UID=1;CID=2;SEID=3;KID=4",
      fetchJson: recordFetch(requests, {
        "https://webapi.115.com/files/add": {
          state: true,
          cid: "new_dir",
          cname: "Show",
        },
      }),
    });

    const directoryId = await client.createFolder({ name: "Show", parentId: "parent_1" });

    expect(directoryId).toBe("new_dir");
    expect(requests).toEqual([
      {
        url: "https://webapi.115.com/files/add",
        method: "POST",
        headers: expect.objectContaining({
          Cookie: "UID=1;CID=2;SEID=3;KID=4",
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        }),
        body: "pid=parent_1&cname=Show",
      },
    ]);
  });

  it("lists a bounded page of directory items", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "cookie",
      listLimit: 2,
      fetchJson: recordFetch(requests, {
        "https://webapi.115.com/files?aid=1&cid=dir_1&o=user_ptime&asc=1&offset=0&show_dir=1&limit=2&snap=0&natsort=0&record_open_time=1&format=json&fc_mix=0": {
          state: true,
          cid: "dir_1",
          count: 2,
          offset: 0,
          data: [
            { cid: "child_dir", n: "Pack", fc: "0" },
            { fid: "file_1", n: "Show.S01E01.mkv", s: "1000000000" },
          ],
        },
      }),
    });

    const items = await client.listItems({ directoryId: "dir_1" });

    expect(items).toEqual([
      { cid: "child_dir", n: "Pack", fc: "0" },
      { fid: "file_1", n: "Show.S01E01.mkv", s: "1000000000" },
    ]);
    expect(requests.map((request) => request.method)).toEqual(["GET"]);
  });

  it("paginates a directory larger than one page (so a 335-file pack is listable)", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "cookie",
      listLimit: 200, // page size
      listPageDelayMs: 0, // no inter-page sleep in tests
      fetchJson: recordFetchFn(requests, paginatedFetch(335, "dir_1")),
    });

    const items = await client.listItems({ directoryId: "dir_1" });

    expect(items).toHaveLength(335); // all pages stitched
    expect(requests.map((r) => r.method)).toEqual(["GET", "GET"]); // 335 → 2 pages
  });

  it("allows 20,000 entries and refuses the first entry above the default total", async () => {
    const full = new Pan115CookieClient({
      cookie: "cookie", listPageDelayMs: 0, fetchJson: paginatedFetch(20_000),
    });
    await expect(full.listItems({ directoryId: "dir_big" })).resolves.toHaveLength(20_000);
    const client = new Pan115CookieClient({
      cookie: "cookie",
      listPageDelayMs: 0,
      fetchJson: paginatedFetch(20_001, "dir_1"),
    });

    await expect(client.listItems({ directoryId: "dir_1" })).rejects.toThrow(/PAN115_LIST_TOO_LARGE.*count=20001; limit=20000/);
  });

  it("rejects a later page silently redirected to the root", async () => {
    const client = new Pan115CookieClient({
      cookie: "cookie", listPageDelayMs: 0,
      fetchJson: async (url) => ({
        state: true, cid: new URL(url).searchParams.get("offset") === "0" ? "movies" : "0",
        count: 2, data: [{ cid: "child" }],
      }),
    });
    await expect(client.listItems({ directoryId: "movies" })).rejects.toThrow(/PAN115_DIRECTORY_NOT_FOUND.*movies.*0/);
  });

  it.each([6, undefined])("advances by raw rows and checks distinct files and folders against count=%s", async count => {
    const offsets: number[] = [];
    const pages = [
      [{ cid: "1" }, { fid: 1, cid: "parent" }],
      [{ fid: "1", cid: "parent" }, { fid: "2", cid: "parent" }],
      [{ cid: 1 }, { cid: "3" }],
    ];
    const client = new Pan115CookieClient({
      cookie: "cookie", listLimit: 2, listPageDelayMs: 0,
      fetchJson: async (url) => {
        offsets.push(Number(new URL(url).searchParams.get("offset")));
        return { state: true, cid: "parent", count, data: pages.shift() ?? [] };
      },
    });
    const listing = client.listItems({ directoryId: "parent" });
    if (count !== undefined) {
      await expect(listing).rejects.toThrow(/PAN115_LIST_ITEMS_FAILED.*4.*6/);
      expect(offsets).toEqual([0, 2, 4]);
    } else {
      await expect(listing).resolves.toEqual([
        { cid: "1" }, { fid: 1, cid: "parent" }, { fid: "2", cid: "parent" }, { cid: "3" },
      ]);
      expect(offsets).toEqual([0, 2, 4, 6]);
    }
  });

  it("uses the same file and directory identities as the executor even with placeholder fids", async () => {
    const data = [
      { cid: 1, fc: "0", fid: "0" }, { cid: 2, fc: 0, fid: 0 },
      { isDirectory: false, id: "1", cid: "parent" }, { isDirectory: false, id: "2", cid: "parent" },
    ];
    const client = new Pan115CookieClient({
      cookie: "cookie", fetchJson: async () => ({ state: true, cid: "parent", data, count: data.length }),
    });
    await expect(client.listItems({ directoryId: "parent" })).resolves.toEqual(data);
  });

  it("never accepts a zero page size or an unbounded total", () => {
    expect(() => new Pan115CookieClient({ cookie: "cookie", listLimit: 0 })).toThrow(/listLimit/);
    expect(() => new Pan115CookieClient({ cookie: "cookie", maxListTotal: Infinity })).toThrow(/maxListTotal/);
  });

  it.each([{ second: [] }, { second: [{ cid: "same" }] }])("refuses incomplete empty/replayed pages ($second)", async ({ second }) => {
    let calls = 0;
    const client = new Pan115CookieClient({
      cookie: "cookie", listPageDelayMs: 0,
      fetchJson: async () => ({
        state: true, cid: "parent", count: 4, data: ++calls === 1 ? [{ cid: "same" }] : second,
      }),
    });
    await expect(client.listItems({ directoryId: "parent" })).rejects.toThrow("PAN115_LIST_ITEMS_FAILED");
    expect(calls).toBe(2);
  });

  it("bounds the page count even when the server trickles out new entries forever", async () => {
    let calls = 0;
    const client = new Pan115CookieClient({
      cookie: "cookie", listPageDelayMs: 0,
      fetchJson: async () => ({ state: true, cid: "parent", count: 20_000, data: [{ cid: ++calls }] }),
    });
    await expect(client.listItems({ directoryId: "parent" })).rejects.toThrow("PAN115_LIST_PAGE_LIMIT");
    expect(calls).toBe(100);
  });

  it("enforces the total on later pages and on raw results even if the count is understated", async () => {
    for (const count of [2, 3]) {
      const client = new Pan115CookieClient({
        cookie: "cookie", maxListTotal: 2, listPageDelayMs: 0,
        fetchJson: async (url) => new URL(url).searchParams.get("offset") === "0"
          ? { state: true, cid: "a", count: 2, data: [{ cid: "1" }] }
          : { state: true, cid: "a", count, data: [{ cid: "2" }, { cid: "3" }] },
      });
      await expect(client.listItems({ directoryId: "a" })).rejects.toThrow(/PAN115_LIST_TOO_LARGE.*count=3; limit=2/);
    }
  });

  it("returns the ancestor breadcrumb from a single /files call (incl. the dir itself as leaf)", async () => {
    // /files carries the full breadcrumb in `path`, root -> ... -> the queried
    // directory, each with its real cid. One call, no category/get.
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async () => ({
        state: true,
        cid: "102",
        count: 0,
        data: [],
        path: [
          { cid: "0", name: "root" },
          { cid: "100", name: "Media Track Test Root" },
          { cid: "101", name: "Show" },
          { cid: "102", name: "Season 1" },
        ],
      }),
    });

    await expect(client.getDirectoryInfo({ directoryId: "102" })).resolves.toEqual({
      state: true,
      path: [
        { cid: "0", name: "root" },
        { cid: "100", name: "Media Track Test Root" },
        { cid: "101", name: "Show" },
        { cid: "102", name: "Season 1" },
      ],
    });
  });

  it("includes the dir itself as the breadcrumb leaf for a directory directly under root", async () => {
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async () => ({
        state: true,
        cid: "container",
        path: [
          { cid: "0", name: "根目录" },
          { cid: "container", name: "media-track-test" },
        ],
      }),
    });

    await expect(client.getDirectoryInfo({ directoryId: "container" })).resolves.toEqual({
      state: true,
      path: [
        { cid: "0", name: "根目录" },
        { cid: "container", name: "media-track-test" },
      ],
    });
  });

  it("reports not-found when the cid resolves to root (deleted directory)", async () => {
    // A deleted cid makes /files silently resolve to the account root (cid "0").
    // getDirectoryInfo must report state:false — a flatten/write-scope safety
    // check then refuses, instead of being handed the account root's path.
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async () => ({
        state: true,
        cid: "0",
        count: 5,
        data: [],
        path: [{ cid: "0", name: "根目录" }],
      }),
    });

    await expect(client.getDirectoryInfo({ directoryId: "deleted_cid" })).resolves.toEqual({
      state: false,
      path: [],
    });
  });

  it("fails loud when 115 resolves the requested cid to a different directory (deleted → root)", async () => {
    // 115 silently treats a deleted/invalid cid as the account root and returns
    // ROOT's children. Operating on that (e.g. delete-all-children) would wipe
    // the user's library. listItems must refuse instead of returning root.
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async () => ({
        state: true,
        cid: "0", // resolved to root, not the requested directory
        count: 2,
        data: [
          { cid: "sys", n: "云下载", fc: "0" },
          { cid: "prod", n: "clawd-media", fc: "0" },
        ],
      }),
    });

    await expect(client.listItems({ directoryId: "3351918746607287913" })).rejects.toThrow(
      "PAN115_DIRECTORY_NOT_FOUND",
    );
  });

  it("allows listing the real account root (cid 0)", async () => {
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async () => ({ state: true, cid: "0", count: 0, data: [] }),
    });
    await expect(client.listItems({ directoryId: "0" })).resolves.toEqual([]);
  });

  it("receives 115 share links into the target directory", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: recordFetch(requests, {
        "https://115cdn.com/webapi/share/receive": {
          state: true,
          msg: "ok",
        },
      }),
    });

    await expect(
      client.receiveShare({
        shareCode: "abc123",
        receiveCode: "pw",
        directoryId: "season_1",
      }),
    ).resolves.toEqual({ ok: true, message: "ok" });
    expect(requests).toEqual([
      {
        url: "https://115cdn.com/webapi/share/receive",
        method: "POST",
        headers: expect.objectContaining({
          Cookie: "cookie",
          Referer: "https://115cdn.com/s/abc123?password=pw&",
        }),
        body: "share_code=abc123&receive_code=pw&cid=season_1",
      },
    ]);
  });

  it("moves and deletes file ids through form-encoded array parameters", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: recordFetch(requests, {
        "https://webapi.115.com/files/move": { state: true },
        "https://webapi.115.com/rb/delete": { state: true },
      }),
    });

    await expect(
      client.moveItems({ fileIds: ["file_1", "file_2"], targetDirectoryId: "season_1" }),
    ).resolves.toEqual({ ok: true, message: "" });
    await expect(client.deleteItems({ fileIds: ["dir_1"] })).resolves.toEqual({
      ok: true,
      message: "",
    });

    expect(requests.map((request) => request.body)).toEqual([
      "pid=season_1&fid%5B0%5D=file_1&fid%5B1%5D=file_2",
      "fid%5B0%5D=dir_1",
    ]);
  });

  it("renames a file through files/batch_rename", async () => {
    const requests: RecordedRequest[] = [];
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: recordFetch(requests, {
        "https://webapi.115.com/files/batch_rename": { state: true },
      }),
    });

    await expect(
      client.renameFile({ fileId: "file_1", newName: "Show.S01E01.mkv" }),
    ).resolves.toEqual({ ok: true, message: "" });

    expect(requests[0]?.body).toBe("files_new_name%5Bfile_1%5D=Show.S01E01.mkv");
  });

  it("adds a magnet offline task via an RSA-encrypted lixianssp request", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async (url, init) => {
        capturedUrl = url;
        capturedBody = String(init.body ?? "");
        return { state: true };
      },
    });

    const result = await client.addOfflineTask({
      url: "magnet:?xt=urn:btih:abcdef",
      directoryId: "season_1",
    });

    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe("https://lixian.115.com/lixianssp/");
    // The body is the encrypted payload — never the raw magnet url or cid.
    expect(capturedBody.startsWith("data=")).toBe(true);
    expect(capturedBody).not.toContain("magnet");
    expect(capturedBody).not.toContain("season_1");
  });

  it("cancels offline tasks by info_hash via an RSA-encrypted lixianssp request", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async (url, init) => {
        capturedUrl = url;
        capturedBody = String(init.body ?? "");
        return { state: true };
      },
    });

    const result = await client.removeOfflineTask({
      infoHashes: ["57e6d442793c87d7f81eecc675ab4eb3b4925bd3"],
    });

    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe("https://lixian.115.com/lixianssp/");
    // The body is the encrypted payload — never the raw info_hash or ac.
    expect(capturedBody.startsWith("data=")).toBe(true);
    expect(capturedBody).not.toContain("57e6d442");
    expect(capturedBody).not.toContain("task_del");
  });

  it("lists offline tasks via the plain cookie-authed web endpoint", async () => {
    let capturedUrl = "";
    const client = new Pan115CookieClient({
      cookie: "cookie",
      fetchJson: async (url) => {
        capturedUrl = url;
        return {
          page: 1,
          count: 2,
          tasks: [
            {
              info_hash: "19dbce42e41c0e41236f4149c8b3e828ceb2dcff",
              name: "奥本海默.2023.4K.mp4",
              percentDone: 0,
              status: 1,
              status_text: "等待中",
              url: "magnet:?xt=urn:btih:19dbce42e41c0e41236f4149c8b3e828ceb2dcff",
            },
            {
              info_hash: "abc",
              name: "done.mkv",
              percentDone: 100,
              status: 2,
              status_text: "已完成",
              url: "magnet:?xt=urn:btih:abc",
            },
          ],
        };
      },
    });

    const tasks = await client.listOfflineTasks({ page: 1 });

    expect(capturedUrl).toContain("https://lixian.115.com/lixian/?");
    expect(capturedUrl).toContain("ac=task_lists");
    expect(tasks).toEqual([
      {
        infoHash: "19dbce42e41c0e41236f4149c8b3e828ceb2dcff",
        name: "奥本海默.2023.4K.mp4",
        percentDone: 0,
        status: 1,
        statusText: "等待中",
        url: "magnet:?xt=urn:btih:19dbce42e41c0e41236f4149c8b3e828ceb2dcff",
      },
      {
        infoHash: "abc",
        name: "done.mkv",
        percentDone: 100,
        status: 2,
        statusText: "已完成",
        url: "magnet:?xt=urn:btih:abc",
      },
    ]);
  });

  it("creates a client from PAN115_COOKIE", () => {
    expect(() => createPan115CookieClientFromEnv({})).toThrow("PAN115_COOKIE is required");
    expect(
      createPan115CookieClientFromEnv({
        PAN115_COOKIE: "UID=1;CID=2",
      }),
    ).toBeInstanceOf(Pan115CookieClient);
  });

  it("creates a protected storage executor from cookie and write-scope env", () => {
    expect(() =>
      createProtectedPan115CookieStorageExecutorFromEnv({
        env: {
          PAN115_COOKIE: "UID=1;CID=2",
        },
      }),
    ).toThrow("MEDIA_TRACK_115_WRITE_SCOPE_REQUIRED");

    expect(() =>
      createProtectedPan115CookieStorageExecutorFromEnv({
        env: {
          MEDIA_TRACK_115_TEST_ROOT_CID: "test_root",
        },
      }),
    ).toThrow("PAN115_COOKIE is required");

    expect(
      createProtectedPan115CookieStorageExecutorFromEnv({
        env: {
          PAN115_COOKIE: "UID=1;CID=2",
          MEDIA_TRACK_115_TEST_ROOT_CID: "test_root",
        },
        fetchJson: async () => ({ state: true, data: [] }),
      }),
    ).toBeInstanceOf(Storage115Executor);
  });
});

describe("115 library listing through the production factories", () => {
  const env = { PAN115_COOKIE: "cookie", MEDIA_TRACK_115_WRITE_SCOPE_CIDS: "movies" };
  const title = { parentId: "movies", title: "Inception", year: 2010, tmdbId: 27205 };
  const name = "Inception (2010) {tmdb-27205}";

  afterEach(() => { vi.useRealTimers(); });

  function library(count: number) {
    const entries = Array.from({ length: count }, (_, i) => ({ cid: String(i + 1), n: `Movie ${i}` }));
    const pages: Array<{ offset: number; time: number }> = [];
    let creates = 0;
    const fetchJson = async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/files/add") {
        creates++;
        entries.push({ cid: "new", n: name });
        return { state: true, cid: "new" };
      }
      expect(searchParams.get("limit")).toBe("200");
      const offset = Number(searchParams.get("offset"));
      pages.push({ offset, time: Date.now() });
      return { state: true, cid: "movies", count: entries.length, data: entries.slice(offset, offset + 200) };
    };
    return { entries, pages, fetchJson, creates: () => creates };
  }

  it.each([1000, 1001, 1239])("reuses the last folder of %i without a guard trip, preserving request spacing", async (count) => {
    vi.useFakeTimers();
    const remote = library(count);
    remote.entries[count - 1]!.n = name;
    const executor = createProtectedPan115CookieStorageExecutorFromEnv({ env, fetchJson: remote.fetchJson });
    const start = Date.now();
    const check = expect(executor.createDirectory({ name, parentId: "movies" })).resolves.toBe(String(count));
    await Promise.all([check, vi.runAllTimersAsync()]);
    expect(remote.pages).toEqual(Array.from({ length: Math.ceil(count / 200) }, (_, page) => ({
      offset: page * 200, time: start + page * 1_200,
    })));
    const reuse = expect(ensureMediaLibraryDirectory({ executor, ...title })).resolves.toBe(String(count));
    await Promise.all([reuse, vi.runAllTimersAsync()]);
    expect(remote.pages).toHaveLength(2 * Math.ceil(count / 200));
    expect(remote.creates()).toBe(0);
  });

  it("scans a 1,239-folder parent once on creation and performs a fresh read on the next listing", async () => {
    vi.useFakeTimers();
    const remote = library(1239);
    const executor = createProtectedPan115CookieStorageExecutorFromEnv({ env, fetchJson: remote.fetchJson });
    const create = expect(ensureMediaLibraryDirectory({ executor, ...title })).resolves.toBe("new");
    await Promise.all([create, vi.runAllTimersAsync()]);
    expect(remote.pages.map(p => p.offset)).toEqual([0, 200, 400, 600, 800, 1000, 1200]);
    expect(remote.creates()).toBe(1);
    remote.entries.splice(0, remote.entries.length, { cid: "other", n: "Changed remotely" });
    const fresh = expect(executor.listChildDirectories("movies")).resolves.toEqual([{ id: "other", name: "Changed remotely" }]);
    await Promise.all([fresh, vi.runAllTimersAsync()]);
    expect(remote.pages).toHaveLength(8);
  });

  it("does not create a duplicate when a page overlap hides a folder", async () => {
    vi.useFakeTimers();
    const remote = library(202);
    remote.entries[200] = remote.entries[199]!;
    const executor = createProtectedPan115CookieStorageExecutorFromEnv({ env, fetchJson: remote.fetchJson });
    const create = expect(ensureMediaLibraryDirectory({ executor, ...title })).rejects.toThrow("PAN115_LIST_ITEMS_FAILED");
    await Promise.all([create, vi.runAllTimersAsync()]);
    expect(remote.pages.map(p => p.offset)).toEqual([0, 200]);
    expect(remote.creates()).toBe(0);
  });

  it("uses the same configurable total in protected and bootstrap executors", async () => {
    const limited = { ...env, MEDIA_TRACK_115_MAX_LIST_ITEMS: "2" };
    const remote = library(3);
    for (const executor of [
      createProtectedPan115CookieStorageExecutorFromEnv({ env: limited, fetchJson: remote.fetchJson }),
      createBootstrapPan115CookieStorageExecutor({ cookie: "cookie", env: limited, fetchJson: remote.fetchJson }),
    ]) {
      await expect(executor.listChildDirectories("movies")).rejects.toThrow(/PAN115_LIST_TOO_LARGE.*count=3; limit=2/);
    }
    expect(remote.pages).toHaveLength(2);
  });

  it("still verifies write scope after the caller has checked for an existing name", async () => {
    const remote = library(0);
    const executor = createProtectedPan115CookieStorageExecutorFromEnv({
      env: { ...env, MEDIA_TRACK_115_WRITE_SCOPE_CIDS: "other" },
      apiGuardOptions: { minDelayMs: 0 },
      fetchJson: async url => new URL(url).searchParams.get("limit") === "1"
        ? { state: true, cid: "movies", path: [{ cid: "0" }, { cid: "movies" }] }
        : remote.fetchJson(url),
    });
    await expect(ensureMediaLibraryDirectory({ executor, ...title })).rejects.toThrow("WRITE_SCOPE_VIOLATION");
    expect(remote.creates()).toBe(0);
  });

  it("honours a raised total through both factories beyond page 100", async () => {
    vi.useFakeTimers();
    const raised = { ...env, MEDIA_TRACK_115_MAX_LIST_ITEMS: "20001" };
    const remote = library(20_001);
    for (const executor of [
      createProtectedPan115CookieStorageExecutorFromEnv({ env: raised, fetchJson: remote.fetchJson }),
      createBootstrapPan115CookieStorageExecutor({ cookie: "cookie", env: raised, fetchJson: remote.fetchJson }),
    ]) {
      const listing = expect(executor.listChildDirectories("movies")).resolves.toHaveLength(20_001);
      await Promise.all([listing, vi.runAllTimersAsync()]);
    }
    expect(remote.pages).toHaveLength(202);
  });

  it.each(["0", "-1", "1.5", "many"])("rejects invalid list totals (%s)", value => {
    const invalid = { ...env, MEDIA_TRACK_115_MAX_LIST_ITEMS: value };
    expect(() => createPan115CookieClientFromEnv(invalid)).toThrow("MEDIA_TRACK_115_GUARD_OPTION_INVALID");
    expect(() => createProtectedPan115CookieStorageExecutorFromEnv({ env: invalid })).toThrow("MEDIA_TRACK_115_GUARD_OPTION_INVALID");
  });
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function recordFetch(
  requests: RecordedRequest[],
  responses: Record<string, unknown>,
): (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => Promise<unknown> {
  return async (url, init) => {
    requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ?? "",
    });
    if (!(url in responses)) {
      throw new Error(`Unexpected URL ${url}`);
    }
    return responses[url];
  };
}

/** Like recordFetch but backed by a handler function (for offset-aware mocks). */
function recordFetchFn(
  requests: RecordedRequest[],
  handler: (url: string) => Promise<unknown>,
): (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => Promise<unknown> {
  return async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ?? "" });
    return handler(url);
  };
}
