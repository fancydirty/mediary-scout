import { describe, expect, it } from "vitest";
import {
  parseTelegramBotTokenInput,
  TELEGRAM_MISSING_BOT_ID_MESSAGE,
} from "./telegram-token";

describe("parseTelegramBotTokenInput", () => {
  const valid = "123456789:AAABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";

  it("extracts a full token from pasted BotFather confirmation text", () => {
    expect(parseTelegramBotTokenInput(`Done! Use this token to access the HTTP API:\n${valid}`)).toEqual({
      token: valid,
      error: null,
    });
  });

  it("trims and accepts a complete token including trailing hyphens", () => {
    expect(parseTelegramBotTokenInput(`  ${valid}  `)).toEqual({ token: valid, error: null });
    const hyphenEnded = "123456789:AAABCDEFGHIJKLMNOPQRSTUVWXYZ_012345678-";
    expect(parseTelegramBotTokenInput(hyphenEnded)).toEqual({ token: hyphenEnded, error: null });
  });

  it("explains when the numeric bot id and colon are missing", () => {
    expect(parseTelegramBotTokenInput("AAGAXABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789")).toEqual({
      token: null,
      error: TELEGRAM_MISSING_BOT_ID_MESSAGE,
    });
  });

  it("rejects other malformed token inputs with a format hint and permits blank optional input", () => {
    expect(parseTelegramBotTokenInput("not a bot token").error).toContain("完整复制数字机器人 ID");
    expect(parseTelegramBotTokenInput("")).toEqual({ token: null, error: null });
  });
});
