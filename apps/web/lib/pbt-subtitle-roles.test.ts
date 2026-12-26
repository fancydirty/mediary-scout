import fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  installationNonce, parseSubtitleAnswer, parseSubtitleDeclaration, parseSubtitleQuery, subtitleRequest,
  validSubtitleTarget, type SubtitleDeclaration, type SubtitleQuery,
} from "@media-track/workflow/sync";
import { SubtitleManager } from "../components/media-sheet/subtitle-manager";
import type { MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { isConfirmedSubtitleEnvelope, subtitlePermissions, supportsSubtitleType, type SubtitleCapabilities } from "./subtitle-service";

vi.mock("server-only", () => ({}));
const now = 1_800_000_000_000;
const host = { v: 1 as const, hostId: installationNonce(), incarnation: crypto.randomUUID(), hostEpoch: 2 };
const viewer = installationNonce();
const cap: SubtitleDeclaration = { ...host, mediaTypes: ["movie", "tv", "anime"], inbox: true, expiresAt: now + 30_000 };
const envelope = (body: unknown) => ({ value: JSON.stringify(body) });
const track = (origin: MediaSheetSubtitle["origin"], syncPending?: boolean): MediaSheetSubtitle => ({
  id: "lsub_" + "a".repeat(24), displayTitle: "测试", language: "zh", isDefault: false, ext: "ass",
  source: origin === "drive" ? "drive" : "local", origin: origin!, ...(syncPending ? { syncPending: true } : {}), deletable: true, seasonNumber: 1, episodeCode: "S01E01",
});
function render(capabilities: SubtitleCapabilities, origin: MediaSheetSubtitle["origin"], demo = false, syncPending = false) {
  return renderToStaticMarkup(createElement(SubtitleManager, {
    title: "测试剧集", tmdbId: 42, mediaType: "tv", seasonNumber: 1, episodeNumber: 1, episodeNumbers: [1],
    episodeInfo: () => ({ name: "第一集", still: undefined }), artwork: undefined, subtitles: [track(origin, syncPending)],
    capabilities, desktop: true, tracksForEpisode: () => [], isDemo: demo, onReload() {}, onCloseSheet() {}, onDefault() {}, onSelect() {},
  }));
}

describe("actual subtitle manager permissions", () => {
  it.each(["standalone", "host", "viewer", "standby", "quarantined", "demo"] as const)(
    "renders only permitted actions, including stale deletable flags, for %s", role => {
      const manager = role === "host" || role === "standalone";
      const viewer = role === "viewer" || role === "standby";
      const demo = role === "demo";
      for (const local of [true, false, null]) for (const online of [true, false]) {
        for (const declaration of [cap, { ...cap, mediaTypes: [] }, { ...cap, inbox: false }, null]) {
          const snapshot = subtitlePermissions(demo ? "quarantined" : role, "tv", local, online, declaration);
          expect(snapshot.lookupMode).toBe(manager && local ? "local" :
            viewer && online && declaration?.mediaTypes.length ? "host" : "none");
          expect(snapshot.uploadMode).toBe(manager ? "local" : viewer ? online && declaration?.inbox ? "host" : "session" : "none");
          expect(snapshot.canConfigureSources).toBe(manager);
          const html = render(snapshot, "cinema", demo);
          expect(html.includes('data-act="setup-source"')).toBe(manager && local === false);
          expect(html).not.toContain("/settings?tab=drives");
          expect(html.includes("导入本地字幕")).toBe(manager || viewer);
          expect(html.includes("由主机查找")).toBe(snapshot.lookupMode === "host");
          expect(html.includes("设为默认")).toBe(manager || viewer);
          expect(html.includes("删除字幕")).toBe(manager);
          expect(html).not.toContain("<details");
          expect(html).not.toMatch(/用在哪儿|仅本机播放|交给主机|字幕操作身份|预演条件|试用示例文件|模拟恢复|本机影视资料|本机已缓存/);
          expect(render(snapshot, "drive", demo)).not.toContain("删除字幕");
          if (viewer) expect(render(snapshot, "session")).toContain("删除字幕");
        }
      }
    });

  it("does not let an unrelated viewer configuration or local label change a host or session decision", () => {
    fc.assert(fc.property(fc.constantFrom("viewer" as const, "standby" as const), fc.boolean(), fc.boolean(),
      fc.boolean(), fc.boolean(), (role, local, online, supports, inbox) => {
        const announcement = supports ? { ...cap, inbox } : null;
        const state = subtitlePermissions(role, "tv", local, online, announcement);
        expect(state).toEqual(subtitlePermissions(role, "tv", !local, online, announcement));
        expect(render(state, "local")).not.toMatch(/settings\?|连接来源|删除字幕/);
        expect(state.uploadMode).toBe(online && supports && inbox ? "host" : "session");
      }), { numRuns: 80 });
  });

  it("treats a text-v1 connector without separate assrt/subdl tokens as ready (never unconfigured)", () => {
    const connectorOnly = {
      connectors: [
        {
          connectorId: "conn_1",
          configRev: 1,
          baseUrl: "http://127.0.0.1:8787",
          expectedOrigin: "http://127.0.0.1:8787",
          query: { types: ["tv" as const, "anime" as const] },
        },
      ],
    };
    expect(supportsSubtitleType(connectorOnly, "tv")).toBe(true);
    expect(supportsSubtitleType(connectorOnly, "anime")).toBe(true);
    expect(supportsSubtitleType(connectorOnly, "movie")).toBe(false);
    const snapshot = subtitlePermissions("host", "tv", supportsSubtitleType(connectorOnly, "tv"));
    expect(snapshot.availability).toBe("ready");
    expect(snapshot.lookupMode).toBe("local");
    const html = render(snapshot, "cinema");
    expect(html).toContain("在线查找");
    expect(html).not.toContain('data-act="setup-source"');
  });

  it("keeps viewer upload to host inbox alive when host has no search source", () => {
    const inboxOnly = subtitlePermissions("viewer", "tv", false, true, {
      ...cap,
      mediaTypes: [],
      inbox: true,
    });
    expect(inboxOnly.availability).toBe("unconfigured");
    expect(inboxOnly.lookupMode).toBe("none");
    expect(inboxOnly.uploadMode).toBe("host");
    const html = render(inboxOnly, "cinema");
    expect(html).toContain("导入本地字幕");
    expect(html).toContain("默认加入影院");
    expect(html).not.toContain('data-act="setup-source"');
    expect(html).not.toContain("/settings?tab=drives");
  });

  it("never labels unconfirmed local host subtitles as 影院共享 (B2 & M2)", () => {
    const hostCap = subtitlePermissions("host", "tv", true);
    const pendingHtml = render(hostCap, "local", false, true);
    expect(pendingHtml).toContain("本机可用 · 待同步");
    expect(pendingHtml).not.toContain("影院共享");
    expect(render(hostCap, "local", false, false)).toContain("本地字幕");
    expect(render(hostCap, "local", false, false)).not.toContain("影院共享");
    expect(render(hostCap, "cinema", false, false)).toContain("影院共享");

    const expectedKey = "subtitle:tv:42:1:S01E01:" + "a".repeat(64);
    const validEnvelope = JSON.stringify({
      logicalKey: expectedKey,
      deleted: false,
      payload: { file_name: "ok.srt", sha256: "a".repeat(64) },
    });
    expect(isConfirmedSubtitleEnvelope({ remoteRev: 1, localHash: "h1", pushedHash: "h1", envelopeJson: validEnvelope }, expectedKey)).toBe(true);
    expect(isConfirmedSubtitleEnvelope({ remoteRev: 0, localHash: "h1", pushedHash: "h1", envelopeJson: validEnvelope }, expectedKey)).toBe(false);
    expect(isConfirmedSubtitleEnvelope({ remoteRev: 1, localHash: "h2", pushedHash: "h1", envelopeJson: validEnvelope }, expectedKey)).toBe(false);
    expect(isConfirmedSubtitleEnvelope({ remoteRev: 1, localHash: "h1", pushedHash: "h1", envelopeJson: '{"deleted":false}' }, expectedKey)).toBe(false);
    expect(isConfirmedSubtitleEnvelope({
      remoteRev: 1, localHash: "h1", pushedHash: "h1",
      envelopeJson: JSON.stringify({ logicalKey: "subtitle:other", deleted: false, payload: { file_name: "x.srt" } }),
    }, expectedKey)).toBe(false);
    expect(isConfirmedSubtitleEnvelope({
      remoteRev: 1, localHash: "h1", pushedHash: "h1",
      envelopeJson: JSON.stringify({ logicalKey: expectedKey, deleted: false, payload: {} }),
    }, expectedKey)).toBe(false);
    expect(isConfirmedSubtitleEnvelope({
      remoteRev: 1, localHash: "h1", pushedHash: "h1",
      envelopeJson: JSON.stringify({ logicalKey: expectedKey, deleted: true, payload: { file_name: "x.srt" } }),
    }, expectedKey)).toBe(false);
  });
});

it("binds valid movie and episode coordinates, author, epoch and TTL across request and reply", () => {
  fc.assert(fc.property(fc.constantFrom("movie" as const, "tv" as const, "anime" as const), fc.integer({ min: 0, max: 99 }),
    fc.integer({ min: 1, max: 9999 }), fc.integer({ min: 1, max: 65_000 }), (mediaType, season, episode, ttl) => {
      const movie = mediaType === "movie";
      const code = "S" + String(season).padStart(2, "0") + "E" + String(episode).padStart(2, "0");
      const q: SubtitleQuery = { ...host, slot: viewer, op: "search", query: "真实标题", tmdbId: 42, mediaType,
        seasonNumber: movie ? 0 : season, episodeCode: movie ? "MOVIE" : code, requestId: installationNonce(), deadline: now + ttl };
      expect(validSubtitleTarget(q)).toBe(true);
      expect(validSubtitleTarget({ ...q, seasonNumber: q.seasonNumber + 1 })).toBe(false);
      expect(validSubtitleTarget({ ...q, episodeCode: movie ? code : "MOVIE" })).toBe(false);
      expect(parseSubtitleQuery(envelope(q), host, viewer, now)).toEqual(q);
      expect(parseSubtitleQuery(envelope(q), host, viewer, q.deadline)).toBeNull();
      expect(parseSubtitleQuery(envelope(q), host, host.hostId, now)).toBeNull();
      expect(parseSubtitleQuery(envelope({ ...q, query: " " }), host, viewer, now)).toBeNull();
      const reply = { ...subtitleRequest(q), status: "candidates", candidates: [], expiresAt: now + 30_000 };
      expect(parseSubtitleAnswer(envelope(reply), q, now)).toEqual(reply);
      for (const wrong of [{ hostEpoch: host.hostEpoch + 1 }, { incarnation: "wrong" }, { hostId: installationNonce() }]) {
        expect(parseSubtitleDeclaration(envelope(cap), { ...host, ...wrong }, now)).toBeNull();
        expect(parseSubtitleQuery(envelope(q), { ...host, ...wrong }, viewer, now)).toBeNull();
        expect(parseSubtitleAnswer(envelope({ ...reply, ...wrong }), q, now)).toBeNull();
      }
      expect(parseSubtitleAnswer(envelope({ ...reply, externalId: "private" }), q, now)).toBeNull();
      expect(parseSubtitleAnswer(envelope({ ...reply, expiresAt: now }), q, now)).toBeNull();
    }), { numRuns: 100 });
});
