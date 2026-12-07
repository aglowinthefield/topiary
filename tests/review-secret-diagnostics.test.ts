import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { AutoReview, ReviewProgress } from "../server/auto-review.js";
import { cardHistory } from "../server/card-history.js";
import { addSecret } from "../server/secrets.js";

// A multi-line secret: JSON writes its newline as \n, so redacting JSON-encoded text never finds it. Node's JSON.parse
// error quotes a short line whole, so each line is short and distinctive.
const secret = "k1-4f8a2c91d7e6\nk2-b350e91c4e7a";
addSecret(secret);
const assertNoSecret = (text: string, where: string) => assert.doesNotMatch(text, /4f8a2c91|b350e91c/, `${where}: ${text}`);

const line = (event: object) => `${JSON.stringify(event)}\n`;
const settled = line({ type: "agent_settled", aborted: false });
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const sh = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/** A board whose fake reviewer runs `script` (sh) in `dir`, and a card in Review waiting for it. */
function fixture(script: (dir: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-secret-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  // Enabled before the card reached Review, without waiting for the clock to move.
  board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2000-01-01T00:00:00.000Z' WHERE id=?").run(repoBoard.id);
  const piBin = join(dir, "fake-pi");
  writeFileSync(piBin, `#!/bin/sh\n${script(dir)}\n`); chmodSync(piBin, 0o755);
  const card = board.createCard({ repo, title: "Add a line", body: "Add a line to the README" });
  board.setStatus(card.id, "ready");
  const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  board.attach(run.id, process.pid, worktree);
  writeFileSync(join(worktree, "README.md"), "original\nnew\n");
  board.finish(run.id, "review");
  board.recordChangedFiles(run.id, 1);
  const stored = () => board.sqlite.prepare("SELECT * FROM auto_review_jobs WHERE runId=?").get(run.id) as { details: string; handoff: string } | undefined;
  return { dir, board, card, run, stored, auto: new AutoReview(board, new Integration(board, data), piBin), close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** What the card's Review and History responses return, as JSON, which is how the API sends them. */
function responses(board: Board, cardId: string): string {
  const jobs = board.listAutoReviewJobs(cardId);
  return JSON.stringify(jobs) + JSON.stringify(cardHistory(board.getCard(cardId)!, board.listCardEvents(cardId), board.listRuns(cardId), jobs));
}

/** Polls a real child process's effect; the reviewer here is a real shell script. */
async function until(check: () => boolean, what: string) {
  for (const deadline = Date.now() + 30_000; !check();) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("a reviewer failure stores and shows a fixed diagnostic, never the stop reason, provider error, stderr or stream text", async () => {
  const print = (stream: string) => () => `printf '%s' ${sh(stream)}`;
  for (const [script, diagnostic] of [
    [print(line({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: `401 authentication_error ${secret}`, content: [] } }) + settled),
      "Agent review did not settle with one complete verdict: the provider failed: authentication problem; needs a person"],
    [print(line({ type: "message_end", message: { role: "assistant", stopReason: secret, content: [{ type: "text", text: "{}" }] } }) + settled),
      "Agent review did not settle with one complete verdict: the reply stopped for a reason Pi did not name"],
    // A line that is not a JSON event is dropped as it arrives, so the settlement sees no assistant message.
    [print(`${secret}\n${settled}`), "Agent review did not settle with one complete verdict: expected an assistant message, got 0"],
    // Pi failing with the secret JSON-escaped on stderr, as an error object it prints would hold it.
    [() => `printf '%s\\n' ${sh(JSON.stringify({ error: secret }))} >&2\nexit 3`, "Agent review failed (3)"],
  ] as const) {
    const item = fixture(script);
    try {
      await item.auto.tick();
      const stored = item.stored()!;
      assert.equal(stored.details, diagnostic);
      assert.equal(stored.handoff, "The agent review stopped before a verdict: the agent reviewer failed or gave no usable verdict");
      assertNoSecret(JSON.stringify(stored), "stored");
      assertNoSecret(responses(item.board, item.card.id), "returned");
    } finally { item.close(); }
  }
});

test("a reply that claims to call a tool never reaches the progress a running review stores", async () => {
  const verdict = JSON.stringify({ verdict: "approve", reason: `It handles ${secret} safely` });
  const claim = line({ type: "turn_start" }) + line({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: `Checked.\n${verdict}` }] } });
  // The reviewer prints the reply, then waits, so the progress stored while it runs can be read before the review ends.
  const item = fixture(dir => `printf '%s' ${sh(claim)}\nuntil [ -e '${join(dir, "go")}' ]; do sleep 0.02; done\nprintf '%s' ${sh(settled)}`);
  try {
    const review = item.auto.tick();
    await until(() => item.stored()?.details.startsWith("Reviewer agent working") ?? false, "the reviewer's progress");
    assert.equal(item.stored()!.details.split("\n").length, 1, "no narration line");
    assertNoSecret(JSON.stringify(item.stored()), "stored progress");
    assertNoSecret(responses(item.board, item.card.id), "returned progress");
    writeFileSync(join(item.dir, "go"), "");
    await review;
    assertNoSecret(JSON.stringify(item.stored()), "stored");
  } finally { item.close(); }
});

test("no terminal reply reaches the reviewer's progress: a message is narration only once a tool it called starts and another message follows", () => {
  const verdict = JSON.stringify({ verdict: "approve", reason: `It handles ${secret} safely` });
  const progress = new ReviewProgress(0);
  const feed = (event: object) => progress.feed(JSON.stringify(event));
  const say = (text: string, stopReason: string, calls: string[] = []) => feed({ type: "message_end", message: { role: "assistant", stopReason, content: [{ type: "text", text }, ...calls.map(id => ({ type: "toolCall", id, name: "bash" }))] } });
  const start = (toolCallId?: string) => feed({ type: "tool_execution_start", toolName: "bash", ...(toolCallId ? { toolCallId } : {}) });
  const next = () => feed({ type: "message_start", message: { role: "assistant" } });
  say("Running the tests.", "toolUse", ["call-1"]);
  start("call-1");
  assert.equal(progress.text(0), "Reviewer agent working · 0s · bash ×1", "not before the next message begins");
  next();
  assert.equal(progress.text(0), "Reviewer agent working · 0s · bash ×1\nRunning the tests.");
  const narration = () => progress.text(0).split("\n")[1];
  // A terminal reply calls no tool, so an unrelated tool start and a later message publish nothing.
  for (const [text, stopReason] of [[verdict, "stop"], [`I checked the diff.\n${verdict}`, "stop"], [`All good. ${verdict}`, "toolUse"], [`Checked.\n${verdict}`, "length"]]) {
    for (const unrelated of [undefined, "call-9"]) {
      say(text, stopReason);
      start(unrelated);
      next();
      assert.equal(narration(), "Running the tests.", `${text} then tool ${unrelated}`);
    }
  }
  // A message whose own tool started is still dropped when the stream settles before another message.
  say(`Last step. ${verdict}`, "toolUse", ["call-2"]);
  start("call-2");
  feed({ type: "agent_settled", aborted: false });
  next();
  assert.doesNotMatch(progress.text(0), /Last step/);
});

test("opening an older database drops only a verified finding list from hand-off details, and History returns the reason and redacted findings apart", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-legacy-")), path = join(dir, "board.sqlite");
  let board = new Board(path);
  try {
    const card = board.createCard({ repo: join(dir, "repo"), title: "Log less", body: "" });
    const prefix = "Agent requested changes: ";
    const findings = [{ path: "server/a.ts", comment: `Stop logging ${secret}`, line: 3 }];
    const appended = ` ${JSON.stringify(findings)}`, pathList = ` ${JSON.stringify([{ ...findings[0], path: `server/${secret}.ts` }])}`;
    /** A row as older releases stored it; returns its run id. */
    const row = (details: string, verdictReason: string, requests: string) => {
      board.setStatus(card.id, "ready");
      const run = board.claim(card.id);
      board.finish(run.id, "review");
      board.sqlite.prepare(`INSERT INTO auto_review_jobs(cardId, runId, state, details, handoff, requests, verdict, verdictReason, startedAt, finishedAt)
        VALUES (?, ?, 'needs_human', ?, 'The agent reviewer asked for changes, and the card is out of reruns', ?, 'request_changes', ?, ?, ?)`)
        .run(card.id, run.id, details, requests, verdictReason, `2000-01-${String(run.attempt).padStart(2, "0")}T00:00:00.000Z`, `2000-01-${String(run.attempt).padStart(2, "0")}T00:01:00.000Z`);
      return run.id;
    };
    // A reason this long puts the 4,000-character cap at `at` characters into the appended list.
    const capped = (at: number) => {
      const reason = `AC2 not met: ${"x".repeat(4000 - prefix.length - "AC2 not met: ".length - at)}`;
      return { reason, details: `${prefix}${reason}${appended}`.slice(0, 4000) };
    };
    const quoted = 'AC2 not met: keep [{"path":"server/a.ts"}] out of the log';
    const cutInSecret = capped(appended.indexOf("b350e91c") + 4), cutAtMarker = capped(3);
    const expected = new Map<string, [string, string]>([
      // The list whole, as the review-verdict-history migration copied it into requests.
      [row(`${prefix}${quoted}${appended}`, quoted, JSON.stringify(findings)), [quoted, quoted]],
      // requests saved redacted while details kept the secret JSON-escaped.
      [row(`${prefix}${quoted}${appended}`, quoted, JSON.stringify(findings.map(finding => ({ ...finding, comment: "Stop logging [redacted]" })))), [quoted, quoted]],
      // Cut inside the secret, with the whole tail as the reason the review-verdict migration recovered.
      [row(cutInSecret.details, cutInSecret.details.slice(prefix.length), JSON.stringify(findings)), [cutInSecret.reason, cutInSecret.reason]],
      // Cut just after ` [{`, before the full marker.
      [row(cutAtMarker.details, cutAtMarker.reason, JSON.stringify(findings)), [cutAtMarker.reason, cutAtMarker.reason]],
      // Already clean: the reason only quotes a path object, with no list after it.
      [row(`${prefix}${quoted}`, quoted, JSON.stringify(findings)), [quoted, quoted]],
      // A secret in the path, which requests already hold redacted.
      [row(`${prefix}${quoted}${pathList}`, quoted, JSON.stringify(findings)), [quoted, quoted]],
    ]);
    // A real reason that ends in ` [{` at the cap, with the list beyond it: nothing marks a list, so nothing is dropped.
    const endsLikeList = `AC2 not met: ${"x".repeat(4000 - prefix.length - "AC2 not met: ".length - 3)} [{`;
    const kept = row(`${prefix}${endsLikeList}`, `${endsLikeList} more of the real reason`, JSON.stringify(findings));
    // Back to before this migration, then opened as any older database is, through the migration runner.
    board.sqlite.prepare("DELETE FROM migrations WHERE name='20261206T0245-review-details-without-findings'").run();
    board.close();
    board = new Board(path);

    const all = board.listAutoReviewJobs(card.id), jobs = all.filter(job => job.runId !== kept);
    const untouched = all.find(job => job.runId === kept)!;
    assert.deepEqual([untouched.details, untouched.verdictReason], [`${prefix}${endsLikeList}`, `${endsLikeList} more of the real reason`]);
    assert.equal(jobs.length, expected.size);
    for (const job of jobs) {
      const [reason, verdictReason] = expected.get(job.runId)!;
      assert.equal(job.details, `${prefix}${reason}`);
      assert.equal(job.verdictReason, verdictReason);
      assert.deepEqual(JSON.parse(job.requests), [{ path: "server/a.ts", comment: "Stop logging [redacted]", line: 3 }]);
    }
    const reviews = cardHistory(board.getCard(card.id)!, board.listCardEvents(card.id), board.listRuns(card.id), jobs).filter(entry => entry.text.startsWith("Agent review"));
    assert.equal(reviews.length, expected.size);
    for (const entry of reviews) {
      assert.ok([...expected.values()].some(([reason]) => entry.detail === `${prefix}${reason}`), entry.detail);
      assert.deepEqual(entry.findings, [{ path: "server/a.ts", line: 3, why: "Stop logging [redacted]" }]);
    }
    assertNoSecret(JSON.stringify(board.sqlite.prepare("SELECT details, verdictReason, handoff FROM auto_review_jobs").all()), "stored details");
    assertNoSecret(responses(board, card.id), "returned");
    // A person approves one hand-off: History keeps its reason and findings and never calls it the agent's approval.
    const resolved = jobs[0];
    board.resolveHandoff(resolved.runId);
    const history = cardHistory(board.getCard(card.id)!, board.listCardEvents(card.id), board.listRuns(card.id), board.listAutoReviewJobs(card.id));
    const entry = history.find(item => item.detail === resolved.details && /you approved it/.test(item.text))!;
    assert.ok(entry, JSON.stringify(history.map(item => item.text)));
    assert.match(entry.text, /^Agent review of attempt \d+ left this for you; you approved it and Topiary opened its pull request$/);
    assert.deepEqual(entry.findings, [{ path: "server/a.ts", line: 3, why: "Stop logging [redacted]" }]);
    assert.ok(!history.some(item => item.text.startsWith("Agent reviewer approved")));
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
