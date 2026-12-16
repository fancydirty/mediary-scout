import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { undoCueChange, type CueChangeReceipt } from "@media-track/workflow/sync";
import { editWorkspaceFromUser } from "./cue-workspace";
import { changeCuePreference, readCuePreferences, refreshCueReceipts } from "./preferences";

vi.mock("server-only", () => ({}));

describe("Cue receipts never silently undo subsequent work", () => {
  const user = "review";
  const write = async (kind: "avoid" | "profile" | "taste") => {
    const repo = new InMemoryWorkflowRepository();
    const result = await changeCuePreference(repo, user, { op: "save", kind, text: "不推荐恐怖片" });
    if (!result.ok || !result.receipt) throw Error("missing verified change receipt");
    const undo = (receipt: CueChangeReceipt) => changeCuePreference(repo, user, undoCueChange(receipt), { expectedVersion: receipt.version });
    return { repo, undo, first: result.receipt, current: async () => (await readCuePreferences(repo, user)).preferences };
  };

  it("restores a correction, revokes additions and retires a receipt on reload", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("avoid", "profile", "taste"), async kind => {
      const { repo, undo, first, current } = await write(kind);
      const msg = { role: "assistant", parts: [{ type: "tool-rememberPreference", state: "output-available", output: { ok: true, receipt: first } }] };
      await refreshCueReceipts(repo, user, [msg]);
      expect(msg.parts[0]!.output.receipt.text).toBe("不推荐恐怖片");
      const edit = await changeCuePreference(repo, user, { op: "correct", id: first.id, revision: first.revision, text: "只避开身体恐怖片" });
      if (!edit.ok || !edit.receipt) throw Error("missing correction");
      expect(edit.receipt.previous).toBe(first.text);
      expect((await undo(first)).ok).toBe(false);
      expect((await undo(edit.receipt)).ok).toBe(true);
      expect((await current()).map(p => p.text)).toEqual([first.text]);
      await refreshCueReceipts(repo, user, [msg]);
      expect(msg.parts[0]!.output).not.toHaveProperty("receipt");
      expect((await undo(edit.receipt)).ok).toBe(false);
      expect((await undo(first)).ok).toBe(false);
    }), { numRuns: 9 });
  });
  it("drops only the exact new item, even after a fresh write of identical text", async () => {
    for (const kind of ["avoid","taste","profile"] as const) {
      const { repo, first, undo, current } = await write(kind);
      expect((await undo(first)).ok).toBe(true);
      expect(await current()).toEqual([]);
      const next = await changeCuePreference(repo, user, { op:"save", kind, text:first.text });
      expect(next.ok).toBe(true);
      expect((await undo(first)).ok).toBe(false);
      expect(await current()).toHaveLength(1);
    }
  });
  it("an explicit edit token is still honored by the legacy remove path", async () => {
    const { repo, first } = await write("avoid");
    await changeCuePreference(repo, user, { op: "correct", id: first.id, revision: first.revision, text: "后来换了偏好" });
    const res = await editWorkspaceFromUser(repo, user, { path: "MEMORY.md", op: "write",
      readToken: first.revision, transform: (text) => text.replace("后来换了偏好", "不应落盘") });
    expect(res).toMatchObject({ ok: false, reason: "stale_token" });
  });
});
