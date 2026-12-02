import { createHash } from "node:crypto";

export const VALID_CLIENT_MUSE_MESSAGE_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const MAX_CANONICAL_SUFFIX_LEN = 64;

export function museAccountIdTag(accountId: string): string {
  return createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 10);
}

export function museUserMessagePrefix(accountId: string): string {
  return `muse_u_${museAccountIdTag(accountId)}_`;
}

/**
 * Compute the deterministic account-scoped canonical ID for a client-supplied
 * Cue user message ID. Shared by both save (`POST /api/cue/chat`) and
 * surgical delete (`DELETE /api/cue/history?messageId=...`) so IDs longer than
 * 64 chars always resolve identically and stay bounded in length.
 */
export function canonicalizeClientMuseUserMessageId(accountId: string, rawClientId: string): string {
  const prefix = museUserMessagePrefix(accountId);
  const cleaned = rawClientId.trim();
  const maxTotalLen = prefix.length + MAX_CANONICAL_SUFFIX_LEN;
  if (cleaned.startsWith(prefix)) {
    if (cleaned.length <= maxTotalLen) {
      return cleaned;
    }
    const unprefixed = cleaned.slice(prefix.length);
    const suffixHash = createHash("sha256").update(unprefixed).digest("hex").slice(0, 12);
    return `${prefix}${unprefixed.slice(0, 51)}_${suffixHash}`;
  }
  if (cleaned.length <= MAX_CANONICAL_SUFFIX_LEN) {
    return `${prefix}${cleaned}`;
  }
  const suffixHash = createHash("sha256").update(cleaned).digest("hex").slice(0, 12);
  return `${prefix}${cleaned.slice(0, 51)}_${suffixHash}`;
}

export {
  VALID_CLIENT_MUSE_MESSAGE_ID_RE as VALID_CLIENT_CUE_MESSAGE_ID_RE,
  museAccountIdTag as cueAccountIdTag,
  museUserMessagePrefix as cueUserMessagePrefix,
  canonicalizeClientMuseUserMessageId as canonicalizeClientCueUserMessageId,
};
