import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { blockingStats } from "../server/blocking.js";
import { renderMetrics } from "../server/metrics.js";

async function until(check: () => boolean, what: string, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// The worker reads a run's worktree fingerprint at every turn end, while Pi carries on writing events. This test runs
// in the server's own process, so it could not go on while Git held the event loop: a blocking read would never see
// `hold` removed.
test("a turn end waits for its worktree fingerprint off the event loop, and the events after it stay unapplied until then", { skip: process.platform === "win32" && "the fake git is a shell script" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-fingerprint-"));
  const repo = join(dir, "repo"), bin = join(dir, "bin"), fakePi = join(dir, "pi-fake"), script = join(dir, "pi-fake.mjs");
  const hold = join(dir, "hold"), held = join(dir, "held"), reads = join(dir, "reads"), finish = join(dir, "finish");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), previousPath = process.env.PATH;
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  // Only the fingerprint's diff passes --no-renames. While `hold` exists it waits, and says so in `held`; each one that
  // finishes adds a line to `reads`.
  execFileSync("mkdir", [bin]);
  writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" --no-renames "*) fingerprint=1 ;; *) fingerprint= ;; esac
if [ -n "$fingerprint" ] && [ -e "${hold}" ]; then : > "${held}"; while [ -e "${hold}" ]; do sleep 0.01; done; fi
"${realGit}" "$@"; status=$?
if [ -n "$fingerprint" ]; then echo read >> "${reads}"; fi
exit $status
`);
  chmodSync(join(bin, "git"), 0o755);
  // One turn that runs bash and ends once the worker has read the worktree as it started, then more output straight
  // after the turn end, then the report once the test writes `finish`.
  writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
// Gone with the test's directory, so a test that fails part way leaves nothing running.
const when = (ready, then) => !existsSync(${JSON.stringify(dir)}) ? process.exit(0) : ready() ? then() : setTimeout(() => when(ready, then), 10);
emit({ type: "agent_start" });
emit({ type: "turn_start" });
emit({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "echo one > notes.md" } });
writeFileSync("notes.md", "one\\n");
emit({ type: "tool_execution_end", toolCallId: "b1", isError: false });
when(() => existsSync(${JSON.stringify(reads)}), () => {
  writeFileSync(${JSON.stringify(hold)}, "");
  emit({ type: "turn_end" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "after the turn end\\n" } });
  when(() => existsSync(${JSON.stringify(finish)}), () => {
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
    emit({ type: "agent_settled", aborted: false });
    process.stdout.end(() => process.exit(0));
  });
});
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${script}" "$@"\n`);
  chmodSync(fakePi, 0o755);
  process.env.PATH = `${bin}${delimiter}${previousPath}`;
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  try {
    const card = board.createCard({ title: "Fingerprint", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    const log = join(dir, "data", "runs", run.id, "events.jsonl");
    await until(() => existsSync(held), "the turn end's fingerprint read");
    await until(() => readFileSync(log, "utf8").includes("after the turn end"), "Pi's output after the turn end");

    // Git is still reading the fingerprint: neither the turn end nor anything after it is applied, and the offset a
    // restart would resume from is the turn end's line, so a restart reads that turn end again rather than losing it.
    const events = readFileSync(log, "utf8"), waiting = board.getRun(run.id)!;
    assert.equal(waiting.turns, 0);
    assert.doesNotMatch(waiting.output, /Turn 1|after the turn end/);
    assert.equal(waiting.eventsOffset, Buffer.byteLength(events.slice(0, events.indexOf('{"type":"turn_end"'))));

    rmSync(hold);
    await until(() => board.getRun(run.id)!.output.includes("after the turn end"), "the events after the turn end");
    const applied = board.getRun(run.id)!;
    assert.equal(applied.turns, 1);
    assert.ok(applied.output.indexOf("Turn 1: bash ×1") < applied.output.indexOf("after the turn end"), applied.output);

    writeFileSync(finish, "");
    await until(() => board.getRun(run.id)!.status !== "running", "the run to finish");
    assert.equal(board.getRun(run.id)!.status, "review", board.getRun(run.id)!.error ?? "");

    // The worktree as it started, then at the turn end: each Git step counted as an asynchronous call, none as blocking.
    const text = renderMetrics({ runs: [], reviews: [], cards: [], closes: [] }, { runs: 0, reviews: 0, pullRequests: 0, work: [] }, "1", blockingStats());
    assert.deepEqual(text.match(/^topiary_\w+_call_duration_seconds_count\{site="worker\.worktreeFingerprint\.[^"]+"\} \d+$/gm), [
      'topiary_async_call_duration_seconds_count{site="worker.worktreeFingerprint.diff"} 2',
      'topiary_async_call_duration_seconds_count{site="worker.worktreeFingerprint.ls-files"} 2',
      'topiary_async_call_duration_seconds_count{site="worker.worktreeFingerprint.hash-object"} 1',
    ]);
  } finally {
    process.env.PATH = previousPath;
    rmSync(hold, { force: true });
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
