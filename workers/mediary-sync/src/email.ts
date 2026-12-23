import type { Background } from "./account-deletion.js";
import type { BillingConfig } from "./billing-env.js";
import { renderOtpEmail, type Purpose } from "./email-template.js";
import { HttpError, MINUTE } from "./store.js";
export { purposes, type Purpose } from "./email-template.js";

export const OTP_MS = 10 * MINUTE;
export const OTP_MINUTES = OTP_MS / MINUTE;

export interface EmailAttachment {
  filename: string;
  type: string;
  content: Uint8Array;
  contentId: string;
  disposition: "inline";
}
export interface EmailMessage extends Omit<ReturnType<typeof renderOtpEmail>, "attachments"> {
  from: { email: string; name: string };
  to: string;
  attachments: EmailAttachment[];
}
export interface EmailBinding {
  send(message: EmailMessage): Promise<{ messageId: string } | void>;
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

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
  // Short groups keep every possible six-digit code out of Content-IDs.
  const id = crypto.randomUUID().replaceAll("-", "").match(/.{4}/g)!.join("-");
  const rendered = renderOtpEmail(purpose, code, ttlMinutes, id + "@mail.mediaryscout.app");
  // Cloudflare send_email binding encodes string attachments as raw UTF-8 text
  // (double-encoding base64). Supply raw binary Uint8Array bytes for the binding,
  // while keeping base64 strings for the Resend REST JSON fallback below.
  const message: EmailMessage = {
    from: { email: config.from, name: "巡影 Mediary" }, to,
    subject: rendered.subject, text: rendered.text, html: rendered.html,
    attachments: rendered.attachments.map(({ filename, type, content, contentId, disposition }) => ({
      filename, type, content: decodeBase64Bytes(content), contentId, disposition,
    })),
  };
  if (!await stillCurrent()) return "stale";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const primary = config.email.send(message);
    const outcome = await Promise.race([
      primary,
      new Promise<"timeout">(resolve => {
        timer = setTimeout(() => resolve("timeout"), 5000);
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
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + config.resend, "Content-Type": "application/json" },
      body: JSON.stringify({
        subject: rendered.subject, text: rendered.text, html: rendered.html,
        from: `巡影 Mediary <${config.from}>`, to: [to],
        attachments: rendered.attachments.map(({ filename, type, content, contentId }) => ({
          filename, content_type: type, content, content_id: contentId,
        })),
      }),
    });
    if (result.status >= 300 || !result.ok) throw unavailable();
    return "sent";
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
    if (name === "AbortError" || name === "TimeoutError") return "timeout";
    throw unavailable();
  }
}
