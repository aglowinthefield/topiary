// What a card run's shim (server/pi-shim.mjs) keeps of each Pi event in the run's log: only the fields
// `reducePiEvent` in server/pi-events.ts reads. The log then holds no tool results, no partial-message snapshots and
// no prompt, which keeps it small and keeps out most of what could carry a secret. Keep the two in step:
// tests/pi-spool.test.ts replays the event fixtures raw and through this, and compares the effects.
// No imports, so the shim loads this file with Node's own type stripping.

type Fields = Record<string, unknown>;

/** The part of a parsed Pi event the reducer needs, or undefined for an event it ignores. */
export function spoolEvent(event: unknown): unknown {
  // null, numbers and arrays stay as they are: the reducer marks the stream invalid on them.
  if (!event || typeof event !== "object" || Array.isArray(event)) return event;
  const { type } = event as Fields;
  const field = (name: string) => (event as Fields)[name];
  switch (type) {
    case "agent_settled": return { type, aborted: field("aborted") };
    case "turn_start": case "turn_end": return { type };
    case "message_start": case "message_end": return { type, message: message(field("message")) };
    case "message_update": {
      const update = field("assistantMessageEvent") as Fields | null | undefined;
      return update?.type === "text_delta" ? { type, assistantMessageEvent: { type: "text_delta", delta: update.delta } } : undefined;
    }
    case "tool_execution_start": return { type, toolCallId: field("toolCallId"), toolName: field("toolName"), args: field("args") };
    case "tool_execution_end": return { type, toolCallId: field("toolCallId"), isError: field("isError") };
    default: return undefined;
  }
}

/** A message's agent label, usage, stop reason and error, and an assistant message's text parts. */
function message(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const { role, provider, model, usage, stopReason, errorMessage, content } = value as Fields;
  const text = role === "assistant" && Array.isArray(content)
    ? content.filter(part => (part as Fields | null)?.type === "text").map(part => ({ type: "text", text: (part as Fields).text }))
    : undefined;
  return { role, provider, model, usage, stopReason, errorMessage, content: text };
}
