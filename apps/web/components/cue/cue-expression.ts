export type CueExpression = "still" | "idle" | "thinking" | "working" | "waiting" | "happy" | "puzzled";

/** Express the outcome of a real tool call. A polite sentence is never a receipt. */
export function replyExpression(parts: readonly unknown[], busy: boolean, latest: boolean, live: boolean): CueExpression {
  if (!busy && !latest) return "still";
  let working = false;
  let reaction: CueExpression = "still";
  for (const raw of parts) {
    const p = raw as { type?: string; toolName?: string; state?: string; output?: unknown } | null;
    if (!p || !(p.type?.startsWith("tool-") || p.type === "dynamic-tool")) continue;
    const name = p.toolName ?? p.type.slice(5);
    if (p.state === "approval-requested" || name === "askUserChoice" && p.state === "input-available") return "waiting";
    if (p.state === "input-streaming" || p.state === "input-available") working = true;
    const result = p.output as { blocked?: boolean; ok?: boolean; choices?: unknown[]; status?: string } | undefined;
    if (result?.status === "duplicate_intent") continue;
    if (p.state === "output-error" || result?.blocked || (result?.ok === false && result.status !== "unchanged")) reaction = "puzzled";
    else if (p.state === "output-available" && (name === "presentMediaChoices" && result?.choices?.length ||
      name === "rememberPreference" && result?.ok || name === "checkEpisodeResources" && result?.status === "found")) reaction = "happy";
  }
  if (busy) return working ? "working" : "thinking";
  return live ? reaction : "still";
}
