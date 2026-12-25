import type { MuseUIMessage } from "./shared";

function messageValue(message: MuseUIMessage): string {
  return JSON.stringify({ role: message.role, parts: message.parts, metadata: message.metadata });
}

/** The SDK posts decisions together only after the last card is answered.
 * A poll can arrive in between. Keep just those local answers whose exact
 * server-issued card is still pending. Reissued and settled cards always win. */
function mergeOpenDeck(local: MuseUIMessage, server: MuseUIMessage): MuseUIMessage {
  if (local.role !== "assistant" || !local.parts.some(part =>
    "state" in part && part.state === "approval-responded")) return server;
  return { ...server, parts: server.parts.map(part => {
    if (!("state" in part) || part.state !== "approval-requested") return part;
    const answer = local.parts.find(old => "state" in old && old.state === "approval-responded" &&
      old.type === part.type && old.toolCallId === part.toolCallId && old.approval.id === part.approval.id);
    return answer ?? part;
  }) };
}

/** Merge canonical history updates without changing array identity on an idle no-op poll. */
export function mergeMuseHistoryMessages(
  previous: MuseUIMessage[],
  incoming: readonly MuseUIMessage[],
): MuseUIMessage[] {
  const byId = new Map(previous.map((message) => [message.id, message]));
  let changed = false;

  for (const row of incoming) {
    const existing = byId.get(row.id);
    const message = existing && existing === previous.at(-1) && row === incoming.at(-1) ? mergeOpenDeck(existing, row) : row;
    if (!existing || messageValue(existing) !== messageValue(message)) {
      byId.set(message.id, message);
      changed = true;
    }
  }
  if (!changed) return previous;

  const previousOrder = new Map(previous.map((message, index) => [message.id, index]));
  const incomingOrder = new Map(incoming.map((message, index) => [message.id, previous.length + index]));
  return [...byId.values()].sort((a, b) => {
    const aTime = Date.parse(a.metadata?.createdAt ?? "");
    const bTime = Date.parse(b.metadata?.createdAt ?? "");
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
    const aOrder = previousOrder.get(a.id) ?? incomingOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = previousOrder.get(b.id) ?? incomingOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return aOrder - bOrder;
  });
}

export { mergeMuseHistoryMessages as mergeCueHistoryMessages };
