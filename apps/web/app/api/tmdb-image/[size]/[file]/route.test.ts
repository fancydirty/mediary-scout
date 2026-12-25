import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalTmdbImageCache } from "@media-track/workflow";
import { managedSession } from "../../../../../lib/sync/v2-access";
import { GET, HEAD } from "./route";

vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => repo, getLocalTmdbImageCache: () => cache,
}));

let root: string, cache: LocalTmdbImageCache, controller: AbortController;
let attached: boolean, locked: string, scope: string;
const repo = { [managedSession]: {
  get attached() { return attached; },
  get mediaScope() { return scope; },
  get signal() { return controller.signal; },
  decision: async () => ({ access: locked ? { view: "locked", cause: locked }
    : attached ? { view: "cinema", role: "viewer" } : { view: "solo" } }),
} };
const bytes = new Uint8Array([255, 216, 255, 238, 1, 2, 3, 4, 5, 6, 7, 8, 255, 217]);
const fetchFn = vi.fn<typeof fetch>();
function restart() {
  cache = new LocalTmdbImageCache({ rootDir: join(root, scope), fetchFn, signal: controller.signal });
}
function image(head = false, view = "") {
  return (head ? HEAD : GET)(new NextRequest("http://localhost/api/tmdb-image/w342/actor.jpg" + view,
    { method: head ? "HEAD" : "GET" }), { params: Promise.resolve({ size: "w342", file: "actor.jpg" }) });
}
beforeEach(async () => {
  controller = new AbortController();
  scope = "first";
  locked = "";
  attached = false;
  root = await mkdtemp(join(tmpdir(), "mediary-art-"));
  fetchFn.mockReset().mockImplementation(async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } }));
  restart();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each([true, false])("coalesces cold GETs and serves warm GET/HEAD from disk after restart (attached %s)", async value => {
  attached = value;
  const control = attached ? "private, no-store" : "public, max-age=31536000, immutable";
  const results = await Promise.all(Array.from({ length: 12 }, () => image()));
  for (const response of results) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(control);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  }
  expect(fetchFn).toHaveBeenCalledTimes(1);
  restart();
  for (const head of [true, false]) {
    const response = await image(head);
    expect(response.headers.get("cache-control")).toBe(control);
    expect(response.headers.get("x-image-cache")).toBe("DISK-HIT");
    expect((await response.arrayBuffer()).byteLength).toBe(head ? 0 : bytes.length);
  }
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it.each([["removed", 403], ["expired", 402]] as const)("checks %s before a disk hit and again before returning in-flight bytes", async (cause, status) => {
  attached = true;
  const warm = await image();
  expect(warm.status).toBe(200);
  for (const head of [true, false]) {
    locked = cause;
    const denied = await image(head);
    expect(denied.status).toBe(status);
    expect(denied.headers.get("cache-control")).toBe("private, no-store");
    locked = "";
    const revokeAfter = <T>(load: (size: string, file: string) => Promise<T>) => async (size: string, file: string) => {
      const hit = await load(size, file);
      locked = cause;
      return hit;
    };
    const get = cache.getOrFetch.bind(cache), meta = cache.headMeta.bind(cache);
    if (head) vi.spyOn(cache, "headMeta").mockImplementationOnce(revokeAfter(meta));
    else vi.spyOn(cache, "getOrFetch").mockImplementationOnce(revokeAfter(get));
    expect((await image(head)).status).toBe(status);
  }
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("discards a response from a revoked generation, including late upstream bytes and old image URLs", async () => {
  attached = true;
  let finish!: () => void;
  fetchFn.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return new Response(bytes);
  });
  const old = image(false, "?v=first");
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  controller.abort();
  controller = new AbortController();
  scope = "second";
  restart();
  finish();
  const response = await old;
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  await expect(stat(join(root, "first", "w342", "actor.jpg"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await image(true, "?v=first")).status).toBe(403);
  expect((await image(false, "?v=second")).status).toBe(200);
  expect(fetchFn).toHaveBeenCalledTimes(2);
});
