export const TELEGRAM_BOT_TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9_:-])(\d{5,20}:[A-Za-z0-9_-]{20,})(?=$|[^A-Za-z0-9_:-])/;
export const TELEGRAM_MISSING_BOT_ID_MESSAGE =
  "Bot Token 不完整：缺少冒号前的数字机器人 ID（完整格式形如 123456789:AAH...，请从 @BotFather 完整复制）";
const TELEGRAM_TOKEN_FORMAT_MESSAGE =
  "Bot Token 格式无效：请从 @BotFather 完整复制数字机器人 ID、冒号和后续密钥（例如 123456789:AAH...）。";

export type TelegramBotTokenInput =
  | { token: string; error: null }
  | { token: null; error: string | null };

export function parseTelegramBotTokenInput(raw: string): TelegramBotTokenInput {
  const trimmed = raw.trim();
  if (!trimmed) return { token: null, error: null };
  const extracted = trimmed.match(TELEGRAM_BOT_TOKEN_PATTERN)?.[1];
  if (extracted) return { token: extracted, error: null };
  if (/^[A-Za-z0-9_-]{20,}$/.test(trimmed)) {
    return { token: null, error: TELEGRAM_MISSING_BOT_ID_MESSAGE };
  }
  return { token: null, error: TELEGRAM_TOKEN_FORMAT_MESSAGE };
}
