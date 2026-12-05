import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { initialPiStreamState, reducePiLine } from "../server/pi-events.js";
import { spoolEvent } from "../server/pi-spool.js";

const fixtures = join(import.meta.dirname, "fixtures", "pi-events");

/** A raw line as the shim spools it (server/pi-shim.mjs), before redaction, which changes nothing here. */
function spooled(line: string): string | undefined {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return "not json"; }
  const kept = spoolEvent(event);
  return kept === undefined ? undefined : JSON.stringify(kept);
}

function replay(lines: (string | undefined)[]) {
  let state = initialPiStreamState();
  const effects = [];
  for (const line of lines) {
    if (line === undefined) continue;
    const result = reducePiLine(state, line, { now: 0, worktree: "/work/card", redact: text => text });
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

// The run's log keeps only what the reducer reads, so a restarted server rebuilds the same state from it.
for (const name of readdirSync(fixtures)) test(`the spooled ${name} gives the reducer the same state and effects as Pi's own output`, () => {
  const lines = readFileSync(join(fixtures, name), "utf8").split("\n").filter(Boolean);
  assert.deepEqual(replay(lines.map(spooled)), replay(lines));
});

test("the spool drops tool results, user prompts and message snapshots", () => {
  const cut = (event: unknown) => { const line = spooled(JSON.stringify(event)); return line === undefined ? undefined : JSON.parse(line); };
  assert.equal(cut({ type: "tool_execution_update", toolCallId: "a", partialResult: "secret" }), undefined);
  assert.deepEqual(cut({ type: "tool_execution_end", toolCallId: "a", isError: false, result: { content: "file text" } }), { type: "tool_execution_end", toolCallId: "a", isError: false });
  assert.deepEqual(cut({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "the prompt" }] } }), { type: "message_end", message: { role: "user" } });
  assert.equal(cut({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" }, message: { content: [] } }), undefined);
});
