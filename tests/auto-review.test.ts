import { mock, test } from "node:test";
import { blockingStats } from "../server/blocking.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { insertCard, preMigrationDatabase } from "./pre-migration.js";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { agentApproved, approveInOrder } from "../shared/card-state.js";
import { AutoReview, personaPaths, promptDiff, reviewerPrompt, reviewerVerdict, sinceInstruction } from "../server/auto-review.js";
import { addSecret } from "../server/secrets.js";
import { findingsMarkdown } from "../shared/findings.js";
import { DrainingError, RunLimitError, StaleChecklistError } from "../server/board.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { cardHistory } from "../server/card-history.js";
import { renderMetrics } from "../server/metrics.js";
import { Worker } from "../server/worker.js";
import type { StartIntent } from "../server/lifecycle.js";

function git(repo: string, ...args: string[]) { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim(); }
const settle = (verdict: string) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop", content: [{ type: "text", text: verdict }],
    usage: { input: 4000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 4050, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 } } } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
function fixture(verdict = '{"verdict":"approve","reason":"Diff is small and correct"}') {
  const dir = mkdtempSync(join(tmpdir(), "topiary-auto-review-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, false);
  const piBin = join(dir, "fake-pi");
  // The fake emits the same JSON events as --mode json; it never calls a model.
  writeFileSync(piBin, `#!/bin/sh\nprintf '%s' "$IMPRESSION_SESSION" > '${join(dir, "impression-session")}'\ncat <<'EVENTS'\n${settle(verdict)}EVENTS\n`); chmodSync(piBin, 0o755);
  const integration = new Integration(board, data), auto = new AutoReview(board, integration, piBin);
  function reviewedCard(title = "Add a new line", file = "README.md") {
    const card = board.createCard({ repo, title, body: "Include a regression test" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
    git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, file), file === "README.md" ? `original\nnew ${card.id}\n` : `${card.id}\n`);
    board.finish(run.id, "review");
    // The server records this when a run reaches Review; the card's next step depends on it.
    board.recordChangedFiles(run.id, 1);
    return { card: board.getCard(card.id)!, run: board.getRun(run.id)!, worktree };
  }
  return { dir, repo, data, board, repoBoard, auto, reviewedCard, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a Review card is the agent's turn until its auto-review finishes, then yours", async () => {
  const item = fixture('{"verdict":"needs_human","reason":"No regression test"}');
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const { card } = item.reviewedCard();
    assert.equal(card.reviewWait, "agent_review", "queued for the agent before the tick claims it");
    assert.deepEqual(item.board.cardCounts()[item.repo], { reviewWaiting: 1 });
    await item.auto.tick();
    assert.equal(item.board.getCard(card.id)!.reviewWait, null);
    assert.equal(readFileSync(join(item.dir, "impression-session"), "utf8"), "off", "the reviewer runs without Impression");
    assert.equal(item.board.getCard(card.id)!.reviewAction, "needs_you", "a hand-off reads as needing you");
    assert.deepEqual(item.board.cardCounts()[item.repo], { review: 1 });
    item.board.setAutoReview(item.repoBoard.id, false);
    const manual = item.reviewedCard().card;
    assert.equal(manual.reviewWait, null, "without auto-review every Review card is yours");
  } finally { item.close(); }
});

test("strict agent verdict rejects missing settlement, invalid JSON, and ambiguous formats", () => {
  assert.deepEqual(reviewerVerdict(settle('{"verdict":"approve","reason":"Looks correct"}')), { verdict: "approve", reason: "Looks correct" });
  assert.throws(() => reviewerVerdict(settle('```json\n{"verdict":"approve","reason":"fine"}\n```')), /^Error: Agent review reply was not a JSON object: it is wrapped in a Markdown code fence$/);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"fine","extra":true}')),
    /^Error: Agent review verdict is invalid or ambiguous: a verdict of approve has a field missing or one it may not carry; it takes verdict, reason, and optional criteria, humanChecks and knownGaps$/);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"fine"}').replace('"aborted":false', '"aborted":true')), /did not settle.*aborted/);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"fine"}').replace('"stopReason":"stop"', '"stopReason":"length"')), /did not settle.*the reply hit the model's output limit$/);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"fine"}').replace('"agent_settled"', '"message_end"')), /did not settle.*never reported agent_settled/);
  // A reviewer that used tools sends earlier assistant messages; only the final one is the verdict.
  const toolCall = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] } });
  assert.deepEqual(reviewerVerdict(`${toolCall}\n${settle('{"verdict":"approve","reason":"Imports checked"}')}`), { verdict: "approve", reason: "Imports checked" });
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"fine"}').replace('"stopReason":"stop"', '"stopReason":"toolUse"')), /did not settle.*the last message called a tool instead of replying$/);
});

test("on a local board an agent approval is advice: the card waits in Review for Approve, with the verdict and spend recorded", async () => {
  const item = fixture();
  try {
    const old = item.reviewedCard();
    assert.equal(item.board.listAutoReviewCandidates().length, 0);
    item.board.setAutoReview(item.repoBoard.id, true);
    assert.equal(item.board.listAutoReviewCandidates().length, 0, "a card already in Review is not reviewed");
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard(), before = git(item.repo, "rev-parse", "main");
    assert.deepEqual(item.board.listAutoReviewCandidates().map(entry => entry.card.id), [current.card.id]);
    await item.auto.tick();
    const job = item.board.getAutoReviewJob(current.run.id)!;
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    assert.equal(job.state, "approved");
    assert.equal(job.details, "Diff is small and correct");
    assert.equal(item.board.getCard(current.card.id)?.reviewAction, "agent_approved", "an approval reads as approved, not as a problem");
    assert.equal(item.board.getCard(current.card.id)?.reviewWait, null, "Approve is still yours");
    assert.equal(git(item.repo, "rev-parse", "main"), before, "nothing merges without a person");
    assert.equal(job.agent, "openai-codex/gpt-5.5");
    assert.equal(item.board.getCard(current.card.id)?.reviewAgent, "openai-codex/gpt-5.5");
    assert.equal(job.cost, 0.03, "agent review spend is recorded");
    assert.equal(job.inputTokens, 4000);
    assert.equal(item.board.getCard(current.card.id)?.cost, 0.03, "card total includes its agent review");
    assert.equal(item.board.getCard(old.card.id)?.status, "review");
    await item.auto.tick();
    assert.equal(item.board.listAutoReviewJobs(current.card.id).length, 1, "the same run is not reviewed twice");
    // Your Approve merges the agent-approved card.
    const integration = new Integration(item.board, item.data);
    assert.equal((await integration.approve(item.board.getCard(current.card.id)!, integration.review(item.board.getCard(current.card.id)!).fingerprint)).status, "done");
    assert.match(readFileSync(join(item.repo, "README.md"), "utf8"), new RegExp(current.card.id));
  } finally { item.close(); }
});
test("a reviewer that opens 30 MB of screenshots still reaches its verdict, agent and spend", async () => {
  const item = fixture();
  try {
    // Six 5 MB tool results, as Pi reports an image the reviewer reads, before the verdict.
    const image = `printf '%s' '{"type":"message_end","message":{"role":"toolResult","content":[{"type":"image","data":"'; head -c 5000000 /dev/zero | tr '\\0' A; printf '"}]}}\\n'`;
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nfor i in 1 2 3 4 5 6; do ${image}; done\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Screens match"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await item.auto.tick();
    const job = item.board.getAutoReviewJob(current.run.id)!;
    assert.equal(job.state, "approved");
    assert.equal(job.details, "Screens match");
    assert.equal(job.agent, "openai-codex/gpt-5.5");
    assert.equal(job.cost, 0.03);
  } finally { item.close(); }
});

test("a failed card can be set back to Ready", () => {
  const item = fixture();
  try {
    const { card, worktree } = item.reviewedCard();
    const failed = item.board.claim(card.id);
    item.board.attach(failed.id, process.pid, worktree);
    item.board.finish(failed.id, "failed", "Pi exited (143)");
    assert.equal(item.board.getCard(card.id)?.status, "failed");
    assert.equal(item.board.setStatus(card.id, "ready").status, "ready");
  } finally { item.close(); }
});

test("the global tick reconciles a failed card merged outside Topiary without enabling auto-review", async () => {
  const item = fixture();
  try {
    const { card, run, worktree } = item.reviewedCard();
    const failed = item.board.claim(card.id);
    item.board.attach(failed.id, process.pid, worktree);
    item.board.finish(failed.id, "failed", "Pi exited (143)");
    git(worktree, "add", "README.md");
    git(worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "external card fix");
    const candidate = git(worktree, "rev-parse", "HEAD");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", candidate);
    const mergeCommit = git(item.repo, "rev-parse", "HEAD");
    await item.auto.tick();
    assert.equal(item.board.getCard(card.id)?.status, "done");
    assert.equal(item.board.wasIntegrated(card.id), true);
    const db = new DatabaseSync(join(item.dir, "board.sqlite"));
    try {
      assert.deepEqual({ ...db.prepare("SELECT runId, candidate, mergeCommit FROM external_integrations WHERE cardId=?").get(card.id) as object },
        { runId: failed.id, candidate, mergeCommit });
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM approvals WHERE cardId=?").get(card.id)!.total, 0);
    } finally { db.close(); }
    assert.equal(item.board.setStatus(card.id, "ready").status, "ready");
    await item.auto.tick();
    assert.equal(item.board.getCard(card.id)?.status, "ready");
    assert.equal(run.status, "review");
  } finally { item.close(); }
});

test("reconciling externally merged cards runs Git without blocking the server, and overlapping calls share one pass", async () => {
  const item = fixture();
  try {
    const { card, worktree } = item.reviewedCard();
    git(worktree, "add", "README.md");
    git(worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "external card fix");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", git(worktree, "rev-parse", "HEAD"));
    const integration = new Integration(item.board, item.data);
    let served = false;
    setImmediate(() => { served = true; });
    const first = integration.reconcileExternallyMerged(), second = integration.reconcileExternallyMerged();
    assert.equal(first, second, "a call while a pass runs joins it");
    await first;
    assert.equal(served, true, "other work ran while Git did");
    assert.equal(item.board.wasIntegrated(card.id), true);
  } finally { item.close(); }
});

test("the global tick ignores ancestry without integration, discarded merges, pending approval, and dirty branches", async () => {
  const item = fixture();
  try {
    const untouched = item.reviewedCard();
    // This branch is an ancestor only because main advanced; it contributed nothing.
    writeFileSync(join(item.repo, "main.txt"), "main only\n");
    git(item.repo, "add", "main.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "new main work");
    await item.auto.tick();
    assert.equal(item.board.getCard(untouched.card.id)?.status, "review");
    const discarded = item.reviewedCard();
    git(discarded.worktree, "add", "README.md");
    git(discarded.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "discarded change");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "-s", "ours", "--no-ff", "--no-edit", git(discarded.worktree, "rev-parse", "HEAD"));
    await item.auto.tick();
    assert.equal(item.board.getCard(discarded.card.id)?.status, "review");
    const pending = item.reviewedCard();
    git(pending.worktree, "add", "README.md");
    git(pending.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "pending change");
    const candidate = git(pending.worktree, "rev-parse", "HEAD");
    item.board.recordApproval(pending.card.id, pending.run.id, candidate);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", candidate);
    await item.auto.tick();
    assert.equal(item.board.getCard(pending.card.id)?.status, "review");
    const dirty = item.reviewedCard();
    git(dirty.worktree, "add", "README.md");
    git(dirty.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "dirty branch work");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", git(dirty.worktree, "rev-parse", "HEAD"));
    writeFileSync(join(dirty.worktree, "untracked.txt"), "unfinished\n");
    await item.auto.tick();
    assert.equal(item.board.getCard(dirty.card.id)?.status, "review");
    rmSync(join(dirty.worktree, "untracked.txt"));
    await item.auto.tick();
    assert.equal(item.board.getCard(dirty.card.id)?.status, "done");
  } finally { item.close(); }
});

test("a run cannot be claimed while agent review is active, but can start after it finishes", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    item.board.beginAutoReview(current.card.id, current.run.id);
    assert.throws(() => item.board.claim(current.card.id), /Agent review is in progress/);
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    assert.equal(item.board.listRuns(current.card.id).length, 1);
    item.board.finishAutoReview(current.run.id, "needs_human", "Needs human review");
    assert.equal(item.board.claim(current.card.id).attempt, 2);
  } finally { item.close(); }
});

test("card text edits during review leave the candidate for a human", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    const script = join(item.dir, "fake-pi");
    writeFileSync(script, `#!/bin/sh\nnode -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(join(item.dir, "board.sqlite"))}); db.prepare("UPDATE cards SET body = ? WHERE id = ?").run("Changed acceptance criteria", ${JSON.stringify(current.card.id)}); db.close()'\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Looks fine"}')}EVENTS\n`);
    await item.auto.tick();
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    assert.match(item.board.getAutoReviewJob(current.run.id)!.details, /Card changed during agent review/);
  } finally { item.close(); }
});

test("binary changes are never auto-approved without inspectable bytes", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    writeFileSync(join(current.worktree, "image.png"), Buffer.from([0, 1, 2, 3]));
    await item.auto.tick();
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    assert.match(item.board.getAutoReviewJob(current.run.id)!.details, /Binary.*human review/);
  } finally { item.close(); }
});

test("opening another Board cannot invalidate an active review; explicit restart recovery can", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    item.board.beginAutoReview(current.card.id, current.run.id);
    const second = new Board(join(item.dir, "board.sqlite"));
    assert.equal(second.getAutoReviewJob(current.run.id)?.state, "running");
    second.recoverAutoReviews(); // This method is only called by the exclusive-lock server at startup.
    assert.equal(item.board.getAutoReviewJob(current.run.id)?.state, "needs_human");
    second.close();
  } finally { item.close(); }
});

test("a review interrupted by a restart is queued again once, then left for a person", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    item.board.beginAutoReview(current.card.id, current.run.id);
    item.board.recordAutoReviewUsage(current.run.id, { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.5 });
    item.board.recoverAutoReviews();
    let job = item.board.getAutoReviewJob(current.run.id)!;
    assert.equal(job.requeued, 1);
    assert.match(job.details, /reviewed again/);
    assert.equal(item.board.getCard(current.card.id)!.reviewWait, "agent_review");
    item.board.beginAutoReview(current.card.id, current.run.id);
    job = item.board.getAutoReviewJob(current.run.id)!;
    assert.equal(job.state, "running");
    assert.equal(job.cost, 0.5, "the interrupted attempt's spend still counts");
    item.board.recoverAutoReviews();
    job = item.board.getAutoReviewJob(current.run.id)!;
    assert.equal(job.state, "needs_human");
    assert.equal(job.requeued, 0);
    assert.match(job.details, /twice; inspect manually/);
    assert.equal(item.board.listAutoReviewCandidates().length, 0);
    assert.throws(() => item.board.beginAutoReview(current.card.id, current.run.id), /not eligible/);
  } finally { item.close(); }
});

test("draining waits for the review in progress and claims no new ones", async () => {
  const item = fixture();
  try {
    // The fake reviewer takes a moment, so the drain starts while it is still running.
    const fake = join(item.dir, "fake-pi");
    writeFileSync(fake, `#!/bin/sh\nsleep 0.5\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"Check manually"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const first = item.reviewedCard(), second = item.reviewedCard();
    const ticking = item.auto.tick();
    while (!item.auto.active) await new Promise(resolve => setTimeout(resolve, 10));
    await item.auto.drain();
    assert.equal(item.auto.active, false);
    assert.equal(item.board.getAutoReviewJob(first.run.id)?.state, "needs_human", "the active review finished instead of being killed");
    await ticking;
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(second.run.id), undefined, "no new review starts while draining");
  } finally { item.close(); }
});

test("disabling auto-review stops new reviews", async () => {
  const item = fixture();
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const first = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(first.run.id)?.state, "approved");
    item.board.setAutoReview(item.repoBoard.id, false);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoReviewEnabled, false);
    item.reviewedCard();
    assert.equal(item.board.listAutoReviewCandidates().length, 0);
  } finally { item.close(); }
});
test("agent findings or an ambiguous response fail closed", async () => {
  for (const verdict of ['{"verdict":"needs_human","reason":"Missing test"}', 'I approve']) {
    const item = fixture(verdict);
    try {
      item.board.setAutoReview(item.repoBoard.id, true);
      await new Promise(resolve => setTimeout(resolve, 5));
      const current = item.reviewedCard(), before = git(item.repo, "rev-parse", "main");
      await item.auto.tick();
      assert.equal(item.board.getAutoReviewJob(current.run.id)?.state, "needs_human");
      assert.equal(item.board.getCard(current.card.id)?.status, "review");
      assert.equal(git(item.repo, "rev-parse", "main"), before);
    } finally { item.close(); }
  }
});

test("a reviewer that changes the work is left for a person, and restarting does not re-run it", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf changed >> README.md\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Looks fine"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(current.run.id)!.details, "Work changed during agent review: README.md");
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    const reopened = new Board(join(item.dir, "board.sqlite"));
    assert.equal(reopened.getAutoReviewJob(current.run.id)?.state, "needs_human");
    assert.equal(reopened.listAutoReviewCandidates().length, 0);
    reopened.close();
  } finally { item.close(); }
});
test("a reviewer that adds an untracked file Git does not ignore is left for a person", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.repo, ".gitignore"), "dist/\n"); git(item.repo, "add", ".gitignore");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "ignore dist");
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf notes > review-notes.md\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Looks fine"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(current.run.id)!.details, "Work changed during agent review: review-notes.md");
  } finally { item.close(); }
});
test("untracked build output Git ignores leaves the verdict standing, but a rewritten tracked file in it does not", async () => {
  // dist/ is ignored, but the repository commits one generated file in it anyway, as some monorepos do.
  const cases = [
    { build: "mkdir -p dist && printf built > dist/app.js && printf '{}' > tsconfig.tsbuildinfo", details: "Build and tests pass" },
    { build: "printf rebuilt > dist/tokens.js", details: "Work changed during agent review: dist/tokens.js" },
  ];
  for (const { build, details } of cases) {
    const item = fixture();
    try {
      mkdirSync(join(item.repo, "dist"));
      writeFileSync(join(item.repo, ".gitignore"), "dist/\n*.tsbuildinfo\n"); writeFileSync(join(item.repo, "dist", "tokens.js"), "old\n");
      git(item.repo, "add", ".gitignore"); git(item.repo, "add", "-f", "dist/tokens.js");
      git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "ignore build output");
      writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\n${build}\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Build and tests pass"}')}EVENTS\n`);
      item.board.setAutoReview(item.repoBoard.id, true);
      await new Promise(resolve => setTimeout(resolve, 5));
      const current = item.reviewedCard();
      await item.auto.tick();
      assert.ok(existsSync(join(current.worktree, build.includes("app.js") ? "dist/app.js" : "dist/tokens.js")), "the fake reviewer ran its build");
      assert.equal(item.board.getAutoReviewJob(current.run.id)?.details, details);
    } finally { item.close(); }
  }
});
test("main moving during review is not the work changing: the verdict stands", async () => {
  const item = fixture();
  try {
    // The fake reviewer stands in for another card merging (or an update fast-forwarding main) meanwhile.
    const mainMoves = `printf other > "${item.repo}/other.txt" && git -C "${item.repo}" add other.txt && git -C "${item.repo}" -c user.name=Test -c user.email=test@example.invalid commit -qm "another card"`;
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\n${mainMoves}\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"Diff is small and correct"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(current.run.id)?.details, "Diff is small and correct");
    assert.equal(readFileSync(join(item.repo, "other.txt"), "utf8"), "other");
  } finally { item.close(); }
});
test("an archived board's cards are not reconciled, so a deleted scratch repository logs nothing", () => {
  const item = fixture();
  try {
    const current = item.reviewedCard();
    assert.deepEqual(item.board.listExternalMergeCandidates().map(entry => entry.card.id), [current.card.id]);
    item.board.archiveBoard(item.repoBoard.id);
    assert.deepEqual(item.board.listExternalMergeCandidates(), []);
  } finally { item.close(); }
});

test("the agent reviewer uses the repository's review model and reads its prompt on stdin", async () => {
  const item = fixture();
  try {
    const argsFile = join(item.dir, "args.txt");
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat > '${argsFile}.prompt'\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"Check manually"}')}EVENTS\n`);
    item.board.updateSettings({ agentModels: { work: { model: "anthropic/claude-sonnet-4-5", thinking: "" }, conflict: { model: "", thinking: "" }, review: { model: "anthropic/claude-haiku-4-5", thinking: "low" }, draft: { model: "", thinking: "" } } });
    item.board.setAgentModels(item.repoBoard.id, { review: { model: "openai-codex/gpt-5.5" } });
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const { run } = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(run.id)?.state, "needs_human");
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    assert.deepEqual(args.slice(-4), ["--model", "openai-codex/gpt-5.5", "--thinking", "low"]);
    // The reviewer is fully capable: it keeps tools, extensions, MCP, skills, and context files like card runs do.
    for (const flag of ["--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files"]) assert.ok(!args.includes(flag), flag);
    // The prompt goes on stdin, so its length never meets Windows' command-line limit.
    const prompt = readFileSync(`${argsFile}.prompt`, "utf8");
    assert.match(prompt, /^Review the following Topiary card as an independent reviewer/);
    assert.match(prompt, /Verification is yours to do/);
  } finally { item.close(); }
});

test("reviewer can request changes with concrete items, and malformed requests are rejected", () => {
  const change = { severity: "blocker", category: "bug", title: "Off by one", why: "The loop reads past the end.", fix: "Use < not <=", path: "src/a.ts", line: 12 };
  assert.deepEqual(reviewerVerdict(settle(JSON.stringify({ verdict: "request_changes", reason: "Off by one", changes: [change] }))), { verdict: "request_changes", reason: "Off by one", changes: [change] });
  assert.throws(() => reviewerVerdict(settle('{"verdict":"request_changes","reason":"Off by one"}')), /invalid or ambiguous/);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"request_changes","reason":"x","changes":[]}')), /invalid or ambiguous/);
  assert.throws(() => reviewerVerdict(settle(JSON.stringify({ verdict: "approve", reason: "x", changes: [change] }))), /invalid or ambiguous/);
  // Length and count are prompt guidance: a finished review over them is used whole, not thrown away.
  const changes = Array.from({ length: 12 }, (_, index) => ({ ...change, path: `file${index}.ts`, why: "c".repeat(3000) }));
  const long = reviewerVerdict(settle(JSON.stringify({ verdict: "request_changes", reason: "r".repeat(5000), changes })));
  assert.equal(long.reason.length, 5000);
  assert.deepEqual(long.changes, changes);
  const checks = Array.from({ length: 9 }, (_, index) => `${index} ${"x".repeat(300)}`);
  assert.deepEqual(reviewerVerdict(settle(JSON.stringify({ verdict: "needs_human", reason: "x", humanChecks: checks }))).humanChecks, checks);
});

test("reviewer can leave a checklist only a person can do, and malformed lists are rejected", () => {
  const checks = ["Open the card on an iPhone in dark mode", "Confirm staging sends the email"];
  for (const verdict of ["approve", "needs_human"] as const)
    assert.deepEqual(reviewerVerdict(settle(JSON.stringify({ verdict, reason: "Needs eyes", humanChecks: checks }))), { verdict, reason: "Needs eyes", humanChecks: checks });
  assert.deepEqual(reviewerVerdict(settle('{"verdict":"needs_human","reason":"x","humanChecks":["  padded  "]}')).humanChecks, ["padded"]);
  assert.deepEqual(reviewerVerdict(settle('{"verdict":"approve","reason":"x","humanChecks":[]}')), { verdict: "approve", reason: "x" }, "an empty list means nothing to check");
  for (const bad of [
    '"humanChecks":"check the screenshots"',
    '"humanChecks":[1]',
    '"humanChecks":["  "]',
  ]) assert.throws(() => reviewerVerdict(settle(`{"verdict":"needs_human","reason":"x",${bad}}`)), /invalid or ambiguous/, bad);
  assert.deepEqual(reviewerVerdict(settle('{"verdict":"request_changes","reason":"x","changes":[{"severity":"minor","category":"bug","title":"t","why":"w","fix":"f","path":"a"}],"humanChecks":["y"]}')).humanChecks, ["y"],
    "a request for changes may carry checks, kept if a re-review's request becomes an approval");
  assert.match(reviewerPrompt({ title: "t", body: "b" }, "diff"), /"humanChecks"/);
});

test("a hand-off's checks are stored on its run and ticks persist per run", async () => {
  const item = fixture('{"verdict":"needs_human","reason":"Screens need a look","humanChecks":["Check dark mode","Check light mode"]}');
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const { card, run } = item.reviewedCard();
    await item.auto.tick();
    const job = item.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "needs_human");
    assert.equal(job.details, "Agent requested human review: Screens need a look");
    assert.deepEqual(JSON.parse(job.humanChecks), ["Check dark mode", "Check light mode"]);
    assert.equal(job.humanChecksTicked, "");
    // Every saved tick moves the revision on, and the next save has to name the new one.
    let revision = job.humanChecksRevision;
    const tick = (index: number, ticked: boolean) => {
      const saved = item.board.tickHumanCheck(card.id, run.id, revision, index, ticked);
      assert.equal(saved.humanChecksRevision, revision + 1);
      revision = saved.humanChecksRevision;
      return saved.humanChecksTicked;
    };
    assert.equal(tick(1, true), "[1]");
    assert.equal(tick(0, true), "[0,1]");
    assert.throws(() => item.board.tickHumanCheck(card.id, run.id, revision - 1, 1, false), StaleChecklistError, "a save made before the last one is refused");
    assert.equal(item.board.getAutoReviewJob(run.id)!.humanChecksTicked, "[0,1]", "a refused save changes nothing");
    assert.equal(tick(1, false), "[0]");
    assert.throws(() => item.board.tickHumanCheck(card.id, run.id, revision, 2, true), /No such check/);
    assert.throws(() => item.board.tickHumanCheck("other-card", run.id, revision, 0, true), /not found/);
    assert.equal(item.board.getAutoReviewJob(run.id)!.humanChecksTicked, "[0]", "ticks survive a reload of the job");
    const generation = () => item.board.getAutoReviewJob(run.id)!.humanChecksGeneration;
    assert.equal(generation(), job.humanChecksGeneration, "saved ticks leave the list's generation alone");
    // Bringing the work up to date queues a re-review, which moves the revision on: a save made before it is refused.
    assert.equal(item.board.requeueAutoReview(card.id, run.id), true);
    assert.equal(generation(), job.humanChecksGeneration + 1, "a queued re-review replaces the list");
    assert.throws(() => item.board.tickHumanCheck(card.id, run.id, revision, 0, true), StaleChecklistError);
    assert.equal(item.board.getAutoReviewJob(run.id)!.humanChecksTicked, "[0]", "the refused save changes nothing");
    revision = item.board.getAutoReviewJob(run.id)!.humanChecksRevision;

    // A restart cuts a review of this run off, and the requeued review replaces the checklist on the same run.
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET state='running' WHERE runId=?").run(run.id);
    item.board.recoverAutoReviews();
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"New list","humanChecks":["Check the iPad layout"]}')}EVENTS\n`);
    // Starting the re-review clears the list and moves the revision on, so a save sent now is refused at once.
    item.board.beginAutoReview(card.id, run.id);
    assert.ok(item.board.getAutoReviewJob(run.id)!.humanChecksRevision > revision);
    const started = generation();
    assert.ok(started > job.humanChecksGeneration + 1, "starting the re-review moves the generation on");
    assert.throws(() => item.board.tickHumanCheck(card.id, run.id, revision, 0, true), StaleChecklistError);
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET state='needs_human', requeued=1 WHERE runId=?").run(run.id);
    await item.auto.tick();
    const rereviewed = item.board.getAutoReviewJob(run.id)!;
    assert.deepEqual(JSON.parse(rereviewed.humanChecks), ["Check the iPad layout"]);
    assert.notEqual(rereviewed.humanChecksRevision, revision);
    assert.ok(rereviewed.humanChecksGeneration > started, "the finished re-review's list is a new generation");
    assert.throws(() => item.board.tickHumanCheck(card.id, run.id, revision, 0, true), /checklist changed/, "a tick from the old list is refused");
    assert.equal(item.board.getAutoReviewJob(run.id)!.humanChecksTicked, "", "the new list starts unticked");
    assert.equal(item.board.tickHumanCheck(card.id, run.id, rereviewed.humanChecksRevision, 0, true).humanChecksTicked, "[0]");
  } finally { item.close(); }
});

test("an approval whose pull request draft is rejected keeps its checks and keeps the error private", async () => {
  const item = fixture('{"verdict":"approve","reason":"Logic is right","humanChecks":["Try it on a phone"]}');
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const { run } = item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined,
      async () => { throw new Error("Agent approved, but the pull request draft needs a person: title rejected SECRET-MARKER"); }).tick();
    const job = item.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "needs_human");
    assert.deepEqual(JSON.parse(job.humanChecks), ["Try it on a phone"]);
    const handoff = item.board.autoReviewHandoff(run.id) ?? "";
    assert.doesNotMatch(handoff, /SECRET-MARKER/);
    assert.match(job.details, /SECRET-MARKER/, "raw diagnostics stay local");
  } finally { item.close(); }
});

test("an approval keeps its checks for the person who presses Approve", async () => {
  const item = fixture('{"verdict":"approve","reason":"Logic is right","humanChecks":["Try it on a phone"]}');
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const { run } = item.reviewedCard();
    await item.auto.tick();
    const job = item.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "approved");
    assert.deepEqual(JSON.parse(job.humanChecks), ["Try it on a phone"]);
  } finally { item.close(); }
});

test("reviewer progress reports elapsed time, turns, tool counts and narration without tool arguments", async () => {
  const { ReviewProgress } = await import("../server/auto-review.js");
  const progress = new ReviewProgress(0);
  for (const event of [
    { type: "turn_start" },
    { type: "tool_execution_start", toolName: "read", args: { path: "SECRET" } },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Checking the migration. Now running the tests." }, { type: "toolCall", id: "call-1", name: "bash" }] } },
    { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash" },
    { type: "tool_execution_start", toolName: "read" },
    { type: "message_start", message: { role: "assistant" } },
  ]) progress.feed(JSON.stringify(event));
  progress.feed("not json");
  assert.equal(progress.tool, "read", "the latest tool, for topiary running");
  const text = progress.text(95_000);
  assert.equal(text, "Reviewer agent working · 1m 35s · turn 1 · read ×2, bash ×1\nNow running the tests.");
  progress.feed(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"ok"}' }] } }));
  assert.match(progress.text(95_000), /Now running the tests\.$/);
  assert.doesNotMatch(text, /SECRET/);
});

test("on a pull-request board an agent approval is advice when Topiary cannot push: the card stays in Review with the verdict recorded", async () => {
  const item = fixture();
  try {
    withOrigin(item);
    item.board.setRemoteUrl(item.repoBoard.id, "https://github.com/example/repo");
    item.board.setIntegration(item.repoBoard.id, "github-pr");
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await item.auto.tick();
    const job = item.board.getAutoReviewJob(current.run.id);
    assert.equal(item.board.getCard(current.card.id)?.status, "review");
    assert.equal(job?.state, "approved");
    assert.equal(job?.details, "Diff is small and correct");
    assert.equal(item.board.getCard(current.card.id)?.reviewAction, "agent_approved");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\n", "local main is untouched");
  } finally { item.close(); }
});

test("on a pull-request board an agent approval opens the pull request, and the card waits on GitHub", async () => {
  const item = fixture();
  try {
    withOrigin(item);
    item.board.setRemoteUrl(item.repoBoard.id, "https://github.com/example/repo");
    item.board.setIntegration(item.repoBoard.id, "github-pr");
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    const opened: { cardId: string; fingerprint: string }[] = [];
    const auto = new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined, async (card, fingerprint) => {
      opened.push({ cardId: card.id, fingerprint });
      item.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
      item.board.recordPullRequestPush(card.id, current.run.id, null);
      return item.board.getCard(card.id)!;
    });
    await auto.tick();
    const job = item.board.getAutoReviewJob(current.run.id), card = item.board.getCard(current.card.id)!;
    assert.deepEqual(opened.map(entry => entry.cardId), [current.card.id]);
    assert.match(opened[0].fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(job?.state, "pull_request");
    assert.equal(job?.details, "Diff is small and correct\n\nOpened https://github.com/example/repo/pull/7");
    assert.equal(job?.approvedTree, new Integration(item.board, item.data).reviewState(card).work.split(":")[1], "the approval keeps the tree it approved, which automatic merging matches against the PR head");
    assert.equal(card.status, "review");
    assert.equal(card.reviewWait, "github", "the card waits for the pull request to merge, not for a person");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\n", "local main is untouched");
    await auto.tick();
    assert.equal(opened.length, 1, "the same run is not pushed twice");
  } finally { item.close(); }
});

test("on a pull-request board a failed or refused push leaves the agent-approved card for a person", async () => {
  const item = fixture();
  try {
    withOrigin(item);
    item.board.setRemoteUrl(item.repoBoard.id, "https://github.com/example/repo");
    item.board.setIntegration(item.repoBoard.id, "github-pr");
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const failing = item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined,
      async () => { throw new Error("GitHub CLI unavailable"); }).tick();
    assert.equal(item.board.getAutoReviewJob(failing.run.id)?.state, "needs_human");
    assert.equal(item.board.getAutoReviewJob(failing.run.id)?.details, "GitHub CLI unavailable");
    assert.equal(item.board.getCard(failing.card.id)?.reviewWait, null);
    const refused = item.reviewedCard();
    // A pre-push hook refusal sends the card back to the implementer and returns it without a pull request.
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined,
      async card => item.board.getCard(card.id)!).tick();
    assert.equal(item.board.getAutoReviewJob(refused.run.id)?.state, "needs_human");
    assert.match(item.board.getAutoReviewJob(refused.run.id)!.details, /^Agent approved, but the push did not reach a pull request/);
  } finally { item.close(); }
});

test("an older auto-review table is rebuilt to accept the pull_request state without losing jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-auto-review-schema-"));
  try {
    const path = join(dir, "board.sqlite");
    const db = preMigrationDatabase(path);
    try {
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name='auto_review_jobs'").get() as { sql: string }).sql;
      db.exec(`DROP TABLE auto_review_jobs; ${sql.replace("'needs_human','approved','merged','pull_request'", "'needs_human','merged'")}`);
      db.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,details,startedAt,agent) VALUES ('c','r','merged','kept','2024-01-01','Pi')").run();
      assert.throws(() => db.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt) VALUES ('c','r2','pull_request','2024-01-01')").run(), /CHECK/);
    } finally { db.close(); }
    const board = new Board(path);
    try {
      assert.equal(board.getAutoReviewJob("r")?.details, "kept");
      assert.equal(board.getAutoReviewJob("r")?.agent, "Pi");
    } finally { board.close(); }
    const reopened = new DatabaseSync(path);
    try { reopened.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt) VALUES ('c','r2','pull_request','2024-01-01')").run(); }
    finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("old agent approvals stored as needs_human read as approved after the migration; real hand-offs stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-auto-review-schema-"));
  try {
    const path = join(dir, "board.sqlite"), db = preMigrationDatabase(path);
    const [approved, handedOff, unpushed] = ["approved", "handed-off", "unpushed"].map(id => {
      insertCard(db, { id, repo: join(dir, "repo"), status: "review" });
      db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, finishedAt, changedFiles) VALUES (?, ?, 1, 'review', 's', '2026-10-01', '2026-10-01', 1)").run(`run-${id}`, id);
      return { card: { id }, run: { id: `run-${id}` } };
    });
    try {
      // The table as it was before the approved state existed.
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name='auto_review_jobs'").get() as { sql: string }).sql;
      db.exec(`DROP TABLE auto_review_jobs; ${sql.replace("'needs_human','approved','merged','pull_request'", "'needs_human','merged','pull_request'")}`);
      const insert = db.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,details,startedAt,finishedAt) VALUES (?,?,'needs_human',?,'2024-01-01','2024-01-01')");
      insert.run(approved.card.id, approved.run.id, "Agent approved: Diff is small and correct");
      insert.run(handedOff.card.id, handedOff.run.id, "No regression test");
      insert.run(unpushed.card.id, unpushed.run.id, "Agent approved, but the push did not reach a pull request: fine");
      assert.throws(() => db.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt) VALUES ('c','r2','approved','2024-01-01')").run(), /CHECK/);
    } finally { db.close(); }
    const board = new Board(path);
    try {
      assert.equal(board.getAutoReviewJob(approved.run.id)?.state, "approved");
      assert.equal(board.getAutoReviewJob(approved.run.id)?.details, "Diff is small and correct");
      assert.equal(board.getCard(approved.card.id)?.reviewAction, "agent_approved");
      assert.equal(board.getAutoReviewJob(handedOff.run.id)?.state, "needs_human");
      assert.equal(board.getCard(handedOff.card.id)?.reviewAction, "needs_you");
      assert.equal(board.getAutoReviewJob(unpushed.run.id)?.state, "needs_human", "an approval that still needs a person stays a hand-off");
    } finally { board.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("queued agent reviews show their place, and a board runs as many at once as its concurrency allows", async () => {
  const item = fixture();
  try {
    const fake = join(item.dir, "fake-pi");
    writeFileSync(fake, `#!/bin/sh\nsleep 0.6\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"Check manually"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const cards = [item.reviewedCard(), item.reviewedCard(), item.reviewedCard()].map(entry => entry.card.id);
    assert.deepEqual(cards.map(id => item.board.getCard(id)!.reviewQueue), [1, 2, 3].map(position => ({ position, of: 3 })), "first finished is first in line");
    assert.throws(() => item.board.setAutoReviewConcurrency(item.repoBoard.id, 0));
    assert.throws(() => item.board.setAutoReviewConcurrency(item.repoBoard.id, 5));
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoReviewConcurrency, 1, "one at a time by default");
    item.board.setAutoReviewConcurrency(item.repoBoard.id, 2);
    const ticking = item.auto.tick();
    while (item.auto.activeCount < 2) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(item.auto.activeCount, 2, "only two start");
    assert.deepEqual(item.board.getCard(cards[2])!.reviewQueue, { position: 1, of: 1 }, "the third is next in line");
    assert.equal(item.board.getCard(cards[0])!.reviewQueue, null, "a review that started is no longer queued");
    await ticking;
    await item.auto.tick();
    assert.deepEqual(cards.map(id => item.board.listAutoReviewJobs(id).length), [1, 1, 1]);
    assert.equal(item.board.getCard(cards[2])!.reviewWait, null);
  } finally { item.close(); }
});

test("agent reviews take a machine-wide agent slot and wait for one", async () => {
  const item = fixture('{"verdict":"needs_human","reason":"Check manually"}');
  try {
    item.board.updateSettings({ maxActiveAgents: 1 });
    item.board.setAutoReview(item.repoBoard.id, true);
    item.board.setAutoReviewConcurrency(item.repoBoard.id, 2);
    await new Promise(resolve => setTimeout(resolve, 5));
    const first = item.reviewedCard(), second = item.reviewedCard();
    await item.auto.tick();
    assert.equal(item.board.listAutoReviewJobs(first.card.id).length, 1);
    assert.equal(item.board.listAutoReviewJobs(second.card.id).length, 0, "the second review waits for the slot");
    await item.auto.tick();
    assert.equal(item.board.listAutoReviewJobs(second.card.id).length, 1);
  } finally { item.close(); }
});

test("a board's diff limits send big diffs to a person, and 0 turns a limit off", async () => {
  const item = fixture();
  try {
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoReviewMaxFiles, 40);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoReviewMaxPatchChars, 100000);
    assert.throws(() => item.board.setAutoReviewDiffLimits(item.repoBoard.id, { maxFiles: -1 }));
    item.board.setAutoReviewDiffLimits(item.repoBoard.id, { maxPatchChars: 10 });
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const tooBig = item.reviewedCard().card;
    await item.auto.tick();
    assert.match(item.board.listAutoReviewJobs(tooBig.id)[0].details ?? "", /over this board's auto-review limit of 10/);
    item.board.setAutoReviewDiffLimits(item.repoBoard.id, { maxFiles: 0, maxPatchChars: 0 });
    const allowed = item.reviewedCard().card;
    await item.auto.tick();
    assert.doesNotMatch(item.board.listAutoReviewJobs(allowed.id)[0].details ?? "", /limit/);
  } finally { item.close(); }
});

test("the reviewer prompt has it run checks itself and hand person-only evidence to a person", () => {
  const text = reviewerPrompt({ title: "Port the feed", body: "Run verify:pr and attach screenshots" }, "DIFF", {}, true, [], { name: "origin/main", sha: "abc" });
  assert.doesNotMatch(text, /run the build and tests|run builds, tests/);
  assert.match(text, /repository's instructions and linked skills/);
  assert.match(text, /run it and judge the result/);
  assert.match(text, /Never send the work back only because the implementer did not report running it/);
  assert.match(text, /passes when you rerun it alone is not a failing check when nothing in the diff changes the test, its fixtures or the code it exercises/);
  assert.match(text, /answer needs_human and name the check; do not send it back/);
  assert.match(text, /Card body: Run verify:pr and attach screenshots\n\nDIFF$/);
  assert.doesNotMatch(text, /verification command/);
});

test("personas come from main as .md files only, so a card's branch can't change the rules it is judged by", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-personas-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  try {
    assert.deepEqual(personaPaths(dir), [], "not a repository");
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
    assert.deepEqual(personaPaths(dir), [], "no personas on main");
    mkdirSync(join(dir, "docs", "personas", "dir.md"), { recursive: true });
    writeFileSync(join(dir, "docs", "personas", "dir.md", "inner.md"), "nested");
    writeFileSync(join(dir, "docs", "personas", "runs.md"), "# Runs");
    writeFileSync(join(dir, "docs", "personas", "delivery.md"), "# Delivery");
    writeFileSync(join(dir, "docs", "personas", "notes.txt"), "not a persona");
    writeFileSync(join(dir, "docs", "personas", "ü-unicode.md"), "# Unicode name");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "personas");
    assert.deepEqual(personaPaths(dir), ["docs/personas/delivery.md", "docs/personas/runs.md", "docs/personas/ü-unicode.md"]);
    git("checkout", "-q", "-b", "card");
    rmSync(join(dir, "docs", "personas", "runs.md"));
    writeFileSync(join(dir, "docs", "personas", "loose.md"), "# Added by the card");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "card edits personas");
    assert.deepEqual(personaPaths(dir), ["docs/personas/delivery.md", "docs/personas/runs.md", "docs/personas/ü-unicode.md"], "still main's personas");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with personas, the reviewer still reviews for any bug and checks main's invariants on top", () => {
  const bound = reviewerPrompt({ title: "t", body: "b" }, "DIFF", {}, false, ["docs/personas/runs.md"]);
  assert.match(bound, /Look for correctness regressions/);
  assert.match(bound, /Read the repository's personas too, as they are on main \(`git show refs\/heads\/main:<path>`\): docs\/personas\/runs\.md/);
  assert.match(bound, /never the rule you judge it by/);
  assert.match(bound, /cite its id with the rule in a few words in that change's why \(for example "runs\/I1, one run per card at a time"\)/);
  assert.match(bound, /\(a bug, a failing check, a missing test, an unrelated change to drop\)/);

  const open = reviewerPrompt({ title: "t", body: "b" }, "DIFF");
  assert.match(open, /Look for correctness regressions/);
  assert.doesNotMatch(open, /personas/);
});

test("the reviewer sees the implementer's report and the card's attachments, so attached screenshots count as evidence", async () => {
  const item = fixture('{"verdict":"needs_human","reason":"Check manually"}');
  try {
    const argsFile = join(item.dir, "args.txt");
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat > '${argsFile}.prompt'\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"Check manually"}')}EVENTS\n`);
    item.board.setAutoReview(item.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = item.board.createCard({ repo: item.repo, title: "Restyle the palette", body: "Attach dark and light screenshots" });
    item.board.setStatus(card.id, "ready");
    const run = item.board.claim(card.id), worktree = join(item.data, "worktrees", card.id);
    git(item.repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
    item.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), "restyled\n");
    item.board.recordReport(run.id, "Restyled the palette. Screenshots attached for both themes.");
    item.board.addAttachment({ id: "shot", cardId: card.id, name: "palette-dark.png", type: "image/png", size: 10 });
    item.board.finish(run.id, "review");
    await item.auto.tick();
    const prompt = readFileSync(`${argsFile}.prompt`, "utf8");
    assert.match(prompt, /implementer's report for this run[^\n]*\nRestyled the palette\. Screenshots attached for both themes\./);
    // The server joins the path with the platform's separator, so the expectation does too (and is not a RegExp: a
    // Windows path's backslashes would read as escapes).
    const shot = join(item.data, "attachments", card.id, "shot", "palette-dark.png");
    assert.ok(prompt.includes(`- ${shot} (palette-dark.png, image/png)`), prompt);
    assert.match(prompt, /a screenshot that shows what the card asks for is evidence/);
  } finally { item.close(); }
});

test("the reviewer prompt names the changed files and tells it to run git diff against the base, not carry the patch", () => {
  const text = promptDiff(["a.ts", "b.ts"], "abc123");
  assert.match(text, /git diff abc123/);
  assert.match(text, /Changed files \(2\):\na\.ts\nb\.ts/);
  const many = promptDiff(Array.from({ length: 250 }, (_, i) => `f${i}`), "abc123");
  assert.match(many, /and 50 more/);
  assert.doesNotMatch(many, /f200/);
});

test("auto-review reviews a diff of more than 200 files, but still refuses binary files and symlinks", async () => {
  const item = fixture('{"verdict":"needs_human","reason":"Stop here"}');
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    item.board.setAutoReviewDiffLimits(item.repoBoard.id, { maxFiles: 0, maxPatchChars: 0 });
    await new Promise(resolve => setTimeout(resolve, 5));
    const many = item.reviewedCard();
    for (let i = 0; i < 250; i++) writeFileSync(join(many.worktree, `f${i}.txt`), "x\n");
    const binary = item.reviewedCard();
    writeFileSync(join(binary.worktree, "image.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
    await item.auto.tick();
    await item.auto.tick();
    assert.equal(item.board.listAutoReviewJobs(many.card.id)[0].details, "Agent requested human review: Stop here", "reached the reviewer");
    assert.match(item.board.listAutoReviewJobs(binary.card.id)[0].details, /Binary, symlink, or submodule/);
  } finally { item.close(); }
});

/** Three cards the agent approved, oldest first, on separate files so each merges on its own. */
async function approvedQueue() {
  const item = fixture();
  item.board.setAutoReview(item.repoBoard.id, true);
  // Count every run below as finished after auto-review was turned on, without waiting on the clock.
  item.board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt=? WHERE id=?").run("2000-01-01T00:00:00.000Z", item.repoBoard.id);
  const cards = [item.reviewedCard("First", "first.txt"), item.reviewedCard("Second", "second.txt"), item.reviewedCard("Third", "third.txt")];
  for (let ticks = 0; item.board.listAutoReviewCandidates().length && ticks < 10; ticks++) await item.auto.tick();
  cards.forEach(({ card }, index) => item.board.sqlite.prepare("UPDATE cards SET updatedAt=? WHERE id=?").run(`2026-01-0${index + 1}T00:00:00.000Z`, card.id));
  const integration = new Integration(item.board, item.data);
  // What the web app's button and topiary approve-approved do: list the agent-approved cards, then approve each in turn.
  const approveAll = () => approveInOrder(item.board.listCards(item.repo).filter(agentApproved), async card => integration.approveAgentApproved(card.id));
  return { ...item, cards, integration, approveAll, ids: cards.map(({ card }) => card.id), status: (id: string) => item.board.getCard(id)!.status };
}
const names = (list: { title: string }[]) => list.map(card => card.title);

test("an agent-approved card on a pull-request board is not merged locally by Approve all", async () => {
  const item = await approvedQueue();
  try {
    const before = git(item.repo, "rev-parse", "main");
    // The board switched to GitHub pull requests after the agent approved its cards.
    item.board.sqlite.prepare("UPDATE boards SET integration='github-pr' WHERE id=?").run(item.repoBoard.id);
    await assert.rejects(item.integration.approveAgentApproved(item.ids[0]), /integrates through GitHub pull requests; Approve opens a pull request instead of merging locally/);
    assert.equal(item.status(item.ids[0]), "review");
    assert.equal(git(item.repo, "rev-parse", "main"), before, "main did not move");
  } finally { item.close(); }
});

test("Approve all merges the agent-approved cards oldest first and never touches the others", async () => {
  const item = await approvedQueue();
  try {
    // Listed in creation order would put Second first: the order goes by when each card was last updated.
    item.board.sqlite.prepare("UPDATE cards SET updatedAt=? WHERE id=?").run("2025-12-31T00:00:00.000Z", item.ids[1]);
    const handedOff = item.reviewedCard("Handed off", "handed-off.txt");
    await item.auto.tick();
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET state='needs_human' WHERE cardId=?").run(handedOff.card.id);
    assert.equal(item.board.getCard(handedOff.card.id)!.reviewAction, "needs_you");
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["Second", "First", "Third"]);
    assert.equal(result.stopped, null);
    assert.deepEqual(result.notMerged, []);
    assert.deepEqual(git(item.repo, "log", "--first-parent", "--format=%s", "-3", "main").split("\n"), ["Merge card: Third", "Merge card: First", "Merge card: Second"]);
    for (const id of item.ids) assert.equal(item.status(id), "done");
    assert.equal(item.status(handedOff.card.id), "review", "a card the agent handed to a person is left alone");
    await assert.rejects(item.integration.approveAgentApproved(handedOff.card.id), /not agent-approved/);
    assert.equal(item.status(handedOff.card.id), "review");
  } finally { item.close(); }
});

test("Approve all stops at a conflict: earlier cards stay merged, the rest stay in Review with the reason", async () => {
  const item = await approvedQueue();
  try {
    // Main moves after the reviews: First still merges, since its reviewed work is unchanged; Second conflicts.
    writeFileSync(join(item.repo, "second.txt"), "main's own second\n");
    git(item.repo, "add", "second.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "conflicting main");
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["First"]);
    assert.equal(result.stopped?.id, item.ids[1]);
    assert.equal(result.stopped?.reason, "Changes conflict with current main");
    assert.deepEqual(names(result.notMerged), ["Second", "Third"]);
    assert.deepEqual(item.ids.map(item.status), ["done", "review", "review"]);
    assert.deepEqual(item.board.listMergeFailures(item.repo).map(failure => failure.cardId), [item.ids[1]]);
    assert.equal(item.board.getCard(item.ids[2])!.reviewAction, "agent_approved", "Third is untouched and still waits for Approve");
  } finally { item.close(); }
});

test("Approve all stops at a card whose work changed after the agent reviewed it", async () => {
  const item = await approvedQueue();
  try {
    writeFileSync(join(item.cards[1].worktree, "second.txt"), "edited after the agent approved it\n");
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["First"]);
    assert.match(result.stopped!.reason, /changed since the agent reviewed it/);
    assert.deepEqual(names(result.notMerged), ["Second", "Third"]);
    assert.deepEqual([item.status(item.ids[1]), item.status(item.ids[2])], ["review", "review"]);
    assert.equal(existsSync(join(item.repo, "second.txt")), false, "the changed work never reached main");
  } finally { item.close(); }
});

test("Approve all stops when a card's branch moved onto another base, even with the same tree", async () => {
  const item = await approvedQueue();
  try {
    // Main gains a file after the reviews. Moving Second's branch onto that commit keeps its tree, which lacks the
    // file, so its diff now deletes it: a change the agent never saw.
    writeFileSync(join(item.repo, "keep.txt"), "added on main\n");
    git(item.repo, "add", "keep.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "main adds keep.txt");
    git(item.cards[1].worktree, "reset", "-q", "--soft", git(item.repo, "rev-parse", "main"));
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["First"]);
    assert.match(result.stopped!.reason, /diff base changed since the agent reviewed it/);
    assert.equal(readFileSync(join(item.repo, "keep.txt"), "utf8"), "added on main\n", "the unreviewed deletion never reached main");
  } finally { item.close(); }
});

test("Approve all refuses a card whose approval became a hand-off after it was listed", async () => {
  const item = await approvedQueue();
  try {
    // The list (and the card the route first read) still says agent-approved; the review then changes to needs a person.
    const listed = item.board.listCards(item.repo).filter(agentApproved);
    assert.equal(listed.length, 3);
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET state='needs_human' WHERE cardId=?").run(item.ids[1]);
    const result = await approveInOrder(listed, async card => item.integration.approveAgentApproved(card.id));
    assert.deepEqual(names(result.merged), ["First"]);
    assert.match(result.stopped!.reason, /not agent-approved/);
    assert.deepEqual(item.ids.map(item.status), ["done", "review", "review"]);
  } finally { item.close(); }
});

test("approvals recorded before the reviewed work was kept all merge while their work is unchanged", async () => {
  const item = await approvedQueue();
  try {
    // Such reviews kept only the fingerprint, which is matched against today's run, tree and diff base.
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET work=''").run();
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["First", "Second", "Third"]);
    assert.equal(result.stopped, null);
  } finally { item.close(); }
});

test("an approval recorded before the reviewed work was kept stops Approve all once its work changed", async () => {
  const item = await approvedQueue();
  try {
    item.board.sqlite.prepare("UPDATE auto_review_jobs SET work=''").run();
    writeFileSync(join(item.cards[1].worktree, "second.txt"), "edited after the agent approved it\n");
    const result = await item.approveAll();
    assert.deepEqual(names(result.merged), ["First"]);
    assert.match(result.stopped!.reason, /older version of Topiary.*Run the agent review again/);
    assert.deepEqual(names(result.notMerged), ["Second", "Third"]);
    assert.equal(existsSync(join(item.repo, "second.txt")), false, "the changed work never reached main");
  } finally { item.close(); }
});

// `fixItem` is dropped on a first review; on a re-review it says the fix list's first item is still unresolved.
const requestChanges = '{"verdict":"request_changes","reason":"Missing test","changes":[{"path":"README.md","line":1,"severity":"major","category":"testing","title":"Missing test","why":"Missing test.","fix":"Add a regression test","fixItem":1}]}';
/** A bare `origin` holding local main, which a pull-request board's review fetches. Idempotent. */
function withOrigin(item: ReturnType<typeof fixture>) {
  const origin = join(item.dir, "origin.git");
  if (existsSync(origin)) return;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(item.repo, "remote", "add", "origin", origin);
  git(item.repo, "push", "-q", "origin", "main");
  git(item.repo, "fetch", "-q", "origin");
}
/** Lands `commit` on origin/main, as another card's pull request merging on GitHub would. */
function landOnOrigin(item: ReturnType<typeof fixture>, commit: string) {
  git(item.repo, "push", "-q", "-f", "origin", `${commit}:refs/heads/main`);
  git(item.repo, "fetch", "-q", "origin");
}
function pullRequestBoard(item: ReturnType<typeof fixture>) {
  withOrigin(item);
  item.board.setRemoteUrl(item.repoBoard.id, "https://github.com/example/repo");
  item.board.setIntegration(item.repoBoard.id, "github-pr");
  item.board.setAutoPullRequest(item.repoBoard.id, true);
  item.board.setAutoReview(item.repoBoard.id, true);
}

test("a reviewer's send-back at the run limit waits for a free slot instead of landing in Review for a person", async () => {
  const item = fixture(requestChanges);
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    let full = true;
    const started: string[] = [];
    const auto = new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), () => {
      if (full) throw new RunLimitError("at its limit");
      started.push(current.card.id);
    });
    await auto.tick();
    assert.equal(item.board.getCard(current.card.id)!.reviewWait, "rerun_queued");
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0, "automatic pull requests do not take a queued rerun");
    assert.deepEqual(item.board.listSlotQueuedStarts().map(entry => entry.card.id), [current.card.id]);
    const worker = { start: () => { if (full) throw new RunLimitError("at its limit"); started.push(current.card.id); } } as unknown as Worker;
    new AutoPickup(item.board, worker).tick();
    assert.deepEqual(started, [], "still full");
    full = false;
    new AutoPickup(item.board, worker).tick();
    assert.deepEqual(started, [current.card.id]);
  } finally { item.close(); }
});

test("a reviewer's send-back during a restart drain waits for the next server instead of landing in Review for a person", async () => {
  const item = fixture(requestChanges);
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), () => { throw new DrainingError("restarting"); }).tick();
    assert.equal(item.board.getCard(current.card.id)!.reviewWait, "rerun_queued");
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0, "no pull request opens with the findings");
    assert.equal(item.board.autoReviewHandoff(current.run.id) ?? "", "", "nothing is handed to a person");
    // The queued start lives in the database, so the next server's AutoPickup starts it with the reviewer's changes.
    const started: string[] = [];
    new AutoPickup(item.board, { start: (card: { id: string }) => { started.push(card.id); } } as unknown as Worker).tick();
    assert.deepEqual(started, [current.card.id]);
    assert.equal(item.board.getReviewerChanges(current.run.id).length, 1);
  } finally { item.close(); }
});

test("a card the reviewer hands to a person, or sends back too often, becomes a candidate for a pull request with the findings", async () => {
  for (const verdict of ['{"verdict":"needs_human","reason":"Product call"}', requestChanges]) {
    const item = fixture(verdict);
    try {
      pullRequestBoard(item);
      await new Promise(resolve => setTimeout(resolve, 5));
      const current = item.reviewedCard();
      if (verdict === requestChanges) {
        // Out of reruns: two earlier send-backs on this card.
        for (const id of ["old-1", "old-2"]) item.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','[{}]')").run(current.card.id, id);
        item.board.sqlite.prepare("UPDATE boards SET reviewerSendBackLimit=2").run();
      }
      await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), () => { throw new Error("must not rerun"); }).tick();
      assert.deepEqual(item.board.listAutoPullRequestCandidates().map(entry => entry.card.id), [current.card.id]);
      assert.match(item.board.autoReviewHandoff(current.run.id) ?? "", verdict === requestChanges ? /out of reruns[\s\S]*Missing test[\s\S]*README\.md:1/ : /Product call/);
    } finally { item.close(); }
  }
});

test("a rerun that cannot start for another reason hands the findings to a person, in the reviewer and in AutoPickup", async () => {
  for (const where of ["reviewer", "pickup"]) {
    const item = fixture(requestChanges);
    try {
      pullRequestBoard(item);
      await new Promise(resolve => setTimeout(resolve, 5));
      const current = item.reviewedCard();
      const broken = () => { throw new Error("worktree is gone"); };
      if (where === "reviewer") await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), broken).tick();
      else {
        await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), () => { throw new RunLimitError("full"); }).tick();
        new AutoPickup(item.board, { start: broken } as unknown as Worker).tick();
      }
      assert.deepEqual(item.board.listAutoPullRequestCandidates().map(entry => entry.card.id), [current.card.id], where);
      assert.match(item.board.autoReviewHandoff(current.run.id) ?? "", /Missing test[\s\S]*README\.md:1/, where);
      assert.equal(item.board.listSlotQueuedStarts().length, 0, where);
      assert.equal(item.board.getReviewerChanges(current.run.id).length, 1, "a manual retry still gets the requested fixes");
    } finally { item.close(); }
  }
});

test("a failed push never puts its output in the public handoff", async () => {
  const item = fixture();
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined, async () => { throw new Error("pre-push hook failed: SECRET-MARKER"); }).tick();
    const handoff = item.board.autoReviewHandoff(current.run.id) ?? "";
    assert.match(handoff, /stopped before a verdict/);
    assert.doesNotMatch(handoff, /SECRET-MARKER/);
    assert.match(item.board.getAutoReviewJob(current.run.id)!.details, /SECRET-MARKER/, "raw diagnostics stay local");
  } finally { item.close(); }
});

test("a review whose requested change needs a Non-goal records that Topiary moved it to the known gaps", async () => {
  const change = { severity: "major", category: "bug", title: "Expiry race", why: "A late resolve loads twice.", fix: "Lock the key.", path: "README.md", nonGoal: "Lookups racing the expiry" };
  const item = fixture(JSON.stringify({ verdict: "request_changes", reason: "One race", changes: [change] }));
  try {
    item.board.setAutoReview(item.repoBoard.id, true);
    // Enabled before the run finishes, without waiting for the clock to move.
    item.board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2020-01-01T00:00:00.000Z'").run();
    const { card, run } = item.reviewedCard();
    item.board.sqlite.prepare("UPDATE cards SET body=? WHERE id=?").run("Cache lookups by key.\n\n## Non-goals\n\n- Lookups racing the expiry; a late resolve may load twice.", card.id);
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(run.id)?.state, "approved", "with the change moved, the verdict is approve");
    assert.deepEqual(item.board.statsInput({ churn: true }).interventions!.map(entry => [entry.kind, entry.cardId, entry.runId]), [["known_gaps", card.id, run.id]]);
  } finally { item.close(); }
});

test("a long handoff keeps every requested change", async () => {
  const changes = Array.from({ length: 10 }, (_, index) => ({ severity: "major", category: "bug", title: `Problem ${index}`, why: "Wrong.", fix: `${"x".repeat(1900)} END${index}`, path: `file${index}.ts` }));
  const item = fixture(JSON.stringify({ verdict: "request_changes", reason: "Many problems", changes }));
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    for (const id of ["old-1", "old-2"]) item.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','[{}]')").run(current.card.id, id);
    item.board.sqlite.prepare("UPDATE boards SET reviewerSendBackLimit=2").run();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), () => { throw new Error("must not rerun"); }).tick();
    const handoff = item.board.autoReviewHandoff(current.run.id) ?? "";
    assert.ok(handoff.length > 19000);
    assert.match(handoff, /END9/);
  } finally { item.close(); }
});

test("reviewer stderr never reaches the handoff or the stored details", async () => {
  const item = fixture();
  try {
    pullRequestBoard(item);
    writeFileSync(join(item.dir, "fake-pi"), "#!/bin/sh\necho SECRET-MARKER >&2\nexit 3\n");
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi")).tick();
    const handoff = item.board.autoReviewHandoff(current.run.id) ?? "";
    assert.match(handoff, /stopped before a verdict/);
    assert.doesNotMatch(handoff, /SECRET-MARKER/);
    assert.equal(item.board.getAutoReviewJob(current.run.id)!.details, "Agent review failed (3)", "a fixed diagnostic, without stderr");
  } finally { item.close(); }
});

test("a multiline secret in a finding never reaches the stored details, the stored findings or the hand-off", async () => {
  const first = "multiline-finding-secret-first-line", second = "multiline-finding-secret-second-line";
  const secret = `${first}\n${second}`;
  addSecret(secret);
  const changes = [{ severity: "blocker", category: "security", title: "Token in logs", why: `It logs ${secret} on retry.`, fix: `Stop logging ${secret}.`, path: "src/a.ts", line: 3 }];
  const item = fixture(JSON.stringify({ verdict: "request_changes", reason: `It leaks ${secret}`, changes }));
  try {
    pullRequestBoard(item);
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = item.reviewedCard();
    // No send-back hook, so the request for changes becomes a hand-off for a person and its pull request.
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi")).tick();
    const job = item.board.getAutoReviewJob(current.run.id)!;
    const handoff = item.board.autoReviewHandoff(current.run.id) ?? "";
    assert.match(handoff, /1\. Blocker · Security: Token in logs/, handoff);
    assert.equal(job.details, "Agent requested changes: It leaks [redacted]", "the reason, without the findings as JSON");
    assert.deepEqual(JSON.parse(job.requests)[0].why, "It logs [redacted] on retry.");
    for (const [name, text] of Object.entries({ details: job.details, handoff, requests: job.requests, stored: JSON.stringify(job) }))
      for (const part of [first, second]) assert.ok(!text.includes(part), `${name} holds ${part}`);
  } finally { item.close(); }
});

test("a rejected reply's diagnostics never quote it, so a secret JSON-escaped in it stays out of the details, the hand-off and the log", async () => {
  const first = "rejected-reply-secret-first-line", second = "rejected-reply-secret-second-line";
  const secret = `${first}\n${second}`;
  addSecret(secret);
  // A finding without severity, category, title or fix: valid JSON that the contract rejects. In the reply the secret's
  // newline is the two characters \n, which redact cannot match.
  const malformed = JSON.stringify({ verdict: "request_changes", reason: `It leaks ${secret}`, changes: [{ path: "src/a.ts", why: secret }] });
  for (const [reply, error] of [
    [malformed, "Agent review verdict is invalid or ambiguous: change 1 is not a contract finding: severity, category, title, why, fix and path, and an optional line"],
    [`\`\`\`json\n${malformed}\n\`\`\``, "Agent review reply was not a JSON object: it is wrapped in a Markdown code fence"],
  ]) {
    const item = fixture(reply);
    const logged = mock.method(console, "error", () => {});
    try {
      pullRequestBoard(item);
      await new Promise(resolve => setTimeout(resolve, 5));
      const current = item.reviewedCard();
      await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi")).tick();
      const job = item.board.getAutoReviewJob(current.run.id)!;
      assert.ok(job.details.includes(error), job.details);
      const texts = { details: job.details, handoff: item.board.autoReviewHandoff(current.run.id) ?? "", stored: JSON.stringify(job), log: JSON.stringify(logged.mock.calls.map(call => call.arguments)) };
      for (const [name, text] of Object.entries(texts)) for (const part of [first, second]) assert.ok(!text.includes(part), `${name} holds ${part}`);
    } finally { logged.mock.restore(); item.close(); }
  }
});

test("on a pull-request board the reviewer is told that no pull request exists yet", async () => {
  const item = fixture();
  try {
    pullRequestBoard(item);
    const prompt = join(item.dir, "prompt.txt");
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\ncat > '${prompt}'\ncat <<'EVENTS'\n${settle('{"verdict":"approve","reason":"ok"}')}EVENTS\n`);
    await new Promise(resolve => setTimeout(resolve, 5));
    item.reviewedCard();
    await new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), undefined, async card => item.board.getCard(card.id)!).tick();
    assert.match(readFileSync(prompt, "utf8"), /none exists for this card yet[^.]*never a finding/);
  } finally { item.close(); }
});

/**
 * A pull-request card that already used both reviewer send-backs and whose run is in Review, with a 20-line README so
 * main and the card can edit it far apart. `origin/main` follows local main, as after a fetch.
 */
async function outOfSendBacks(fakePi = (calls: string) => `#!/bin/sh\necho reviewed >> '${calls}'\ncat <<'EVENTS'\n${settle('{"verdict":"needs_human","reason":"Binary files need a person"}')}EVENTS\n`) {
  const item = fixture();
  const calls = join(item.dir, "reviews"), piBin = join(item.dir, "fake-pi");
  writeFileSync(piBin, fakePi(calls));
  const lines = (edit: (line: string, n: number) => string) => Array.from({ length: 20 }, (_, i) => edit(i ? `line ${i + 1}` : "original", i + 1)).join("\n") + "\n";
  const commitMain = (file: string, content: string, message: string) => {
    writeFileSync(join(item.repo, file), content); git(item.repo, "add", file);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message);
    landOnOrigin(item, "main");
  };
  withOrigin(item);
  commitMain("README.md", lines(line => line), "longer readme");
  pullRequestBoard(item);
  await new Promise(resolve => setTimeout(resolve, 5));
  const current = item.reviewedCard(), cardId = current.card.id;
  writeFileSync(join(current.worktree, "README.md"), lines((line, n) => n === 18 ? "line 18 from the card" : line));
  for (const id of ["old-1", "old-2"]) item.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','[{}]')").run(cardId, id);
  item.board.sqlite.prepare("UPDATE boards SET reviewerSendBackLimit=2").run();
  const integration = new Integration(item.board, item.data), pushed: string[] = [];
  const auto = new AutoReview(item.board, integration, piBin, () => { throw new Error("must not rerun"); }, async card => { pushed.push(card.id); return card; });
  return {
    item, current, cardId, integration, auto, pushed, lines, commitMain,
    /** Brings the worktree up to date with main, keeping the card's uncommitted work. */
    upToDate: () => git(current.worktree, "merge", "-q", "--ff-only", "--autostash", "main"),
    /**
     * Another attempt on the card's worktree: Topiary's CI fix or conflict repair, or a person's retry, unless `kind`
     * names another start (a person's Fix conflict with Pi, a queued start).
     */
    attempt(source: "ci" | "conflict" | null, work: () => void, kind: StartIntent["kind"] = source === "ci" ? "rework" : source === "conflict" ? "conflict-repair" : "person") {
      const run = item.board.claim(cardId, { kind });
      item.board.attach(run.id, process.pid, current.worktree);
      if (source) item.board.startCiFix(cardId, run.id, source);
      work();
      item.board.finish(run.id, "review");
      return run;
    },
    reviews: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0,
    reviewMetric: () => renderMetrics(item.board.statsInput(), { runs: 0, reviews: 0, pullRequests: 0, work: [] }, "test", blockingStats()).split("\n").filter(line => line.startsWith("topiary_agent_reviews_total")),
    history: () => cardHistory(item.board.getCard(cardId)!, item.board.listCardEvents(cardId), item.board.listRuns(cardId), item.board.listAutoReviewJobs(cardId)).map(entry => entry.text),
  };
}

test("out of reviewer send-backs, a card only main moved under keeps its hand-off and pull request; a CI fix keeps it while it waits on a person (P13)", async () => {
  const f = await outOfSendBacks(), { item, cardId, current } = f;
  try {
    await f.auto.tick();
    assert.equal(f.reviews(), 1);
    const handedOff = item.board.getAutoReviewJob(current.run.id)!;
    assert.match(handedOff.handoff, /Binary files need a person/);
    // Topiary opened the pull request for the hand-off.
    assert.ok(item.board.claimAutoPullRequest(cardId, current.run.id));
    item.board.recordPullRequest(cardId, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
    item.board.recordPullRequestPush(cardId, current.run.id, null);
    const reviewsCounted = item.board.statsInput().reviews.length, metricBefore = f.reviewMetric();
    assert.ok(metricBefore.length);

    // Main edits the card's own file far from the card's change, and the card is brought up to date cleanly.
    f.commitMain("README.md", f.lines((line, n) => n === 2 ? "line 2 from main" : line), "another card");
    f.upToDate();
    assert.match(readFileSync(join(current.worktree, "README.md"), "utf8"), /line 2 from main[\s\S]*line 18 from the card/);
    assert.equal(item.board.requeueAutoReview(cardId, current.run.id), true);
    await f.auto.tick();
    assert.equal(f.reviews(), 1, "no new agent review");
    const kept = item.board.getAutoReviewJob(current.run.id)!;
    assert.deepEqual({ state: kept.state, handoff: kept.handoff, details: kept.details, cost: kept.cost, requeued: kept.requeued, reusedFrom: kept.reusedFrom }, { state: "needs_human", handoff: handedOff.handoff, details: handedOff.details, cost: handedOff.cost, requeued: 0, reusedFrom: "" });
    assert.notEqual(kept.fingerprint, handedOff.fingerprint);
    assert.equal(kept.fingerprint, f.integration.reviewFingerprint(item.board.getCard(cardId)!), "the hand-off now covers the current work");
    assert.match(item.board.listCardEvents(cardId).at(-1)?.reason ?? "", /^Kept the agent reviewer's hand-off without reviewing again/);
    const keptHandoffs = () => item.board.statsInput({ churn: true }).interventions!.filter(entry => entry.kind === "kept_handoff").map(entry => entry.runId);
    assert.deepEqual(keptHandoffs(), [current.run.id], "the same run's kept hand-off is recorded for Statistics");
    const card = item.board.getCard(cardId)!;
    assert.deepEqual({ wait: card.reviewWait, action: card.reviewAction, pushedRun: card.prPushedRunId }, { wait: null, action: "needs_you", pushedRun: current.run.id }, "the draft stays the person's");
    assert.deepEqual({ pushed: f.pushed, candidates: item.board.listAutoPullRequestCandidates(), pending: item.board.listPendingHandoffs(item.repo) }, { pushed: [], candidates: [], pending: [] }, "the pull request is not touched");

    // A conflict repair that only merges newer main in changes none of the card's own changes either.
    f.commitMain("third.txt", "third\n", "a third card");
    const repair = f.attempt("conflict", f.upToDate);
    await f.auto.tick();
    assert.equal(f.reviews(), 1, "the repair is not reviewed again");
    const copied = item.board.getAutoReviewJob(repair.id)!;
    assert.deepEqual({ state: copied.state, handoff: copied.handoff, cost: copied.cost, agent: copied.agent, changes: copied.changes, reusedFrom: copied.reusedFrom },
      { state: "needs_human", handoff: handedOff.handoff, cost: 0, agent: "", changes: "", reusedFrom: current.run.id });
    assert.equal(item.board.reviewerSendBacks(cardId), 2, "a kept hand-off is not another send-back");
    assert.deepEqual(keptHandoffs().sort(), [current.run.id, repair.id].sort(), "the copy counts as a kept hand-off without a record of its own");
    assert.equal(item.board.statsInput().reviews.length, reviewsCounted, "statistics count no review for the copy");
    assert.deepEqual(f.reviewMetric(), metricBefore, "neither do metrics");
    assert.deepEqual(f.history().filter(text => text.startsWith("Agent review of attempt")), ["Agent review of attempt 1 left this for you"], "History reports only the review that ran");
    assert.match(f.history().at(-1) ?? "", /^Kept the agent reviewer's hand-off on attempt 1 without reviewing again/);

    // A CI fix that merges newer main and only changes whitespace in the card's file is still an edit. P13: Topiary's own
    // fix keeps the hand-off nobody has read yet rather than paying for a review that repeats it.
    f.commitMain("fourth.txt", "fourth\n", "a fourth card");
    const fix = f.attempt("ci", () => {
      f.upToDate();
      writeFileSync(join(current.worktree, "README.md"), readFileSync(join(current.worktree, "README.md"), "utf8").replace("line 18 from the card", "line 18 from the card  "));
    });
    await f.auto.tick();
    assert.equal(f.reviews(), 1, "the CI fix is not reviewed while the hand-off waits on a person");
    const fixJob = item.board.getAutoReviewJob(fix.id)!;
    assert.deepEqual({ state: fixJob.state, handoff: fixJob.handoff, cost: fixJob.cost, reusedFrom: fixJob.reusedFrom }, { state: "needs_human", handoff: handedOff.handoff, cost: 0, reusedFrom: current.run.id });
    assert.equal(fixJob.fingerprint, f.integration.reviewFingerprint(item.board.getCard(cardId)!), "the hand-off covers the fixed work");
    assert.match(f.history().at(-1) ?? "", /^Kept the agent reviewer's hand-off on attempt 1 without reviewing again: it still waits on a person, and attempt 3 is Topiary's automatic CI fix/);
    assert.equal(item.board.statsInput().reviews.length, reviewsCounted);
  } finally { item.close(); }
});

test("a reused hand-off whose attempt then changes is reviewed for real, and History, Statistics and metrics count that review", async () => {
  const f = await outOfSendBacks(), { item, cardId, current } = f;
  try {
    await f.auto.tick();
    f.commitMain("other.txt", "other\n", "another card");
    const repair = f.attempt("conflict", f.upToDate);
    await f.auto.tick();
    assert.equal(item.board.getAutoReviewJob(repair.id)?.reusedFrom, current.run.id);
    const counted = item.board.statsInput().reviews.length, metric = f.reviewMetric();

    // The repair's work changes, and main moves again: Topiary brings it up to date and requeues its review.
    writeFileSync(join(current.worktree, "README.md"), readFileSync(join(current.worktree, "README.md"), "utf8").replace("line 18 from the card", "line 18 changed again"));
    f.commitMain("third.txt", "third\n", "a third card");
    f.upToDate();
    assert.equal(item.board.requeueAutoReview(cardId, repair.id), true);
    await f.auto.tick();
    assert.equal(f.reviews(), 2, "the changed attempt is reviewed");
    const job = item.board.getAutoReviewJob(repair.id)!;
    assert.deepEqual({ reusedFrom: job.reusedFrom, cost: job.cost }, { reusedFrom: "", cost: 0.03 });
    assert.ok(f.history().includes("Agent review of attempt 2 left this for you"), "History shows the real review");
    assert.equal(item.board.statsInput().reviews.length, counted + 1, "Statistics count it");
    assert.notDeepEqual(f.reviewMetric(), metric, "metrics count it");
    // The review that replaced the copy leaves the keep in Statistics, after a restart too.
    const reopened = new Board(join(item.dir, "board.sqlite"));
    try {
      assert.deepEqual(reopened.statsInput({ churn: true }).interventions!.filter(entry => entry.kind === "kept_handoff").map(entry => [entry.cardId, entry.runId]), [[cardId, repair.id]]);
    } finally { reopened.close(); }
  } finally { item.close(); }
});

test("a manual retry is reviewed even with the same files, whether or not main moved", async () => {
  const f = await outOfSendBacks(), { item } = f;
  try {
    await f.auto.tick();
    assert.equal(f.reviews(), 1);
    f.attempt(null, () => {});
    await f.auto.tick();
    assert.equal(f.reviews(), 2, "same files, same main");
    f.commitMain("other.txt", "other\n", "another card");
    const retry = f.attempt(null, f.upToDate);
    await f.auto.tick();
    assert.equal(f.reviews(), 3, "same files on newer main");
    assert.equal(item.board.getAutoReviewJob(retry.id)?.reusedFrom, "");
  } finally { item.close(); }
});

// P13 counts only attempts proven to be Topiary's own, from the review that wrote the hand-off on.
const editCard = (f: Awaited<ReturnType<typeof outOfSendBacks>>, text: string) => () => {
  const file = join(f.current.worktree, "README.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/line 18 .*/, `line 18 ${text}`));
};

test("a person's Fix conflict with Pi keeps the hand-off only when only main moved, and a later CI fix that edits the card is reviewed (P13)", async () => {
  const f = await outOfSendBacks(), { item, current } = f;
  try {
    await f.auto.tick();
    assert.equal(f.reviews(), 1);
    // The out-of-send-backs keep (L21) predates P13 and still covers a person's repair that only merged newer main.
    f.commitMain("other.txt", "other\n", "another card");
    const repair = f.attempt("conflict", f.upToDate, "person");
    const stored = item.board.getRun(repair.id)!;
    assert.deepEqual({ ciFix: stored.ciFix, byPerson: stored.byPerson }, { ciFix: 2, byPerson: 1 });
    await f.auto.tick();
    assert.equal(f.reviews(), 1, "the person's repair keeps the hand-off: only main moved");
    assert.equal(item.board.getAutoReviewJob(repair.id)!.reusedFrom, current.run.id);

    // P13 scans from the review that wrote the hand-off, so the person's repair before the copy ends the wait.
    const fix = f.attempt("ci", editCard(f, "fixed by the CI fix"));
    await f.auto.tick();
    assert.equal(f.reviews(), 2, "Topiary's CI fix after a person's start is reviewed");
    assert.equal(item.board.getAutoReviewJob(fix.id)!.reusedFrom, "");
  } finally { item.close(); }
});

test("a queued start that takes conflict feedback is not proven Topiary's own, so its changed work is reviewed (P13)", async () => {
  const f = await outOfSendBacks(), { item, cardId } = f;
  try {
    await f.auto.tick();
    assert.equal(f.reviews(), 1);
    // Requested changes the run limit queued drain as a queued start; conflict feedback waiting then makes it a repair.
    item.board.recordConflictRepair(cardId, "key", "b".repeat(40), ["README.md"], "conflict in README.md");
    const queued = f.attempt(null, editCard(f, "changed by the queued start"), "queued");
    const stored = item.board.getRun(queued.id)!;
    assert.deepEqual({ ciFix: stored.ciFix, byPerson: stored.byPerson }, { ciFix: 2, byPerson: 1 });
    await f.auto.tick();
    assert.equal(f.reviews(), 2, "the queued start's changed work is reviewed");
    assert.equal(item.board.getAutoReviewJob(queued.id)!.reusedFrom, "");
  } finally { item.close(); }
});

test("a binary-file hand-off is reused when only main moved, but a reviewer failure is not", async () => {
  const f = await outOfSendBacks(), { item, cardId, current } = f;
  try {
    writeFileSync(join(current.worktree, "logo.bin"), Buffer.from([0, 1, 2, 255, 0, 3]));
    await f.auto.tick();
    assert.equal(f.reviews(), 0, "binary files go to a person without the agent");
    const handedOff = item.board.getAutoReviewJob(current.run.id)!;
    assert.match(handedOff.handoff, /Binary, symlink, or submodule changes require human review/);
    f.commitMain("other.txt", "other\n", "another card");
    f.upToDate();
    assert.equal(item.board.requeueAutoReview(cardId, current.run.id), true);
    await f.auto.tick();
    const kept = item.board.getAutoReviewJob(current.run.id)!;
    assert.deepEqual({ startedAt: kept.startedAt, handoff: kept.handoff, requeued: kept.requeued }, { startedAt: handedOff.startedAt, handoff: handedOff.handoff, requeued: 0 }, "no new review job");
    assert.match(item.board.listCardEvents(cardId).at(-1)?.reason ?? "", /^Kept the agent reviewer's hand-off/);
  } finally { item.close(); }

  const failing = await outOfSendBacks(calls => `#!/bin/sh\necho reviewed >> '${calls}'\necho provider down >&2\nexit 1\n`);
  try {
    await failing.auto.tick();
    assert.equal(failing.reviews(), 1);
    assert.match(failing.item.board.getAutoReviewJob(failing.current.run.id)!.handoff, /the agent reviewer failed/);
    failing.commitMain("other.txt", "other\n", "another card");
    failing.upToDate();
    assert.equal(failing.item.board.requeueAutoReview(failing.cardId, failing.current.run.id), true);
    await failing.auto.tick();
    assert.equal(failing.reviews(), 2, "a failed review is tried again, never reused");
  } finally { failing.item.close(); }
});

test("the reviewer can send back any concrete problem on a first review, but only fix-list items, criteria, regressions and blockers on a re-review", () => {
  const fresh = reviewerPrompt({ title: "t", body: "b" }, "DIFF", { report: "Fixed it" });
  assert.match(fresh, /make them one change: its why names the kind, and its fix gives the rule every instance must follow, then lists every instance you found by path and line, and ends with the search that finds them/);
  const firstReviewRule = /Use request_changes for a concrete problem in the code/;
  assert.match(fresh, firstReviewRule);
  assert.doesNotMatch(fresh, /re-review/);
  const changes = [{ severity: "blocker" as const, category: "security" as const, title: "Secrets in logs", why: "Every place a secret is written to a log", fix: "Redact it", path: "server/log.ts", line: 4 }];
  const again = reviewerPrompt({ title: "t", body: "b" }, "DIFF", { report: "Fixed it", fixList: changes, previous: { changes, since: "run `git diff aaa111 bbb222`" } });
  assert.match(again, /The fix list, numbered:\n1\. Blocker · Security: Secrets in logs \(`server\/log\.ts:4`\)/);
  assert.match(again, /an earlier reviewer's claims, not facts, so verify each one/);
  assert.match(again, /First check each fix-list item against the current work: done, partly done, not done, or not valid/);
  assert.match(again, /it is done when every instance it lists is fixed and the search it gives, which you run again, finds no more/, "a kind-level item is bounded by its instances and search");
  assert.match(again, /An instance you find some other way is a known gap, never a reason to call the item partly done, unless it is a blocker/);
  assert.match(again, /Then review what changed since the last review: run `git diff aaa111 bbb222`\. If Git cannot find a tree/);
  assert.doesNotMatch(again, firstReviewRule);
  assert.match(again, /Use request_changes only for an unmet criterion, an unresolved fix-list item, a regression you reproduced, or a blocker/);
  assert.match(again, /Record each item in "criteria" as "Fix 1", "Fix 2" and so on, in order/);
  assert.match(again, /\(its id, or a short quote when the card numbers none\), each fix-list item and each persona invariant/);
  assert.match(again, /\n\nDIFF$/, "the diff instructions stay last");
  assert.match(reviewerPrompt({ title: "t", body: "b" }, "DIFF", { fixList: changes }), /start from the paths the fix list names/, "without the earlier tree");
});

/** Sends the fixture's card back once, then reaches Review again as the implementer's next attempt would. */
async function sentBackOnce(item: ReturnType<typeof fixture>, verdict: string, between?: (worktree: string) => void, report = "1. Added regression.test.txt for the new line.") {
  const argsFile = join(item.dir, "args.txt");
  writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat > '${argsFile}.prompt'\ncat <<'EVENTS'\n${settle(verdict)}EVENTS\n`);
  item.board.setAutoReview(item.repoBoard.id, true);
  await new Promise(resolve => setTimeout(resolve, 5));
  const first = item.reviewedCard();
  const sentBack: string[] = [];
  const auto = new AutoReview(item.board, new Integration(item.board, item.data), join(item.dir, "fake-pi"), card => sentBack.push(card.id));
  await auto.tick();
  assert.deepEqual(sentBack, [first.card.id]);
  assert.doesNotMatch(readFileSync(`${argsFile}.prompt`, "utf8"), /re-review/, "the first review has nothing earlier to check");
  between?.(first.worktree);
  const second = item.board.claim(first.card.id);
  item.board.attach(second.id, process.pid, first.worktree);
  writeFileSync(join(first.worktree, "regression.test.txt"), "covers the new line\n");
  item.board.recordReport(second.id, report);
  item.board.finish(second.id, "review");
  await auto.tick();
  assert.equal(sentBack.length, 2, "the 2-send-back limit is unchanged");
  return { first, second, prompt: readFileSync(`${argsFile}.prompt`, "utf8"), before: item.board.getAutoReviewJob(first.run.id)!, after: item.board.getAutoReviewJob(second.id)! };
}

test("a second review gets the changes the first one sent back, the implementer's answer, and a diff of what changed since", async () => {
  const item = fixture(requestChanges);
  try {
    const { first, prompt, before, after } = await sentBackOnce(item, requestChanges);
    assert.equal(git(first.worktree, "cat-file", "-t", before.reviewedTree), "tree", "the send-back records the tree it reviewed");
    assert.equal(before.reviewedBase, after.reviewedBase);
    assert.ok(prompt.includes(`The fix list, numbered:\n${findingsMarkdown(item.board.getReviewerChanges(first.run.id))}`), prompt);
    assert.match(prompt, /done, partly done, not done, or not valid/);
    assert.match(prompt, /implementer's report for this run[^\n]*\n1\. Added regression\.test\.txt/);
    assert.ok(prompt.includes(`git diff ${before.reviewedTree} ${after.reviewedTree}`), prompt);
    assert.equal(git(first.worktree, "diff", "--name-only", before.reviewedTree, after.reviewedTree), "regression.test.txt", "the diff covers the untracked fix");
  } finally { item.close(); }
});

test("when main moved between reviews, the diff of what changed since leaves the upstream changes out", async () => {
  const item = fixture(requestChanges);
  try {
    const { first, prompt, before, after } = await sentBackOnce(item, requestChanges, worktree => {
      // Another card merges, and the retry brings this one up to date with main, keeping its uncommitted work.
      writeFileSync(join(item.repo, "upstream.txt"), "from another card\n");
      git(item.repo, "add", "upstream.txt");
      git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "another card");
      git(worktree, "merge", "-q", "--ff-only", "main");
    });
    assert.notEqual(before.reviewedBase, after.reviewedBase);
    const since = /run `git diff ([0-9a-f]+) ([0-9a-f]+)` \(main moved since the previous review/.exec(prompt);
    assert.ok(since, prompt);
    assert.equal(since[2], after.reviewedTree);
    assert.equal(git(first.worktree, "diff", "--name-only", since[1], since[2]), "regression.test.txt", "only the fix, not upstream.txt");
  } finally { item.close(); }
});

/** A repository where a card's change to a.txt conflicts with main's later change to it. `driver` merges a.txt. */
function conflictingReplay(driver?: string) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-since-"));
  const commit = (message: string) => git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", message);
  git(dir, "init", "-q", "-b", "main");
  if (driver) { git(dir, "config", "merge.slow.driver", driver); writeFileSync(join(dir, ".gitattributes"), "a.txt merge=slow\n"); }
  writeFileSync(join(dir, "a.txt"), "one\n"); git(dir, "add", "."); commit("initial");
  const earlier = { base: git(dir, "rev-parse", "HEAD"), tree: "" };
  writeFileSync(join(dir, "a.txt"), "card\n"); git(dir, "add", "a.txt");
  earlier.tree = git(dir, "write-tree");
  writeFileSync(join(dir, "a.txt"), "upstream\n"); commit("upstream");
  const current = { base: git(dir, "rev-parse", "HEAD"), tree: git(dir, "write-tree") };
  const fallback = `main moved since the previous review and its changes do not replay onto the current base, so compare the card's changes then, \`git diff ${earlier.base} ${earlier.tree}\`, with its changes now, \`git diff ${current.base} ${current.tree}\`, file by file`;
  return { dir, earlier, current, fallback, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("when the earlier card changes do not replay onto the new main, the reviewer compares the two card diffs", async () => {
  const repo = conflictingReplay();
  try { assert.equal(await sinceInstruction(repo.dir, repo.earlier, repo.current), repo.fallback); }
  finally { repo.close(); }
});

test("a merge driver that hangs while replaying the earlier changes times out to the two-diff comparison, without blocking the server", async () => {
  const marker = join(tmpdir(), `topiary-driver-${process.pid}-${Date.now()}`);
  const repo = conflictingReplay(`touch '${marker}'; sleep 30`);
  try {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 20);
    const started = Date.now();
    const text = await sinceInstruction(repo.dir, repo.earlier, repo.current, 500).finally(() => clearInterval(ticking));
    assert.ok(existsSync(marker), "the replay reached the merge driver");
    assert.equal(text, repo.fallback);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    assert.ok(ticks >= 10, `the event loop kept running (${ticks} ticks)`);
  } finally { repo.close(); rmSync(marker, { force: true }); }
});

test("on a pull-request board the diff of what changed since is measured from origin/main, which local main can lag", async () => {
  const item = fixture(requestChanges);
  try {
    pullRequestBoard(item);
    const { first, prompt, before, after } = await sentBackOnce(item, requestChanges, worktree => {
      // Another card's pull request merges on GitHub; the retry rebases onto the fetched origin/main, and local main stays put.
      const main = git(item.repo, "rev-parse", "main");
      writeFileSync(join(worktree, "upstream.txt"), "from another card\n");
      const index = join(item.dir, "upstream-index");
      const env = { ...process.env, GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
      const run = (...args: string[]) => execFileSync("git", ["-C", item.repo, ...args], { encoding: "utf8", env }).trim();
      run("read-tree", main);
      const blob = execFileSync("git", ["-C", item.repo, "hash-object", "-w", join(worktree, "upstream.txt")], { encoding: "utf8" }).trim();
      rmSync(join(worktree, "upstream.txt"));
      run("update-index", "--add", "--cacheinfo", `100644,${blob},upstream.txt`);
      landOnOrigin(item, run("commit-tree", run("write-tree"), "-p", main, "-m", "another card"));
      git(worktree, "merge", "-q", "--ff-only", "origin/main");
      assert.equal(git(item.repo, "rev-parse", "main"), main, "local main did not move");
    });
    assert.notEqual(before.reviewedBase, after.reviewedBase, "the replay base follows origin/main");
    const since = /run `git diff ([0-9a-f]+) ([0-9a-f]+)` \(main moved since the previous review/.exec(prompt);
    assert.ok(since, prompt);
    assert.equal(git(first.worktree, "diff", "--name-only", since[1], since[2]), "regression.test.txt", "only the fix, not upstream.txt");
  } finally { item.close(); }
});

test("the reviewer prompt reaches Pi whole on stdin, past Windows' command-line limit, with all ten earlier findings", async () => {
  const changes = Array.from({ length: 10 }, (_, index) => ({ severity: "major", category: "bug", title: `Problem ${index}`, why: "Wrong.", fix: `${"x".repeat(1900)} END${index}`, path: `file${index}.ts`, fixItem: index + 1 }));
  const item = fixture();
  try {
    // A long card and report: the reviewer reads the whole body and up to 6,000 characters of the report.
    const { prompt } = await sentBackOnce(item, JSON.stringify({ verdict: "request_changes", reason: "Many problems", changes }), worktree => {
      const card = item.board.listCards(item.repo).find(entry => worktree.endsWith(entry.id))!;
      item.board.updateCard(card.id, { title: card.title, body: "b".repeat(8000), repo: card.repo });
    }, "r".repeat(6000));
    assert.ok(prompt.length > 32_767, `prompt is ${prompt.length} characters`);
    for (let index = 0; index < 10; index++) assert.match(prompt, new RegExp(`END${index}\n`));
    assert.match(prompt, /\nChanged files \(2\):\nREADME\.md\nregression\.test\.txt$/, "nothing is cut off the end");
  } finally { item.close(); }
});
