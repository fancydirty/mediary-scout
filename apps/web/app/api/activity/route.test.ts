import { InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY } from "@media-track/workflow/sync";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { createActivityObserver } from "../../../lib/activity-observation";
import { GET as getActivity } from "./route";
import { GET as getSearch } from "../search/route";
import { GET as getMedia } from "../media/[tmdbId]/route";

const accountId = "viewer";
const host = "host";
const at = "2026-12-14T05:00:00.000Z";
const movie = { mediaType: "movie", tmdbId: 32, titleKey: "movie:32", title: "海街日记", posterPath: null, seasonNumber: null };
const run = { ...movie, runId: "task", status: "queued", kind: "acquire", driveKey: "115:private",
  driveLabel: "115", phase: "queued", phaseLabel: "排队中", percent: 0, updatedAt: at };
const search = vi.fn(async () => ({ state: "ready", candidates: ["movie", "tv"].map(mediaType => ({
  ...movie, mediaType, year: 2015, overview: "", seasonNumbers: [], action: { state: "can_request", label: "获取", disabled: false },
})) }));
let repo: InMemoryWorkflowRepository;
vi.mock("server-only", () => ({}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../lib/search-page", () => ({ getSearchView: () => search() }));
vi.mock("../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => repo, getCurrentAccountId: async () => accountId, ensureDemoSeeded: async () => {},
  resolveGlobalWorkspace: async (id?: string) => ({ accountId, connectedStorageId: id === "missing" ? "main" : id ?? null }),
  isRemoteRequest: () => false, ensureVirtualEmbyTmdbEnrichment: async () => {},
}));
vi.mock("../../../lib/library-catalog", async original => ({
  ...await original<typeof import("../../../lib/library-catalog")>(),
  getInProgressTitles: async () => [], getDetailView: async () => ({ ...movie, kind: "movie", state: "untracked", acquiring: false }),
}));

const request = (path: string) => new NextRequest("https://cinema.test/api/" + path);
const activity = async (scope = "") => (await getActivity(request("activity" + scope))).json();
const statuses = async () => (await getSearch(request("search?status=movie:32&status=tv:32"))).json();
const details = async (play = false) => (await getMedia(request("media/32?t=movie" + (play ? "&intent=play" : "")),
  { params: Promise.resolve({ tmdbId: "32" }) })).json();

async function save(logicalKey: string, value: unknown) {
  await repo.upsertSyncStateRecord({ accountId, coll: "setting", logicalKey, remoteRev: 1, localHash: "h", pushedHash: "h",
    updatedAt: at, envelopeJson: JSON.stringify({ logicalKey, deviceId: host, deleted: false, payload: { value: JSON.stringify(value) } }) });
}

beforeEach(async () => {
  repo = new InMemoryWorkflowRepository();
  search.mockClear();
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({
    enabled: true, managed: true, deviceId: accountId, role: "follower", cinema: { hostId: host, standbyIds: [] },
  }));
  await repo.upsertConnectedStorage({ id: "main", accountId, provider: "pan115", providerUid: "private", payload: {}, createdAt: at });
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [run] });
});

it("uses the same remote queue on activity, search and detail, without adding playback work or exposing drive keys", async () => {
  const state = await activity("?w=main");
  expect(state.active).toMatchObject([{ status: "queued", remote: true }]);
  expect(JSON.stringify(state)).not.toContain("115:private");
  expect((await activity("?w=missing")).active).toEqual([]);
  const found = await (await getSearch(request("search?q=test"))).json();
  expect(found.external).toMatchObject([{ acquiring: true, queueLabel: "主设备排队中" }, { acquiring: false }]);
  expect(await statuses()).toMatchObject([{ acquisitionStatus: "queued", queueLabel: "主设备排队中" }, { id: "tv:32" }]);
  expect(search).toHaveBeenCalledTimes(1);
  expect((await details()).view).toMatchObject({ acquiring: true, acquisitionStatus: "queued" });
  const read = vi.spyOn(repo, "listSyncAcquisitionTickets");
  expect((await details(true)).view.acquiring).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("releases every live surface and delivers a failed host receipt even without a local workflow", async () => {
  const observe = createActivityObserver();
  observe(await activity());
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [] });
  await save(MOBILE_FEED_DIGEST_SETTING_KEY, { v: 1, generatedAt: at, patrol: null, scheduled: [], landed: [], attention: [
    { ...movie, id: "failed", kind: "failed", driveKey: run.driveKey, driveLabel: "115", backdropPath: null,
      summary: "失败", createdAt: at },
  ] });
  const completed = observe(await activity());
  expect(completed).toMatchObject({ active: [], completed: true, changedKeys: ["movie:32"], recentCompleted: [{ remote: true, status: "failed" }] });
  expect(observe(await activity()).completed).toBe(false);
  expect(await statuses()).toEqual([{ id: "movie:32", inLibrary: false }, { id: "tv:32", inLibrary: false }]);
  expect((await details()).view.acquiring).toBe(false);
});

it("B-H5: returns empty 200 private no-store when tailnet request hits a locked cinema", async () => {
  const { managedSession } = await import("../../../lib/sync/v2-access");
  const { stampTailnetHeaders } = await import("../../../lib/tailnet-media");
  Object.assign(repo, {
    [managedSession]: {
      decision: async () => ({ access: { view: "locked", cause: "expired" } }),
      summary: async () => ({ access: { view: "locked", cause: "expired" } }),
    },
  });
  const headers: Record<string, string> = {};
  stampTailnetHeaders(headers, "direct");
  const res = await getActivity(new NextRequest("https://cinema.test/api/activity", { headers }));
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await res.json()).toEqual({ active: [], recentCompleted: [], cinemaDevices: null });
});
