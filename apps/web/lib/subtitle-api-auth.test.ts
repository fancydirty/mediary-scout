import { describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("./demo-mode", () => ({
  isDemoMode: () => false,
}));
vi.mock("./workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default",
}));

import {
  parseAllowedSeasons,
  parseSeasonNumber,
  requireSubtitleApiAuth,
} from "./subtitle-api-auth";

function makeNextReq(headers: Record<string, string>): NextRequest {
  return { headers: new Headers(headers) } as unknown as NextRequest;
}

describe("subtitle-api-auth", () => {
  it("parses season numbers including 0 (movies/specials) and rejects negative or non-integer values", () => {
    expect(parseSeasonNumber(0)).toBe(0);
    expect(parseSeasonNumber("0")).toBe(0);
    expect(parseSeasonNumber("12")).toBe(12);
    expect(parseSeasonNumber(-1)).toBeNull();
    expect(parseSeasonNumber("1.5")).toBeNull();
    expect(parseSeasonNumber("abc")).toBeNull();
    expect(parseSeasonNumber("")).toBeNull();
  });

  it("strictly validates allowedSeasons instead of silently dropping malformed items", () => {
    expect(parseAllowedSeasons(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseAllowedSeasons("")).toEqual({ ok: true, value: undefined });
    expect(parseAllowedSeasons("2, 0, 1, 2")).toEqual({ ok: true, value: [0, 1, 2] });
    expect(parseAllowedSeasons([3, 1, 3])).toEqual({ ok: true, value: [1, 3] });
    expect(parseAllowedSeasons("1,bad")).toEqual({ ok: false });
    expect(parseAllowedSeasons([1, -2])).toEqual({ ok: false });
    expect(parseAllowedSeasons({ bad: true })).toEqual({ ok: false });
  });

  it("fails closed on mutating requests lacking Origin, Referer, and Sec-Fetch-Site: same-origin", async () => {
    const missingHeaders = await requireSubtitleApiAuth(
      makeNextReq({ host: "app.example.com" }),
      { mutating: true },
    );
    expect(missingHeaders.ok).toBe(false);
    if (!missingHeaders.ok) expect(missingHeaders.response.status).toBe(403);

    const crossOrigin = await requireSubtitleApiAuth(
      makeNextReq({ host: "app.example.com", origin: "https://evil.example.com" }),
      { mutating: true },
    );
    expect(crossOrigin.ok).toBe(false);
    if (!crossOrigin.ok) expect(crossOrigin.response.status).toBe(403);

    const sameOrigin = await requireSubtitleApiAuth(
      makeNextReq({ host: "app.example.com", "x-forwarded-proto": "https", origin: "https://app.example.com" }),
      { mutating: true },
    );
    expect(sameOrigin).toEqual({ ok: true, accountId: "acct_default" });

    const fetchSiteOnly = await requireSubtitleApiAuth(
      makeNextReq({ host: "app.example.com", "sec-fetch-site": "same-origin" }),
      { mutating: true },
    );
    expect(fetchSiteOnly).toEqual({ ok: true, accountId: "acct_default" });
  });
});
