// A made-up run in the shape Pi writes, for the Time-lapse tests and the pictures in docs/lab. Nothing here happened.
import { writeFileSync } from "node:fs";

export const inventedRoot = "/work/windowsill";
export const inventedStart = "2026-01-14T15:00:00.000Z";
interface Call { command?: string; edit?: [path: string, before: string, after: string]; read?: string; write?: [path: string, content: string]; task?: string; out?: string; failed?: boolean; seconds?: number }
interface Turn { said?: string; thought?: string; seconds?: number; calls?: Call[]; fresh?: number; written?: number; idle?: number }

const ts = "packages/server/src";
const turns: Turn[] = [
  { said: "I'll start with where reminders are scheduled, then look for a test that covers a clock change.", seconds: 9, fresh: 21_000, calls: [{ command: `rg -n "scheduleReminder" ${ts}`, out: `${ts}/reminders.ts:41: scheduleReminder` }, { read: "AGENTS.md" }, { read: `${ts}/reminders.ts`, out: "export function scheduleReminder() {}" }] },
  { thought: "The schedule stores local wall time. I need to see who reads it.", seconds: 14, fresh: 9_000, calls: [{ read: `${ts}/plants.ts` }, { read: `${ts}/clock.ts` }, { command: `sed -n 1,80p ${ts}/queue.ts && sed -n 1,60p ${ts}/notify.ts` }] },
  { said: "Reproducing it first: a test that crosses the autumn clock change.", seconds: 31, fresh: 7_500, written: 2_600, calls: [{ write: ["tests/reminders.test.ts", "test('one reminder on the long night', () => {\n  assert.equal(sent.length, 1);\n});\n"] }] },
  { seconds: 6, calls: [{ command: "npm test -- reminders", out: "tests 1\npass 0\nfail 1", failed: true, seconds: 22 }] },
  { said: "It fails as the report says: two reminders, an hour apart. Next I'll look at how the queue names a reminder.", seconds: 12, calls: [{ read: `${ts}/queue.ts` }, { read: "packages/server/migrations/004-reminders.sql" }, { read: "docs/scheduling.md" }] },
  { said: "Trying the smallest thing: skip a reminder sent in the last hour.", seconds: 24, written: 1_900, calls: [{ edit: [`${ts}/reminders.ts`, "send(plant);", "if (!sentWithinHour(plant)) send(plant);"] }] },
  { seconds: 5, calls: [{ command: "npm test -- reminders", out: "tests 3\npass 2\nfail 1", failed: true, seconds: 24 }] },
  { thought: "Ferns are watered every 40 minutes in the demo data, so an hour is too coarse.", seconds: 19, written: 1_400, calls: [{ edit: [`${ts}/reminders.ts`, "sentWithinHour(plant)", "sentWithinMinutes(plant, 30)"] }] },
  { seconds: 5, calls: [{ command: "npm test -- reminders", out: "tests 3\npass 2\nfail 1", failed: true, seconds: 23 }] },
  { said: "That explains it: the key is built from local time, and 1:30 happens twice that night. The two rows really are different keys.", seconds: 38, written: 3_300, calls: [{ read: `${ts}/clock.ts` }] },
  { said: "I'm backing out the time window and keying each reminder by its UTC instant instead.", seconds: 27, written: 2_800, calls: [{ edit: [`${ts}/reminders.ts`, "if (!sentWithinMinutes(plant, 30)) send(plant);", "send(plant);"] }, { edit: [`${ts}/clock.ts`, "localKey(at)", "at.toISOString()"] }, { edit: [`${ts}/queue.ts`, "key: localKey(at)", "key: instantKey(at)"] }] },
  { seconds: 6, calls: [{ command: "npm test -- reminders", out: "tests 3\npass 3\nfail 0", seconds: 21 }] },
  { said: "Old rows still carry local keys, so they need a migration.", seconds: 33, written: 3_100, calls: [{ write: ["packages/server/migrations/009-reminder-instant.sql", "UPDATE reminders SET key = instant;\n"] }, { edit: [`${ts}/queue.ts`, "readKey(row)", "row.instant"] }] },
  { said: "Running the whole suite now.", seconds: 5, calls: [{ command: "npm test", out: "tests 214\npass 213\nfail 1", failed: true, seconds: 412 }] },
  { said: "One failure, in the calendar export. I missed that it builds the same key by hand.", seconds: 21, fresh: 58_000, calls: [{ read: "packages/server/src/calendar.ts" }, { edit: ["packages/server/src/calendar.ts", "localKey(at)", "instantKey(at)"] }, { edit: ["tests/calendar.test.ts", "'01:30'", "'2026-10-25T00:30:00.000Z'"] }] },
  { seconds: 5, calls: [{ command: "npm test", out: "tests 214\npass 214\nfail 0", seconds: 405 }, { command: "npm run typecheck", out: "Found 0 errors", seconds: 11 }] },
  { said: "Everything passes. Asking for a second look at the migration before I write it up.", seconds: 8, calls: [{ task: "Review the migration for rows written during the change.", out: "No blockers. Say in the docs that old keys are rewritten once.", seconds: 96 }] },
  { seconds: 18, written: 1_500, calls: [{ edit: ["docs/scheduling.md", "Reminders are keyed by local time.", "Reminders are keyed by the instant they are due.\nOld keys are rewritten once."] }, { edit: [`${ts}/reminders.ts`, "// local", "// instant"] }] },
  { said: "Plants now get one reminder on the night the clocks change. Reminders were keyed by local time, and 1:30 comes round twice that night. They are now keyed by the instant they are due, and a migration rewrites the old keys. All 214 tests pass.", seconds: 16, written: 1_200 },
];

/** Writes the run's session file and returns when it ended and what it cost. */
export function writeInventedRun(file: string): { finishedAt: string; cost: number; turns: number } {
  let at = Date.parse(inventedStart), context = 0, id = 0, total = 0;
  const lines: object[] = [], stamp = () => new Date(at).toISOString();
  const add = (entry: object) => lines.push({ id: `e${id++}`, timestamp: stamp(), ...entry });
  add({ type: "session", version: 3, cwd: inventedRoot });
  at += 1000;
  add({ type: "message", message: { role: "user", content: "Watering reminders arrive twice on the night the clocks change. Find out why and fix it." } });
  turns.forEach((turn, index) => {
    at += (turn.seconds ?? 8) * 1000;
    const fresh = turn.fresh ?? 2_400, output = turn.written ?? 420, remembered = Math.max(0, context - (fresh > 50_000 ? fresh : 0));
    const cost = { input: 0, cacheWrite: fresh * 0.00000625, cacheRead: remembered * 0.0000005, output: output * 0.000025, total: 0 };
    cost.total = cost.cacheWrite + cost.cacheRead + cost.output; total += cost.total; context = remembered + fresh;
    const calls = (turn.calls ?? []).map((call, nth) => ({ call, id: `c${index}-${nth}`, ...(call.command ? { name: "bash", arguments: { command: call.command } }
      : call.edit ? { name: "edit", arguments: { path: call.edit[0], edits: [{ oldText: call.edit[1], newText: call.edit[2] }] } }
        : call.write ? { name: "write", arguments: { path: call.write[0], content: call.write[1] } }
          : call.task ? { name: "subagent", arguments: { agent: "reviewer", task: call.task } } : { name: "read", arguments: { path: call.read } }) }));
    add({ type: "message", message: { role: "assistant", durationMs: (turn.seconds ?? 8) * 1000, stopReason: calls.length ? "toolUse" : "stop", usage: { input: 0, output, cacheRead: remembered, cacheWrite: fresh, cost },
      content: [...turn.thought ? [{ type: "thinking", thinking: turn.thought }] : [], ...turn.said ? [{ type: "text", text: turn.said }] : [], ...calls.map(({ id, name, arguments: args }) => ({ type: "toolCall", id, name, arguments: args }))] } });
    for (const { call, id: toolCallId, name } of calls) {
      const ms = (call.seconds ?? 0.3) * 1000; at += ms;
      add({ type: "message", message: { role: "toolResult", toolCallId, toolName: name, durationMs: ms, isError: !!call.failed, content: [{ type: "text", text: call.out ?? "ok" }] } });
    }
  });
  writeFileSync(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
  return { finishedAt: stamp(), cost: total, turns: turns.length };
}
