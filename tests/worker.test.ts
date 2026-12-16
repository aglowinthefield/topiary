import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { insertCard, preMigrationDatabase } from "./pre-migration.js";
import { Board } from "../server/board.js";
import { PoisonedSessionError, Worker, wrapUpMessage, continuationMessage, sessionIntact } from "../server/worker.js";
import { STUCK_MESSAGE } from "../server/stuck.js";
import { isRunTimeout } from "../server/failure-summary.js";
import { runOutcome } from "../server/telemetry.js";
import { Integration, IntegrationConflictError } from "../server/integration.js";

test("an uncommitted repository cannot start a worktree or consume an attempt", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "uncommitted\n");
    const board = new Board(join(dir, "board.sqlite"));
    const worker = new Worker(board, join(dir, "data"), join(dir, "missing-pi"));
    const card = board.createCard({ title: "Start", body: "", repo });
    assert.throws(() => worker.start(card), /Move.*Ready/);
    board.setStatus(card.id, "ready");
    assert.throws(() => worker.start(board.getCard(card.id)!), /initial commit/);
    assert.equal(board.getCard(card.id)?.status, "ready");
    assert.deepEqual(board.listRuns(card.id), []);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("card transcript groups tool activity by turn without storing tool arguments or results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const events = [
      { type: "turn_start" },
      { type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "SECRET_ARGUMENT" } },
      { type: "tool_execution_end", toolCallId: "a", isError: false, result: { content: "SECRET_RESULT" } },
      { type: "tool_execution_start", toolCallId: "b", toolName: "read" },
      { type: "tool_execution_end", toolCallId: "b", isError: false },
      { type: "tool_execution_start", toolCallId: "c", toolName: "bash" },
      { type: "tool_execution_end", toolCallId: "c", isError: true },
      { type: "turn_end", message: { stopReason: "toolUse" } },
      { type: "turn_start" },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Checked the layout." } },
      { type: "tool_execution_start", toolCallId: "d", toolName: "edit" },
      { type: "turn_end", message: { stopReason: "stop" } },
      { type: "agent_settled", aborted: false },
    ];
    writeFileSync(fakePi, `#!/bin/sh\nprintf 'change\\n' >> README.md\nprintf '%s\\n' ${events.slice(0, 8).map(event => `'${JSON.stringify(event)}'`).join(" ")}\nsleep 0.8\nprintf '%s\\n' ${events.slice(8).map(event => `'${JSON.stringify(event)}'`).join(" ")}\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Transcript", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.listCards(repo)[0]?.turns === 1);
    assert.equal(board.getRun(run.id)?.status, "running");
    await waitFor(() => board.getRun(run.id)?.status === "review");
    assert.equal(board.listCards(repo)[0]?.turns, 2);
    const output = board.getRun(run.id)!.output;
    assert.match(output, /Turn 1: read ×2, bash ×1; 1 failed/);
    assert.match(output, /Turn 2: edit ×1; 1 unfinished/);
    assert.match(output, /worktree: 1 changed file \(README\.md\)/);
    assert.match(output, /Checked the layout\./);
    assert.doesNotMatch(output, /SECRET_ARGUMENT|SECRET_RESULT|\[tool:/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a board's shared caches point the agent at the main checkout's cache, and only when enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$TURBO_CACHE_DIR" > "${dir}/seen-$(basename "$PWD")"\nprintf '%s' "$IMPRESSION_SESSION" > "${dir}/impression-$(basename "$PWD")"\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const repoBoard = board.addRepo(repo);
    const runCard = async (title: string) => {
      const card = board.createCard({ title, body: "", repo });
      board.setStatus(card.id, "ready");
      const run = worker.start(board.getCard(card.id)!);
      await waitFor(() => board.getRun(run.id)?.status === "review");
      assert.equal(readFileSync(join(dir, `impression-${card.id}`), "utf8"), "read", "a card run reads Impression's memories without sending its transcript");
      return readFileSync(join(dir, `seen-${card.id}`), "utf8");
    };
    assert.equal(await runCard("Off"), "");
    board.setSharedCaches(repoBoard.id, ["turbo"]);
    assert.equal(await runCard("On"), join(repo, ".turbo/cache"));
    assert.throws(() => board.setSharedCaches(repoBoard.id, ["turb0"]), /Unknown shared cache "turb0"; known caches are turbo/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a multi-megabyte Pi event line (a screenshot read back) does not kill the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), big = join(dir, "big.json");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(big, JSON.stringify({ type: "turn_end", message: { stopReason: "stop", content: [{ type: "image", data: "A".repeat(3_000_000) }] } }) + "\n");
    writeFileSync(fakePi, `#!/bin/sh\ncat '${big}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Big event", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status !== "running");
    assert.equal(board.getRun(run.id)?.status, "review", board.getRun(run.id)?.error ?? "");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run keeps the agent's final message as its markdown report, separate from the transcript", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const events = [
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Reading the code." }, { type: "toolCall", name: "read" }] } },
      { type: "tool_execution_start", toolCallId: "a", toolName: "read" },
      { type: "tool_execution_end", toolCallId: "a", isError: false },
      { type: "turn_end" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "**Answer: yes.**\n\n- one\n- two\n" }] } },
      { type: "turn_end" },
      { type: "agent_settled", aborted: false },
    ];
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' ${events.map(event => `'${JSON.stringify(event)}'`).join(" ")}\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Research", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status === "review");
    assert.equal(board.getRun(run.id)!.report, "**Answer: yes.**\n\n- one\n- two");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a transient provider error followed by successful Pi settlement is Review, while a terminal error is diagnosed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const errorEvent = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "OpenAI API error (503): SECRET_PROVIDER_DETAIL" } });
    const successEvent = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' '${errorEvent}' '${successEvent}' '{"type":"agent_settled","aborted":false}'\necho 'SECRET_STDERR' >&2\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Recover", body: "", repo });
    board.setStatus(card.id, "ready");
    const recovered = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(recovered.id)?.status !== "running");
    assert.equal(board.getRun(recovered.id)?.status, "review");
    assert.match(board.getRun(recovered.id)!.output, /provider request failed \(HTTP 503\)/i);
    assert.match(board.getRun(recovered.id)!.output, /recovered and continued/i);
    assert.match(board.getRun(recovered.id)!.output, /SECRET_PROVIDER_DETAIL/);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' '${errorEvent}' '{"type":"agent_settled","aborted":false}'\necho 'SECRET_STDERR' >&2\n`);
    const terminal = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(terminal.id)?.status !== "running");
    assert.equal(board.getRun(terminal.id)?.status, "failed");
    assert.match(board.getRun(terminal.id)!.error!, /provider request failed \(HTTP 503\)/i);
    assert.match(board.getRun(terminal.id)!.error!, /SECRET_PROVIDER_DETAIL.*stderr: SECRET_STDERR/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** The board's automatic retries in Statistics, as [run retried, run started]. */
const retries = (board: Board) => board.statsInput({ churn: true }).interventions!.filter(item => item.kind === "retry").map(item => [item.runId, item.startedRunId]);

test("a run Anthropic blocks as output duplication is retried once, without narration, in a fresh session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), calls = join(dir, "calls");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const blocked = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs. To learn more, visit https://www.anthropic.com/legal/commercial-terms." } });
    // Records each call's session id and prompt, then fails with the block every time.
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n%s\\n---\\n' "$4" "$8" >> '${calls}'\nprintf '%s\\n' '${blocked.replace(/'/g, "'\\''")}' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Blocked", body: "", repo });
    board.setStatus(card.id, "ready");
    const first = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.listRuns(card.id).length === 2 && board.listRuns(card.id).every(run => run.status !== "running"));
    await new Promise(resolve => setTimeout(resolve, 300));
    const runs = board.listRuns(card.id);
    assert.equal(runs.length, 2, "a second block does not retry again");
    const retry = runs.find(run => run.id !== first.id)!;
    assert.equal(retry.attempt, 2);
    assert.notEqual(retry.sessionId, first.sessionId);
    const [firstCall, retryCall] = readFileSync(calls, "utf8").split("---\n");
    assert.match(firstCall, /write one plain sentence/);
    assert.doesNotMatch(retryCall, /write one plain sentence/);
    assert.match(retryCall, /Do not narrate before tool calls/);
    assert.match(retryCall, new RegExp(`^${retry.sessionId}\n`));
    assert.match(board.getRun(first.id)!.output, /Topiary will retry once in a fresh session without the narration instruction/);
    assert.match(retry.output, /Retry of attempt 1/);
    assert.ok(board.listCardEvents(card.id).some(event => /Attempt 2 started without the narration instruction/.test(event.reason)));
    assert.deepEqual(retries(board), [[first.id, retry.id]], "Statistics count it as an automatic retry of attempt 1");
    assert.equal(board.getCard(card.id)!.status, "failed");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Pi settlement requests review; retry uses the same card worktree and session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), promptFile = join(dir, "prompt.txt");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s\\n' '{"type":"turn_start"}' '{"type":"message_start","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-4-5"}}' '{"type":"message_end","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-4-5","stopReason":"stop"}}' '{"type":"turn_end"}' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Worked offline."}}' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Test", body: "No network", repo });
    board.setStatus(card.id, "ready");
    const first = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(first.id)?.status === "review");
    assert.match(board.getRun(first.id)!.output, /Worked offline/);
    assert.equal(board.getRun(first.id)!.agent, "anthropic/claude-sonnet-4-5");
    assert.equal(board.getCard(card.id)!.runAgent, "anthropic/claude-sonnet-4-5");
    const fingerprint = "a".repeat(64);
    board.addReviewComment(card.id, first.id, fingerprint, "README.md", 4, "add", "changed", "Add a regression test", 2);
    assert.throws(() => worker.start(board.getCard(card.id)!), /Submit or remove draft review comments/);
    assert.equal(board.listRuns(card.id).length, 1);
    board.requestChanges(card.id, first.id, fingerprint);
    const next = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(next.id)?.status === "review");
    assert.equal(next.attempt, 2);
    assert.match(readFileSync(promptFile, "utf8"), /Add a regression test/);
    assert.match(readFileSync(promptFile, "utf8"), /README\.md/);
    assert.match(readFileSync(promptFile, "utf8"), /"fileLine":2/);
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(next.worktree, first.worktree);
    assert.equal(board.listCards(repo)[0]?.turns, 2);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("the agent reviewer's requested changes still reach the run after a failed attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), promptFile = join(dir, "prompt.txt");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Test", body: "", repo });
    board.setStatus(card.id, "ready");
    const first = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(first.id)?.status === "review");
    const db = new DatabaseSync(join(dir, "board.sqlite"));
    db.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,cost,changes) VALUES (?,?,'needs_human',?,0,0,0,0,0,?)")
      .run(card.id, first.id, new Date().toISOString(), JSON.stringify([{ path: "README.md", comment: "Compute the limit once" }]));
    db.close();
    // The next attempt dies before Pi starts (a rebase conflict, say).
    board.finish(board.claim(card.id).id, "failed", "Rebase conflicted");
    const retry = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(retry.id)?.status === "review");
    assert.equal(retry.attempt, 3);
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /Compute the limit once/);
    assert.match(prompt, /When a change names a kind of problem[^.]*run the search it gives and fix every instance of that kind it finds[^.]*say in your report how you found every instance/);
    assert.match(prompt, /Start your report with numbered answers to these changes, in their order[^.]*\. The next review[^.]*reads only the start of a long report, so put the answers before any verification log/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("a conflict retry tells Pi to reconcile only the card branch with current main", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), promptFile = join(dir, "prompt.txt");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "initial\n");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Resolve safely", body: "Update README", repo });
    board.setStatus(card.id, "ready");
    const first = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(first.id)?.status === "review");
    writeFileSync(join(first.worktree!, "README.md"), "card change\n");
    writeFileSync(join(repo, "README.md"), "main change\n");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "main change");
    const main = git("rev-parse", "main");
    const integration = new Integration(board, data);
    await assert.rejects(integration.approve(board.getCard(card.id)!, integration.review(board.getCard(card.id)!).fingerprint), IntegrationConflictError);
    assert.equal(board.listMergeFailures(repo).length, 1);
    renameSync(first.worktree!, `${first.worktree!}-moved`);
    assert.throws(() => worker.start(board.getCard(card.id)!), /worktree is missing/);
    assert.equal(board.listRuns(card.id).length, 1);
    assert.equal(board.listMergeFailures(repo).length, 1);
    renameSync(`${first.worktree!}-moved`, first.worktree!);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nexit 1\n`);
    const failed = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(failed.id)?.status === "failed");
    assert.match(readFileSync(promptFile, "utf8"), /README\.md/);
    assert.equal(board.listMergeFailures(repo).length, 1);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    const retry = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(retry.id)?.status === "review");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /README\.md/);
    assert.match(prompt, new RegExp(main));
    assert.match(prompt, /merge (current )?main into (the )?card worktree/i);
    assert.match(prompt, /do not (change|modify|merge into) main/i);
    assert.equal(retry.worktree, first.worktree);
    assert.equal(retry.sessionId, first.sessionId);
    assert.equal(retry.attempt, 3);
    assert.deepEqual(board.listMergeFailures(repo), []);
    assert.equal(git("rev-parse", "main"), main);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Pi termination distinguishes Topiary stop and shutdown from an unexplained exit 143", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Exit provenance", body: "", repo });
    board.setStatus(card.id, "ready");
    writeFileSync(fakePi, "#!/bin/sh\nexit 143\n");
    chmodSync(fakePi, 0o755);
    const external = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(external.id)?.status === "failed");
    assert.match(board.getRun(external.id)!.error!, /Pi exited \(143\); termination source unknown \(Topiary did not send SIGTERM\)/);

    writeFileSync(fakePi, "#!/bin/sh\nexec sleep 30\n");
    const stopped = worker.start(board.getCard(card.id)!);
    worker.stop(stopped.id);
    await waitFor(() => board.getRun(stopped.id)?.status === "failed");
    assert.match(board.getRun(stopped.id)!.error!, /Topiary sent SIGTERM: manual stop/);

    const shutdown = worker.start(board.getCard(card.id)!);
    await worker.shutdown("server received SIGTERM");
    assert.match(board.getRun(shutdown.id)!.error!, /Topiary sent SIGTERM: server received SIGTERM/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a killed run's error names the tool call it was stuck in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const event = { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "timeout 1800 sh -c 'until ! pgrep -f verify; do sleep 5; done'" } };
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(event).replace(/'/g, "'\\''")}'\nexec sleep 30\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Stuck", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => worker.withLive([board.getCard(card.id)!])[0].live?.tool === "bash");
    worker.stop(run.id);
    await waitFor(() => board.getRun(run.id)?.status === "failed");
    assert.match(board.getRun(run.id)!.error!, /Topiary sent SIGTERM: manual stop; stuck in bash for 0 min: timeout 1800 sh -c 'until ! pgrep -f verify; do sleep 5; done'; no settlement event/);

    writeFileSync(fakePi, "#!/bin/sh\nexec sleep 30\n");
    const idle = worker.start(board.getCard(card.id)!);
    worker.stop(idle.id);
    await waitFor(() => board.getRun(idle.id)?.status === "failed");
    assert.match(board.getRun(idle.id)!.error!, /manual stop; no tool was running;/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an agent run is given 60 minutes from its start, wrap-up 10 minutes before, and keeps that limit in its run record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
    const card = board.createCard({ title: "Timeout", body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    // The shim enforces the limit from the run record even with no server running (tests/run-reattach.test.ts).
    const spec = JSON.parse(readFileSync(join(dir, "data", "runs", run.id, "run.json"), "utf8"));
    const startedAt = Date.parse(board.getRun(run.id)!.startedAt);
    assert.equal(spec.deadline - startedAt, 60 * 60 * 1000);
    assert.equal(spec.deadline - spec.wrapUpAt, 10 * 60 * 1000);
    assert.equal(spec.timeoutLabel, "60-minute run timeout");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(board.getRun(run.id)?.status, "running");
    worker.stop(run.id);
    await waitFor(() => board.getRun(run.id)?.status === "failed");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A deadline, not a wait: a run reaches Review well inside it. On a Windows runner each run starts PowerShell for its
// job and a shim, so 5 s was too little for a run that first brings its card up to date.
async function waitFor(predicate: () => boolean, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Worker did not finish");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test("draining refuses new runs and waits only for runs a restart would end: on Windows every run, elsewhere none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nsleep 2\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Long run", body: "", repo });
    const other = board.createCard({ title: "Queued", body: "", repo });
    board.setStatus(card.id, "ready"); board.setStatus(other.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    let drained = false;
    const drain = worker.drain().then(() => { drained = true; });
    assert.throws(() => worker.start(board.getCard(other.id)!), /waiting for active runs to finish before restarting/);
    assert.equal(board.listRuns(other.id).length, 0);
    if (process.platform === "win32") {
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(drained, false);
      await drain;
      assert.equal(board.getRun(run.id)?.status, "review");
    } else {
      // Once the run's shim is up in its own session, it outlives a restart, so the drain is over while it still runs.
      await waitFor(() => drained);
      assert.equal(board.getRun(run.id)?.status, "running");
      assert.equal(worker.blockingCount, 0);
      await waitFor(() => board.getRun(run.id)?.status === "review");
    }
    assert.equal(worker.activeCount, 0);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Pi usage is summed per attempt and per card, and older attempts stay unrecorded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const usage = (input: number, output: number, total: number) => ({ input, output, cacheRead: 100, cacheWrite: 10, totalTokens: input + output + 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });
    const events = [
      { type: "message_start", message: { role: "assistant", provider: "anthropic", model: "claude" } },
      { type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: usage(1000, 200, 0.25) } },
      { type: "message_end", message: { role: "user", usage: usage(9, 9, 9) } },
      { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "overloaded", usage: usage(5, 0, 0.01) } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { ...usage(500, 100, 0.125), cost: "bogus" } } },
      { type: "agent_settled", aborted: false },
    ];
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' ${events.map(event => `'${JSON.stringify(event)}'`).join(" ")}\n`);
    chmodSync(fakePi, 0o755);
    const path = join(dir, "board.sqlite");
    let board = new Board(path);
    const card = board.createCard({ title: "Usage", body: "", repo });
    board.setStatus(card.id, "ready");
    // Simulate an attempt recorded before usage tracking existed.
    const legacy = board.claim(card.id);
    board.finish(legacy.id, "failed", "old");
    board.close();
    const db = new DatabaseSync(path);
    db.prepare("UPDATE runs SET inputTokens=NULL, outputTokens=NULL, cacheReadTokens=NULL, cacheWriteTokens=NULL, cost=NULL WHERE id=?").run(legacy.id);
    db.close();
    board = new Board(path);
    const worker = new Worker(board, join(dir, "data"), fakePi);
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status === "review");
    const recorded = board.getRun(run.id)!;
    assert.deepEqual([recorded.inputTokens, recorded.outputTokens, recorded.cacheReadTokens, recorded.cacheWriteTokens], [1505, 300, 300, 30]);
    assert.ok(Math.abs(recorded.cost! - 0.26) < 1e-9, "user messages and malformed cost are ignored");
    assert.equal(board.getRun(legacy.id)?.cost, null, "older attempts are not reported as free");
    const total = board.getCard(card.id)!;
    assert.ok(Math.abs(total.cost! - 0.26) < 1e-9);
    assert.equal(total.inputTokens, 1505);
    assert.equal(total.usageIncomplete, 1, "card total flags the unrecorded older attempt");
    assert.ok(Math.abs(board.listBoards()[0].cost24h - 0.26) < 1e-9);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("card runs and conflict repairs pass their resolved Pi model and thinking level before the prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), argsFile = join(dir, "args.txt");
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Models", body: "", repo });
    board.setStatus(card.id, "ready");
    const args = () => readFileSync(argsFile, "utf8").split("\n").slice(0, -1);
    const unset = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(unset.id)?.status === "review");
    assert.deepEqual(args().slice(0, 7), ["--mode", "json", "--session-id", unset.sessionId, "-e", wrapUpExtension, "--"]);
    board.updateSettings({ agentModels: { work: { model: "anthropic/claude-sonnet-4-5", thinking: "medium" }, conflict: { model: "anthropic/claude-sonnet-4-5", thinking: "" }, review: { model: "", thinking: "" }, draft: { model: "", thinking: "" } } });
    board.setAgentModels(board.listBoards()[0].id, { conflict: { model: "openai-codex/gpt-5.5", thinking: "xhigh" } });
    const work = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(work.id)?.status === "review");
    assert.deepEqual(args().slice(0, 11), ["--mode", "json", "--session-id", work.sessionId, "--model", "anthropic/claude-sonnet-4-5", "--thinking", "medium", "-e", wrapUpExtension, "--"]);
    board.recordMergeFailure(card.id, ["README.md"], "conflict");
    const conflict = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(conflict.id)?.status === "review");
    assert.deepEqual(args().slice(0, 11), ["--mode", "json", "--session-id", conflict.sessionId, "--model", "openai-codex/gpt-5.5", "--thinking", "xhigh", "-e", wrapUpExtension, "--"]);
    assert.match(args().slice(11).join("\n"), /merge-conflict repair attempt/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a board's model ladder runs attempt 1 on the card-run model and later attempts on the retry model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), argsFile = join(dir, "args.txt");
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "Ladder", body: "", repo });
    board.setStatus(card.id, "ready");
    board.setAgentModels(board.listBoards()[0].id, { work: { model: "anthropic/claude-sonnet-4-5", thinking: "high" }, conflict: { model: "openai-codex/gpt-5.5", thinking: "" }, retry: { model: "anthropic/claude-opus-4-1", thinking: "" } });
    const models = () => readFileSync(argsFile, "utf8").split("\n").slice(4, 8);
    const first = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(first.id)?.status === "review");
    assert.equal(first.attempt, 1);
    assert.deepEqual(models(), ["--model", "anthropic/claude-sonnet-4-5", "--thinking", "high"]);
    for (const attempt of [2, 3]) {
      const retry = worker.start(board.getCard(card.id)!);
      await waitFor(() => board.getRun(retry.id)?.status === "review");
      assert.equal(retry.attempt, attempt);
      // A blank retry thinking level keeps the card-run level.
      assert.deepEqual(models(), ["--model", "anthropic/claude-opus-4-1", "--thinking", "high"]);
    }
    // Conflict repairs keep their own model; the ladder covers card runs only.
    board.recordMergeFailure(card.id, ["README.md"], "conflict");
    const conflict = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(conflict.id)?.status === "review");
    assert.deepEqual(models(), ["--model", "openai-codex/gpt-5.5", "-e", wrapUpExtension]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function worktrunkFixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), fakeWt = join(dir, "wt-fake"), log = join(dir, "wt.log");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  // Pi only settles if the pre-start hook already ran in its worktree.
  writeFileSync(fakePi, `#!/bin/sh\necho pi >> '${log}'\n[ -f hooked ] || exit 1\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  writeFileSync(fakeWt, `#!/bin/sh\n[ "$1" = --version ] && { echo "wt v0.81.0"; exit 0; }\necho "$3 $4" >> '${log}'\nif [ "$4" = pre-start ]; then\n  [ -f '${join(dir, "fail")}' ] && { echo "npm ci failed"; exit 3; }\n  touch "$2/hooked"\nfi\n`);
  chmodSync(fakePi, 0o755); chmodSync(fakeWt, 0o755);
  const board = new Board(join(dir, "board.sqlite"));
  const card = board.createCard({ title: "Hooks", body: "", repo });
  board.setStatus(card.id, "ready");
  return { dir, repo, fakePi, fakeWt, log, board, card };
}

test("a new card worktree runs Worktrunk pre-start hooks before Pi, and a retry does not run them again", async () => {
  const { dir, fakePi, fakeWt, log, board, card } = worktrunkFixture();
  try {
    const worker = new Worker(board, join(dir, "data"), fakePi, fakeWt);
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status === "review");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["hook pre-start", "hook post-start", "pi"]);
    assert.match(board.getRun(run.id)!.output, /Worktrunk hooks done/);
    board.setStatus(card.id, "ready");
    const retry = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(retry.id)?.status === "review");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["hook pre-start", "hook post-start", "pi", "pi"]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed Worktrunk pre-start hook fails the attempt and removes the fresh worktree so a retry runs hooks again", async () => {
  const { dir, repo, fakePi, fakeWt, log, board, card } = worktrunkFixture();
  try {
    writeFileSync(join(dir, "fail"), "");
    const worker = new Worker(board, join(dir, "data"), fakePi, fakeWt);
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status === "failed");
    const failed = board.getRun(run.id)!;
    assert.match(failed.error ?? "", /Worktrunk pre-start hooks failed \(3\)/);
    assert.match(failed.output, /npm ci failed/);
    assert.equal(readFileSync(log, "utf8").trim(), "hook pre-start");
    assert.equal(execFileSync("git", ["-C", repo, "branch", "--list", `topiary/${card.id}`], { encoding: "utf8" }).trim(), "");
    assert.throws(() => readFileSync(join(dir, "data", "worktrees", card.id, "README.md")));
    rmSync(join(dir, "fail"));
    board.setStatus(card.id, "ready");
    const retry = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(retry.id)?.status === "review");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a `wt` binary that is not Worktrunk is ignored", async () => {
  const { dir, fakePi, log, board, card } = worktrunkFixture();
  try {
    const other = join(dir, "wiredtiger-wt");
    writeFileSync(other, `#!/bin/sh\necho "WiredTiger 11.2"\n`);
    chmodSync(other, 0o755);
    writeFileSync(fakePi, `#!/bin/sh\necho pi >> '${log}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    const run = new Worker(board, join(dir, "data"), fakePi, other).start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status === "review");
    assert.equal(readFileSync(log, "utf8").trim(), "pi");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stopping a run during Worktrunk pre-start hooks fails it without starting Pi", async () => {
  const { dir, fakePi, log, board, card } = worktrunkFixture();
  try {
    const slowWt = join(dir, "wt-slow");
    writeFileSync(slowWt, `#!/bin/sh\n[ "$1" = --version ] && { echo "wt v0.81.0"; exit 0; }\necho "$3 $4" >> '${log}'\nexec sleep 5\n`);
    chmodSync(slowWt, 0o755);
    const worker = new Worker(board, join(dir, "data"), fakePi, slowWt);
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => readFileSync(log, { encoding: "utf8", flag: "a+" }).includes("pre-start"));
    worker.stop(run.id);
    await waitFor(() => board.getRun(run.id)?.status === "failed");
    assert.match(board.getRun(run.id)!.error ?? "", /Topiary sent SIGTERM: manual stop/);
    assert.equal(readFileSync(log, "utf8").trim(), "hook pre-start");
    assert.equal(worker.activeCount, 0);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a local-mode card worktree starts from local main, whatever the checkout has checked out, and a missing main fails the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), ran = join(dir, "pi-ran");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", file);
  };
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    commit(repo, "README.md");
    const main = git(repo, "rev-parse", "main");
    // The operator's checkout is on another branch with work main does not have.
    git(repo, "checkout", "-q", "-b", "scratch");
    commit(repo, "scratch.txt");
    writeFileSync(fakePi, `#!/bin/sh\ntouch '${ran}'\nexit 0\n`);
    chmodSync(fakePi, 0o755);
    const board = new Board(join(dir, "board.sqlite")), data = join(dir, "data"), worker = new Worker(board, data, fakePi);
    const card = board.createCard({ title: "On main", body: "", repo });
    board.setStatus(card.id, "ready");
    const first = worker.start(board.getCard(card.id)!);
    assert.equal(git(join(data, "worktrees", card.id), "rev-parse", "HEAD"), main, "starts from local main, not the checked-out branch");
    await waitFor(() => board.getRun(first.id)?.status !== "running");
    rmSync(ran);

    // Without a main there is nothing to start the attempt on, so it fails before Pi starts.
    git(repo, "branch", "-D", "main");
    const second = worker.start(board.getCard(card.id)!);
    assert.equal(second.status, "failed");
    assert.match(second.error ?? "", /The repository has no local main branch/);
    assert.equal(existsSync(ran), false, "Pi never started");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("starts queued during a drain persist in order until claimed or cancelled", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-queue-"));
  try {
    const path = join(dir, "board.sqlite");
    const board = new Board(path);
    const a = board.createCard({ title: "A", body: "", repo: dir }), b = board.createCard({ title: "B", body: "", repo: dir });
    assert.throws(() => board.queueStart(a.id, "person"), /Move this card to Ready/);
    board.setStatus(a.id, "ready"); board.setStatus(b.id, "ready");
    board.queueStart(b.id, "person"); board.queueStart(a.id, "person"); board.queueStart(b.id, "person");
    board.close();
    const reopened = new Board(path);
    assert.equal(reopened.isStartQueued(a.id), true);
    assert.equal(reopened.getCard(a.id)?.startQueued, true);
    assert.equal(reopened.cancelQueuedStart(a.id), true);
    assert.equal(reopened.cancelQueuedStart(a.id), false);
    assert.equal(reopened.getCard(a.id)?.startQueued, false);
    assert.deepEqual(reopened.listDrainQueuedStarts(), [b.id]);
    reopened.queueStart(a.id, "person");
    assert.deepEqual(reopened.listDrainQueuedStarts(), [b.id, a.id]);
    reopened.claim(b.id);
    assert.deepEqual(reopened.listDrainQueuedStarts(), [a.id]);
    reopened.claim(a.id);
    assert.deepEqual(reopened.listDrainQueuedStarts(), []);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A fake Pi whose behavior is chosen per call from a script file: one line per call, `ok`, or an error message.
// Each call records its session id and appends to README.md once, so tests can see edits survive across sessions.
function fakeProviderPi(dir: string, script: string[]) {
  const pi = join(dir, "pi-fake"), calls = join(dir, "calls"), scriptFile = join(dir, "script");
  writeFileSync(scriptFile, script.join("\n") + "\n");
  writeFileSync(join(dir, "count"), "0");
  writeFileSync(pi, `#!/bin/sh
n=$(( $(cat '${dir}/count') + 1 )); printf '%s' "$n" > '${dir}/count'
printf '%s\\t%s\\n' "$4" "$(printf '%s' "$8" | head -c 100000 | tr '\\n' ' ')" >> '${calls}'
printf 'edit from call %s\\n' "$n" >> README.md
line=$(sed -n "\${n}p" '${scriptFile}')
if [ "$line" = ok ]; then printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop"}}' '{"type":"agent_settled","aborted":false}'
else printf '%s\\n' "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"stopReason\\":\\"error\\",\\"errorMessage\\":$line}}" '{"type":"agent_settled","aborted":false}'; fi
`);
  chmodSync(pi, 0o755);
  return { pi, calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean).map(line => { const [session, ...prompt] = line.split("\t"); return { session, prompt: prompt.join("\t") }; }) };
}
const rejectedHistory = JSON.stringify(`400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.105: role 'system' must precede an 'assistant' message or end the array; the directive-only form (content: [] with output_config) is accepted at any position"},"request_id":"req_x"}`);
const outputBlocked = JSON.stringify("This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs.");

function providerFixture(script: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const fake = fakeProviderPi(dir, script);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fake.pi);
  const card = board.createCard({ title: "Verify", body: "Add the flag", repo });
  board.setStatus(card.id, "ready");
  const settled = () => board.listRuns(card.id).every(run => run.status !== "running");
  return { dir, repo, board, worker, card, fake, settled, worktree: join(dir, "data", "worktrees", card.id) };
}

test("a rejected message history fails as a provider failure, then recovers once in a fresh session that keeps the worktree edits", async () => {
  const f = providerFixture([rejectedHistory, "ok"]);
  try {
    const first = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 2 && f.settled());
    const [recovery, rejected] = f.board.listRuns(f.card.id);
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.failureKind, "invalid-history");
    assert.match(rejected.error!, /^Provider request failed \(HTTP 400\).*invalid-history.*; Pi exited \(0\); settled/s, "the provider failure leads; the clean exit code is only detail");
    assert.equal(recovery.status, "review");
    assert.equal(recovery.failureKind, null);
    assert.equal(recovery.recoveryOf, first.id);
    assert.notEqual(recovery.sessionId, rejected.sessionId);
    assert.equal(recovery.sessionId, `topiary-${f.card.id}-2`);
    const calls = f.fake.calls();
    assert.equal(calls[0].session, rejected.sessionId);
    assert.equal(calls[1].session, recovery.sessionId);
    assert.match(calls[1].prompt, /rejected by the model provider \(invalid message history\)/);
    assert.match(calls[1].prompt, /Do not discard or reset existing changes/);
    assert.match(calls[1].prompt, /Add the flag/, "card context is repeated in the fresh session");
    // The first run's edit is still in the same worktree when the recovery run adds its own.
    assert.equal(readFileSync(join(f.worktree, "README.md"), "utf8"), "fixture\nedit from call 1\nedit from call 2\n");
    assert.match(recovery.output, /Fresh-session recovery of attempt 1/);
    assert.ok(f.board.listCardEvents(f.card.id).some(event => /Attempt 2 started in a fresh session to recover from attempt 1's rejected session history \(automatic\)/.test(event.reason)));
    assert.deepEqual(retries(f.board), [[first.id, recovery.id]], "Statistics count it as an automatic retry of attempt 1");
    // The rejected run's log stays as evidence.
    assert.match(f.board.getRun(first.id)!.error!, /messages\.105/);
    // Later runs resume the recovery session, not the rejected one.
    const next = f.board.claim(f.card.id);
    assert.equal(next.sessionId, recovery.sessionId);
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a recovery that is rejected again stops; ordinary retry refuses the poisoned session; manual recover runs again", async () => {
  const f = providerFixture([rejectedHistory, rejectedHistory, rejectedHistory, "ok"]);
  try {
    f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 2 && f.settled());
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(f.board.listRuns(f.card.id).length, 2, "no third automatic attempt");
    assert.equal(f.board.getCard(f.card.id)!.status, "failed");
    assert.ok(f.board.listCardEvents(f.card.id).some(event => /fresh-session recovery, was rejected by the provider again; Topiary will not recover automatically a second time/.test(event.reason)));
    assert.throws(() => f.worker.start(f.board.getCard(f.card.id)!), (error: unknown) => error instanceof PoisonedSessionError && /recover this card in a fresh session/.test(error.message));
    assert.equal(f.board.listRuns(f.card.id).length, 2, "the refused retry claimed nothing");
    const manual = f.worker.recover(f.card.id);
    assert.equal(manual.attempt, 3);
    assert.equal(manual.sessionId, `topiary-${f.card.id}-3`);
    await waitFor(() => f.board.listRuns(f.card.id).length === 3 && f.settled());
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(f.board.listRuns(f.card.id).length, 3, "a rejected manual recovery is not followed by another automatic one");
    assert.equal(f.board.getRun(manual.id)!.failureKind, "invalid-history");
    assert.deepEqual(retries(f.board).map(([, started]) => started), [f.board.listRuns(f.card.id).find(run => run.attempt === 2)!.id], "only the automatic recovery is an automatic retry");
    // Evidence is kept: every attempt's error and every edit is still there.
    assert.equal(readFileSync(join(f.worktree, "README.md"), "utf8"), "fixture\nedit from call 1\nedit from call 2\nedit from call 3\n");
    // A fourth call finally succeeds, by hand again.
    const last = f.worker.recover(f.card.id);
    await waitFor(() => f.board.getRun(last.id)!.status !== "running");
    assert.equal(f.board.getRun(last.id)!.status, "review");
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

// Stop and a retryable provider error race: Stop lands before Pi reports the error, after the worker has read the error
// while Pi still runs, or after Pi has exited with its close event still pending. Each way the run ends Stopped with
// the provider failure recorded, and nothing starts a new attempt.
const providerError = (message: string) => `printf '%s\\n' '${`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":${message}}}`.replace(/'/g, "'\\''")}' '{"type":"agent_settled","aborted":false}'`;
const posixOnly = process.platform === "win32" && "needs POSIX signal traps and stdout inheritance";
const sawProviderError = (board: Board, runId: string) => board.getRun(runId)!.output.includes("Provider request failed");
for (const [kind, message, failureKind, startedBy] of [
  ["a rejected history", rejectedHistory, "invalid-history", "manual"],
  ["an output-duplication block", outputBlocked, "output-blocked", "manual"],
  ["a rate limit on an automatic run", JSON.stringify("429 rate_limit_error"), "rate-limit", "auto"],
] as const) for (const order of ["stop first", "error first", "stop after Pi exits"] as const) {
  // Windows force-kills Pi without running its TERM trap, and its shell shim waits for a child holding stdout.
  test(`Stop with ${kind} in the stream ends the run Stopped and starts no new attempt (${order})`, { skip: order !== "error first" && posixOnly }, async () => {
    const f = providerFixture([]);
    const report = providerError(message), ready = join(f.dir, "ready"), release = join(f.dir, "release");
    try {
      writeFileSync(f.fake.pi, {
        // Pi reports the error only as it shuts down on SIGTERM, then exits cleanly.
        "stop first": `#!/bin/sh\ntrap '${report.replace(/'/g, "'\\''")}; kill $!; exit 0' TERM\nsleep 30 >/dev/null 2>&1 &\ntouch '${ready}'\nwait\n`,
        "error first": `#!/bin/sh\n${report}\nexec sleep 30\n`,
        // A leftover child that ignores SIGTERM keeps the shim waiting until the test has sent Stop, so Pi has exited
        // but the run is still open.
        "stop after Pi exits": `#!/bin/sh\n${report}\n(trap '' TERM; touch '${ready}'; while [ ! -f '${release}' ]; do sleep 0.05; done) &\nwhile [ ! -f '${ready}' ]; do sleep 0.05; done\n`,
      }[order]);
      if (startedBy === "auto") f.board.setAutoPickup(f.board.addRepo(f.repo).id, true, 1);
      const run = f.worker.start(f.board.getCard(f.card.id)!, { kind: startedBy === "auto" ? "pickup" : "queued" });
      // Pi itself has exited; its leftover child keeps the shim from recording the exit.
      const exited = () => {
        try { process.kill(JSON.parse(readFileSync(join(f.dir, "data", "runs", run.id, "shim.json"), "utf8")).piPid, 0); return false; }
        catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
      };
      if (order === "stop first") {
        await waitFor(() => existsSync(ready));
        assert.equal(sawProviderError(f.board, run.id), false, "Stop goes out before the error");
      } else await waitFor(() => sawProviderError(f.board, run.id) && (order === "error first" || exited()));
      f.worker.stop(run.id);
      writeFileSync(release, "");
      // Pi's close handler finishes the run and starts any automatic attempt in the same tick, so none can follow later.
      await waitFor(() => f.board.getRun(run.id)!.status !== "running");
      const runs = f.board.listRuns(f.card.id);
      assert.equal(runs.length, 1, "no new attempt");
      assert.equal(runOutcome(runs[0]), "topiary.runs.stopped", runs[0].error ?? "");
      assert.equal(runs[0].failureKind, failureKind);
      assert.equal(runs[0].retryScheduled, 0);
      assert.equal(f.board.getCard(f.card.id)!.status, "failed");
      assert.equal(f.board.getCard(f.card.id)!.failureSummary, "Stopped by hand");
      assert.doesNotMatch(runs[0].output, /will retry once/);
    } finally { writeFileSync(release, ""); f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
  });
}

test("a Stop the worker accepted wins over a clean settlement Pi reports before it closes", { skip: posixOnly }, async () => {
  const f = providerFixture([]);
  try {
    // Pi reports a retryable error, then on SIGTERM recovers: a successful reply and a clean settlement, exit 0.
    const recovered = `printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop"}}' '{"type":"agent_settled","aborted":false}'`;
    const error = `printf '%s\\n' '${`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":${JSON.stringify("503 upstream unavailable")}}}`}'`;
    writeFileSync(f.fake.pi, `#!/bin/sh\ntrap '${recovered.replace(/'/g, "'\\''")}; kill $!; exit 0' TERM\n${error}\nsleep 30 >/dev/null 2>&1 &\nwait\n`);
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => sawProviderError(f.board, run.id));
    f.worker.stop(run.id);
    await waitFor(() => f.board.getRun(run.id)!.status !== "running");
    const stopped = f.board.getRun(run.id)!;
    assert.equal(stopped.status, "failed");
    assert.match(stopped.error!, /Pi exited \(0\); Topiary sent SIGTERM: manual stop; .*; settled/);
    assert.equal(runOutcome(stopped), "topiary.runs.stopped");
    assert.equal(f.board.getCard(f.card.id)!.failureSummary, "Stopped by hand");
    assert.equal(f.board.listRuns(f.card.id).length, 1);
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

for (const [kind, message, failureKind, again] of [
  ["a rejected history", rejectedHistory, "invalid-history", "recover"],
  ["an output-duplication block", outputBlocked, "output-blocked", "start"],
] as const) test(`CI feedback a Stopped run took is restored after ${kind}, and reaches the run started by hand`, async () => {
  const f = providerFixture([]);
  try {
    // The first call reports the error and waits for Stop; the next call settles cleanly. Each records its prompt.
    const prompts = join(f.dir, "prompts"), once = join(f.dir, "once");
    writeFileSync(f.fake.pi, `#!/bin/sh\nfor prompt; do :; done\nprintf '%s\\n---\\n' "$prompt" >> '${prompts}'\nif [ -f '${once}' ]; then printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop"}}' '{"type":"agent_settled","aborted":false}'; exit 0; fi\ntouch '${once}'\n${providerError(message)}\nexec sleep 30\n`);
    f.board.recordCiFailure(f.card.id, "abc1234", "FAILED unit tests: SENTINEL_CI_FAILURE");
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => sawProviderError(f.board, run.id));
    f.worker.stop(run.id);
    await waitFor(() => f.board.getRun(run.id)!.status !== "running");
    assert.equal(f.board.listRuns(f.card.id).length, 1, "no automatic attempt");
    assert.equal(f.board.getRun(run.id)!.failureKind, failureKind);
    assert.match(f.board.getCiFeedback(f.card.id)?.failures ?? "", /SENTINEL_CI_FAILURE/);
    const next = again === "recover" ? f.worker.recover(f.card.id) : f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.getRun(next.id)!.status !== "running");
    assert.equal(f.board.getRun(next.id)!.status, "review");
    const [first, second] = readFileSync(prompts, "utf8").split("---\n");
    assert.match(first, /SENTINEL_CI_FAILURE/);
    assert.match(second, /SENTINEL_CI_FAILURE/, "the run started by hand is handed the same CI failures");
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("only a rejected-history failure can be recovered", async () => {
  const f = providerFixture([JSON.stringify("503 upstream unavailable")]);
  try {
    f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.settled());
    assert.throws(() => f.worker.recover(f.card.id), /Only a failed card whose latest run was rejected/);
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

for (const [name, message, kind] of [
  ["transient", "503 upstream unavailable", "transient"],
  ["billing", `400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}`, "billing"],
  ["auth", `401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`, "auth"],
  ["other 400", `400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 999999 > 128000"}}`, "invalid-request"],
] as const) {
  test(`a ${name} provider failure is classified, not recovered automatically, and an ordinary retry resumes the same session`, async () => {
    const f = providerFixture([JSON.stringify(message), "ok"]);
    try {
      const first = f.worker.start(f.board.getCard(f.card.id)!);
      await waitFor(() => f.settled());
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(f.board.listRuns(f.card.id).length, 1, "no automatic second run");
      assert.equal(f.board.getRun(first.id)!.status, "failed");
      assert.equal(f.board.getRun(first.id)!.failureKind, kind);
      assert.match(f.board.getRun(first.id)!.error!, /^Provider request failed/);
      const retry = f.worker.start(f.board.getCard(f.card.id)!);
      assert.equal(retry.sessionId, first.sessionId);
      await waitFor(() => f.board.getRun(retry.id)!.status !== "running");
      assert.equal(f.board.getRun(retry.id)!.status, "review");
      assert.equal(f.board.getRun(retry.id)!.recoveryOf, null);
      assert.match(f.fake.calls()[1].prompt, /Add the flag/, "only a timeout gets the short continuation");
      assert.doesNotMatch(f.fake.calls()[1].prompt, /ran out of time/);
    } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
  });
}

test("a clean run records no failure kind and reads as a success", async () => {
  const f = providerFixture(["ok"]);
  try {
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.settled());
    const done = f.board.getRun(run.id)!;
    assert.equal(done.status, "review");
    assert.equal(done.error, null);
    assert.equal(done.failureKind, null);
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("restart-time migration classifies provider failures already recorded, so the affected card can be recovered", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  try {
    const path = join(dir, "board.sqlite");
    const db = preMigrationDatabase(path), card = { id: "old" };
    insertCard(db, { id: card.id, repo: dir, status: "failed" });
    db.exec("ALTER TABLE runs DROP COLUMN failureKind; ALTER TABLE runs DROP COLUMN recoveryOf");
    const error = `Pi exited (0); settled; Provider request failed (HTTP 400): ${JSON.parse(rejectedHistory)}; stderr: x`;
    db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, error, startedAt) VALUES ('r1', ?, 1, 'failed', 's', ?, '2026-01-01')").run(card.id, error);
    db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, error, startedAt) VALUES ('r2', ?, 2, 'failed', 's', 'Pi exited (143)', '2026-01-02')").run(card.id);
    db.close();
    const board = new Board(path);
    assert.equal(board.getRun("r1")!.failureKind, "invalid-history");
    assert.equal(board.getRun("r2")!.failureKind, null);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("a recovery's spent budget survives a narration-free retry: invalid-history, recovery, output-blocked, retry, invalid-history stops", async () => {
  const f = providerFixture([rejectedHistory, outputBlocked, rejectedHistory, "ok"]);
  try {
    f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 3 && f.settled());
    await new Promise(resolve => setTimeout(resolve, 400));
    const runs = f.board.listRuns(f.card.id);
    assert.equal(runs.length, 3, "no second automatic recovery");
    assert.deepEqual(runs.map(run => run.failureKind), ["invalid-history", "output-blocked", "invalid-history"]);
    assert.ok(runs[0].recoveryOf, "the narration-free retry keeps the recovery lineage");
    assert.equal(f.board.getCard(f.card.id)!.status, "failed");
    assert.ok(f.board.listCardEvents(f.card.id).some(event => /will not recover automatically a second time/.test(event.reason)));
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("CI feedback a run consumed is restored when its narration-free replacement is rejected, then reaches the recovery run", async () => {
  const f = providerFixture([outputBlocked, rejectedHistory, "ok"]);
  try {
    f.board.recordCiFailure(f.card.id, "abc1234", "FAILED unit tests: SENTINEL_CI_FAILURE");
    f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 3 && f.settled());
    const [recovery, , first] = f.board.listRuns(f.card.id);
    assert.equal(first.failureKind, "output-blocked");
    assert.equal(recovery.status, "review");
    const prompts = f.fake.calls();
    assert.match(prompts[0].prompt, /SENTINEL_CI_FAILURE/);
    assert.match(prompts[2].prompt, /SENTINEL_CI_FAILURE/, "the recovery run is handed the same CI failures");
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("later runs resume the session of the latest run, including a successful narration-free replacement after a recovery", async () => {
  const f = providerFixture([rejectedHistory, outputBlocked, "ok"]);
  try {
    f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 3 && f.settled());
    const [replacement, , original] = f.board.listRuns(f.card.id);
    assert.equal(replacement.status, "review");
    assert.equal(replacement.sessionId, `topiary-${f.card.id}-3`);
    assert.notEqual(replacement.sessionId, original.sessionId);
    assert.equal(f.board.claim(f.card.id).sessionId, replacement.sessionId);
  } finally { f.board.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

const wrapUpExtension = join(import.meta.dirname, "..", "scripts", "pi-wrap-up.mjs");

// A fake Pi that loads the real wrap-up extension from its `-e` argument and works in turns until it is steered.
// `obey` writes a report a moment after the steer and settles; `ignore` keeps working until it is killed.
function wrapUpFixture(behaviour: "obey" | "ignore") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), script = join(dir, "pi-fake.mjs"), steers = join(dir, "steers.jsonl");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(script, `import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2), handlers = {};
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
let steered = false;
const pi = {
  on: (name, handler) => { handlers[name] = handler; },
  sendUserMessage: (text, options) => { steered = true; appendFileSync(${JSON.stringify(steers)}, JSON.stringify({ text, options }) + "\\n"); },
};
(await import(pathToFileURL(args[args.indexOf("-e") + 1]).href)).default(pi);
emit({ type: "agent_start" }); handlers.agent_start?.();
setInterval(() => {
  emit({ type: "turn_start" });
  emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Still working." }] } });
  emit({ type: "turn_end" });
  if (${JSON.stringify(behaviour)} === "obey" && steered) {
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done: the parser. Remaining: the exporter. Evidence attached." }] } });
    emit({ type: "agent_settled", aborted: false }); handlers.agent_settled?.();
    process.exit(0);
  }
}, 200);
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  const card = board.createCard({ title: "Long work", body: "", repo });
  board.setStatus(card.id, "ready");
  const delivered = () => existsSync(steers) ? readFileSync(steers, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, board, worker, card, delivered, cleanup: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** The board's recorded interventions as [kind, card, run], oldest first. */
const interventions = (board: Board) => (board.sqlite.prepare("SELECT kind, cardId, runId FROM interventions ORDER BY id").all() as { kind: string; cardId: string; runId: string }[]).map(row => [row.kind, row.cardId, row.runId]);

test("a run still going near its timeout is steered once to write its report, and the report is kept when it settles", async () => {
  const f = wrapUpFixture("obey");
  try {
    f.worker.timing = { runTimeoutMs: 20_000, wrapUpLeadMs: 19_000 };
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running", 15_000);
    const finished = f.board.getRun(run.id)!;
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.equal(finished.report, "Done: the parser. Remaining: the exporter. Evidence attached.");
    assert.deepEqual(f.delivered(), [{ text: wrapUpMessage(0), options: { deliverAs: "steer" } }], "the message arrives once, as a steer");
    assert.match(wrapUpMessage(0), /Stop starting new work and commit nothing/);
    assert.equal(finished.output.match(/Topiary asked Pi to stop starting new work and write its report/g)?.length, 1, "Topiary sends it once");
    assert.deepEqual(interventions(f.board), [["wrap_up", f.card.id, run.id]], "and records it once for Statistics");
    assert.deepEqual(readdirSync(join(f.dir, "data", "wrap-up")), [], "the mailbox is removed when the run ends");
  } finally { f.cleanup(); }
});

test("a run takes its board's run time limit, and the wrap-up message names it", async () => {
  const f = wrapUpFixture("obey");
  try {
    f.board.setRunLimits(f.board.listBoards()[0].id, { timeoutMinutes: 15 });
    // No runTimeoutMs override: the board's 15 minutes size the timer, so the wrap-up fires half a second in.
    f.worker.timing = { wrapUpLeadMs: 15 * 60_000 - 500 };
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running", 15_000);
    const finished = f.board.getRun(run.id)!;
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.deepEqual(f.delivered(), [{ text: wrapUpMessage(15), options: { deliverAs: "steer" } }]);
    assert.match(wrapUpMessage(15), /its 15-minute limit/);
    assert.match(finished.output, /the 15-minute run timeout is \d+ min away/);
  } finally { f.cleanup(); }
});

// A fake Pi whose script body (after `emit` and `usage(cost)` are defined) is `body`, on a board with a run cost limit.
function costFixture(costLimit: number, body: string) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), script = join(dir, "pi-fake.mjs");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(script, `const line = event => JSON.stringify(event) + "\\n";
const emit = event => process.stdout.write(line(event));
const usage = total => ({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });
const turn = (total, stopReason = "toolUse", extra = {}) => ({ type: "message_end", message: { role: "assistant", stopReason, usage: usage(total), content: [{ type: "text", text: "Working." }], ...extra } });
${body}
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  const card = board.createCard({ title: "Expensive work", body: "", repo });
  board.setStatus(card.id, "ready");
  const repoBoard = board.listBoards()[0];
  board.setRunLimits(repoBoard.id, { costLimit });
  board.setLimitsEnabled(repoBoard.id, true);
  const run = async (startedBy: "manual" | "auto" = "manual") => {
    if (startedBy === "auto") board.setAutoPickup(repoBoard.id, true, 1);
    const started = worker.start(board.getCard(card.id)!, { kind: startedBy === "auto" ? "pickup" : "queued" });
    await waitFor(() => board.getRun(started.id)?.status !== "running", 10_000);
    return board.getRun(started.id)!;
  };
  return { board, worker, card, run, cleanup: async () => { await worker.shutdown(); board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a run that spends over its board's cost limit is stopped, marked Failed with the reason, and keeps its spend", async () => {
  // Each turn reports $0.40 and the agent never settles on its own.
  const f = costFixture(1, `emit({ type: "agent_start" });
setInterval(() => { emit({ type: "turn_start" }); emit(turn(0.4)); emit({ type: "turn_end" }); }, 200);`);
  try {
    const finished = await f.run();
    assert.equal(finished.status, "failed");
    assert.ok((finished.cost ?? 0) >= 1.2 - 1e-9, `the run keeps its spend, got ${finished.cost}`);
    assert.ok(finished.error?.startsWith(`Run cost limit of $1.00 exceeded: spent $${finished.cost!.toFixed(2)}; `), finished.error ?? "");
    assert.match(finished.error ?? "", /Topiary sent SIGTERM: run cost limit of \$1\.00 \(spent \$1\.20\)/);
    assert.match(finished.output, /This run spent \$1\.20, over its board's \$1\.00 run cost limit, so Topiary stopped it/);
    const failed = f.board.getCard(f.card.id)!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureSummary, `Over cost limit: $${finished.cost!.toFixed(2)} spent`);
    assert.equal(finished.retryScheduled, 0, "a stop Topiary made is not retried");
  } finally { await f.cleanup(); }
});

test("a run over its cost limit fails on the limit even when Pi settles and exits 0 after a provider error, and nothing retries it", async () => {
  // All of it arrives at once and Pi exits before Topiary can signal it. The last message is a temporary provider
  // error, which would send an automatic run back to Ready for a retry.
  const f = costFixture(1, `process.stdout.write([turn(0.4), turn(0.4), turn(0.4), turn(0.05, "error", { errorMessage: "overloaded_error: Overloaded" }), { type: "agent_settled", aborted: false }].map(line).join(""), () => process.exit(0));`);
  try {
    const finished = await f.run("auto");
    assert.equal(finished.status, "failed");
    assert.ok(finished.error?.startsWith("Run cost limit of $1.00 exceeded: spent $1.25; Pi exited ("), finished.error ?? "");
    assert.doesNotMatch(finished.error ?? "", /verloaded/, "the provider error does not decide or lead the failure");
    assert.equal(finished.failureKind, null);
    assert.equal(finished.retryScheduled, 0);
    assert.ok(Math.abs((finished.cost ?? 0) - 1.25) < 1e-9, "the final recorded spend includes the last message");
    const failed = f.board.getCard(f.card.id)!;
    assert.equal(failed.status, "failed", "the automatic run is not put back in Ready");
    assert.equal(failed.failureSummary, "Over cost limit: $1.25 spent");
    assert.equal(f.board.listRuns(f.card.id).length, 1, "no retry or recovery run started");
  } finally { await f.cleanup(); }
});

test("a Pi that ignores SIGTERM after going over its cost limit is killed after the grace period", { skip: posixOnly }, async () => {
  const f = costFixture(0.5, `process.on("SIGTERM", () => {});
emit({ type: "agent_start" });
setInterval(() => { emit({ type: "turn_start" }); emit(turn(0.25)); emit({ type: "turn_end" }); }, 200);`);
  try {
    f.worker.killGraceMs = 300;
    const finished = await f.run();
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /^Run cost limit of \$0\.50 exceeded: spent \$[\d.]+; Pi exited \(SIGKILL\); Topiary sent SIGTERM: run cost limit of \$0\.50 \(spent \$0\.75\)/);
    // Without the kill it would spend until the 60-minute timeout; a few turns during the grace period are expected.
    assert.ok((finished.cost ?? 0) < 3, `it stopped spending soon after the limit, got ${finished.cost}`);
    // A killed process lingers until its parent reaps it, which takes a moment on a busy machine.
    await waitFor(() => { try { process.kill(finished.pid!, 0); return false; } catch { return true; } }, 5_000);
  } finally { await f.cleanup(); }
});

test("a run closes after the grace period even when Pi exited and a tool process it started still holds its stdout", { skip: posixOnly }, async () => {
  // The descendant inherits Pi's stdout and ignores SIGTERM, so the run cannot close until it is gone.
  // It writes its pid once its handler is in place, and Pi only starts spending after that.
  const f = costFixture(1, `const { spawn } = await import("node:child_process");
const { existsSync } = await import("node:fs");
spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('fs').writeFileSync('descendant.pid', String(process.pid)); setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
while (!existsSync("descendant.pid")) await new Promise(resolve => setTimeout(resolve, 20));
emit({ type: "agent_start" });
setInterval(() => { emit({ type: "turn_start" }); emit(turn(0.4)); emit({ type: "turn_end" }); }, 200);`);
  let descendant: number | undefined;
  try {
    f.worker.killGraceMs = 300;
    const finished = await f.run();
    descendant = Number(readFileSync(join(finished.worktree!, "descendant.pid"), "utf8"));
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /^Run cost limit of \$1\.00 exceeded: spent \$[\d.]+; Pi exited \(SIGTERM\); Topiary sent SIGTERM: run cost limit of \$1\.00/);
    // A killed process lingers until its new parent reaps it, which takes a moment on a busy machine.
    await waitFor(() => { try { process.kill(descendant!, 0); return false; } catch { return true; } }, 5_000);
  } finally {
    if (descendant) try { process.kill(descendant, "SIGKILL"); } catch { /* gone */ }
    await f.cleanup();
  }
});

test("a run stopped at its time limit fails even when Pi answers SIGTERM by settling and exiting 0", { skip: posixOnly }, async () => {
  const f = costFixture(1000, `process.on("SIGTERM", () => {
  process.stdout.write([turn(0.01, "stop"), { type: "agent_settled", aborted: false }].map(line).join(""), () => process.exit(0));
});
emit({ type: "agent_start" });
setInterval(() => { emit({ type: "turn_start" }); emit(turn(0.01)); emit({ type: "turn_end" }); }, 200);`);
  try {
    f.worker.timing = { runTimeoutMs: 1000, wrapUpLeadMs: 500 };
    const finished = await f.run();
    assert.equal(finished.status, "failed", "a stop Topiary made never reaches Review");
    assert.match(finished.error ?? "", /^Pi exited \(0\); Topiary sent SIGTERM: \d+-minute run timeout; .*; settled/);
    assert.equal(isRunTimeout(finished.error), true, "the next attempt continues the session as after any timeout");
    assert.equal(f.board.getCard(f.card.id)!.status, "failed");
  } finally { await f.cleanup(); }
});

test("$0.10 and $0.20 do not trip a $0.30 run cost limit", async () => {
  const f = costFixture(0.3, `process.stdout.write([turn(0.1), turn(0.2, "stop"), { type: "agent_settled", aborted: false }].map(line).join(""), () => process.exit(0));`);
  try {
    const finished = await f.run();
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.doesNotMatch(finished.output, /run cost limit/);
  } finally { await f.cleanup(); }
});

test("a run that ignores the wrap-up message is still stopped at the run timeout", async () => {
  const f = wrapUpFixture("ignore");
  try {
    f.worker.timing = { runTimeoutMs: 3000, wrapUpLeadMs: 2000 };
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running", 10_000);
    const finished = f.board.getRun(run.id)!;
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /Topiary sent SIGTERM: \d+-minute run timeout/);
    assert.equal(finished.output.match(/Topiary asked Pi to stop starting new work/g)?.length, 1, "the warning came first, once");
  } finally { f.cleanup(); }
});

test("the wrap-up extension steers only a busy session, once per message, so it never starts a turn after the run settled", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-wrap-up-")), file = join(dir, "message");
  const previous = process.env.TOPIARY_WRAP_UP_FILE;
  process.env.TOPIARY_WRAP_UP_FILE = file;
  try {
    const handlers: Record<string, () => void> = {}, sent: unknown[] = [];
    type Pi = { on(name: string, handler: () => void): void; sendUserMessage(text: string, options: unknown): void };
    const { default: wrapUp } = await import(pathToFileURL(wrapUpExtension).href) as { default: (pi: Pi) => void };
    // The extension polls on a 1-second interval; mock it so each poll runs exactly when the test ticks.
    t.mock.timers.enable({ apis: ["setInterval"] });
    wrapUp({ on: (name: string, handler: () => void) => { handlers[name] = handler; }, sendUserMessage: (text: string, options: unknown) => { sent.push({ text, options }); } });
    writeFileSync(file, "wrap up");
    t.mock.timers.tick(3000);
    assert.deepEqual(sent, [], "an idle session is left alone");
    handlers.agent_start();
    t.mock.timers.tick(1000);
    assert.deepEqual(sent, [{ text: "wrap up", options: { deliverAs: "steer" } }]);
    t.mock.timers.tick(3000);
    assert.equal(sent.length, 1, "a message is delivered once");
    handlers.agent_settled();
    writeFileSync(file, "too late");
    t.mock.timers.tick(3000);
    assert.equal(sent.length, 1, "a settled session is not restarted");
    handlers.session_shutdown();
  } finally {
    if (previous === undefined) delete process.env.TOPIARY_WRAP_UP_FILE; else process.env.TOPIARY_WRAP_UP_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ["local", "github-pr"] as const) {
  test(`a Run again that Topiary cannot bring onto current main on a ${mode} board authorizes the card-branch update and nothing beyond it`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
    const repo = join(dir, "repo"), remote = join(dir, "origin.git"), data = join(dir, "data"), fakePi = join(dir, "pi-fake"), promptFile = join(dir, "prompt.txt");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
    try {
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      writeFileSync(join(repo, "README.md"), "initial\n");
      git("add", "README.md");
      git("commit", "-qm", "initial");
      git("remote", "add", "origin", remote);
      git("push", "-q", "origin", "main");
      writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
      chmodSync(fakePi, 0o755);
      const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, data, fakePi);
      const repoBoard = board.addRepo(repo);
      if (mode === "github-pr") { board.setRemoteUrl(repoBoard.id, "https://github.com/example/repo"); board.setIntegration(repoBoard.id, "github-pr"); }
      const card = board.createCard({ title: "Stale work", body: "Keep it working", repo });
      board.setStatus(card.id, "ready");
      const first = worker.start(board.getCard(card.id)!);
      await waitFor(() => board.getRun(first.id)?.status === "review");
      const plain = readFileSync(promptFile, "utf8");
      assert.match(plain, /Do not stage, commit, push, create a PR, merge, deploy, or post externally/, "an ordinary run keeps the blanket ban");
      // The card's uncommitted work and main both change README.md, so Topiary cannot merge them itself.
      const worktree = join(data, "worktrees", card.id), head = execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeFileSync(join(worktree, "README.md"), "card edit\n");
      writeFileSync(join(repo, "README.md"), "main moved\n");
      git("add", "README.md");
      git("commit", "-qm", "main moves on");
      git("push", "-q", "origin", "main");
      const tip = git("rev-parse", "main");
      const again = worker.start(board.getCard(card.id)!, { kind: "person" });
      await waitFor(() => board.getRun(again.id)?.status === "review");
      const prompt = readFileSync(promptFile, "utf8");
      assert.ok(prompt.startsWith(`Task from Topiary card ${card.id}: Stale work\n\nKeep it working\n\n${mode === "github-pr" ? "origin/main" : "The local `main`"} (${tip}) has moved past`), "the catch-up task comes straight after the card");
      assert.match(prompt, /merging it conflicts in README\.md/);
      assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "card edit\n", "the card's work is untouched");
      assert.equal(execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head, "the branch did not move");
      assert.ok(prompt.includes(`(${tip})`), "names the main tip to catch up with");
      assert.doesNotMatch(prompt, /Do not stage, commit/, "no rule contradicts the update it asks for");
      assert.match(prompt, /Do not change main, push, create a PR, deploy, or post externally\./);
      if (mode === "github-pr") {
        assert.match(prompt, /merge origin\/main into the card branch and commit the merge there/);
        assert.match(prompt, /stash it first/);
        assert.match(prompt, /authorized to merge origin\/main into the card branch and to stage and commit that merge, and your fixes on top of it, on the card branch only/);
        assert.match(prompt, /pre-push hook/);
      } else {
        assert.match(prompt, /current local `main`/);
        assert.match(prompt, /authorized to stash, rebase or merge local `main` into the card branch/);
        assert.match(prompt, /leave the card's own work uncommitted/);
      }
      board.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// A fake Pi that loads the real wrap-up extension and works in turns. `loop` runs the same command every turn until it
// is steered and the test has written `release`, then reports and settles. Each other mode settles after `turns`.
// `append-untracked` and `rewrite-tracked` change files only through bash, with a different command each turn: the
// first appends to one untracked file, the second rewrites README.md's one line, so the diff's line counts never move.
// `long` reads a new file each turn and edits one every sixth turn, then settles.
function stuckFixture(behaviour: "loop" | "long" | "append-untracked" | "rewrite-tracked", turns = 80) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), script = join(dir, "pi-fake.mjs"), steers = join(dir, "steers.jsonl"), release = join(dir, "release");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  // Each turn starts only once Topiary has counted the one before, and with it checked the worktree, so a slow machine
  // cannot fold several turns' file changes into one check.
  writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
const db = new DatabaseSync(${JSON.stringify(join(dir, "board.sqlite"))}, { readOnly: true });
const counted = () => db.prepare("SELECT COALESCE(MAX(turns), 0) AS turns FROM runs").get().turns;
const args = process.argv.slice(2), handlers = {};
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
let steered = false, done = false, turn = 0;
const pi = {
  on: (name, handler) => { handlers[name] = handler; },
  sendUserMessage: (text, options) => { steered = true; appendFileSync(${JSON.stringify(steers)}, JSON.stringify({ text, options }) + "\\n"); },
};
(await import(pathToFileURL(args[args.indexOf("-e") + 1]).href)).default(pi);
emit({ type: "agent_start" }); handlers.agent_start?.();
const tool = (id, toolName, toolArgs) => {
  emit({ type: "tool_execution_start", toolCallId: id, toolName, args: toolArgs });
  emit({ type: "tool_execution_end", toolCallId: id, isError: false });
};
const settle = text => {
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
  emit({ type: "agent_settled", aborted: false }); handlers.agent_settled?.();
  // Exit only once stdout has drained; exiting at once can drop the last events when the pipe is full.
  done = true; process.stdout.end(() => process.exit(0));
};
const step = () => {
  if (done) return;
  if (counted() < turn) { setTimeout(step, 5); return; }
  turn++;
  emit({ type: "turn_start" });
  const mode = ${JSON.stringify(behaviour)};
  if (mode === "loop") tool("t" + turn, "bash", { command: "npm test -- --grep flaky", timeout: 600 });
  else if (mode === "append-untracked") { appendFileSync("notes.md", "step " + turn + "\\n"); tool("b" + turn, "bash", { command: "echo step " + turn + " >> notes.md" }); }
  else if (mode === "rewrite-tracked") { writeFileSync("README.md", "fixture " + turn + "\\n"); tool("b" + turn, "bash", { command: "echo fixture " + turn + " > README.md" }); }
  else {
    tool("r" + turn, "read", { path: "src/module-" + turn + ".ts" });
    if (turn % 6 === 0) { appendFileSync("notes.md", "step " + turn + "\\n"); tool("e" + turn, "edit", { path: "notes.md" }); tool("b" + turn, "bash", { command: "npm test" }); }
  }
  emit({ type: "turn_end" });
  if (steered && existsSync(${JSON.stringify(release)})) settle("I was rerunning a flaky test; the failure is in the fixture, not the code.");
  // A looping run keeps looping until it is steered: the extension checks for the message once a second, and a fast
  // machine finishes 80 turns sooner than that.
  else if (mode !== "loop" && turn >= ${turns}) settle("Done.");
  setTimeout(step, 0);
};
step();
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${script}" "$@"\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  const card = board.createCard({ title: "Maybe stuck", body: "", repo });
  board.setStatus(card.id, "ready");
  const delivered = () => existsSync(steers) ? readFileSync(steers, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, board, worker, card, delivered, release: () => writeFileSync(release, ""), cleanup: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a run repeating one command is shown as maybe stuck and steered once to step back", async () => {
  const f = stuckFixture("loop");
  try {
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => !!f.board.getCard(f.card.id)?.stuck, 10_000);
    assert.equal(f.board.getCard(f.card.id)?.stuck, "repeated the same bash call 5 times in its last 5 tool calls");
    assert.equal(f.board.getCard(f.card.id)?.status, "running");
    f.release();
    await waitFor(() => f.board.getRun(run.id)?.status !== "running", 10_000);
    const finished = f.board.getRun(run.id)!;
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.match(finished.stuck ?? "", /repeated the same bash call/);
    assert.equal(f.board.getCard(f.card.id)?.stuck, null, "only a running card shows the flag");
    assert.deepEqual(f.delivered(), [{ text: STUCK_MESSAGE, options: { deliverAs: "steer" } }], "steered once");
    assert.deepEqual(interventions(f.board), [["stuck_steer", f.card.id, run.id]], "and recorded once for Statistics");
    assert.equal(finished.output.match(/This run may be stuck: it repeated the same bash call 5 times/g)?.length, 1);
    assert.match(finished.output, /asked Pi to step back/);
  } finally { f.cleanup(); }
});

test("a normal long run that keeps changing files is not flagged", async () => {
  const f = stuckFixture("long");
  try {
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    // Past IDLE_TURNS_BEFORE_CHANGE, so a worker that never saw a change would flag it. Each turn waits for Topiary's
    // three Git calls on the worktree, about 240 ms a turn on a Windows CI runner, so 80 turns take about 20 s there.
    await waitFor(() => f.board.getRun(run.id)?.status !== "running", 60_000);
    const finished = f.board.getRun(run.id)!;
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.ok(finished.turns >= 80, `ran ${finished.turns} turns`);
    assert.equal(finished.stuck, null);
    assert.deepEqual(f.delivered(), []);
    assert.doesNotMatch(finished.output, /may be stuck/);
  } finally { f.cleanup(); }
});

for (const behaviour of ["append-untracked", "rewrite-tracked"] as const) {
  test(`a run whose bash commands keep changing files is not flagged (${behaviour})`, async () => {
    // Well past the 25-turn idle limit, so a fingerprint blind to these changes would flag the run.
    const f = stuckFixture(behaviour, 40);
    try {
      const run = f.worker.start(f.board.getCard(f.card.id)!);
      // Each turn waits for Topiary to count the one before, which on a Windows runner takes up to Topiary's half-second
      // poll of the event log: 40 turns took about 20 s there.
      await waitFor(() => f.board.getRun(run.id)?.status !== "running", 60_000);
      const finished = f.board.getRun(run.id)!;
      assert.equal(finished.status, "review", finished.error ?? "");
      assert.ok(finished.turns >= 40, `ran ${finished.turns} turns`);
      assert.equal(finished.stuck, null);
      assert.deepEqual(f.delivered(), []);
      assert.doesNotMatch(finished.output, /may be stuck/);
    } finally { f.cleanup(); }
  });
}

// A fake Pi that loads the real Topiary extension, keeps its session in a file the way Pi does (header line, then
// conversation), and per call either hangs until Topiary kills it, settles cleanly, or has its history rejected.
function timeoutFixture(script: ("hang" | "ok" | "reject")[]) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-worker-"));
  const repo = join(dir, "repo"), sessions = join(dir, "sessions"), fakePi = join(dir, "pi-fake"), source = join(dir, "pi-fake.mjs"), calls = join(dir, "calls.jsonl");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(source, `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2), handlers = {};
const session = args[args.indexOf("--session-id") + 1], prompt = args[args.length - 1];
const file = join(${JSON.stringify(sessions)}, session + ".jsonl");
const resumed = existsSync(file);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ session, prompt, resumed }) + "\\n");
const n = readFileSync(${JSON.stringify(calls)}, "utf8").split("\\n").filter(Boolean).length;
const behaviour = ${JSON.stringify(script)}[n - 1];
mkdirSync(${JSON.stringify(sessions)}, { recursive: true });
if (!resumed) writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: session, cwd: process.cwd() }) + "\\n");
appendFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: prompt } }) + "\\n");
(await import(pathToFileURL(args[args.indexOf("-e") + 1]).href)).default({ on: (name, handler) => { handlers[name] = handler; }, sendUserMessage: () => {} });
handlers.session_start?.({ reason: "startup" }, { sessionManager: { getSessionFile: () => file } });
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
if (behaviour === "hang") setInterval(() => { emit({ type: "turn_start" }); emit({ type: "turn_end" }); }, 200);
else {
  emit({ type: "message_end", message: behaviour === "ok" ? { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Finished." }] }
    : { role: "assistant", stopReason: "error", errorMessage: ${rejectedHistory} } });
  emit({ type: "agent_settled", aborted: false });
}
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  worker.timing = { runTimeoutMs: 1500, wrapUpLeadMs: 500 };
  const card = board.createCard({ title: "Long work", body: "Add the flag", repo });
  board.setStatus(card.id, "ready");
  const settled = () => board.listRuns(card.id).every(run => run.status !== "running");
  const called = (): { session: string; prompt: string; resumed: boolean }[] => readFileSync(calls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const timeOut = async () => {
    const run = worker.start(board.getCard(card.id)!);
    await waitFor(() => board.getRun(run.id)?.status !== "running", 10_000);
    const finished = board.getRun(run.id)!;
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /Topiary sent SIGTERM: \d+-minute run timeout/);
    // Only the hanging run should time out: a slow runner (Windows) can take longer than 1.5 s to start the next one.
    worker.timing = { runTimeoutMs: 60_000, wrapUpLeadMs: 500 };
    return finished;
  };
  return { dir, board, worker, card, settled, called, timeOut, cleanup: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a continuation replaces Topiary's old verification directions in the saved session", () => {
  const prompt = continuationMessage({ attempt: 1 });
  assert.match(prompt, /replace.*earlier Topiary instructions about local checks/i);
  assert.match(prompt, /repository's instructions and linked skills/);
});

test("the attempt after a run timeout continues the same Pi session with a continuation message, not the whole task", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    const first = await f.timeOut();
    assert.equal(first.sessionFile, join(f.dir, "sessions", `${first.sessionId}.jsonl`), "Topiary keeps the session file Pi reported");
    assert.deepEqual(readdirSync(join(f.dir, "data", "wrap-up")), [], "the session record is removed with the mailbox");
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    assert.equal(next.sessionId, first.sessionId);
    await waitFor(() => f.settled());
    assert.equal(f.board.getRun(next.id)!.status, "review");
    const [, resumed] = f.called();
    assert.equal(resumed.session, first.sessionId);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.prompt, continuationMessage(first));
    assert.match(resumed.prompt, /^You ran out of time on the previous attempt\b.*finish the remaining work and write your report/s);
    assert.doesNotMatch(resumed.prompt, /Add the flag|Task from Topiary card/, "the session already holds the task");
    assert.match(f.board.getRun(next.id)!.output, /Continuing attempt 1's Pi session/);
    assert.ok(f.board.listCardEvents(f.card.id).some(event => /Attempt 2 started continuing attempt 1's session after its run timeout/.test(event.reason)));
  } finally { f.cleanup(); }
});

test("a continued session whose branch Topiary could not bring onto the newly moved main gets the instructions and the rules for it", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    const first = await f.timeOut();
    const repo = join(f.dir, "repo"), worktree = join(f.dir, "data", "worktrees", f.card.id);
    writeFileSync(join(worktree, "README.md"), "the card's edit\n");
    writeFileSync(join(repo, "README.md"), "main's edit\n");
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "main moves"]);
    const tip = execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8" }).trim();
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.settled());
    assert.equal(f.board.getRun(next.id)!.status, "review");
    const [, resumed] = f.called();
    assert.equal(resumed.resumed, true);
    assert.ok(resumed.prompt.startsWith(continuationMessage(first)), resumed.prompt);
    assert.match(resumed.prompt, new RegExp(`The local \`main\` \\(${tip}\\) has moved past this card's branch, and Topiary could not bring the worktree up to date itself: merging it conflicts in README\\.md`));
    assert.match(resumed.prompt, /these rules replace the earlier ban on staging, committing and merging: .*rebase or merge local `main` into the card branch/s);
    assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "the card's edit\n", "the card's work is untouched");
  } finally { f.cleanup(); }
});

test("after a run timeout whose session file is gone, the next attempt starts a fresh session with the whole task", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    const first = await f.timeOut();
    rmSync(first.sessionFile!);
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    assert.equal(next.sessionId, `topiary-${f.card.id}-2`);
    await waitFor(() => f.settled());
    assert.equal(f.board.getRun(next.id)!.status, "review");
    const [, fresh] = f.called();
    assert.equal(fresh.resumed, false);
    assert.match(fresh.prompt, /Add the flag/);
    assert.match(fresh.prompt, /ran out of time and Topiary stopped it, and its Pi session could not be found/);
    assert.doesNotMatch(fresh.prompt, /^You ran out of time/);
    assert.match(f.board.getRun(next.id)!.output, /starts a fresh session with the whole task/);
  } finally { f.cleanup(); }
});

test("a continued session the provider rejects falls back to the fresh-session recovery", async () => {
  const f = timeoutFixture(["hang", "reject", "ok"]);
  try {
    const first = await f.timeOut();
    const continued = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => f.board.listRuns(f.card.id).length === 3 && f.settled());
    const [recovery, rejected] = f.board.listRuns(f.card.id);
    assert.equal(rejected.id, continued.id);
    assert.equal(rejected.failureKind, "invalid-history");
    assert.equal(recovery.status, "review");
    assert.equal(recovery.recoveryOf, continued.id);
    assert.notEqual(recovery.sessionId, first.sessionId);
    const calls = f.called();
    assert.equal(calls[1].prompt, continuationMessage(first));
    assert.match(calls[2].prompt, /Add the flag/);
    assert.match(calls[2].prompt, /rejected by the model provider \(invalid message history\)/);
  } finally { f.cleanup(); }
});

test("a run that failed some other way (a manual stop) is retried as before: same session, whole task", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    f.worker.timing = { runTimeoutMs: 60_000, wrapUpLeadMs: 1000 };
    const first = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => existsSync(join(f.dir, "calls.jsonl")));
    f.worker.stop(first.id);
    await waitFor(() => f.settled());
    assert.match(f.board.getRun(first.id)!.error!, /manual stop/);
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    assert.equal(next.sessionId, first.sessionId);
    await waitFor(() => f.settled());
    const [, retry] = f.called();
    assert.match(retry.prompt, /^Task from Topiary card .*Add the flag/s);
    assert.doesNotMatch(retry.prompt, /ran out of time/);
  } finally { f.cleanup(); }
});

test("a timed-out session whose only user message was cut short starts fresh, since Pi would load no conversation", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    const first = await f.timeOut();
    const header = JSON.stringify({ type: "session", version: 3, id: first.sessionId, cwd: f.dir });
    const metadata = JSON.stringify({ type: "model_change", provider: "anthropic", modelId: "claude" });
    const task = JSON.stringify({ type: "message", message: { role: "user", content: "Task from Topiary card: Add the flag" } });
    writeFileSync(first.sessionFile!, `${header}\n${metadata}\n${task.slice(0, 30)}`);
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    assert.equal(next.sessionId, `topiary-${f.card.id}-2`);
    await waitFor(() => f.settled());
    const [, fresh] = f.called();
    assert.match(fresh.prompt, /Add the flag/);
    assert.doesNotMatch(fresh.prompt, /^You ran out of time/);
    // Metadata alone after the header is no conversation either.
    writeFileSync(first.sessionFile!, `${header}\n${metadata}\n`);
    assert.equal(sessionIntact(first), false);
  } finally { f.cleanup(); }
});

test("a timed-out session with its task intact and a final entry cut short by SIGTERM is still continued", async () => {
  const f = timeoutFixture(["hang", "ok"]);
  try {
    const first = await f.timeOut();
    writeFileSync(first.sessionFile!, readFileSync(first.sessionFile!, "utf8") + JSON.stringify({ type: "message", message: { role: "assistant", content: "Half a thought" } }).slice(0, 25));
    const next = f.worker.start(f.board.getCard(f.card.id)!);
    assert.equal(next.sessionId, first.sessionId);
    await waitFor(() => f.settled());
    const [, resumed] = f.called();
    assert.equal(resumed.prompt, continuationMessage(first));
  } finally { f.cleanup(); }
});
