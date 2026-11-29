import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { LocalSubtitle } from "@media-track/workflow";

let currentAccountId = "acct_default";
let demoMode = false;
let agentTokenValid = false;
let storedRecord: LocalSubtitle | null = null;
let storedBytes: Buffer | null = null;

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

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => currentAccountId,
  getWorkflowRepository: () => ({
    getLocalSubtitleById: async () => storedRecord,
  }),
}));

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    readLocalSubtitleFile: async () => storedBytes,
    deleteLocalSubtitleFileAndRecord: async () => storedRecord,
  };
});

import { DELETE, GET } from "./route";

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
    expect(etag).toBe('"deadbeef12345678-ass"');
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
});
