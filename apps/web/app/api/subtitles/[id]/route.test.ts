import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  encodeDriveSubtitleId,
  type ConnectedStorage,
  type EpisodeCopy,
  type LocalSubtitle,
  type TrackedSeasonState,
} from "@media-track/workflow";

let currentAccountId = "acct_default";
let demoMode = false;
let agentTokenValid = false;
let remoteRequest = false;
let storedRecord: LocalSubtitle | null = null;
const recordsById = new Map<string, LocalSubtitle>();
let storedBytes: Buffer | null = null;
let driveSubtitleBytes: Buffer | null = null;
let mockStorages: ConnectedStorage[] = [];
let mockTrackedStates: TrackedSeasonState[] = [];
let mockEpisodeCopies: EpisodeCopy[] = [];
let settingDelayMs = 0;
let supportsAccountSettings = true;
const accountSettings = new Map<string, string>();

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

vi.mock("../../../../lib/agent-api/auth", () => ({
  verifyAgentApiToken: async () => agentTokenValid,
}));

vi.mock("../../../../lib/virtual-emby-proxy", () => ({
  getDownloadLinkCache: () => ({}),
  getVirtualEmbyCatalogCache: () => ({ invalidate: () => undefined }),
  listCachedDriveDirectoryTree: async () => [],
  resolveCachedDriveDownloadLink: async ({ storage, fileId }: { storage: ConnectedStorage; fileId: string }) => ({
    url: `https://cdn.drive.example/${storage.id}/${fileId}`,
    headers: {},
    supportsRedirect: storage.provider !== "quark" && storage.provider !== "uc",
  }),
  streamProxiedSubtitle: async () =>
    driveSubtitleBytes
      ? new Response(new Uint8Array(driveSubtitleBytes), { status: 200 })
      : new Response("not found", { status: 404 }),
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => currentAccountId,
  isRemoteRequest: () => remoteRequest,
  getWorkflowRepository: () => {
    const base = {
      getLocalSubtitleById: async ({ id }: { accountId: string; id: string }) =>
        recordsById.has(id) ? (recordsById.get(id) ?? null) : storedRecord,
      listConnectedStorages: async (acct: string) => mockStorages.filter((s) => s.accountId === acct),
      listTrackedSeasonStates: async ({ accountId }: { accountId: string }) =>
        mockTrackedStates.filter((st) => st.accountId === accountId),
      listEpisodeCopiesForSeasons: async (ids: readonly string[]) =>
        mockEpisodeCopies.filter((c) => ids.includes(c.trackedSeasonId)),
    };
    if (!supportsAccountSettings) {
      return base;
    }
    return {
      ...base,
      getAccountSetting: async (acct: string, key: string) => {
        if (settingDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, settingDelayMs));
        }
        return accountSettings.get(`${acct}::${key}`) ?? null;
      },
      setAccountSetting: async (acct: string, key: string, value: string) => {
        if (settingDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, settingDelayMs));
        }
        accountSettings.set(`${acct}::${key}`, value);
      },
    };
  },
}));

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    readLocalSubtitleFile: async () => storedBytes,
    deleteLocalSubtitleFileAndRecord: async ({ id }: { id: string }) => {
      if (recordsById.has(id)) {
        const deleted = recordsById.get(id) ?? null;
        recordsById.delete(id);
        return deleted;
      }
      const deleted = storedRecord;
      if (storedRecord?.id === id) {
        storedRecord = null;
      }
      return deleted;
    },
  };
});

import { DELETE, GET, PATCH } from "./route";

const VALID_ID = "lsub_0123456789abcdef01234567";
const LEGACY_GB18030_SRT = Buffer.from(
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300abcf2cce5d6d0cec4d7d6c4bbb2e2cad4a3acbbb6d3adc0b4b5bdcbbdc8cbd3b0d4bab2a5b7c5b8dfc7e5d3b0c6aca1a30a",
  "hex",
);

describe("GET / DELETE /api/subtitles/[id] (M1 + M5 hardened)", () => {
  beforeEach(() => {
    currentAccountId = "acct_default";
    demoMode = false;
    agentTokenValid = false;
    remoteRequest = false;
    driveSubtitleBytes = null;
    mockStorages = [];
    mockTrackedStates = [];
    mockEpisodeCopies = [];
    settingDelayMs = 0;
    supportsAccountSettings = true;
    recordsById.clear();
    accountSettings.clear();
    storedRecord = {
      id: VALID_ID,
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeCode: "",
      fileName: "interstellar.chs.ass",
      ext: "ass",
      codec: "ass",
      language: "chi",
      title: "简中特效",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 120,
      sha256: "deadbeef12345678",
      storageKey: "acct_default/deadbeef.ass",
      source: "assrt",
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    storedBytes = Buffer.from(
      [
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize",
        'Style: Default,Noto";background:url(https://evil.test),48',
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        "Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\\fsp2}星际穿越对白",
      ].join("\n"),
      "utf8",
    );
  });

  it("serves sanitized ASS (?format=ass), WebVTT (?format=vtt), ETag 304 (weak & comma list), and CSP sandbox", async () => {
    const reqAss = new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=ass`);
    const resAss = await GET(reqAss, { params: Promise.resolve({ id: VALID_ID }) });
    expect(resAss.status).toBe(200);
    expect(resAss.headers.get("content-type")).toBe("text/x-ssa; charset=utf-8");
    expect(resAss.headers.get("content-security-policy")).toBe("sandbox");
    const etag = resAss.headers.get("etag");
    expect(etag).toBe('"v2-deadbeef12345678-ass"');
    // Legacy unversioned ETag must NOT get 304 (busts pre-fix cached responses)
    const reqLegacy = new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=ass`, {
      headers: { "if-none-match": '"deadbeef12345678-ass"' },
    });
    const resLegacy = await GET(reqLegacy, { params: Promise.resolve({ id: VALID_ID }) });
    expect(resLegacy.status).toBe(200);
    const assText = await resAss.text();
    expect(assText).not.toContain("url(");
    expect(assText).toContain("星际穿越对白");

    // Conditional ETag -> 304 for exact, weak, and RFC 9110 comma-separated list
    const req304 = new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=ass`, {
      headers: { "if-none-match": `"other-tag", W/${etag!}` },
    });
    const res304 = await GET(req304, { params: Promise.resolve({ id: VALID_ID }) });
    expect(res304.status).toBe(304);

    // WebVTT conversion preserves {\fsp2} dialogue
    const reqVtt = new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=vtt`);
    const resVtt = await GET(reqVtt, { params: Promise.resolve({ id: VALID_ID }) });
    expect(resVtt.status).toBe(200);
    expect(resVtt.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
    expect(await resVtt.text()).toContain("星际穿越对白");
  });

  it("self-heals legacy non-UTF-8 GB18030 SRT files on disk and rejects ?format=ass on .srt with 415", async () => {
    storedRecord = { ...storedRecord!, ext: "srt", codec: "subrip", fileName: "legacy.srt" };
    storedBytes = LEGACY_GB18030_SRT;

    const vttRes = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=vtt`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(vttRes.status).toBe(200);
    expect(await vttRes.text()).toContain("简体中文字幕测试");

    const assOnSrt = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=ass`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(assOnSrt.status).toBe(415);
  });

  it("validates format allowlist (prevents ETag injection), ID regex, 404, 401, and 403 demo/CSRF", async () => {
    const badFormat = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=vtt%0d%0aX-Injected:1`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(badFormat.status).toBe(400);

    const badId = await GET(
      new NextRequest("http://localhost:3300/api/subtitles/not-valid"),
      { params: Promise.resolve({ id: "not-valid" }) },
    );
    expect(badId.status).toBe(400);

    storedRecord = null;
    const missingRecord = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(missingRecord.status).toBe(404);

    storedRecord = {
      id: VALID_ID,
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeCode: "",
      fileName: "a.srt",
      ext: "srt",
      codec: "subrip",
      language: "chi",
      title: "中字",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 10,
      sha256: "deadbeef12345678",
      storageKey: "acct_default/missing.srt",
      source: "upload",
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    storedBytes = null;
    const missingDisk = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(missingDisk.status).toBe(404);

    // Unauthenticated GET returns 401
    currentAccountId = "acct_unauthenticated";
    const unauth = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(unauth.status).toBe(401);

    // Demo mode DELETE returns 403
    currentAccountId = "acct_default";
    demoMode = true;
    const demoDel = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "DELETE",
        headers: { origin: "http://localhost:3300", host: "localhost:3300", "sec-fetch-site": "same-origin" },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(demoDel.status).toBe(403);

    // Cross-origin DELETE returns 403; same-origin DELETE succeeds with 200
    demoMode = false;
    const csrfDel = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "DELETE",
        headers: { origin: "https://evil.example", host: "localhost:3300", "sec-fetch-site": "cross-site" },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(csrfDel.status).toBe(403);

    const okDel = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "DELETE",
        headers: { origin: "http://localhost:3300", host: "localhost:3300", "sec-fetch-site": "same-origin" },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(okDel.status).toBe(200);
  });

  it("allows read-only Bearer auth on GET (for Desktop mpv) while rejecting DELETE without browser session", async () => {
    currentAccountId = "acct_unauthenticated";
    agentTokenValid = true;
    storedRecord = { ...storedRecord!, ext: "sup", fileName: "movie.sup" };
    storedBytes = Buffer.from([0x50, 0x47, 0x00, 0x01]);

    const getRes = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        headers: { authorization: "Bearer desktop_token" },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(getRes.headers.get("content-disposition")).toContain("movie.sup");

    const supVtt = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}?format=vtt`, {
        headers: { authorization: "Bearer desktop_token" },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(supVtt.status).toBe(415);

    const delRes = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "DELETE",
        headers: {
          authorization: "Bearer desktop_token",
          origin: "http://localhost:3300",
          host: "localhost:3300",
          "sec-fetch-site": "same-origin",
        },
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(delRes.status).toBe(401);
  });

  it("PATCH persists cross-device default subtitle in account_settings, supports unsetting, enforces CSRF/demo/auth, and DELETE cleans up saved default", async () => {
    storedRecord = {
      ...storedRecord!,
      mediaType: "tv",
      tmdbId: 1399,
      seasonNumber: 1,
      episodeCode: "S01E02",
    };
    const settingKey = "acct_default::subtitle_defaults:tv:1399";
    // Pre-seed another episode's default to prove surgical per-scope updates
    accountSettings.set(settingKey, JSON.stringify({ "1:E01": "lsub_other0000000000000000" }));

    const sameOriginHeaders = {
      origin: "http://localhost:3300",
      host: "localhost:3300",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    // 1. CSRF rejected
    const csrfRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: {
          origin: "https://evil.example",
          host: "localhost:3300",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(csrfRes.status).toBe(403);

    // 2. Demo mode rejected
    demoMode = true;
    const demoRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(demoRes.status).toBe(403);
    demoMode = false;

    // 3. Valid PATCH persists default for 1:E02 while preserving 1:E01
    const patchRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toEqual({ ok: true, id: VALID_ID, isDefault: true });
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({
      "1:E01": "lsub_other0000000000000000",
      "1:E02": VALID_ID,
    });

    // 4. DELETE removes the deleted subtitle's default entry while keeping 1:E01 intact
    const delRes = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "DELETE",
        headers: sameOriginHeaders,
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(delRes.status).toBe(200);
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({
      "1:E01": "lsub_other0000000000000000",
    });

    // 5. PATCH { isDefault: false } unsets default cleanly (re-seed record after DELETE above)
    storedRecord = {
      id: VALID_ID,
      accountId: "acct_default",
      tmdbId: 1399,
      mediaType: "tv",
      seasonNumber: 1,
      episodeCode: "S01E02",
      fileName: "interstellar.chs.ass",
      ext: "ass",
      codec: "ass",
      language: "chi",
      title: "简中特效",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 120,
      sha256: "deadbeef12345678",
      storageKey: "acct_default/deadbeef.ass",
      source: "assrt",
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    accountSettings.set(
      settingKey,
      JSON.stringify({ "1:E01": "lsub_other0000000000000000", "1:E02": VALID_ID }),
    );
    const unsetRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: false }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(unsetRes.status).toBe(200);
    expect(await unsetRes.json()).toEqual({ ok: true, id: VALID_ID, isDefault: false });
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({
      "1:E01": "lsub_other0000000000000000",
    });

    // 6. Missing record returns 404
    storedRecord = null;
    const missingRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(missingRes.status).toBe(404);
  });

  it("serializes concurrent PATCH and DELETE writes to subtitle_defaults so sibling episodes never clobber each other", async () => {
    const idEp1 = "lsub_111111111111111111111111";
    const idEp2 = "lsub_222222222222222222222222";
    const idEp3 = "lsub_333333333333333333333333";
    const base = {
      ...storedRecord!,
      mediaType: "tv" as const,
      tmdbId: 2468,
      seasonNumber: 1,
    };
    recordsById.set(idEp1, { ...base, id: idEp1, episodeCode: "S01E01" });
    recordsById.set(idEp2, { ...base, id: idEp2, episodeCode: "S01E02" });
    recordsById.set(idEp3, { ...base, id: idEp3, episodeCode: "S01E03" });

    const settingKey = "acct_default::subtitle_defaults:tv:2468";
    accountSettings.set(settingKey, JSON.stringify({ "1:E03": idEp3 }));
    settingDelayMs = 20;

    const sameOriginHeaders = {
      origin: "http://localhost:3300",
      host: "localhost:3300",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    // Fire two concurrent PATCHes (E01, E02) and one concurrent DELETE (E03) for the SAME show
    const [res1, res2, res3] = await Promise.all([
      PATCH(
        new NextRequest(`http://localhost:3300/api/subtitles/${idEp1}`, {
          method: "PATCH",
          headers: sameOriginHeaders,
          body: JSON.stringify({ isDefault: true }),
        }),
        { params: Promise.resolve({ id: idEp1 }) },
      ),
      PATCH(
        new NextRequest(`http://localhost:3300/api/subtitles/${idEp2}`, {
          method: "PATCH",
          headers: sameOriginHeaders,
          body: JSON.stringify({ isDefault: true }),
        }),
        { params: Promise.resolve({ id: idEp2 }) },
      ),
      DELETE(
        new NextRequest(`http://localhost:3300/api/subtitles/${idEp3}`, {
          method: "DELETE",
          headers: sameOriginHeaders,
        }),
        { params: Promise.resolve({ id: idEp3 }) },
      ),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res3.status).toBe(200);
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({
      "1:E01": idEp1,
      "1:E02": idEp2,
    });
  });

  it("returns 501 when repository lacks account settings support, and rechecks existence inside lock so DELETE+PATCH never resurrects a deleted default", async () => {
    const sameOriginHeaders = {
      origin: "http://localhost:3300",
      host: "localhost:3300",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    supportsAccountSettings = false;
    const unsupportedRes = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${VALID_ID}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: VALID_ID }) },
    );
    expect(unsupportedRes.status).toBe(501);
    supportsAccountSettings = true;

    const targetId = "lsub_999999999999999999999999";
    const settingKey = "acct_default::subtitle_defaults:movie:157336";
    recordsById.set(targetId, { ...storedRecord!, id: targetId });
    storedRecord = null;
    accountSettings.set(settingKey, JSON.stringify({ "1:": targetId }));
    settingDelayMs = 25;

    // Start PATCH first so it passes the outer existence check before DELETE removes the row,
    // while DELETE acquires the lock first (PATCH waits for request.text()) or removes the row
    // before PATCH's lock-internal recheck runs -> deleted default is NEVER resurrected.
    const [patchRes, delRes] = await Promise.all([
      PATCH(
        new NextRequest(`http://localhost:3300/api/subtitles/${targetId}`, {
          method: "PATCH",
          headers: sameOriginHeaders,
          body: JSON.stringify({ isDefault: true }),
        }),
        { params: Promise.resolve({ id: targetId }) },
      ),
      DELETE(
        new NextRequest(`http://localhost:3300/api/subtitles/${targetId}`, {
          method: "DELETE",
          headers: sameOriginHeaders,
        }),
        { params: Promise.resolve({ id: targetId }) },
      ),
    ]);

    expect(delRes.status).toBe(200);
    expect([200, 404]).toContain(patchRes.status);
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({});

    // Also deterministically verify lock-internal recheck when row vanishes right after outer check:
    const vanishId = "lsub_888888888888888888888888";
    recordsById.set(vanishId, {
      id: vanishId,
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeCode: "",
      fileName: "interstellar.chs.ass",
      ext: "ass",
      codec: "ass",
      language: "chi",
      title: "简中特效",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 120,
      sha256: "deadbeef12345678",
      storageKey: "acct_default/deadbeef.ass",
      source: "assrt",
      createdAt: "2026-11-30T00:00:00.000Z",
    });
    // Hold the lock with an overlapping DELETE on a sibling movie subtitle, delete vanishId mid-flight
    const siblingId = "lsub_777777777777777777777777";
    recordsById.set(siblingId, { ...recordsById.get(vanishId)!, id: siblingId });
    accountSettings.set(settingKey, JSON.stringify({ "1:": siblingId }));
    const holdDelete = DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${siblingId}`, {
        method: "DELETE",
        headers: sameOriginHeaders,
      }),
      { params: Promise.resolve({ id: siblingId }) },
    );
    const racingPatch = PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${vanishId}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: vanishId }) },
    );
    // Delete vanishId after PATCH enters the queue behind holdDelete
    await new Promise((resolve) => setTimeout(resolve, 5));
    recordsById.delete(vanishId);
    const [holdRes, raceRes] = await Promise.all([holdDelete, racingPatch]);
    expect(holdRes.status).toBe(200);
    expect(raceRes.status).toBe(404);
    expect(JSON.parse(accountSettings.get(settingKey)!)).toEqual({});
  });

  it("handles dsub_ drive subtitles end-to-end: GET (ASS/VTT, 404 ownership, 403 remote proxy-only), PATCH default, and DELETE 409", async () => {
    const sameOriginHeaders = {
      origin: "http://localhost:3300",
      host: "localhost:3300",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    mockStorages = [
      {
        id: "cs_115",
        accountId: "acct_default",
        provider: "pan115",
        providerUid: "u115",
        label: "115网盘",
        payload: { cookie: "UID=1" },
        rootCid: "root",
        moviesCid: "movies",
        tvCid: "tv",
        animeCid: "anime",
        status: "active",
        frozenReason: null,
        frozenAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "cs_quark",
        accountId: "acct_default",
        provider: "quark",
        providerUid: "uqk",
        label: "夸克网盘",
        payload: { cookie: "__pus=1" },
        rootCid: "root",
        moviesCid: "movies",
        tvCid: "tv",
        animeCid: "anime",
        status: "active",
        frozenReason: null,
        frozenAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    mockTrackedStates = [
      {
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        title: {
          id: "tmdb_anime_14223",
          tmdbId: 14223,
          type: "anime",
          title: "机动战士高达00",
          originalTitle: "機動戦士ガンダム00",
          year: 2007,
          aliases: [],
        },
        season: {
          id: "tmdb_anime_14223_s1",
          mediaTitleId: "tmdb_anime_14223",
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "1080p",
          storageDirectoryId: "dir_g00",
          totalEpisodes: 25,
          latestAiredEpisode: 25,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: "tmdb_anime_14223_s1",
            episodeCode: "S01E01",
            title: "天人",
            airDate: "2007-10-06",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["184467440737095501"],
          },
        ],
      },
      {
        accountId: "acct_default",
        connectedStorageId: "cs_quark",
        title: {
          id: "tmdb_movie_550",
          tmdbId: 550,
          type: "movie",
          title: "搏击俱乐部",
          originalTitle: "Fight Club",
          year: 1999,
          aliases: [],
        },
        season: {
          id: "tmdb_movie_550_movie",
          mediaTitleId: "tmdb_movie_550",
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: "dir_fc_qk",
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: "tmdb_movie_550_movie",
            episodeCode: "S01E01",
            title: "搏击俱乐部",
            airDate: "1999-10-15",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["184467440737095599"],
          },
        ],
      },
    ];
    mockEpisodeCopies = [
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["184467440737095501"],
        sizeBytes: 1_200_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [
          { fileId: "184467440737095502", name: "[DBD-Raws][高达00][01].sc.ass", sizeBytes: 85_000 },
        ],
      },
      {
        trackedSeasonId: "tmdb_movie_550_movie",
        episodeCode: "S01E01",
        storageId: "cs_quark",
        fileIds: ["184467440737095599"],
        sizeBytes: 15_000_000_000,
        quality: "4K",
        runId: "r2",
        recordedAt: "2026-12-01T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [
          { fileId: "184467440737095600", name: "FightClub.chs.srt", sizeBytes: 50_000 },
        ],
      },
    ];
    driveSubtitleBytes = storedBytes;

    const dsub115 = encodeDriveSubtitleId({
      v: 1,
      i: "ep_an_14223_1_1",
      s: "cs_115",
      m: "184467440737095501",
      f: "184467440737095502",
    });
    const dsubQuark = encodeDriveSubtitleId({
      v: 1,
      i: "mov_550",
      s: "cs_quark",
      m: "184467440737095599",
      f: "184467440737095600",
    });
    const dsubForeignSub = encodeDriveSubtitleId({
      v: 1,
      i: "ep_an_14223_1_1",
      s: "cs_115",
      m: "184467440737095501",
      f: "184467440737099999",
    });

    // 1. GET ?format=ass sanitizes ASS & ?format=vtt converts to WebVTT
    const getAss = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsub115}?format=ass`),
      { params: Promise.resolve({ id: dsub115 }) },
    );
    expect(getAss.status).toBe(200);
    const assOut = await getAss.text();
    expect(assOut).not.toContain("url(");
    expect(assOut).toContain("星际穿越对白");

    const getVtt = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsub115}?format=vtt`),
      { params: Promise.resolve({ id: dsub115 }) },
    );
    expect(getVtt.status).toBe(200);
    expect(await getVtt.text()).toContain("WEBVTT");

    // 2. Ownership check: subtitle ID not attached to copy -> 404; another account -> 404
    const wrongSubRes = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsubForeignSub}?format=vtt`),
      { params: Promise.resolve({ id: dsubForeignSub }) },
    );
    expect(wrongSubRes.status).toBe(404);

    currentAccountId = "acct_other";
    const otherAcctRes = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsub115}?format=vtt`),
      { params: Promise.resolve({ id: dsub115 }) },
    );
    expect(otherAcctRes.status).toBe(404);
    currentAccountId = "acct_default";

    // 3. Remote request on proxy-only drive (Quark) -> 403
    remoteRequest = true;
    const remoteQuarkRes = await GET(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsubQuark}?format=vtt`),
      { params: Promise.resolve({ id: dsubQuark }) },
    );
    expect(remoteQuarkRes.status).toBe(403);
    remoteRequest = false;

    // 4. PATCH sets default dsub_ in account_settings; non-owned dsub_ -> 404
    const patchOk = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsub115}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: dsub115 }) },
    );
    expect(patchOk.status).toBe(200);
    expect(JSON.parse(accountSettings.get("acct_default::subtitle_defaults:anime:14223")!)).toEqual({
      "1:E01": dsub115,
    });

    const patchForeign = await PATCH(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsubForeignSub}`, {
        method: "PATCH",
        headers: sameOriginHeaders,
        body: JSON.stringify({ isDefault: true }),
      }),
      { params: Promise.resolve({ id: dsubForeignSub }) },
    );
    expect(patchForeign.status).toBe(404);

    // 5. DELETE on valid dsub_ -> 409
    const delDsub = await DELETE(
      new NextRequest(`http://localhost:3300/api/subtitles/${dsub115}`, {
        method: "DELETE",
        headers: sameOriginHeaders,
      }),
      { params: Promise.resolve({ id: dsub115 }) },
    );
    expect(delDsub.status).toBe(409);
    expect(await delDsub.json()).toEqual({ error: "网盘随片字幕请在网盘中管理" });
  });
});
