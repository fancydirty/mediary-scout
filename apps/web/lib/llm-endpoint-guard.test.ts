import { describe, expect, it } from "vitest";
import { validatePushChannelInput } from "./llm-endpoint-guard";

describe("serverchan SendKey validation", () => {
  it("rejects whitespace and URL path/query/fragment injection characters", async () => {
    for (const value of ["bad key", "bad\tkey", "a/b", "a..b", "a?b", "a#b"]) {
      expect(await validatePushChannelInput("serverchan", value, { isOwner: true, strictDns: true })).toMatchObject({ ok: false });
    }
  });
  it("accepts a normal SendKey and allows an empty optional value", async () => {
    expect(await validatePushChannelInput("serverchan", "SCT123456789", { isOwner: false, strictDns: true })).toEqual({ ok: true });
    expect(await validatePushChannelInput("serverchan", "", { isOwner: false, strictDns: true })).toEqual({ ok: true });
  });
});
