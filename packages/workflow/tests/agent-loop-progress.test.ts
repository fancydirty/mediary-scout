import { describe, expect, it } from "vitest";
import type { ToolSet } from "ai";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import type { TaskSandbox } from "../src/acquisition-v2/sandbox.js";

type ExecutableTool = { execute: (args: unknown, options: unknown) => Promise<unknown> };

describe("buildSandboxToolSet onToolCall", () => {
  it("fires onToolCall with the tool name + args BEFORE the sandbox runs, and still returns the result", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fakeSandbox = {
      searchResources: async (keyword: string) => ({ keyword, candidates: [] }),
    } as unknown as TaskSandbox;

    const tools = buildSandboxToolSet(fakeSandbox, {
      onToolCall: (name, args) => calls.push({ name, args }),
    }) as ToolSet & Record<string, ExecutableTool>;

    const result = await tools.searchResources!.execute({ keyword: "斗破苍穹" }, {});

    expect(calls).toEqual([{ name: "searchResources", args: { keyword: "斗破苍穹" } }]);
    expect(result).toMatchObject({ keyword: "斗破苍穹" });
  });

  it("a throwing onToolCall never breaks the tool execution", async () => {
    const fakeSandbox = {
      searchResources: async (keyword: string) => ({ keyword }),
    } as unknown as TaskSandbox;

    const tools = buildSandboxToolSet(fakeSandbox, {
      onToolCall: () => {
        throw new Error("sink blew up");
      },
    }) as ToolSet & Record<string, ExecutableTool>;

    await expect(tools.searchResources!.execute({ keyword: "x" }, {})).resolves.toMatchObject({ keyword: "x" });
  });

  it("without onToolCall or logging the toolset is returned unwrapped (passthrough)", () => {
    const fakeSandbox = { searchResources: async () => ({}) } as unknown as TaskSandbox;
    const tools = buildSandboxToolSet(fakeSandbox);
    expect(typeof (tools as Record<string, ExecutableTool>).searchResources!.execute).toBe("function");
  });

  it("fires onToolEnd with ok:true on success, ok:false on {error}, and ok:false when execute throws (re-throwing the error)", async () => {
    const ends: Array<{ name: string; ok: boolean }> = [];
    const fakeSandbox = {
      searchResources: async (keyword: string) => {
        if (keyword === "err") throw new Error("guard_refused");
        return { keyword, candidates: [] };
      },
      viewResourceSnapshot: async () => {
        throw new Error("raw_boom");
      },
    } as unknown as TaskSandbox;

    const tools = buildSandboxToolSet(fakeSandbox, {
      onToolEnd: (name, _args, outcome) => ends.push({ name, ok: outcome.ok }),
    }) as ToolSet & Record<string, ExecutableTool>;

    await expect(tools.searchResources!.execute({ keyword: "ok" }, {})).resolves.toMatchObject({ keyword: "ok" });
    await expect(tools.searchResources!.execute({ keyword: "err" }, {})).resolves.toMatchObject({
      error: "guard_refused",
    });
    // viewResourceSnapshot does not wrap in asEvidence, so a throw propagates directly out of execute()
    await expect(tools.viewResourceSnapshot!.execute({}, {})).rejects.toThrow("raw_boom");

    expect(ends).toEqual([
      { name: "searchResources", ok: true },
      { name: "searchResources", ok: false },
      { name: "viewResourceSnapshot", ok: false },
    ]);
  });

  it("a throwing onToolEnd neither breaks normal tool return nor masks an execute error", async () => {
    const fakeSandbox = {
      searchResources: async (keyword: string) => ({ keyword }),
      viewResourceSnapshot: async () => {
        throw new Error("underlying_boom");
      },
    } as unknown as TaskSandbox;

    const tools = buildSandboxToolSet(fakeSandbox, {
      onToolEnd: () => {
        throw new Error("onToolEnd_exploded");
      },
    }) as ToolSet & Record<string, ExecutableTool>;

    await expect(tools.searchResources!.execute({ keyword: "x" }, {})).resolves.toMatchObject({ keyword: "x" });
    await expect(tools.viewResourceSnapshot!.execute({}, {})).rejects.toThrow("underlying_boom");
  });
});
