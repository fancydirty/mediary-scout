import { describe, expect, it } from "vitest";
import type { MuseUIMessage } from "./shared";
import { mergeMuseHistoryMessages } from "./live-history-merge";

const msg = (id: string, createdAt: string, text: string, channel: "web" | "telegram" | "wechat" = "web") => ({
  id,
  role: id.startsWith("a") ? "assistant" : "user",
  parts: [{ type: "text", text }],
  metadata: { createdAt, channel },
}) as MuseUIMessage;

describe("mergeMuseHistoryMessages", () => {
  it("does not lose a choice made in an unfinished deck when the 3.5s history poll arrives", () => {
    const pending = (id: string) => ({ type: "tool-acquireSeries", toolCallId: id,
      state: "approval-requested", approval: { id: "appr_" + id }, input: { tmdbId: id === "first" ? 501 : 502 } });
    const card = pending("first"), sibling = pending("second");
    const message = (first: object) => ({ id: "answer", role: "assistant", parts: [first, sibling] } as MuseUIMessage);
    for (const approved of [false, true]) {
      const answered = { ...card, state: "approval-responded", approval: { ...card.approval, approved } };
      const local = [message(answered)];
      expect(mergeMuseHistoryMessages(local, [message(card)])).toBe(local);
      const replaced = { ...card, approval: { id: "reissued" } };
      expect(mergeMuseHistoryMessages(local, [message(replaced)])).toEqual([message(replaced)]);
      const settled = { ...card, state: "output-available", output: { status: "queued" } };
      expect(mergeMuseHistoryMessages(local, [message(settled)])).toEqual([message(settled)]);
    }
  });
  it("appends unseen channel messages chronologically and replaces canonical updates", () => {
    const original = [msg("web-user", "2026-12-01T10:00:00.000Z", "web")];
    const merged = mergeMuseHistoryMessages(original, [
      msg("tg-user", "2026-12-01T10:00:02.000Z", "来自 Telegram", "telegram"),
      msg("a-reply", "2026-12-01T10:00:03.000Z", "Telegram 回复", "telegram"),
    ]);
    expect(merged.map((m) => m.id)).toEqual(["web-user", "tg-user", "a-reply"]);

    const updated = msg("tg-user", "2026-12-01T10:00:02.000Z", "编辑后的消息", "telegram");
    const replaced = mergeMuseHistoryMessages(merged, [updated]);
    expect(replaced).not.toBe(merged);
    expect(replaced.find((m) => m.id === "tg-user")?.parts).toEqual(updated.parts);
  });

  it("returns the exact previous array when canonical history is unchanged", () => {
    const original = [msg("u1", "2026-12-01T10:00:00.000Z", "unchanged")];
    expect(mergeMuseHistoryMessages(original, [msg("u1", "2026-12-01T10:00:00.000Z", "unchanged")])).toBe(original);
    expect(mergeMuseHistoryMessages(original, [])).toBe(original);
  });
});
