import { describe, expect, it } from "vitest";
import { classifyDriveBlock, classifyTransferBlock, isSystemicTransferBlockMessage, recordStorageFailure } from "../src/acquisition-v2/transfer-block.js";
import { deadLinkReason } from "../src/acquisition-v2/dead-links.js";
import type { TransferAttempt } from "../src/domain.js";

function attempt(over: Partial<TransferAttempt>): TransferAttempt {
  return {
    id: "a",
    workflowRunId: "run",
    candidateId: "c",
    status: "failed",
    providerMessage: "",
    materializedFileIds: [],
    ...over,
  };
}

describe("GuangYa token refresh (#436)", () => {
  const expired = "GUANGYA_REFRESH_FAILED: invalid_grant";
  const reason = "光鸭云盘授权已失效，请重新登录后重试。";

  it.each([["C01", "prepare"], ["C02", "execute"]] as const)("%s records the %s failure once", (_, phase) => {
    const attempts: TransferAttempt[] = [];
    recordStorageFailure(attempts, "run", "c1", phase, new Error(expired));
    expect(attempts).toMatchObject([{ id: `run_${phase}_error_1`, candidateId: "c1", status: "failed" }]);
    expect(classifyTransferBlock(attempts)).toEqual({ driveBlocked: true, reason });
  });

  it("C03 treats rejected credentials as a read block without leaking provider details", () => {
    expect(classifyDriveBlock(`transfer: ${expired} access_token=private 分享已失效`)).toEqual({ blocksRead: true, reason });
    expect(deadLinkReason(attempt({ providerMessage: `${expired} 分享已失效` }), "guangya")).toBeNull();
    expect(isSystemicTransferBlockMessage(expired)).toBe(true);
    expect(isSystemicTransferBlockMessage(expired, true)).toBe(false);
  });

  it("C04 reports a missing credential writer or token-persistence failure separately from a revoked login", () => {
    for (const providerMessage of [
      "GUANGYA_REFRESH_FAILED: no durable credential writer",
      "GUANGYA_TRANSIENT: token persistence failed",
    ]) {
      const failure = classifyDriveBlock(providerMessage);
      expect(failure).toMatchObject({ blocksRead: true, reason: expect.stringMatching(/光鸭.*保存.*授权/) });
      expect(failure?.reason).not.toMatch(/失效|重新登录|writer|persistence/);
      const attempts: TransferAttempt[] = [];
      recordStorageFailure(attempts, "run", "c1", "execute", new Error(`${providerMessage} refresh_token=secret`));
      expect(attempts[0]?.providerMessage).toBe(providerMessage);
      expect(classifyTransferBlock(attempts)).toEqual({ driveBlocked: true, reason: failure?.reason });
    }
  });

  it.each(["temporarily_unavailable", "invalid_client"])("reports non-revocation GUANGYA_REFRESH_FAILED (%s) without blaming login expiry or blocking rereads", code => {
    const providerMessage = `GUANGYA_REFRESH_FAILED: ${code} upstream detail`;
    const failure = classifyDriveBlock(providerMessage);
    expect(failure).toEqual({ blocksRead: false, reason: "光鸭云盘刷新授权失败，请稍后重试。" });
    expect(failure?.reason).not.toMatch(/失效|重新登录/);
    const attempts: TransferAttempt[] = [];
    recordStorageFailure(attempts, "run", "c1", "execute", new Error(providerMessage));
    expect(attempts[0]?.providerMessage).toBe(`GUANGYA_REFRESH_FAILED: ${code}`);
    expect(classifyTransferBlock(attempts)).toEqual({ driveBlocked: true, reason: "光鸭云盘刷新授权失败，请稍后重试。" });
  });

  it.each(["status=503", "登录超时，鉴权服务异常 VIP 配额 空间不足 分享不存在"])("C05 ignores transient refresh errors even with %s", suffix => {
    const providerMessage = `GUANGYA_REFRESH_TRANSIENT: ${suffix}`;
    const attempts: TransferAttempt[] = [];
    recordStorageFailure(attempts, "run", "c1", "execute", providerMessage);
    expect(attempts).toEqual([]);
    expect(classifyDriveBlock(providerMessage)).toBeNull();
    expect(isSystemicTransferBlockMessage(providerMessage)).toBe(false);
    expect(classifyTransferBlock([attempt({ providerMessage })])).toBeNull();
    expect(deadLinkReason(attempt({ providerMessage }), "guangya")).toBeNull();
  });

  it("C06 names both blocked drives, deduplicating retries in either order", () => {
    const failures = [attempt({ providerMessage: "PAN115_LIST_TOO_LARGE" }), attempt({ providerMessage: expired })];
    for (const attempts of [failures, [...failures].reverse()]) {
      const block = classifyTransferBlock([...attempts, ...attempts]);
      expect(block?.driveBlocked).toBe(true);
      expect(block?.reason.match(/光鸭/g)).toHaveLength(1);
      expect(block?.reason.match(/115 网盘/g)).toHaveLength(1);
    }

    const mixedAuth = classifyTransferBlock([
      attempt({ providerMessage: "GUANGYA_AUTH_FAILED: rejected after refresh" }),
      attempt({ providerMessage: "PAN115_LIST_TOO_LARGE" }),
    ]);
    expect(mixedAuth?.driveBlocked).toBe(true);
    expect(mixedAuth?.reason).toContain("光鸭云盘授权已失效");
    expect(mixedAuth?.reason).toContain("115 网盘");

    const mixedFallback = classifyTransferBlock([
      attempt({ providerMessage: "云下载配额不足，请升级VIP" }),
      attempt({ providerMessage: "PAN115_LIST_TOO_LARGE" }),
    ]);
    expect(mixedFallback?.driveBlocked).toBe(true);
    expect(mixedFallback?.reason).toContain("115 网盘");
    expect(mixedFallback?.reason).toContain("云下载配额不足，请升级VIP");
  });

  it("C07 preserves successful fallback and ignores a non-refusal", () => {
    const blocked = attempt({ providerMessage: expired });
    expect(classifyTransferBlock([blocked, attempt({ status: "succeeded" })])).toBeNull();
    expect(classifyTransferBlock([blocked, attempt({ materializedFileIds: ["backup::1"] })])).toBeNull();
    expect(classifyTransferBlock([{ ...blocked, status: "no_target_change" }])).toBeNull();
  });
});

describe("classifyTransferBlock", () => {
  it.each([
    ["PAN115_LIST_TOO_LARGE: cid=movies; count=1239; limit=1000", /115.*目录.*1239.*上限.*1000.*MEDIA_TRACK_115_MAX_LIST_ITEMS/],
    ["PAN115_RATE_LIMIT: circuit breaker open before listItems: listItems returned 1239 items, above maxListItemsPerResponse=1000", /115.*目录.*1239.*上限.*1000/],
    ["PAN115_RATE_LIMIT: 请求过于频繁", /115.*限流.*重试/],
    ["PAN115_RATE_LIMIT: API call budget exhausted before listItems", /115.*调用.*上限/],
    ["PAN115_LIST_PAGE_LIMIT: cid=movies exceeded 100 pages", /115.*目录.*100.*页/],
    ["QUARK_LIST_PAGE_LIMIT: /file/sort exceeded 100 pages", /夸克.*目录.*100.*页/],
    ["UC_LIST_PAGE_LIMIT: /file/sort exceeded 100 pages", /UC.*目录.*100.*页/],
    ["PAN115_DIRECTORY_NOT_FOUND: requested cid=movies but 115 resolved to 0", /115.*目录.*检查/],
    ["SANDBOX_DRIVE_OUT_OF_SPACE: 115 网盘 空间已满或超额", /115.*空间不足/],
  ] as const)("explains a storage block at settlement (%s)", (providerMessage, expected) => {
    const block = classifyTransferBlock([attempt({ providerMessage })]);
    expect(block?.reason).toMatch(expected);
    expect(block?.reason).not.toMatch(/cid=|SANDBOX_|PAN115_|LIST_PAGE_LIMIT/);
  });

  it("does not blame a blocked drive when a failed attempt on another drive actually landed files", () => {
    expect(classifyTransferBlock([
      attempt({ providerMessage: "PAN115_LIST_TOO_LARGE" }),
      attempt({ providerMessage: "网盘容量不足", materializedFileIds: ["other::file"] }),
    ])).toBeNull();
  });

  it("flags a systemic 云下载配额 block (nothing landed)", () => {
    const block = classifyTransferBlock([
      attempt({ providerMessage: "云下载配额不足，请升级VIP获得赠送配额或购买云下载配额！" }),
      attempt({ providerMessage: "云下载配额不足，请升级VIP获得赠送配额或购买云下载配额！" }),
    ]);
    expect(block).not.toBeNull();
    expect(block!.reason).toContain("配额");
  });

  it("flags an auth/login block", () => {
    const block = classifyTransferBlock([attempt({ providerMessage: "登录超时，请重新登录。" })]);
    expect(block).not.toBeNull();
    expect(block!.reason).toContain("登录");
  });

  it("does NOT flag dead-link failures (expired/cancelled/bad link)", () => {
    expect(
      classifyTransferBlock([
        attempt({ providerMessage: "链接已过期" }),
        attempt({ providerMessage: "分享已取消" }),
        attempt({ providerMessage: "错误的链接" }),
      ]),
    ).toBeNull();
  });

  it("returns null when any transfer succeeded (something landed)", () => {
    expect(
      classifyTransferBlock([
        attempt({ status: "failed", providerMessage: "云下载配额不足" }),
        attempt({ status: "succeeded", providerMessage: "下载成功", materializedFileIds: ["f1"] }),
      ]),
    ).toBeNull();
  });

  it("returns null for no attempts (truly searched-but-found-nothing)", () => {
    expect(classifyTransferBlock([])).toBeNull();
  });

  it("flags a block even when mixed with dead links (account still can't transfer)", () => {
    const block = classifyTransferBlock([
      attempt({ providerMessage: "链接已过期" }),
      attempt({ providerMessage: "云下载配额不足，请升级VIP" }),
    ]);
    expect(block).not.toBeNull();
    expect(block!.reason).toContain("配额");
  });

  it("flags a 容量 (storage-full) block — 123 free-tier (15GB 级) drives really fill up", () => {
    const block = classifyTransferBlock([
      attempt({ providerMessage: "网盘容量不足，无法保存" }),
    ]);
    expect(block).not.toBeNull();
    expect(block!.reason).toContain("容量");
  });

  it("ignores non-failed attempts — a no_target_change carrying a matching message must NOT flag a block", () => {
    expect(
      classifyTransferBlock([
        attempt({ status: "no_target_change", providerMessage: "云下载配额不足" }),
      ]),
    ).toBeNull();
  });
});

describe("isSystemicTransferBlockMessage (per-message predicate, reused by the sandbox)", () => {
  it("is true for systemic account messages (quota / VIP / login / auth)", () => {
    expect(isSystemicTransferBlockMessage("云下载配额不足，请升级VIP获得赠送配额")).toBe(true);
    expect(isSystemicTransferBlockMessage("登录超时，请重新登录。")).toBe(true);
    expect(isSystemicTransferBlockMessage("PAN115_AUTH_FAILED: 登录超时")).toBe(true);
    expect(isSystemicTransferBlockMessage("额度已用完")).toBe(true);
    // 容量 (storage full) is an account-level block too — the 123 skill text
    // promises systemicBlock for it, so the detector must actually match it.
    expect(isSystemicTransferBlockMessage("网盘容量不足，无法保存")).toBe(true);
    expect(isSystemicTransferBlockMessage("容量已满")).toBe(true);
    expect(isSystemicTransferBlockMessage("PAN123_OFFLINE_CLEANUP_FAILED: task cancellation unconfirmed")).toBe(true);
    // …but a PER-FILE size-limit error mentioning 容量 is NOT account-level: other
    // (smaller) candidates can still succeed, so it must keep iterating.
    expect(isSystemicTransferBlockMessage("单文件容量超过上限，无法保存")).toBe(false);
  });

  it("is false for dead-link messages (they iterate to the next candidate, not stop)", () => {
    expect(isSystemicTransferBlockMessage("链接已过期")).toBe(false);
    expect(isSystemicTransferBlockMessage("分享已取消")).toBe(false);
    expect(isSystemicTransferBlockMessage("错误的链接")).toBe(false);
    expect(isSystemicTransferBlockMessage("分享不存在")).toBe(false);
    // 123 saveShare's guaranteed dead-share message — dead link, NOT systemic
    expect(isSystemicTransferBlockMessage("分享为空 / 已失效(share empty / dead)")).toBe(false);
    expect(isSystemicTransferBlockMessage("PAN123_OFFLINE_RESOLVE_FAILED: magnet not found")).toBe(false);
    // The executor's failure message is a fixed template (no provider-controlled
    // task name) — a dead magnet stays candidate-local even when the torrent
    // itself is named "...VIP...".
    expect(isSystemicTransferBlockMessage("PAN123_OFFLINE_FAILED: offline task failed at progress=17")).toBe(false);
  });

  it("is false for empty / whitespace / undefined", () => {
    expect(isSystemicTransferBlockMessage("")).toBe(false);
    expect(isSystemicTransferBlockMessage("   ")).toBe(false);
    expect(isSystemicTransferBlockMessage(undefined)).toBe(false);
    expect(isSystemicTransferBlockMessage(null)).toBe(false);
  });
});
