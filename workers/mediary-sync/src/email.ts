import type { Background } from "./account-deletion.js";
import type { BillingConfig } from "./billing-env.js";
import { HttpError, MINUTE } from "./store.js";

export const OTP_MS = 10 * MINUTE;
export const OTP_MINUTES = OTP_MS / MINUTE;

export interface EmailMessage {
  from: { email: string; name: string };
  to: string;
  subject: string;
  text: string;
}
export interface EmailBinding {
  send(message: EmailMessage): Promise<{ messageId: string } | void>;
}
export const purposes = {
  login: "登录", delete_account: "永久注销账号", wipe_cinema: "清空云端影院", switch_host: "更换影院主机",
};
export type Purpose = keyof typeof purposes;

export function normalizeEmail(value: unknown): string {
  const invalid = () => new HttpError(400, "invalid_email");
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) throw invalid();
  const trimmed = value.trim();
  const [local, domain, extra] = trimmed.split("@");
  if (extra !== undefined || !local || !domain || trimmed.length > 254 || local.length > 64 ||
      !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) ||
      local.startsWith(".") || local.endsWith(".") || local.includes("..") ||
      !/^[A-Za-z0-9.-]+$/.test(domain) || !domain.includes(".") || /^\d+$/.test(domain.split(".").at(-1)!) ||
      domain.split(".").some(label => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) throw invalid();
  // Lowercase the full ASCII address to avoid splitting accounts on mobile auto-capitalization.
  // Keep plus-tags and every dot.
  return local.toLowerCase() + "@" + domain.toLowerCase();
}

const unavailable = () => new HttpError(503, "mail_unavailable", 60);

export type OtpDeliveryOutcome = "sent" | "timeout" | "stale";

export async function deliverOtp(
  config: BillingConfig,
  to: string,
  purpose: Purpose,
  code: string,
  stillCurrent: () => Promise<boolean>,
  options: { ctx?: Background; ttlMinutes?: number } = {},
): Promise<OtpDeliveryOutcome> {
  if (!config.email || (config.recipients && !config.recipients.has(to))) throw unavailable();
  const ttlMinutes = Math.max(1, Math.min(OTP_MINUTES, Math.floor(options.ttlMinutes ?? OTP_MINUTES)));
  const message = {
    from: { email: config.from, name: "巡影 Mediary" }, to,
    subject: "巡影 · " + purposes[purpose] + "验证码",
    text: `你的巡影${purposes[purpose]}验证码是 ${code}。\n\n${ttlMinutes} 分钟内有效，仅可使用一次。请勿转发。如非本人操作，请忽略这封邮件。`,
  };
  if (!await stillCurrent()) return "stale";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const primary = config.email.send(message).then(
    () => { settled = true; },
    error => {
      if (settled) return;
      settled = true;
      throw error;
    },
  );
  try {
    const outcome = await Promise.race([
      primary,
      new Promise<"timeout">(resolve => {
        timer = setTimeout(() => { settled = true; resolve("timeout"); }, 5000);
      }),
    ]);
    // Timeout does not cancel the underlying send; keep it alive with waitUntil and never issue a second send.
    if (outcome === "timeout") {
      options.ctx?.waitUntil(primary.catch(() => undefined));
      return "timeout";
    }
    return "sent";
  } catch (error) {
    // Throttling rejects the send. Timeout, unknown acceptance, suppression,
    // sender policy and recipient rejection must never cause a second send.
    const reason = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (!config.resend || (reason !== "E_RATE_LIMIT_EXCEEDED" && reason !== "E_DAILY_LIMIT_EXCEEDED")) throw unavailable();
  } finally { clearTimeout(timer); }

  if (!await stillCurrent()) return "stale";
  try {
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + config.resend, "Content-Type": "application/json" },
      body: JSON.stringify({ ...message, from: `巡影 Mediary <${config.from}>`, to: [to] }),
    });
    if (!result.ok) throw unavailable();
    return "sent";
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
    if (name === "AbortError" || name === "TimeoutError") return "timeout";
    throw unavailable();
  }
}
