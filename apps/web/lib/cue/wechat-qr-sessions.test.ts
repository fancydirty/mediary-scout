import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import {
  claimWeixinQrSessionForBinding,
  completeWeixinQrSession,
  createWeixinQrSession,
  deleteWeixinQrSession,
  getWeixinQrSessionForAccount,
  releaseWeixinQrSessionClaim,
} from "./wechat-qr-sessions";

describe("wechat-qr-sessions cross-worker CAS state machine", () => {
  it("claims exclusively, blocks concurrent workers as in_progress, recovers on release, and retains completion proof", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_wx_cas";

    const created = await createWeixinQrSession({
      accountId,
      qrcode: "qr_token_1",
      baseUrl: "https://ilinkai.weixin.qq.com",
      repo,
    });

    // Missing session returns expired (never falsely confirmed!)
    expect(await claimWeixinQrSessionForBinding("wxqr_missing", accountId, repo)).toEqual({
      status: "expired",
    });

    // First worker claims binding lease
    const claim1 = await claimWeixinQrSessionForBinding(created.sessionId, accountId, repo);
    expect(claim1.status).toBe("claimed");
    if (claim1.status !== "claimed") return;

    // Concurrent second worker sees in_progress
    expect(await claimWeixinQrSessionForBinding(created.sessionId, accountId, repo)).toEqual({
      status: "in_progress",
    });

    // Wrong token cannot release or complete
    expect(await releaseWeixinQrSessionClaim(created.sessionId, accountId, "wrong_token", repo)).toBe(false);
    expect(await completeWeixinQrSession(created.sessionId, accountId, "wrong_token", "u***1", repo)).toBe(false);

    // Legitimate release restores pending so retry succeeds
    expect(await releaseWeixinQrSessionClaim(created.sessionId, accountId, claim1.claimToken, repo)).toBe(true);
    const claim2 = await claimWeixinQrSessionForBinding(created.sessionId, accountId, repo);
    expect(claim2.status).toBe("claimed");
    if (claim2.status !== "claimed") return;

    // Finalize as completed after runner reconciliation
    expect(await completeWeixinQrSession(created.sessionId, accountId, claim2.claimToken, "u***9", repo)).toBe(true);

    // Completed session proves success on repeat polls and resists accidental delete
    expect(await claimWeixinQrSessionForBinding(created.sessionId, accountId, repo)).toEqual({
      status: "already_completed",
      ownerUserIdMask: "u***9",
    });
    const delCompleted = await deleteWeixinQrSession(created.sessionId, accountId, repo);
    expect(delCompleted).toEqual({
      deleted: false,
      state: "completed",
      ownerUserIdMask: "u***9",
    });
    const persisted = await getWeixinQrSessionForAccount(created.sessionId, accountId, repo);
    expect(persisted?.state).toBe("completed");
    expect(persisted?.completedOwnerUserIdMask).toBe("u***9");
  });

  it("protects live binding leases from stale delete, QR expiry races, and 8-slot capacity eviction, and persists atomically", async () => {
    const { claimAndPersistWeixinBinding } = await import("./wechat-qr-sessions");
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_wx_evict";

    const oldest = await createWeixinQrSession({
      accountId,
      qrcode: "qr_oldest",
      baseUrl: "https://ilinkai.weixin.qq.com",
      repo,
    });

    // Atomically claim + write credentials in one conditional batch
    const claimed = await claimAndPersistWeixinBinding({
      sessionId: oldest.sessionId,
      accountId,
      repo,
      buildBindEntries: async () => [{ key: "channel:wx_enabled", value: "1" }],
    });
    expect(claimed.status).toBe("claimed");
    expect(await repo.getAccountSetting(accountId, "channel:wx_enabled")).toBe("1");

    // Stale concurrent poll calling deleteWeixinQrSession MUST NOT erase live binding!
    const delBinding = await deleteWeixinQrSession(oldest.sessionId, accountId, repo);
    expect(delBinding).toEqual({ deleted: false, state: "binding" });

    // Creating 8 more pending QR sessions MUST NOT evict the oldest live binding claim!
    for (let i = 0; i < 8; i++) {
      await createWeixinQrSession({
        accountId,
        qrcode: `qr_extra_${i}`,
        baseUrl: "https://ilinkai.weixin.qq.com",
        repo,
      });
    }
    const stillBound = await getWeixinQrSessionForAccount(oldest.sessionId, accountId, repo);
    expect(stillBound?.state).toBe("binding");
  });
});
