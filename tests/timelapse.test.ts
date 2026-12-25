import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { RunStory } from "../shared/run-story.js";
import { readCommand } from "../server/read-command.js";
import { readStory } from "../server/nursery-session.js";
import { addSecret } from "../server/secrets.js";
import { findMoments, pickMoments } from "../src/timelapse/moments.js";
import { doingAt, doingNow, lapseTime, playbackOf, realTime } from "../src/timelapse/playback.js";
import { asOf, tallyRun } from "../src/timelapse/reading.js";
import { inventedStart, writeInventedRun } from "./fixtures/invented-run.js";

const session = { id: "r1", sessionId: "e0", startedAt: inventedStart };

async function invented(use: (story: RunStory, sessionFile: string) => Promise<void> | void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "timelapse-"))), sessionFile = join(dir, "run.jsonl");
  try {
    const { finishedAt, cost } = writeInventedRun(sessionFile), run = { ...session, sessionFile, finishedAt };
    await use({ run: { id: "r1", attempt: 1, status: "succeeded", agent: "pi", error: null, cost, startedAt: inventedStart, finishedAt }, card: { id: "c1", title: "Reminders", repo: "/work/windowsill", board: "b1" }, ...(await readStory(run, dir)).summary }, sessionFile);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a session file becomes steps with files, results, times and cost", () => invented(async (story, sessionFile) => {
  const tally = tallyRun(story);
  assert.equal(story.steps.filter(step => step.type === "turn").length, 19);
  assert.equal(tally.cost.toFixed(4), story.run.cost!.toFixed(4));
  assert.deepEqual([tally.checks, tally.checksFailed], [7, 4]);
  const reminders = tally.files.find(file => file.path === "packages/server/src/reminders.ts")!;
  assert.deepEqual([reminders.changes, reminders.outside], [4, false]);
  const long = story.steps.findIndex(step => step.calls.some(call => call.ms === 412_000));
  assert.equal(story.steps[long].calls[0].passed, false);
  const {detail} = await readStory({ ...session, sessionFile, finishedAt: story.run.finishedAt }, dirname(sessionFile), story.steps[long].id);
  assert.equal(detail!.said, "Running the whole suite now.");
  assert.deepEqual(detail!.calls, [{ input: "npm test", output: "tests 214\npass 213\nfail 1" }]);
}));

test("a growing file is read on, a torn line waits, and another attempt's steps stay out", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "timelapse-"))), sessionFile = join(dir, "run.jsonl");
  const said = (at: string, content: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content } });
  try {
    const run = { ...session, sessionFile, startedAt: "2026-01-01T10:00:00.000Z", finishedAt: null };
    writeFileSync(sessionFile, `{"type":"session","id":"e0"}\n${said("2026-01-01T09:00:00.000Z", "Earlier attempt")}\nnot json\n${said("2026-01-01T10:00:01.000Z", "One")}\n`);
    const words = async () => (await readStory(run, dir)).summary.steps.map(step => step.said);
    assert.deepEqual(await words(), ["One"]);
    const next = said("2026-01-01T10:00:02.000Z", "Two é");
    appendFileSync(sessionFile, next.slice(0, 60));
    assert.deepEqual(await words(), ["One"]);
    appendFileSync(sessionFile, `${next.slice(60)}\n`);
    assert.deepEqual(await words(), ["One", "Two é"]);
    assert.deepEqual((await readStory({ ...run, sessionFile: join(dir, "gone.jsonl") }, dir)).summary, { recorded: false, partial: false, files: [], steps: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a live snapshot stops at the last entry, with the command still open", () => invented(async (story, sessionFile) => {
  const long = story.steps.flatMap(step => step.calls).find(call => call.ms === 412_000)!;
  const now = Date.parse(long.startedAt) + 60_000;
  const {summary: part} = await readStory({ ...session, sessionFile, finishedAt: new Date(now).toISOString() }, dirname(sessionFile));
  assert.equal(part.steps.at(-1)!.calls[0].open, true);
  assert.deepEqual(doingNow(asOf({ ...story, ...part, run: { ...story.run, status: "running", finishedAt: null } }, now)), { activity: "wait", file: null, step: part.steps.length - 1, label: "npm test" });
}));

test("moments tell quotes, records and guesses apart", () => invented(story => {
  const moments = findMoments(story), titled = (title: string) => moments.find(moment => moment.title.startsWith(title));
  assert.equal(titled("May have been stuck: 3")!.basis, "pattern");
  assert.equal(titled("Checks passed again after 3 failures")!.basis, "record");
  assert.deepEqual([titled("Named a cause")!.basis, titled("Named a cause")!.quoted], ["words", true]);
  assert.match(titled("Named a cause")!.detail, /^That explains it/);
  assert.match(titled("Owned up to a slip")!.detail, /^I missed that/);
  assert.match(titled("Changed course")!.detail, /^I'm backing out/);
  assert.match(titled("Paid about")!.detail, /no longer cached/);
  assert.equal(titled("Finished with a report")!.step, story.steps.length - 1);
  assert.equal(new Set(moments.map(moment => moment.key)).size, moments.length);
  const top = pickMoments(moments, 5);
  assert.equal(top.length, 5);
  assert.deepEqual(top, [...top].sort((a, b) => a.at - b.at));
}));

test("a run of any length plays in half a minute, and both clocks agree", () => invented(story => {
  const playback = playbackOf(story, findMoments(story));
  assert.ok(playback.length >= 8 && playback.length <= 30);
  assert.ok(Math.abs(playback.beats.at(-1)!.to - playback.length) < 1e-6);
  for (const t of [1, 5, 9, 14]) assert.ok(Math.abs(lapseTime(playback, realTime(playback, t)) - t) < 0.02, `second ${t}`);
  const tally = tallyRun(story);
  for (const file of tally.files) {
    const touches = playback.touches.filter(touch => touch.file === file.index);
    assert.equal(touches.filter(touch => touch.changed).length, file.changes, file.path);
  }
  assert.equal(doingAt(story, playback, playback.length).activity, "say");
}));

test("a command's files and checks are read from its text", () => {
  const command = readCommand("cd /repo && sed -n 1,20p src/a.ts && npm test -- a > /tmp/log 2>&1");
  assert.ok(command.looks.some(path => path.endsWith("src/a.ts")));
  assert.ok(command.check);
});


test("story and expanded steps share Nursery's path, header, attempt and size checks", () => {
  return invented(async (story, sessionFile) => {
    const root = dirname(sessionFile), run = {...session, sessionFile, finishedAt: story.run.finishedAt};
    const missing = async (file: string, dir = root, sessionId = run.sessionId) => {
      const {summary, detail} = await readStory({...run, sessionFile: file, sessionId}, dir, 0);
      assert.equal(summary.recorded, false);
      assert.equal(detail, undefined);
    };
    await missing(sessionFile, join(root, "elsewhere"));
    await missing(sessionFile, root, "wrong");
    if (process.platform !== "win32") {
      const link = join(root, "linked.jsonl");
      symlinkSync(sessionFile, link);
      await missing(link);
    }
    const later = await readStory({...run, startedAt: run.finishedAt!}, root, 0);
    assert.equal(later.summary.steps.length, 1);
    assert.equal(later.summary.files.length, 0);
    assert.equal(later.detail?.said, story.steps.at(-1)!.said);
    truncateSync(sessionFile, 64 * 1024 * 1024 + 1);
    await missing(sessionFile);
  });
});

test("redact before extracting paths, tool names, check names, previews and detail; cap the whole detail", () => invented(async (_, sessionFile) => {
  const secret = "invented-sprout-secret-123", pasted = "invented-credential-456";
  addSecret(secret);
  const entry = (message: object) => JSON.stringify({type: "message", timestamp: inventedStart, message});
  const call = (id: string, name: string, command: string) => ({type: "toolCall", id, name, arguments: {command}});
  writeFileSync(sessionFile, [
    '{"type":"session","id":"e0"}',
    entry({role: "user", content: "x".repeat(2 * 1024 * 1024)}),
    entry({role: "assistant", stopReason: "error", errorMessage: secret, content: [
      {type: "text", text: secret}, {type: "thinking", thinking: secret},
      call("a", "bash", `cat ${secret}.ts`), call("b", "bash", `API_KEY=${pasted} cat ${pasted}.ts`),
      call("c", "bash", `npm test ${secret}.test.ts`), call("d", secret, secret),
    ]}),
    entry({role: "toolResult", toolCallId: "a", content: `${secret} ${"x".repeat(70000)}`}),
  ].join("\n"));
  const result = await readStory({...session, sessionFile, finishedAt: null}, dirname(sessionFile), 0);
  assert.equal(result.summary.partial, true);
  assert.equal(result.detail?.cut, true);
  assert.match(result.detail!.calls[0].output, /^\[redacted\]/);
  assert.ok(JSON.stringify(result.detail).length < 61_000);
  for (const value of [secret, pasted]) assert.ok(!JSON.stringify(result).includes(value));
}));

test("one oversized turn cannot exceed the call limit, even in detail", () => invented(async (_, sessionFile) => {
  const content = Array.from({length: 513}, () => ({type: "toolCall", name: "bash", arguments: {command: "pwd"}}));
  writeFileSync(sessionFile, '{"type":"session","id":"e0"}\n' + JSON.stringify({type: "message", timestamp: inventedStart, message: {role: "assistant", content}}));
  const result = await readStory({...session, sessionFile, finishedAt: null}, dirname(sessionFile), 0);
  assert.equal(result.summary.partial, true);
  assert.equal(result.summary.steps[0].calls.length, 512);
  assert.equal(result.detail!.calls.length, 512);
}));
