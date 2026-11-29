import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  consumeStream,
  convertToModelMessages,
  createIdGenerator,
  streamText,
  tool,
  type UIMessage,
} from "ai";
import { z } from "zod";
import { sanitizePendingToolsForModel } from "./shared";

describe("Muse AI SDK v6 native needsApproval + sanitizePendingToolsForModel (real local OpenAI-Compatible SSE)", () => {
  let serverUrl = "";
  let closeServer: (() => Promise<void>) | null = null;
  let capturedRequests: Array<{ messages: Array<Record<string, unknown>> }> = [];
  let serverReplyMode: "propose_acquire" | "confirm_reply" | "new_topic_reply" = "propose_acquire";

  beforeAll(async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { messages: Array<Record<string, unknown>> };
        capturedRequests.push(parsed);

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });

        const writeChunk = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        if (serverReplyMode === "propose_acquire") {
          writeChunk({
            id: "chatcmpl_1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "test-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_acquire_1",
                      type: "function",
                      function: {
                        name: "acquireMovie",
                        arguments: JSON.stringify({
                          tmdbId: 693134,
                          title: "沙丘2",
                          reason: "自动搜索高清中字版入库",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          writeChunk({
            id: "chatcmpl_1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          });
        } else {
          const text =
            serverReplyMode === "confirm_reply"
              ? "已按你的决定处理完成！"
              : "好的，那我们换一部轻松的喜剧片！";
          writeChunk({
            id: "chatcmpl_2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: "test-model",
            choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
          });
          writeChunk({
            id: "chatcmpl_2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          serverUrl = `http://127.0.0.1:${addr.port}/v1`;
        }
        resolve();
      });
    });
    closeServer = () => new Promise((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
  });

  it("blocks execute on Turn 1 (needsApproval: true), keeps identical responseMessage.id on Turn 2, executes once on approve, and never executes on deny", async () => {
    capturedRequests = [];
    let executedCount = 0;
    const executedTitles: string[] = [];

    const provider = createOpenAICompatible({
      name: "test-local",
      baseURL: serverUrl,
      apiKey: "test-key",
    });
    const model = provider.chatModel("test-model");
    const generateId = createIdGenerator({ prefix: "muse_a", size: 12 });

    const tools = {
      acquireMovie: tool({
        description: "Acquire a movie",
        inputSchema: z.object({
          tmdbId: z.number().int().positive(),
          title: z.string(),
          reason: z.string(),
        }),
        needsApproval: true,
        execute: async ({ title }) => {
          executedCount += 1;
          executedTitles.push(title);
          return { ok: true, message: `已将《${title}》加入获取队列` };
        },
      }),
    };

    // ---- Turn 1: Model proposes acquireMovie -> AI SDK pauses with approval-requested, execute NOT called ----
    serverReplyMode = "propose_acquire";
    const turn1User: UIMessage = {
      id: "muse_u_1",
      role: "user",
      parts: [{ type: "text", text: "帮我下载沙丘2" }],
    };

    let turn1ResponseMsg: UIMessage | null = null;
    const res1 = streamText({
      model,
      messages: await convertToModelMessages([turn1User], { tools, ignoreIncompleteToolCalls: true }),
      tools,
    });
    const uiRes1 = res1.toUIMessageStreamResponse({
      originalMessages: [turn1User],
      generateMessageId: generateId,
      onFinish: ({ responseMessage }) => {
        turn1ResponseMsg = responseMessage;
      },
    });
    await uiRes1.text();

    expect(executedCount).toBe(0);
    expect(turn1ResponseMsg).not.toBeNull();
    expect(turn1ResponseMsg!.id).toMatch(/^muse_a-/);
    const pendingPart = turn1ResponseMsg!.parts.find((p) => p.type === "tool-acquireMovie") as
      | { state?: string; approval?: { id: string } }
      | undefined;
    expect(pendingPart?.state).toBe("approval-requested");
    expect(pendingPart?.approval?.id).toBeTruthy();

    // ---- Turn 2a: User skips approval card and sends a brand-new message! ----
    // Without `sanitizePendingToolsForModel`, ai@6.0.201 throws AI_MissingToolResultsError!
    serverReplyMode = "new_topic_reply";
    const skipUser: UIMessage = {
      id: "muse_u_2",
      role: "user",
      parts: [{ type: "text", text: "算了换一部喜剧吧" }],
    };
    const sanitizedForSkip = sanitizePendingToolsForModel([turn1User, turn1ResponseMsg!, skipUser], {
      preserveLastAssistant: false,
    });
    const modelMsgsSkip = await convertToModelMessages(sanitizedForSkip, {
      tools,
      ignoreIncompleteToolCalls: true,
    });
    const resSkip = streamText({ model, messages: modelMsgsSkip, tools });
    expect(await resSkip.text).toContain("喜剧");
    expect(executedCount).toBe(0);

    // ---- Turn 2b: User DENIES approval -> execute NOT called ----
    serverReplyMode = "confirm_reply";
    const deniedAssistant: UIMessage = {
      ...turn1ResponseMsg!,
      parts: turn1ResponseMsg!.parts.map((p) =>
        p.type === "tool-acquireMovie"
          ? {
              ...p,
              state: "approval-responded" as const,
              approval: { id: pendingPart!.approval!.id, approved: false, reason: "暂不下载" },
            }
          : p,
      ) as UIMessage["parts"],
    };
    const resDeny = streamText({
      model,
      messages: await convertToModelMessages(
        sanitizePendingToolsForModel([turn1User, deniedAssistant], { preserveLastAssistant: true }),
        { tools, ignoreIncompleteToolCalls: true },
      ),
      tools,
    });
    let denyFinishedMsg: UIMessage | null = null;
    const uiResDeny = resDeny.toUIMessageStreamResponse({
      originalMessages: [turn1User, deniedAssistant],
      generateMessageId: generateId,
      onFinish: ({ responseMessage }) => {
        denyFinishedMsg = responseMessage;
      },
    });
    await uiResDeny.text();
    expect(executedCount).toBe(0);
    expect(denyFinishedMsg!.id).toBe(turn1ResponseMsg!.id);

    // ---- Turn 2c: User APPROVES -> execute runs ONCE & Turn 2 keeps exact same responseMessage.id ----
    const approvedAssistant: UIMessage = {
      ...turn1ResponseMsg!,
      parts: turn1ResponseMsg!.parts.map((p) =>
        p.type === "tool-acquireMovie"
          ? {
              ...p,
              state: "approval-responded" as const,
              approval: { id: pendingPart!.approval!.id, approved: true },
            }
          : p,
      ) as UIMessage["parts"],
    };
    const resApprove = streamText({
      model,
      messages: await convertToModelMessages(
        sanitizePendingToolsForModel([turn1User, approvedAssistant], { preserveLastAssistant: true }),
        { tools, ignoreIncompleteToolCalls: true },
      ),
      tools,
    });
    let approveFinishedMsg: UIMessage | null = null;
    const uiResApprove = resApprove.toUIMessageStreamResponse({
      originalMessages: [turn1User, approvedAssistant],
      generateMessageId: generateId,
      onFinish: ({ responseMessage }) => {
        approveFinishedMsg = responseMessage;
      },
    });
    await uiResApprove.text();
    expect(executedCount).toBe(1);
    expect(executedTitles).toEqual(["沙丘2"]);
    // Turn 1 and Turn 2 MUST share identical message ID so DB upserts in place with ZERO duplicate rows!
    expect(approveFinishedMsg!.id).toBe(turn1ResponseMsg!.id);
    // Wire payload sent to OpenAI-compatible gateway must be standard tool role with zero private fields
    const lastGatewayPayload = capturedRequests[capturedRequests.length - 1]!;
    const toolMsg = lastGatewayPayload.messages.find((m) => m.role === "tool");
    expect(toolMsg).toBeTruthy();
    expect(String(toolMsg?.content)).toContain("沙丘2");

    // ---- Turn 2d: Orphaned historical `approval-responded` (simulated mid-flight Turn-2 crash) ----
    // When the user sends a new message afterward, `sanitizePendingToolsForModel(..., { preserveLastAssistant: false })`
    // MUST strip the orphaned `approval-responded` part so zero dangling `assistant.tool_calls` hit the gateway!
    capturedRequests = [];
    serverReplyMode = "new_topic_reply";
    const followUpUser: UIMessage = {
      id: "muse_u_3",
      role: "user",
      parts: [{ type: "text", text: "刚才好像断了，算了换一部喜剧吧" }],
    };
    const sanitizedOrphan = sanitizePendingToolsForModel([turn1User, approvedAssistant, followUpUser], {
      preserveLastAssistant: false,
    });
    const orphanModelMsgs = await convertToModelMessages(sanitizedOrphan, {
      tools,
      ignoreIncompleteToolCalls: true,
    });
    const resAfterCrash = streamText({ model, messages: orphanModelMsgs, tools });
    expect(await resAfterCrash.text).toContain("喜剧");
    const wireAfterCrash = capturedRequests[0]!.messages;
    const anyDanglingToolCalls = wireAfterCrash.some(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
    );
    expect(anyDanglingToolCalls).toBe(false);
  });

  it("persists the FULL assistant response via consumeSseStream: consumeStream even if client disconnects after first chunk", async () => {
    const delayedServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const write = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        write({
          id: "chatcmpl_delay",
          object: "chat.completion.chunk",
          created: 1700000010,
          model: "test-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "第一段回复，" }, finish_reason: null }],
        });
        setTimeout(() => {
          write({
            id: "chatcmpl_delay",
            object: "chat.completion.chunk",
            created: 1700000010,
            model: "test-model",
            choices: [{ index: 0, delta: { content: "第二段完整结尾！" }, finish_reason: null }],
          });
          write({
            id: "chatcmpl_delay",
            object: "chat.completion.chunk",
            created: 1700000010,
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
          res.write("data: [DONE]\n\n");
          res.end();
        }, 80);
      });
    });

    await new Promise<void>((resolve) => delayedServer.listen(0, "127.0.0.1", resolve));
    const addr = delayedServer.address();
    const delayedUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    try {
      const model = createOpenAICompatible({ name: "delay-test", baseURL: delayedUrl, apiKey: "k" }).chatModel(
        "test-model",
      );
      let persistedText = "";
      let resolveFinish!: () => void;
      const finishDone = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });

      const res = streamText({
        model,
        messages: [{ role: "user", content: "测试断连持久化" }],
      });
      const response = res.toUIMessageStreamResponse({
        consumeSseStream: consumeStream,
        onFinish: ({ responseMessage }) => {
          persistedText = responseMessage.parts
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join("");
          resolveFinish();
        },
      });

      // Simulate user closing/refreshing tab right after receiving the very first SSE chunk
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();

      await finishDone;
      expect(persistedText).toBe("第一段回复，第二段完整结尾！");
    } finally {
      await new Promise<void>((resolve) => delayedServer.close(() => resolve()));
    }
  });
});
