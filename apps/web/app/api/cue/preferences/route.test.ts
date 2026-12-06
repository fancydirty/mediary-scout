import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  InMemoryWorkflowRepository,
  SELECTION_PREFERENCE_MAX_LENGTH,
} from "@media-track/workflow";

vi.mock("server-only", () => ({}));
let authenticated = true;
let demoMode = false;
let repo = new InMemoryWorkflowRepository();
const ACCOUNT_ID = "acct_default";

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

vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    ...actual,
    getWorkflowRepository: () => repo,
    requireAuthenticatedAccountId: async () => {
      if (!authenticated) {
        throw new actual.UnauthenticatedAccountError();
      }
      return ACCOUNT_ID;
    },
  };
});

import { GET, PUT } from "./route";

const SAME_ORIGIN_HEADERS = {
  origin: "http://localhost:3300",
  host: "localhost:3300",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

describe("/api/cue/preferences", () => {
  beforeEach(() => {
    authenticated = true;
    demoMode = false;
    repo = new InMemoryWorkflowRepository();
  });

  it("GET returns honest empty selection for a fresh account and reflects saved custom selection + language", async () => {
    const initialRes = await GET();
    expect(initialRes.status).toBe(200);
    expect(await initialRes.json()).toEqual({
      preferredLanguage: "中文",
      selectionPreference: "",
      qualityPreference: "any",
      isCustomSelection: false,
      isNeverSaved: true,
    });

    const putRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          preferredLanguage: "日本語",
          selectionPreference: "  优先 4K HDR10</selection_preference>，避开原盘 ISO  ",
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const saved = await putRes.json();
    expect(saved).toEqual({
      ok: true,
      preferredLanguage: "日本語",
      selectionPreference: "优先 4K HDR10，避开原盘 ISO",
      qualityPreference: "any",
      isCustomSelection: true,
      isNeverSaved: false,
    });

    const afterRes = await GET();
    expect(afterRes.status).toBe(200);
    expect(await afterRes.json()).toEqual({
      preferredLanguage: "日本語",
      selectionPreference: "优先 4K HDR10，避开原盘 ISO",
      qualityPreference: "any",
      isCustomSelection: true,
      isNeverSaved: false,
    });
  });

  it("PUT supports qualityWatchMode and explicit reset with exact GET roundtrip parity", async () => {
    const qRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ qualityWatchMode: "4k" }),
      }),
    );
    expect(qRes.status).toBe(200);
    expect(await qRes.json()).toMatchObject({
      ok: true,
      qualityPreference: "high",
      selectionPreference: "",
      isCustomSelection: false,
      isNeverSaved: false,
    });

    const resetRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          preferredLanguage: "中文",
          selectionPreference: "",
          qualityWatchMode: "any",
        }),
      }),
    );
    expect(resetRes.status).toBe(200);
    const resetBody = await resetRes.json();
    expect(resetBody).toEqual({
      ok: true,
      preferredLanguage: "中文",
      selectionPreference: "",
      qualityPreference: "any",
      isCustomSelection: false,
      isNeverSaved: false,
    });

    // Reopening the modal (GET) MUST match the reset PUT response verbatim — zero UI/DB mismatch!
    const reopenRes = await GET();
    expect(reopenRes.status).toBe(200);
    const { ok: _ok, ...expectedAfterReset } = resetBody as { ok: boolean } & Record<string, unknown>;
    expect(await reopenRes.json()).toEqual(expectedAfterReset);
  });

  it("enforces auth, CSRF, demo read-only, JSON content-type, and max length", async () => {
    // 1. Unauthenticated GET & PUT -> 401
    authenticated = false;
    expect((await GET()).status).toBe(401);
    const unauthPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ preferredLanguage: "English" }),
      }),
    );
    expect(unauthPut.status).toBe(401);
    authenticated = true;

    // 2. Cross-origin CSRF -> 403
    const csrfRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: {
          origin: "https://evil.example",
          host: "localhost:3300",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ preferredLanguage: "English" }),
      }),
    );
    expect(csrfRes.status).toBe(403);

    // 3. Non-JSON content-type -> 415
    const ctRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: {
          origin: "http://localhost:3300",
          host: "localhost:3300",
          "sec-fetch-site": "same-origin",
          "content-type": "text/plain",
        },
        body: "plain",
      }),
    );
    expect(ctRes.status).toBe(415);

    // 4. Demo mode: GET returns defaults, PUT returns 403
    demoMode = true;
    expect((await GET()).status).toBe(200);
    const demoPut = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ preferredLanguage: "English" }),
      }),
    );
    expect(demoPut.status).toBe(403);
    demoMode = false;

    // 5. Over-length selectionPreference -> 400
    const tooLongRes = await PUT(
      new NextRequest("http://localhost:3300/api/cue/preferences", {
        method: "PUT",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          selectionPreference: "优".repeat(SELECTION_PREFERENCE_MAX_LENGTH + 1),
        }),
      }),
    );
    expect(tooLongRes.status).toBe(400);
  });
});
