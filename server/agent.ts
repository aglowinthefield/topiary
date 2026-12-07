// A .ts specifier: server/pi-shim.mjs loads this file with Node's type stripping, which keeps specifiers as written.
import { classifyProviderFailure, describeProviderFailure } from "./provider-failure.ts";

// Pi reports the provider and model on every assistant message. Topiary keeps only that label so the board
// can show which agent ran each phase (for example anthropic/claude-… versus openai-codex/gpt-…).
const part = (value: unknown) => typeof value === "string" ? value.replace(/[^\w.:@/+-]/g, "").slice(0, 80) : "";

export function agentLabel(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const { role, provider, model } = message as { role?: unknown; provider?: unknown; model?: unknown };
  if (role !== "assistant") return null;
  const label = [part(provider), part(model)].filter(Boolean).join("/");
  return label || null;
}

// A run can switch models (for example after a fallback). Keep each distinct label in first-use order.
export function addAgent(existing: string, label: string): string {
  const labels = existing ? existing.split(", ") : [];
  if (labels.includes(label) || labels.length >= 4) return existing;
  return [...labels, label].join(", ");
}

export function agentsInStream(stream: string): string {
  let agents = "";
  for (const line of stream.split("\n")) {
    try {
      const event = JSON.parse(line) as { type?: string; message?: unknown };
      if (event.type !== "message_start" && event.type !== "message_end") continue;
      const label = agentLabel(event.message);
      if (label) agents = addAgent(agents, label);
    } catch { /* The verdict parser reports malformed streams. */ }
  }
  return agents;
}

// Pi reports token usage and its provider-priced cost on each assistant message_end. Topiary sums them per
// attempt. Missing or malformed fields count as 0 so one odd event never poisons the attempt total.
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cost: number };
const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export function messageUsage(message: unknown): Usage | null {
  if (!message || typeof message !== "object") return null;
  const { role, usage } = message as { role?: unknown; usage?: unknown };
  if (role !== "assistant" || !usage || typeof usage !== "object") return null;
  const value = usage as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: unknown };
  const cost = value.cost && typeof value.cost === "object" ? (value.cost as { total?: unknown }).total : undefined;
  return {
    inputTokens: Math.round(amount(value.input)), outputTokens: Math.round(amount(value.output)),
    cacheReadTokens: Math.round(amount(value.cacheRead)), cacheWriteTokens: Math.round(amount(value.cacheWrite)), cost: amount(cost),
  };
}

export function usageInStream(stream: string): Usage {
  const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 };
  for (const line of stream.split("\n")) {
    try {
      const event = JSON.parse(line) as { type?: string; message?: unknown };
      if (event.type !== "message_end") continue;
      const usage = messageUsage(event.message);
      if (usage) for (const key of Object.keys(total) as (keyof Usage)[]) total[key] += usage[key];
    } catch { /* The verdict parser reports malformed streams. */ }
  }
  return total;
}

/** Why a reply stopped short, for each of Pi's stop reasons other than "stop" and "error". */
const stoppedShort = new Map([
  ["length", "the reply hit the model's output limit"],
  ["toolUse", "the last message called a tool instead of replying"],
  ["aborted", "the reply was aborted"],
]);

/**
 * The text of a Pi run's final, complete reply (`--print --mode json`). A tool-free run must send exactly one
 * assistant message; with `toolUse`, earlier messages may call tools and only the last one is the reply. Throws naming
 * what was wrong: the run never settled, was aborted, sent the wrong number of assistant messages, stopped early,
 * or replied with nothing. The error is fixed text: callers store and show it, and the stream's own text (a stop
 * reason, a provider error, a line that is not JSON) can carry a secret that JSON escaping hides from `redact`.
 */
export function settledReply(stream: string, { toolUse = false }: { toolUse?: boolean } = {}): string {
  let text: string | undefined, settled = false, aborted = false, stopReason: string | undefined, errorMessage: string | undefined, messages = 0;
  for (const line of stream.split("\n").filter(Boolean)) {
    let event;
    try { event = JSON.parse(line) as { type?: string; aborted?: boolean; message?: { role?: string; stopReason?: string; errorMessage?: string; content?: { type: string; text?: string }[] } }; }
    catch { throw new Error("Pi printed a line that is not a JSON event"); }
    if (event.type === "agent_settled") { settled = true; aborted = event.aborted === true; }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      messages++;
      stopReason = event.message.stopReason;
      errorMessage = event.message.errorMessage;
      text = event.message.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("");
    }
  }
  // Pi normalizes provider stop reasons (Anthropic end_turn, OpenAI stop, ...) to "stop" for a finished reply.
  if (!settled) throw new Error("Pi never reported agent_settled");
  if (aborted) throw new Error("the run was aborted");
  if (toolUse ? messages < 1 : messages !== 1) throw new Error(`expected ${toolUse ? "an" : "1"} assistant message, got ${messages}`);
  // A provider error is named by its kind only.
  if (stopReason === "error") throw new Error(`the provider failed: ${describeProviderFailure(classifyProviderFailure(errorMessage))}`);
  if (stopReason !== "stop") throw new Error(stoppedShort.get(stopReason ?? "") ?? "the reply stopped for a reason Pi did not name");
  if (!text?.trim()) throw new Error("the reply had no text");
  return text;
}
