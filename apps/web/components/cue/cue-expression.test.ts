import { expect, it } from "vitest";
import { replyExpression } from "./cue-expression";

it("moves only for the active response and reacts to the result, never to its wording", () => {
  const prompt = { type: "text", text: "已入库，记住了，找到了" };
  const done = { type: "tool-rememberPreference", state: "output-available", output: { ok: true } };
  expect(replyExpression([prompt], true, false, true)).toBe("thinking");
  expect(replyExpression([prompt], false, true, true)).toBe("still");
  expect(replyExpression([{ ...done, state: "input-available" }], true, false, true)).toBe("working");
  expect(replyExpression([{ ...done, state: "approval-requested" }], false, true, true)).toBe("waiting");
  expect(replyExpression([done], false, true, true)).toBe("happy");
  expect(replyExpression([done], false, true, false)).toBe("still");
  expect(replyExpression([done], false, false, true)).toBe("still");
  expect(replyExpression([{ ...done, output:{ok:false} }], false, true, true)).toBe("puzzled");
  expect(replyExpression([{ ...done, output:{ok:false,status:"unchanged"} }], false, true, true)).toBe("still");
});
