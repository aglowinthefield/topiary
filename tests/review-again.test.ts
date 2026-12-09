import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AutoReview } from "../server/auto-review.js";
import { Board, type AutoReviewJob } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { baselineName, migrate, migrations } from "../server/migrate.js";
import { commitArgs, git as gitIn, fixture as githubFixture, reviewedCard as githubReviewedCard } from "./github-pr-fixture.js";

// Review again: a Review card whose latest agent review stopped without a verdict, on work unchanged since, can be
// queued for another agent review of the same run, through the board's usual review queue.

function git(repo: string, ...args: string[]) { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim(); }
/** What `pi --mode json` prints for a reviewer whose final message is `text`. */
const settle = (text: string) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop", content: [{ type: "text", text }],
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");

/**
 * A local board with auto-review on and a fake reviewer that prints whatever `reply` last set and counts its runs.
 * Date is mocked so runs finish after review was turned on without waiting on real time. `restart` opens the same
 * database as a new server process would.
 */
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-again-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const path = join(dir, "board.sqlite"), board = new Board(path), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  t.mock.timers.tick(1000);
  const piBin = join(dir, "fake-pi");
  writeFileSync(piBin, `#!/bin/sh\necho run >> '${join(dir, "runs")}'\ncat > /dev/null\ncat '${join(dir, "events")}'\nexit "$(cat '${join(dir, "exit")}')"\n`); chmodSync(piBin, 0o755);
  const reviewerRuns = () => existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length : 0;
  const reply = (text: string, code = 0) => { writeFileSync(join(dir, "events"), settle(text)); writeFileSync(join(dir, "exit"), String(code)); };
  const integration = new Integration(board, data), auto = new AutoReview(board, integration, piBin);
  function reviewedCard(title = "Add a line", repair = false) {
    const card = board.createCard({ repo, title, body: "Add one line to the README" });
    board.setStatus(card.id, "ready");
    if (repair) {
      const head = git(repo, "rev-parse", "main");
      board.recordConflictRepair(card.id, "conflict", head, ["README.md"], "README conflicts");
      board.recordRepairMerge(card.id, head, ["README.md"]);
    }
    const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
    git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), `original\nnew ${card.id}\n`);
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    t.mock.timers.tick(1000);
    return { card: board.getCard(card.id)!, run: board.getRun(run.id)!, worktree };
  }
  const offered = async (cardId: string) => (await integration.reviewAgainJob(board.getCard(cardId)!))?.runId;
  const reopened: Board[] = [];
  const restart = () => {
    const next = new Board(path), nextIntegration = new Integration(next, data);
    next.recoverAutoReviews();
    reopened.push(next);
    return { board: next, integration: nextIntegration, auto: new AutoReview(next, nextIntegration, piBin) };
  };
  t.after(() => { for (const item of [board, ...reopened]) item.close(); rmSync(dir, { recursive: true, force: true }); });
  return { repo, board, repoBoard, integration, auto, reply, reviewedCard, offered, reviewerRuns, restart };
}

test("a review that stopped without a verdict is reviewed again on the same run, through the review queue", async t => {
  const item = fixture(t);
  item.reply("I could not finish reading the diff.");
  const { card, run } = item.reviewedCard();
  await item.auto.tick();
  const stopped = item.board.getAutoReviewJob(run.id)!;
  assert.equal(stopped.state, "needs_human");
  assert.equal(stopped.noVerdict, 1, "an unusable reply is no verdict");
  assert.equal(item.board.getCard(card.id)!.reviewWait, null, "the card waits for a person meanwhile");
  assert.equal(await item.offered(card.id), run.id);

  item.reply('{"verdict":"approve","reason":"The line is there"}');
  const queued = await item.integration.reviewAgain(item.board.getCard(card.id)!);
  assert.equal(queued.reviewWait, "agent_review", "the card is the agent's turn again");
  assert.deepEqual(queued.reviewQueue, { position: 1, of: 1 });
  assert.equal(await item.offered(card.id), undefined, "a queued review is not offered twice");
  await assert.rejects(() => item.integration.reviewAgain(item.board.getCard(card.id)!), /stopped without a verdict/);
  assert.ok(item.board.listCardEvents(card.id).some(event => /Queued another agent review of attempt 1/.test(event.reason)), "the card's history says who asked");

  await item.auto.tick();
  const reviewed = item.board.getAutoReviewJob(run.id)!;
  assert.equal(reviewed.state, "approved");
  assert.equal(reviewed.noVerdict, 0);
  assert.equal(reviewed.cost, 0.02, "the stopped review's spend still counts");
  assert.equal(item.board.listRuns(card.id).length, 1, "no new work attempt");
  assert.equal(await item.offered(card.id), undefined, "a verdict ends the offer");
});

test("a manual retry of a local conflict repair waits for human Approve", async t => {
  const item = fixture(t), { card, run } = item.reviewedCard("Repair", true);
  const main = git(item.repo, "rev-parse", "main");
  assert.equal(item.board.repairMergeRun(card.id), run.id);
  assert.equal(run.ciFix, 2);
  item.reply("no verdict");
  await item.auto.tick();
  await item.integration.reviewAgain(card);
  item.reply('{"verdict":"approve","reason":"Fine"}');
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(run.id)?.state, "approved");
  assert.equal(git(item.repo, "rev-parse", "main"), main);
  assert.equal(item.board.getCard(card.id)?.status, "review");
  assert.equal(item.board.repairMergeRun(card.id), null);
});

test("Review again waits for the local approval hold, even before an approval is recorded", async t => {
  const item = fixture(t), { card, run } = item.reviewedCard();
  item.reply("no verdict");
  await item.auto.tick();
  item.board.hold(card.id);
  try {
    assert.equal(await item.offered(card.id), undefined);
    await assert.rejects(() => item.integration.reviewAgain(card), /stopped without a verdict/);
  } finally { item.board.release(card.id); }
  assert.equal(await item.offered(card.id), run.id);
});

test("a local Approve clears the retry while it waits for a reviewer", async t => {
  const item = fixture(t), { card, run } = item.reviewedCard();
  item.reply("no verdict");
  await item.auto.tick();
  await item.integration.reviewAgain(card);
  assert.equal((await item.integration.approve(card, item.integration.reviewFingerprint(card))).status, "done");
  assert.equal(item.board.queuedRetry(run.id), undefined);
  assert.equal(item.board.getAutoReviewJob(run.id)?.requeued, 0);
  await item.integration.dependentUpdatesSettled();
});

test("a review that ended with a verdict does not offer Review again", async t => {
  const item = fixture(t);
  for (const verdict of [
    '{"verdict":"approve","reason":"Fine"}',
    '{"verdict":"needs_human","reason":"Needs a product call"}',
    '{"verdict":"request_changes","reason":"Typo","changes":[{"path":"README.md","severity":"minor","category":"documentation","title":"Typo","why":"Typo.","fix":"Fix the typo"}]}',
  ]) {
    item.reply(verdict);
    const { card, run } = item.reviewedCard(verdict);
    await item.auto.tick();
    assert.equal(item.board.getAutoReviewJob(run.id)!.noVerdict, 0, verdict);
    assert.equal(await item.offered(card.id), undefined, verdict);
    await assert.rejects(() => item.integration.reviewAgain(item.board.getCard(card.id)!), /stopped without a verdict/, verdict);
  }
});

test("a crashed reviewer is offered, a refusal of the work itself is not", async t => {
  const item = fixture(t);
  item.reply("", 3);
  const crashed = item.reviewedCard("Crashed");
  await item.auto.tick();
  assert.match(item.board.getAutoReviewJob(crashed.run.id)!.details, /Agent review failed \(3\)/);
  assert.equal(await item.offered(crashed.card.id), crashed.run.id);

  // Binary changes always go to a person; another review would refuse them the same way.
  item.reply('{"verdict":"approve","reason":"Fine"}');
  const binary = item.reviewedCard("Binary");
  writeFileSync(join(binary.worktree, "logo.bin"), Buffer.from([0, 1, 2, 0, 255]));
  await item.auto.tick();
  assert.match(item.board.getAutoReviewJob(binary.run.id)!.details, /Binary/);
  assert.equal(await item.offered(binary.card.id), undefined);
});

test("Review again waits while the work differs from what the stopped review saw", async t => {
  const item = fixture(t);
  item.reply("no verdict here");
  const { card, run, worktree } = item.reviewedCard();
  await item.auto.tick();
  assert.equal(await item.offered(card.id), run.id);
  writeFileSync(join(worktree, "README.md"), "edited by a person\n");
  assert.equal(await item.offered(card.id), undefined, "changed work is not what the review saw");
  await assert.rejects(() => item.integration.reviewAgain(item.board.getCard(card.id)!), /unchanged since/);
  writeFileSync(join(worktree, "README.md"), `original\nnew ${card.id}\n`);
  assert.equal(await item.offered(card.id), run.id, "the same work again is offered again");
  // Turning auto-review off leaves no reviewer to queue it for.
  item.board.setAutoReview(item.repoBoard.id, false);
  assert.equal(await item.offered(card.id), undefined);
});

test("a review queued again counts toward the board's reviewer concurrency", async t => {
  const item = fixture(t);
  item.board.setAutoReviewConcurrency(item.repoBoard.id, 1);
  item.reply("no verdict here");
  const first = item.reviewedCard("First");
  await item.auto.tick();
  await item.integration.reviewAgain(item.board.getCard(first.card.id)!);
  item.reply('{"verdict":"approve","reason":"Fine"}');
  const second = item.reviewedCard("Second");
  assert.deepEqual(item.board.getCard(first.card.id)!.reviewQueue, { position: 1, of: 2 }, "it queues by its run's finish, like any review");
  assert.deepEqual(item.board.getCard(second.card.id)!.reviewQueue, { position: 2, of: 2 });

  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(first.run.id)!.state, "approved");
  assert.equal(item.board.getAutoReviewJob(second.run.id), undefined, "one reviewer slot: the second waits");
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(second.run.id)!.state, "approved");
});

/**
 * A cancelled Review again leaves the job as the stopped review it repeated, details and fingerprint included, and the
 * card in Review for a person; putting the reviewed work back offers Review again once more.
 */
async function assertBackToStopped(item: ReturnType<typeof fixture>, board: Board, integration: Integration, stopped: AutoReviewJob, worktree: string) {
  const job = board.getAutoReviewJob(stopped.runId)!;
  const pick = (from: AutoReviewJob) => ({ state: from.state, requeued: from.requeued, noVerdict: from.noVerdict, retry: from.retry, details: from.details, handoff: from.handoff,
    fingerprint: from.fingerprint, startedAt: from.startedAt, finishedAt: from.finishedAt });
  assert.deepEqual(pick(job), pick(stopped), "back to the stopped review's hand-off");
  const card = board.getCard(stopped.cardId)!;
  assert.equal(card.reviewWait, null, "the person's turn again");
  assert.equal(card.reviewAction, "review_stopped", "the stopped review, as before");
  assert.ok(board.listCardEvents(card.id).some(event => /Cancelled Review again: the work changed/.test(event.reason)));
  assert.equal(await integration.reviewAgainJob(card), undefined, "changed work is not offered");
  writeFileSync(join(worktree, "README.md"), `original\nnew ${card.id}\n`);
  assert.equal((await integration.reviewAgainJob(board.getCard(card.id)!))?.runId, stopped.runId, "the reviewed work is offered again");
  assert.equal(item.reviewerRuns(), 1, "Pi never ran on work the retry was not for");
}

test("a Review again whose work changed while it waited for a slot is cancelled before Pi starts, even after a restart", async t => {
  const item = fixture(t);
  item.reply("no verdict here");
  const { card, run, worktree } = item.reviewedCard();
  await item.auto.tick();
  const stopped = item.board.getAutoReviewJob(run.id)!;
  // The machine's one agent slot is taken by a running card, so the retry waits in the queue.
  item.board.updateSettings({ maxActiveAgents: 1 });
  const busy = item.board.createCard({ repo: item.repo, title: "Busy", body: "Holds the agent slot" });
  item.board.setStatus(busy.id, "ready");
  const busyRun = item.board.claim(busy.id);
  item.reply('{"verdict":"approve","reason":"Fine"}');
  await item.integration.reviewAgain(item.board.getCard(card.id)!);
  const queued = item.board.getAutoReviewJob(run.id)!;
  assert.deepEqual({ requeued: queued.requeued, expects: item.board.queuedRetry(run.id)?.fingerprint }, { requeued: 1, expects: stopped.fingerprint }, "queued and bound to the stopped review's work in one row");
  await item.auto.tick();
  assert.equal(item.reviewerRuns(), 1, "no free slot: the retry waits");
  assert.equal(item.board.getCard(card.id)!.reviewWait, "agent_review");

  writeFileSync(join(worktree, "README.md"), "edited while the retry waited\n");
  const after = item.restart();
  after.board.finish(busyRun.id, "failed", "Done holding the slot");
  await after.auto.tick();
  await assertBackToStopped(item, after.board, after.integration, stopped, worktree);
});

test("a Review again whose work changes while its review is prepared is cancelled just before Pi starts", async t => {
  const item = fixture(t);
  item.reply("no verdict here");
  const { card, run, worktree } = item.reviewedCard();
  await item.auto.tick();
  const stopped = item.board.getAutoReviewJob(run.id)!;
  await item.integration.reviewAgain(item.board.getCard(card.id)!);
  item.reply('{"verdict":"approve","reason":"Fine"}');
  // The work changes after the snapshot was checked, while the reviewer's evidence is gathered.
  const listAttachments = item.board.listAttachments.bind(item.board);
  item.board.listAttachments = (cardId: string) => { writeFileSync(join(worktree, "README.md"), "edited while the review was prepared\n"); return listAttachments(cardId); };
  await item.auto.tick();
  item.board.listAttachments = listAttachments;
  await assertBackToStopped(item, item.board, item.integration, stopped, worktree);
});

test("Review again does not update or review a different tree when main moves", async t => {
  const item = fixture(t), { card, worktree } = item.reviewedCard();
  item.reply("no verdict");
  await item.auto.tick();
  await item.integration.reviewAgain(card);
  const head = git(worktree, "rev-parse", "HEAD");
  writeFileSync(join(item.repo, "another"), "landed\n");
  git(item.repo, "add", "another"); git(item.repo, ...commitArgs, "landed");
  await item.auto.tick();
  assert.equal(item.reviewerRuns(), 1);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(await item.offered(card.id), undefined);
});

test("a retry whose snapshot cannot be read restores the stopped review", async t => {
  const item = fixture(t), { card, run, worktree } = item.reviewedCard();
  item.reply("no verdict");
  await item.auto.tick();
  const stopped = item.board.getAutoReviewJob(run.id)!;
  await item.integration.reviewAgain(card);
  git(worktree, "checkout", "--detach", "-q");
  await item.auto.tick();
  assert.equal(item.reviewerRuns(), 1);
  assert.equal(item.board.getAutoReviewJob(run.id)?.details, stopped.details);
  assert.equal(await item.offered(card.id), undefined);
  git(worktree, "checkout", "-q", `topiary/${card.id}`);
  assert.equal(await item.offered(card.id), run.id);
});

test("a clean filter can make another HTTP request during the eligibility check", async t => {
  const item = fixture(t), { card } = item.reviewedCard();
  item.reply("no verdict");
  await item.auto.tick();
  let answered = false;
  const server = createServer((_req, res) => {
    item.board.setAutoReview(item.repoBoard.id, false);
    answered = true;
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  writeFileSync(join(item.repo, ".git/info/attributes"), "README.md filter=ping\n");
  git(item.repo, "config", "filter.ping.clean", `node -e 'fetch("${url}",{signal:AbortSignal.timeout(5000)}).then(()=>process.stdin.pipe(process.stdout))'`);
  assert.equal(await item.offered(card.id), undefined, "eligibility is checked again after Git returns");
  assert.ok(answered, "the sibling request completed before Git returned");
});

test("a Review again cut off by a restart is checked against its work again, and a cancel keeps the stopped review", async t => {
  const item = fixture(t);
  item.reply("no verdict here");
  const { card, run, worktree } = item.reviewedCard();
  await item.auto.tick();
  const stopped = item.board.getAutoReviewJob(run.id)!;
  await item.integration.reviewAgain(item.board.getCard(card.id)!);
  // The retry starts, then the server stops before the reviewer answers.
  item.board.beginAutoReview(card.id, run.id);
  const after = item.restart();
  const requeued = after.board.getAutoReviewJob(run.id)!;
  assert.equal(requeued.requeued, 1, "a review cut off once is queued again");
  assert.equal(after.board.queuedRetry(run.id)?.fingerprint, stopped.fingerprint, "and is still a retry of the same work");
  writeFileSync(join(worktree, "README.md"), "edited during the restart\n");
  await after.auto.tick();
  await assertBackToStopped(item, after.board, after.integration, stopped, worktree);
});

test("Topiary's own requeue of updated work replaces a waiting Review again, and that review runs", async t => {
  const item = fixture(t);
  item.reply("no verdict here");
  const { card, run, worktree } = item.reviewedCard();
  await item.auto.tick();
  await item.integration.reviewAgain(item.board.getCard(card.id)!);
  // As when Topiary brings the card up to date with main: the work changes and the card is queued for review.
  writeFileSync(join(worktree, "README.md"), "brought up to date\n");
  item.board.requeueAutoReview(card.id, run.id);
  assert.equal(item.board.queuedRetry(run.id), undefined);
  item.reply('{"verdict":"approve","reason":"Fine"}');
  await item.auto.tick();
  assert.equal(item.reviewerRuns(), 2);
  assert.equal(item.board.getAutoReviewJob(run.id)!.state, "approved");
});

/**
 * A pull-request board where the card's review stopped without a verdict and automatic pull requests opened a PR for
 * the hand-off as a draft (`readied`: a person then marked it ready on GitHub), then a person queued Review again; the
 * fake reviewer approves next. `reviewerRuns` counts its runs.
 */
async function stoppedReviewWithPR(title: string, readied = false) {
  const f = githubFixture();
  f.board.setAutoReview(f.repoBoard.id, true);
  const card = await githubReviewedCard(f, title);
  const run = f.board.listRuns(card.id)[0];
  f.board.recordChangedFiles(run.id, 1);
  const reviewer = join(f.dir, "reviewer"), events = join(f.dir, "reviewer-events"), runs = join(f.dir, "reviewer-runs");
  writeFileSync(reviewer, `#!/bin/sh\necho run >> '${runs}'\ncat > /dev/null\ncat '${events}'\n`); chmodSync(reviewer, 0o755);
  const answer = (text: string) => writeFileSync(events, settle(text));
  const reviewerRuns = () => existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0;
  const integration = new Integration(f.board, f.data);
  const auto = new AutoReview(f.board, integration, reviewer, undefined, (latest, fingerprint) => integration.openPullRequest(latest, fingerprint, f.github, undefined, "agent-review"));
  answer("I ran out of time.");
  await auto.tick();
  const handedOff = f.board.getCard(card.id)!;
  await integration.openPullRequest(handedOff, integration.review(handedOff).fingerprint, f.github, undefined, "auto-pull-request", undefined, f.board.autoReviewHandoff(run.id)!);
  assert.equal(isDraft(f), true, "hand-offs open as drafts");
  // GitHub reports the pushed head; `readied` is a person marking the draft ready on GitHub.
  f.setPrs(f.prs().map(pr => ({ ...pr, isDraft: !readied, headRefOid: gitIn(f.origin, "rev-parse", pr.headRefName) })));
  assert.equal(f.board.getCard(card.id)!.reviewWait, null, "the hand-off is the person's turn");
  const queued = await integration.reviewAgain(f.board.getCard(card.id)!);
  assert.equal(queued.reviewWait, "agent_review", "a retry on the PR is the agent's turn");
  answer('{"verdict":"approve","reason":"Feature added"}');
  return { f, card, run, integration, auto, reviewerRuns };
}
const isDraft = (f: ReturnType<typeof githubFixture>) => (f.prs()[0] as { isDraft?: boolean }).isDraft;

test("Review again on a ready hand-off records the reviewed tree and preserves the run's push evidence", async () => {
  const { f, card, run, auto } = await stoppedReviewWithPR("Already ready", true);
  try {
    const pushed = f.board.getCard(card.id)!.prPushedSha;
    assert.ok(pushed);
    await auto.tick();
    assert.equal(f.board.getAutoReviewJob(run.id)!.approvedTree, gitIn(f.repo, "rev-parse", `${pushed}^{tree}`));
    assert.equal(f.board.getCard(card.id)!.prPushedSha, pushed);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    assert.ok(!f.calls().some(call => call[0] === "pr" && call[1] === "ready"));
  } finally { f.cleanup(); }
});

test("an approved Review again marks the run's hand-off draft ready", async () => {
  const { f, card, run, integration, auto } = await stoppedReviewWithPR("Readied");
  try {
    let refused = false;
    const check = f.github.check.bind(f.github);
    f.github.check = async () => {
      f.github.check = check;
      const current = f.board.getCard(card.id)!;
      await assert.rejects(integration.openPullRequest(current, integration.reviewFingerprint(current), f.github), /Agent review is in progress/);
      refused = true;
      await check();
    };
    await auto.tick();
    assert.ok(refused, "the human approval could not overlap the active reviewer");
    assert.equal(isDraft(f), false, "the approved draft is ready for review");
    assert.equal(f.board.getAutoReviewJob(run.id)!.state, "pull_request");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
  } finally { f.cleanup(); }
});

test("if GitHub refuses to mark the draft ready, the card stays with a person, whose Approve marks it ready", async () => {
  const { f, card, run, integration, auto } = await stoppedReviewWithPR("Refused");
  try {
    writeFileSync(join(f.ghDir, "ready-error"), "");
    await auto.tick();
    const job = f.board.getAutoReviewJob(run.id)!, after = f.board.getCard(card.id)!;
    assert.equal(isDraft(f), true);
    assert.equal(job.state, "needs_human");
    assert.match(job.details, /could not mark draft pull request #100 ready for review/);
    assert.equal(after.reviewWait, null, "not waiting on GitHub: the person can act");
    assert.equal(after.reviewAction, "needs_you");
    rmSync(join(f.ghDir, "ready-error"));
    await integration.openPullRequest(after, integration.review(after).fingerprint, f.github);
    assert.equal(isDraft(f), false);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
  } finally { f.cleanup(); }
});

test("an approved Review again leaves the draft for a person when origin's branch has commits the reviewer never saw", async () => {
  const { f, card, run, auto } = await stoppedReviewWithPR("Pushed to");
  try {
    // Someone pushes to the draft's branch on GitHub after the review stopped.
    const branch = `topiary/${card.id}`;
    gitIn(f.upstream, "fetch", "-q", "origin", branch);
    gitIn(f.upstream, "checkout", "-q", "-B", "remote-only", "FETCH_HEAD");
    writeFileSync(join(f.upstream, "remote-only.txt"), "not reviewed\n");
    gitIn(f.upstream, "add", "remote-only.txt"); gitIn(f.upstream, ...commitArgs, "remote-only change");
    gitIn(f.upstream, "push", "-q", "origin", `remote-only:${branch}`);
    await auto.tick();
    const job = f.board.getAutoReviewJob(run.id)!, after = f.board.getCard(card.id)!;
    assert.equal(isDraft(f), true, "the unreviewed head is not marked ready");
    assert.equal(job.state, "needs_human");
    assert.match(job.details, /has commits on origin that it did not review.*Refresh the diff/);
    assert.equal(after.reviewWait, null, "the person's turn, not GitHub's");
    assert.equal(after.reviewAction, "needs_you");
  } finally { f.cleanup(); }
});

test("a push during the retry's PR update leaves the newer head in draft", async t => {
  const { f, card, run, auto } = await stoppedReviewWithPR("Head race");
  try {
    const lookup = f.github.findByBranch.bind(f.github);
    let lookups = 0;
    t.mock.method(f.github, "findByBranch", async (repo: string, branch: string) => {
      const found = await lookup(repo, branch);
      // The second lookup belongs to the PR update, after the retry pushed and fetched the draft.
      if (++lookups === 2) {
        gitIn(f.upstream, "fetch", "-q", "origin", branch);
        gitIn(f.upstream, "checkout", "-q", "--detach", "FETCH_HEAD");
        gitIn(f.upstream, ...commitArgs, "unreviewed head", "--allow-empty");
        gitIn(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
        f.setPrs(f.prs().map(pr => ({ ...pr, headRefOid: gitIn(f.origin, "rev-parse", branch) })));
      }
      return found;
    });
    await auto.tick();
    assert.equal(isDraft(f), true);
    assert.equal(f.board.getCard(card.id)?.reviewAction, "needs_you");
    assert.match(f.board.getAutoReviewJob(run.id)!.details, /head changed/);
  } finally { f.cleanup(); }
});

test("a person's Approve before a reviewer slot opens supersedes the queued Review again", async () => {
  const { f, card, run, integration, auto, reviewerRuns } = await stoppedReviewWithPR("Approved first");
  try {
    const current = f.board.getCard(card.id)!;
    let release!: () => void;
    f.github.check = () => new Promise<void>(resolve => { release = resolve; });
    const approving = integration.openPullRequest(current, integration.review(current).fingerprint, f.github);
    try {
      await auto.tick();
      assert.equal(reviewerRuns(), 1, "the queued reviewer waits for the human approval");
    } finally { release(); await approving; }
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.deepEqual({ state: job.state, requeued: job.requeued, retry: job.retry }, { state: "pull_request", requeued: 0, retry: "" });
    assert.equal(isDraft(f), false);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    await auto.tick();
    assert.equal(reviewerRuns(), 1, "the retry never runs");
  } finally { f.cleanup(); }
});

test("the migration marks reviews that already stopped without a verdict, and only those", t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-again-migration-")), db = new DatabaseSync(join(dir, "board.sqlite"));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  migrate(db, migrations.filter(migration => migration.name === baselineName));
  const insert = db.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, handoff, startedAt) VALUES ('c', ?, ?, ?, '2026-01-01')");
  insert.run("timed-out", "needs_human", "The agent review stopped before a verdict: the agent reviewer failed or gave no usable verdict");
  // An approval whose pull request could not be drafted or pushed ends with the same generic hand-off as a Topiary
  // error before any verdict, so that hand-off alone does not qualify.
  insert.run("approved-then-push-failed", "needs_human", "The agent review stopped before a verdict: Topiary hit an error; see the card's auto-review details");
  insert.run("binary", "needs_human", "The agent review stopped before a verdict: Binary, symlink, or submodule changes require human review");
  insert.run("handed-off", "needs_human", "The agent reviewer left this for a person:\n\nNeeds a product call");
  insert.run("approved", "approved", "");
  migrate(db);
  const marked = (db.prepare("SELECT runId FROM auto_review_jobs WHERE noVerdict=1 ORDER BY runId").all() as { runId: string }[]).map(row => row.runId);
  assert.deepEqual(marked, ["timed-out"]);
});

test("the CLI shows Review again on a card that offers it and queues it with --yes", async t => {
  const repo = join(tmpdir(), "topiary-review-again-cli"), boardId = "board-cli", base = `/api/boards/${boardId}/cards/card-stopped`;
  const card = { id: "card-stopped", title: "Stopped review", body: "", repo, status: "review", reviewWait: null, attempts: 1 };
  const posts: string[] = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const path = req.url ?? "", reply = (data: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(data)); };
    if (req.method === "POST") posts.push(path);
    if (path === "/api/boards") reply([{ id: boardId, repo }]);
    else if (path === `/api/boards/${boardId}/cards`) reply([card]);
    else if (path === `${base}/runs`) reply([{ id: "run-1", attempt: 1, status: "review", agent: "" }]);
    else if (path === `${base}/auto-review`) reply([{ runId: "run-1", state: "needs_human", details: "Agent review timed out or exceeded its output limit", reviewAgain: true }]);
    else if (path === `${base}/dependencies`) reply({ dependsOn: [], dependents: [] });
    else if (path === `${base}/review-again` && req.method === "POST") reply({ ...card, reviewWait: "agent_review", reviewQueue: { position: 1, of: 1 } }, 202);
    else reply({ error: "Not found" }, 404);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port, cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, TOPIARY_URL: `http://127.0.0.1:${port}`, FORCE_COLOR: "", NO_COLOR: "1" } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const code = await new Promise<number | null>(resolve => child.once("close", resolve));
    return { code, stdout, stderr };
  };

  const shown = await run("show", "card-stopped");
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /review again\s+stopped without a verdict; topiary review-again card-stopped --yes/);
  // A board chosen with --board, by path or id, is named in the command, so it runs from any directory.
  const chosen = await run("show", "card-stopped", "--board", repo);
  assert.equal(chosen.code, 0, chosen.stderr);
  assert.match(chosen.stdout, new RegExp(`topiary review-again card-stopped --board ${boardId} --yes`));

  const unconfirmed = await run("review-again", "card-stopped");
  assert.notEqual(unconfirmed.code, 0);
  assert.match(unconfirmed.stderr, /paid Pi.*--yes/);
  assert.deepEqual(posts, [], "nothing is queued without --yes");

  const queued = await run("review-again", "card-stopped", "--yes");
  assert.equal(queued.code, 0, queued.stderr);
  assert.match(queued.stdout, /card-stopped\s+agent review queued \(1 of 1\)\s+Stopped review/);
  assert.deepEqual(posts, [`${base}/review-again`]);
});
