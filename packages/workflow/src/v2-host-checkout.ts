import { bearer, controlToken, malformed, MediarySyncV2Client, opaque, type CinemaAccount } from "./sync/v2-client.js";

const CHECKOUT_HANDOFF_ACTION = "checkout/handoff";

/** Desktop and NAS only. This entry is separate from the portable sync graph. */
export class MediarySyncV2HostClient extends MediarySyncV2Client {
  /** Use the fresh /me challenge obtained by the checkout action. */
  async handoff(account: CinemaAccount) {
    const { actionChallenge } = account;
    if (this.surface === "mobile" || account.surface !== this.surface || !account.rights.mayBill ||
        account.accountState === "wiping" || !actionChallenge) throw new TypeError("Billing unavailable");
    const h = this.headers();
    bearer(h, controlToken(account));
    h.set("Content-Type", "application/json");
    h.set("X-Mediary-Challenge", actionChallenge);
    h.set("X-Mediary-Signature", await this.sign(CHECKOUT_HANDOFF_ACTION, actionChallenge));
    const result = await this.send<{ ticket: string; expiresAt: number }>("POST", `/v2/${CHECKOUT_HANDOFF_ACTION}`, h, "{}");
    if (!result || typeof result.ticket !== "string" || !Number.isSafeInteger(result.expiresAt) ||
        result.expiresAt <= account.serverTime) throw malformed();
    return { ticket: opaque(result.ticket), expiresAt: result.expiresAt };
  }
}
