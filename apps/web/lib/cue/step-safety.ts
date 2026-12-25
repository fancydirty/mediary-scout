import { wrapLanguageModel, type LanguageModel } from "ai";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { CUE_APPROVAL_TOOL_NAMES, cueActionTarget, TOOL_NAME_TO_ACTION, type CueApprovalToolName } from "./shared";
import type { createCueTurnGuard } from "./turn-guard";

const external = new Set(["webSearchMedia", "readWebPage"]);
const writes = new Set([...CUE_APPROVAL_TOOL_NAMES, "manageCueFile", "rememberPreference", "proposeCollection", "updateAcquisitionPreferences"]);

/** The SDK starts tool execution as soon as it parses each call. Delay only
 * writes until every external read in this provider step has been registered. */
export function guardCueModel(model: LanguageModel, guard: ReturnType<typeof createCueTurnGuard>,
  memory?: { verify: () => Promise<void>; signal: AbortSignal }) {
  if (typeof model === "string" || model.specificationVersion !== "v3") throw Error("Cue requires a v3 language model");
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v3",
    async transformParams({ params }) {
      if (!memory) return params;
      await memory.verify();
      const abortSignal = params.abortSignal ? AbortSignal.any([params.abortSignal, memory.signal]) : memory.signal;
      return { ...params, abortSignal };
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      if (result.content.some(p => p.type === "tool-call" && external.has(p.toolName))) guard.taint();
      return result;
    },
    async wrapStream({ doStream }) {
      const response = await doStream();
      const deferred: LanguageModelV3StreamPart[] = [];
      const text: LanguageModelV3StreamPart[] = [];
      const partialWrites = new Set<string>();
      const actions = new Set<string>();
      const holdText = guard.tainted || guard.getVerifiedMedia().length > 0;
      let failed = false;
      const stream = response.stream.pipeThrough(new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
        transform(part, controller) {
          if (part.type === "error") failed = true;
          if (part.type === "tool-input-start" || part.type === "tool-call") {
            if (external.has(part.toolName)) guard.taint();
            if (writes.has(part.toolName)) {
              if (part.type === "tool-input-start") partialWrites.add(part.id);
              else {
                if (CUE_APPROVAL_TOOL_NAMES.has(part.toolName)) {
                  // Multiple distinct operations use the Deck. Equivalent
                  // retries do not change an otherwise clean direct decision.
                  const action = TOOL_NAME_TO_ACTION[part.toolName as CueApprovalToolName];
                  try { actions.add(cueActionTarget(action, JSON.parse(part.input))); }
                  catch { actions.add(part.toolCallId); } // SDK validation will reject the malformed call.
                }
                deferred.push(part);
              }
              return;
            }
          }
          if ((part.type === "tool-input-delta" || part.type === "tool-input-end") && partialWrites.has(part.id)) return;
          if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") {
            // Keep ordinary chat streaming. Once there is evidence for an action,
            // release this step's prose only if the step did not propose one.
            if (holdText) {
              text.push(part);
              return;
            }
          }
          if (part.type === "finish") {
            const accepted = !failed && (part.finishReason.unified === "tool-calls" || part.finishReason.unified === "stop");
            if (!accepted && deferred.length > 0) {
              const id = "cue-incomplete-step-notice";
              const message = part.finishReason.unified === "length"
                ? "本轮回复因长度限制未完整生成，未执行任何写入操作，请重试。"
                : "本轮回复未能安全完成，未执行任何写入操作，请重试。";
              controller.enqueue({ type: "text-start", id });
              controller.enqueue({ type: "text-delta", id, delta: message });
              controller.enqueue({ type: "text-end", id });
            } else if (!actions.size) {
              for (const item of text) controller.enqueue(item);
            }
            if (accepted) {
              if (actions.size > 1) guard.requireConfirmation();
              for (const call of deferred) controller.enqueue(call);
            }
          }
          controller.enqueue(part);
        },
      }));
      return { ...response, stream };
    },
  } });
}
