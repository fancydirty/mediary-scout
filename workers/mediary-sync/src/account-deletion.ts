import { mac, randomToken, requireSignature, sameHash, type Installation } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import { badRequest, conflict, controlEmail, sessionCookie, type Control } from "./control.js";
import { batch, guard, guardMiss } from "./d1-batch.js";
import { runErase, type EraseTarget } from "./erase.js";
import { inboxTag } from "./otp-limits.js";
import { RECEIPT_MS } from "./retention.js";
import { HttpError, MINUTE, unauthorized } from "./store.js";

export interface Background { waitUntil(work: Promise<unknown>): void }

function receiptHash(config: BillingConfig, receipt: string) {
  return mac(config.sessionKey, "receipt-hash", config.mode, receipt);
}

// The read-only receipt and operation ID are independent derivations. A lost
// 202 can be recovered without the control session or the destructive token.
async function deletionTokens(config: BillingConfig, intent: string) {
  const operationId = await mac(config.sessionKey, "operation", config.mode, intent);
  const receipt = await mac(config.sessionKey, "receipt", config.mode, intent);
  return { operationId, receipt, hash: await receiptHash(config, receipt) };
}

export async function deletionIntent(config: BillingConfig, session: Control, challenge: string, now: number) {
  const { db } = config;
  const intent = randomToken();
  const { operationId, receipt, hash } = await deletionTokens(config, intent);
  const expiresAt = now + 5 * MINUTE;
  return {
    writes: [
      db.prepare(`INSERT INTO deletion_intents(receipt_hash,account_id,session_digest,challenge_id,revision,expected_vault,verified_at,expires_at)
        SELECT ?,id,?,?,revision,vault_id,?,? FROM sync_accounts
        WHERE id=? AND email_tag=? AND revision=? AND vault_id IS ? AND deleted_at IS NULL`)
        .bind(hash, session.digest, challenge, now, expiresAt, session.id, session.email_tag, session.revision, session.vault_id),
      guard(db),
    ],
    response: { deletionIntent: intent, operationId, receipt, expiresAt, revision: session.revision },
  };
}

interface ReceiptRow { state: "queued" | "sweeping" | "done"; deleted_at: number; done_at: number | null }

export async function deletionStatus(request: Request, config: BillingConfig, now: number) {
  const receipt = /^Receipt ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!receipt) throw unauthorized();
  const row = await config.db.prepare(`SELECT state,deleted_at,done_at FROM erase_jobs
    WHERE receipt_hash=? AND reason='account' AND (done_at IS NULL OR done_at>?)`)
    .bind(await receiptHash(config, receipt), now - RECEIPT_MS).first<ReceiptRow>();
  if (!row) throw unauthorized();
  return Response.json({ state: row.state, acceptedAt: row.deleted_at, doneAt: row.done_at,
    message: row.state === "done" ? "账号已注销" : "正在清理" });
}

export async function deleteAccount(request: Request, body: Record<string, unknown>, config: BillingConfig,
  session: Control, client: Installation, clock: () => number, ctx?: Background) {
  const { db } = config;
  const intent = request.headers.get("X-Mediary-Deletion-Intent");
  const { revision } = body;
  if (!intent || !/^[A-Za-z0-9_-]{43}$/.test(intent) || body.confirm !== true || typeof revision !== "number" ||
      !Number.isSafeInteger(revision) || revision < 0 || Object.keys(body).length !== 2) throw badRequest();
  const { hash, receipt, operationId } = await deletionTokens(config, intent);
  if (!sameHash(request.headers.get("Idempotency-Key") ?? "", operationId)) throw badRequest();
  await requireSignature(request, client, "account/delete", intent, operationId, revision);
  const inbox = await inboxTag(config, await controlEmail(config, session));
  const now = clock();
  const proof = await db.prepare(`SELECT expires_at FROM deletion_intents
    WHERE receipt_hash=? AND account_id=? AND session_digest=?`).bind(hash, session.id, session.digest).first<{ expires_at: number }>();
  if (!proof || proof.expires_at <= now) throw new HttpError(410, "intent_expired");
  // All revocations, order detachment, job creation / adoption and removal of
  // the live account are part of this update's triggers. R2 follows commit.
  let result;
  try {
    result = await batch(db, [
      db.prepare(`UPDATE sync_accounts SET deleted_at=?,delete_receipt=?
        WHERE id=? AND revision=? AND deleted_at IS NULL AND EXISTS (
          SELECT 1 FROM deletion_intents p JOIN login_sessions s ON s.digest=p.session_digest
          WHERE p.account_id=sync_accounts.id AND p.receipt_hash=? AND p.revision=sync_accounts.revision
            AND p.expected_vault IS sync_accounts.vault_id AND s.digest=? AND s.client_tag=?
            AND s.revoked_at IS NULL AND s.expires_at>? AND p.verified_at<=? AND p.expires_at>?)`)
        .bind(now, hash, session.id, revision, hash, session.digest, client.tag, now, now, now),
      guard(db),
      db.prepare("DELETE FROM otp_window WHERE bucket=?").bind("inbox:" + inbox),
      db.prepare("SELECT id,vault_id,incarnation FROM erase_jobs WHERE receipt_hash=? AND state<>'done'").bind(hash),
    ]);
  } catch (error) {
    if (guardMiss(error)) throw conflict();
    throw error;
  }
  const job = result.at(-1)!.results[0] as EraseTarget | undefined;
  if (job) {
    // A failure after acceptance must not obscure the durable receipt. The
    // scheduled runner retries interrupted jobs using a fresh lock owner.
    const work = runErase(db, config.bucket, job, clock).catch(() => false);
    if (ctx) ctx.waitUntil(work);
    else await work;
  }
  return Response.json({ acceptedAt: now, receipt, message: "注销请求已受理" }, { status: 202,
    ...(session.surface === "portal" ? { headers: { "Set-Cookie": sessionCookie() } } : {}) });
}
