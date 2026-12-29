import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, type NotificationEvent } from "@media-track/workflow";
import { MOBILE_FEED_DIGEST_SETTING_KEY, parseMobileFeedDigest } from "@media-track/workflow/sync";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { loadPrimaryMobileSettings } from "./mobile-snapshots";

vi.mock("server-only", () => ({}));

it("bounds UTF-8/JSON-escaped digest size and keeps idle output stable across clock and repository order", async () => {
  const now = Date.parse("2026-12-12T04:00:00.000Z");
  const createdAt = new Date(now - 60_000).toISOString();
  const utf8 = new TextEncoder();
  const repo = new InMemoryWorkflowRepository();
  const accountId = DEFAULT_ACCOUNT_ID;
  const read = vi.spyOn(repo, "listNotifications");
  await fc.assert(fc.asyncProperty(fc.constantFrom("电影", "🎬👩‍🚀", '"a\\b"', "转存"), fc.integer({ min: 60, max: 90 }), async (prefix, count) => {
    const notifications = Array.from({ length: count }, (_, i): NotificationEvent => {
      const failed = i % 3 === 0;
      const title = `${prefix.repeat(170)} ${i}`;
      const lines = [`${prefix.repeat(400)} ${i}`];
      return { id: `notice-${i}`, workflowRunId: `run-${i}`, title, body: lines[0]!, createdAt,
        kind: failed ? "transfer_failed" : "movie_acquired", report: { tmdbId: i + 1, mediaType: "movie", titleName: title, seasonLabel: null,
          status: failed ? "failed" : "acquired", lines, newlyObtained: [], realMissing: [] } };
    });
    read.mockResolvedValue(notifications);
    const first = await loadPrimaryMobileSettings(repo, accountId, null, now);
    read.mockResolvedValue([...notifications].reverse());
    const next = await loadPrimaryMobileSettings(repo, accountId, null, now + 59_000);
    expect(next).toEqual(first);
    const value = first.get(MOBILE_FEED_DIGEST_SETTING_KEY)!;
    expect(utf8.encode(JSON.stringify({ value })).byteLength).toBeLessThan(40_000);
    const digest = parseMobileFeedDigest(value)!;
    expect(digest.generatedAt).toBe(createdAt);
    expect(digest.attention.length).toBeGreaterThan(0);
    expect(digest.attention.length).toBeLessThanOrEqual(20);
    expect(digest.landed.length).toBeGreaterThan(0);
    expect(digest.landed.length).toBeLessThanOrEqual(35);
  }), { numRuns: 20 });
});

it("ages receipts out at Shanghai midnight but keeps a still-open gap until a second drive fills it", async () => {
  const { createEpisodeStates } = await import("@media-track/workflow");
  const repo = new InMemoryWorkflowRepository();
  const accountId=DEFAULT_ACCOUNT_ID;
  const now=Date.parse("2026-12-14T23:08:00+08:00");
  const day=86_400_000;
  const cutoff=Date.parse("2026-12-08T00:00:00+08:00");
  const title={id:"series",tmdbId:99,title:"片库",originalTitle:"片库",type:"tv" as const,year:2026,aliases:[]};
  const season={id:"s1",mediaTitleId:title.id,seasonNumber:1,status:"active" as const,qualityPreference:"any",storageDirectoryId:"root",
    totalEpisodes:3,latestAiredEpisode:2,latestAiredSource:"metadata" as const};
  const episodes=createEpisodeStates({trackedSeasonId:"s1",seasonNumber:1,totalEpisodes:3,latestAiredEpisode:2});
  const copy={title,season,accountId,connectedStorageId:"first",episodes};
  const list=vi.spyOn(repo,"listTrackedSeasonStates").mockResolvedValue([copy]);
  const dates=[-1,0].map(offset=>new Date(cutoff+offset).toISOString());
  const rows=dates.map((createdAt,i):NotificationEvent=>({id:"n"+i,workflowRunId:"r"+i,kind:"movie_init",title:"电影",body:"已入库",createdAt,
    report:{tmdbId:i+1,titleName:"电影",mediaType:"movie",status:"acquired",seasonLabel:null,lines:[],newlyObtained:[],realMissing:[]}}));
  rows.push({id:"gap",workflowRunId:"r3",kind:"no_coverage",title:title.title,body:"仍缺第 2 集",createdAt:dates[1]!,
    report:{tmdbId:99,titleName:title.title,mediaType:"tv",status:"no_coverage",seasonLabel:"第 1 季",lines:["仍缺第 2 集"],newlyObtained:[],realMissing:["E02"]}});
  const notices=vi.spyOn(repo,"listNotifications").mockResolvedValue(rows);
  async function read(at:number,prev?:unknown) {
    const payload = parseMobileFeedDigest((await loadPrimaryMobileSettings(repo,accountId,null,at,prev)).get(MOBILE_FEED_DIGEST_SETTING_KEY));
    expect(payload).toBeTruthy();
    return payload!;
  }
  const first=await read(now);
  expect(first.landed.map(n=>n.id)).toEqual(["n1"]);
  expect(first.attention.map(n=>n.id)).toEqual(["gap"]);
  notices.mockResolvedValue([]);
  const older=await read(now+11*day,first);
  expect(older.landed).toEqual([]);
  expect(older.attention.map(n=>n.id)).toEqual(["gap"]);
  list.mockResolvedValue([copy,{...copy,connectedStorageId:"second",episodes:episodes.map(e=>({...e,obtained:e.airStatus==="aired"}))}]);
  // A historical obtained mark alone is not physical coverage.
  expect((await read(now+12*day,older)).attention.map(n => n.id)).toEqual(["gap"]);
  await repo.upsertConnectedStorage({ id: "second", provider: "uc", providerUid: "two", payload: { cookie: "test" },
    accountId, createdAt: dates[0]! });
  await repo.upsertEpisodeCopies(episodes.slice(0, 2).map(e => ({ trackedSeasonId: "s1", episodeCode: e.episodeCode,
    storageId: "second", fileIds: [e.episodeCode], quality: null, sizeBytes: null, runId: "repair", recordedAt: dates[0]! })));
  expect((await read(now+12*day,older)).attention).toEqual([]);
});
