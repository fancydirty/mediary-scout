import { describe, expect, it } from "vitest";
import {
  VALID_CLIENT_MUSE_MESSAGE_ID_RE,
  canonicalizeClientMuseUserMessageId,
  museUserMessagePrefix,
} from "./message-id";

describe("canonicalizeClientMuseUserMessageId", () => {
  it("scopes <=64 char IDs by account hash and stays idempotent when already prefixed", () => {
    const prefix = museUserMessagePrefix("acct_alpha");
    const canonical = canonicalizeClientMuseUserMessageId("acct_alpha", "client_msg_123");
    expect(canonical).toBe(`${prefix}client_msg_123`);
    expect(VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(canonical)).toBe(true);
    expect(canonicalizeClientMuseUserMessageId("acct_alpha", canonical)).toBe(canonical);
    expect(canonicalizeClientMuseUserMessageId("acct_beta", "client_msg_123")).not.toBe(canonical);
  });

  it("accepts and stays idempotent for 63-80 char client IDs echoed back after canonicalization", () => {
    const prefix = museUserMessagePrefix("acct_default");
    for (const len of [63, 64, 72, 80]) {
      const raw = `m_${"k".repeat(len - 2)}`;
      expect(raw.length).toBe(len);
      expect(VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(raw)).toBe(true);
      const canonical = canonicalizeClientMuseUserMessageId("acct_default", raw);
      expect(canonical.length).toBeLessThanOrEqual(prefix.length + 64);
      expect(VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(canonical)).toBe(true);
      expect(canonicalizeClientMuseUserMessageId("acct_default", canonical)).toBe(canonical);
    }
  });

  it("canonicalizes >64 char client IDs deterministically without prefix collisions", () => {
    const shared64 = "a".repeat(64);
    const longA = `${shared64}_alpha01`;
    const longB = `${shared64}_beta002`;
    expect(longA.length).toBe(72);

    const idA1 = canonicalizeClientMuseUserMessageId("acct_default", longA);
    const idA2 = canonicalizeClientMuseUserMessageId("acct_default", longA);
    const idB = canonicalizeClientMuseUserMessageId("acct_default", longB);

    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
    expect(idA1.length).toBeLessThanOrEqual(museUserMessagePrefix("acct_default").length + 64);
    expect(VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(idA1)).toBe(true);
    expect(canonicalizeClientMuseUserMessageId("acct_default", idA1)).toBe(idA1);
  });

  it("bounds already-prefixed overlong IDs deterministically without collisions", () => {
    const prefix = museUserMessagePrefix("acct_default");
    const overlongA = `${prefix}${"z".repeat(64)}_one`;
    const overlongB = `${prefix}${"z".repeat(64)}_two`;
    expect(overlongA.length).toBeGreaterThan(prefix.length + 64);

    const boundedA = canonicalizeClientMuseUserMessageId("acct_default", overlongA);
    const boundedB = canonicalizeClientMuseUserMessageId("acct_default", overlongB);

    expect(boundedA.startsWith(prefix)).toBe(true);
    expect(boundedA.length).toBeLessThanOrEqual(prefix.length + 64);
    expect(VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(boundedA)).toBe(true);
    expect(boundedA).not.toBe(boundedB);
    // Matches the unprefixed canonicalization and is idempotent on re-entry
    expect(boundedA).toBe(canonicalizeClientMuseUserMessageId("acct_default", `${"z".repeat(64)}_one`));
    expect(canonicalizeClientMuseUserMessageId("acct_default", boundedA)).toBe(boundedA);
  });
});
