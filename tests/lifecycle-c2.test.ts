// Lifecycle c2: pins today's review rows that apply on any board, L20 to L30 in docs/lifecycle.md. Each test names its
// row. An assertion marked with a planned change (P2, P13) states today's behaviour, and the subtask that flips it
// updates it. The route side of L28 and L29 is pinned in tests/api.test.ts: "requesting changes while the pushed PR
// waits on GitHub keeps the comments and starts nothing, even during a drain", and "comments and requested changes on a
// stale snapshot are refused and change nothing, whether the work or its base moved (delivery/I2)". Existing suites own
// L20 capacity, L21 hand-off reuse and manual retries, L22 send-backs, L24 approval as advice, L25-L26 restart recovery,
// L27 ordinary and pre-existing busy updates, L29 stale drafts and GitHub no-start, and L30 no-diff acceptance (including
// `wasIntegrated`) and changed-file refusal; see auto-review, dependent-update, board, integration and api tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Board, type Card } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { AutoReview } from "../server/auto-review.js";

function git(cwd: string, ...args: string[]) { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim(); }
const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm"];
const settle = (verdict: string) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop", content: [{ type: "text", text: verdict }],
    usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const approve = '{"verdict":"approve","reason":"Small and correct"}';
const needsHuman = '{"verdict":"needs_human","reason":"A product call"}';
const requestChanges = '{"verdict":"request_changes","reason":"Missing test","changes":[{"path":"README.md","line":1,"severity":"major","category":"testing","title":"Missing test","why":"Missing test.","fix":"Add a regression test"}]}';

/**
 * A board on a fresh repository with a fake reviewer that logs each review and answers `verdict`. Auto-review's switch
 * is back-dated, so a run that finishes now counts as finished after it without the test waiting.
 */
function fixture({ verdict = needsHuman, autoReview = true, pullRequests = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-lifecycle-c2-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md"); git(repo, ...commit, "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  if (pullRequests) {
    board.setRemoteUrl(repoBoard.id, "https://github.com/example/repo");
    board.setIntegration(repoBoard.id, "github-pr");
    // As after a fetch: a pull-request card is brought up to date with origin/main.
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
  }
  const autoReviewOn = () => {
    board.setAutoReview(repoBoard.id, true);
    board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2000-01-01T00:00:00.000Z' WHERE id=?").run(repoBoard.id);
  };
  if (autoReview) autoReviewOn(); else board.setAutoReview(repoBoard.id, false);
  const calls = join(dir, "reviews"), piBin = join(dir, "fake-pi");
  /**
   * The fake reviewer logs the card it reviews (its worktree's name) and whether that worktree has `parent.txt`, then
   * runs `before` (shell lines) while the review is in progress, and answers `answer`.
   */
  const reviewerAnswers = (answer: string, before = "") => {
    const log = `echo "$(basename "$PWD") $(if [ -f parent.txt ]; then echo with-parent; else echo without-parent; fi)" >> '${calls}'`;
    writeFileSync(piBin, `#!/bin/sh\n${log}\n${before}\ncat <<'EVENTS'\n${settle(answer)}EVENTS\n`);
    chmodSync(piBin, 0o755);
  };
  reviewerAnswers(verdict);
  const integration = new Integration(board, data);
  /** A run in Review, with `README.md` changed unless `change` is false. `beforeClaim` runs while the card is Ready. */
  function reviewedCard({ change = true, beforeClaim }: { change?: boolean; beforeClaim?: (cardId: string) => void } = {}) {
    const card = board.createCard({ repo, title: "Add a line", body: "Include a regression test" });
    board.setStatus(card.id, "ready");
    beforeClaim?.(card.id);
    const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
    git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
    board.attach(run.id, process.pid, worktree);
    if (change) writeFileSync(join(worktree, "README.md"), `original\nnew ${card.id}\n`);
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, change ? 1 : 0);
    return { card: board.getCard(card.id)!, run: board.getRun(run.id)!, worktree };
  }
  return {
    dir, repo, board, repoBoard, integration, reviewerAnswers, reviewedCard, autoReviewOn,
    reviewer: (sendBack?: (card: Card) => unknown, openPullRequest?: (card: Card, fingerprint: string) => Promise<Card>) => new AutoReview(board, integration, piBin, sendBack, openPullRequest),
    /** How many times the fake reviewer ran. */
    reviews: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0,
    /** What each review of the card saw, in order: "with-parent" or "without-parent". */
    seen: (cardId: string) => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(line => line.startsWith(`${cardId} `)).map(line => line.split(" ")[1]) : [],
    /** The card's top-level status and its review wire values, which name its sub-stage (see "Review sub-stages today"). */
    stage: (cardId: string) => { const card = board.getCard(cardId)!; return { status: card.status, wait: card.reviewWait, action: card.reviewAction }; },
    lastNote: (cardId: string) => board.listCardEvents(cardId).at(-1)?.reason ?? "",
    commitMain(file: string) { writeFileSync(join(repo, file), `${file}\n`); git(repo, "add", file); git(repo, ...commit, `add ${file}`); },
    /** Another attempt in the card's worktree, which `work` edits before it reaches Review. */
    attempt(cardId: string, worktree: string, { ciFix = false, work = () => {} } = {}) {
      const run = board.claim(cardId);
      board.attach(run.id, process.pid, worktree);
      if (ciFix) board.startCiFix(cardId, run.id, "ci");
      work();
      board.finish(run.id, "review");
      board.recordChangedFiles(run.id, 1);
      return run;
    },
    /** Two earlier reviewer send-backs, so the card has none left. */
    outOfSendBacks(cardId: string) {
      for (const id of ["old-1", "old-2"]) board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,changes) VALUES (?,?,'needs_human','2000-01-01T00:00:00.000Z','[{}]')").run(cardId, id);
      board.sqlite.prepare("UPDATE boards SET reviewerSendBackLimit=2").run();
    },
    close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
/** A commit on main that adds `file`, made without moving any branch or touching a checkout. */
function commitBesideMain(repo: string, file: string, content: string): string {
  const blob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["-C", repo, "mktree"], { input: `${git(repo, "ls-tree", "main")}\n100644 blob ${blob}\t${file}\n`, encoding: "utf8" }).trim();
  return git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-p", "main", "-m", `add ${file}`);
}
test("L20: a queued agent review begins only for a current candidate, and a review in progress is no longer one", () => {
  const f = fixture();
  try {
    const { card, run } = f.reviewedCard();
    assert.deepEqual(f.stage(card.id), { status: "review", wait: "agent_review", action: null }, "review.agent_review_queued");
    assert.deepEqual(f.board.listAutoReviewCandidates().map(item => item.run.id), [run.id]);
    f.board.beginAutoReview(card.id, run.id);
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "running");
    assert.deepEqual(f.stage(card.id), { status: "review", wait: "agent_review", action: null }, "review.agent_reviewing");
    assert.throws(() => f.board.beginAutoReview(card.id, run.id), /not eligible/);

    // Each of these takes a card out of the queue, so its review cannot begin and the card is the person's.
    const blockers: [string, (cardId: string, runId: string) => void][] = [
      ["a draft comment", (cardId, runId) => f.board.addReviewComment(cardId, runId, "fp", "", 0, "context", "", "a note")],
      ["requested changes", (cardId, runId) => { f.board.addReviewComment(cardId, runId, "fp", "", 0, "context", "", "a note"); f.board.requestChanges(cardId, runId, "fp"); }],
      ["an approval", (cardId, runId) => f.board.recordApproval(cardId, runId, "candidate")],
      ["a merge failure", cardId => f.board.recordMergeFailure(cardId, ["README.md"], "conflict")],
      ["a finished review", (cardId, runId) => { f.board.beginAutoReview(cardId, runId); f.board.finishAutoReview(runId, "needs_human", "Handed over"); }],
    ];
    for (const [name, block] of blockers) {
      const blocked = f.reviewedCard();
      block(blocked.card.id, blocked.run.id);
      assert.equal(f.stage(blocked.card.id).wait, null, name);
      assert.throws(() => f.board.beginAutoReview(blocked.card.id, blocked.run.id), /not eligible/, name);
    }
    // A run that finished before auto-review was turned on is not queued either.
    const early = f.reviewedCard();
    f.board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2999-01-01T00:00:00.000Z' WHERE id=?").run(f.repoBoard.id);
    assert.throws(() => f.board.beginAutoReview(early.card.id, early.run.id), /not eligible/);
  } finally { f.close(); }
});

test("L20, L25: visible stage is derived separately when a pushed PR's review begins and restart recovery requeues its job", () => {
  const f = fixture({ pullRequests: true });
  try {
    const { card, run } = f.reviewedCard();
    f.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
    f.board.recordPullRequestPush(card.id, run.id, null);
    assert.deepEqual(f.stage(card.id), { status: "review", wait: "github", action: null });
    assert.deepEqual(f.board.listAutoReviewCandidates().map(item => item.run.id), [run.id]);
    f.board.beginAutoReview(card.id, run.id);
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "running");
    assert.equal(f.stage(card.id).wait, "github", "the running job does not rename the pushed PR's stage");
    f.board.recoverAutoReviews();
    assert.deepEqual({ state: f.board.getAutoReviewJob(run.id)?.state, requeued: f.board.getAutoReviewJob(run.id)?.requeued }, { state: "needs_human", requeued: 1 });
    assert.equal(f.stage(card.id).wait, null, "recovery requeues the job without showing review.agent_review_queued");
  } finally { f.close(); }
});

test("L23: a hand-off, a request for changes with no send-back, or a reviewer failure leaves the card for a person", async () => {
  const f = fixture({ verdict: requestChanges });
  const mustNotRerun = () => { throw new Error("must not rerun"); };
  /** Reviews one new card and returns its stage and hand-off. */
  async function review({ sendBack, prepare, action = "changes_requested" }: { sendBack?: (card: Card) => unknown; prepare?: (cardId: string) => void; action?: string } = {}) {
    const { card, run } = f.reviewedCard({ beforeClaim: prepare });
    await f.reviewer(sendBack).tick();
    assert.deepEqual(f.stage(card.id), { status: "review", wait: null, action }, `review.person (${action})`);
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "needs_human");
    return { cardId: card.id, runId: run.id, handoff: f.board.autoReviewHandoff(run.id) ?? "" };
  }
  const repairRecord = (cardId: string) => f.board.recordRepairMerge(cardId, "candidate", ["README.md"]);
  try {
    assert.match((await review()).handoff, /asked for changes, and the card is out of reruns/, "no send-back callback");
    const out = await review({ sendBack: mustNotRerun, prepare: cardId => f.outOfSendBacks(cardId) });
    assert.match(out.handoff, /out of reruns/);
    // A local repair run is never sent back, and its merge record (bound to the run by `claim`) is taken, so it cannot
    // merge without Approve.
    const repair = await review({ sendBack: mustNotRerun, prepare: repairRecord });
    assert.match(repair.handoff, /automatic conflict repair/);
    assert.equal(f.board.repairMergeRun(repair.cardId), null);
    f.reviewerAnswers(needsHuman);
    assert.match((await review({ sendBack: mustNotRerun, action: "needs_you" })).handoff, /left this for a person[\s\S]*A product call/);
    const repairHandedOff = await review({ sendBack: mustNotRerun, prepare: repairRecord, action: "needs_you" });
    assert.equal(f.board.repairMergeRun(repairHandedOff.cardId), null, "any verdict but approve takes the repair record");
    f.reviewerAnswers("", "exit 3");
    assert.match((await review({ sendBack: mustNotRerun, action: "review_stopped" })).handoff, /stopped before a verdict: the agent reviewer failed/);
    // A reviewer that fails gives no verdict, so a repair run keeps its record.
    const repairFailed = await review({ sendBack: mustNotRerun, prepare: repairRecord, action: "review_stopped" });
    assert.equal(f.board.repairMergeRun(repairFailed.cardId), repairFailed.runId);
  } finally { f.close(); }
});

test("L24: an approval with a dependent update deferred during the review pushes only after a second review", async () => {
  const pr = fixture({ verdict: approve, pullRequests: true });
  try {
    // The card's parent merges on GitHub during the review, so only origin/main moves, and the update waits because
    // the review runs. The parent's commit is made beforehand without moving any ref; the fake reviewer points
    // origin/main at it and writes what `Integration.updateDependent` defers with (L27 pins that deferral).
    // #220 fetches origin before every PR-board review.
    const origin = join(pr.dir, "origin.git");
    git(pr.dir, "init", "-q", "--bare", "-b", "main", origin);
    git(pr.repo, "remote", "add", "origin", origin);
    git(pr.repo, "push", "-q", "origin", "main");
    const parent = pr.board.createCard({ repo: pr.repo, title: "Parent", body: "" });
    pr.board.setStatus(parent.id, "done");
    const deferred = pr.reviewedCard({ beforeClaim: cardId => pr.board.addDependency(cardId, parent.id) });
    const localMain = git(pr.repo, "rev-parse", "main"), merged = commitBesideMain(pr.repo, "parent.txt", "parent\n");
    const sql = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(join(pr.dir, "board.sqlite"))}); db.prepare("INSERT INTO dependent_updates(cardId, parentId, deferredAt) VALUES (?, ?, ?)").run(${JSON.stringify(deferred.card.id)}, ${JSON.stringify(parent.id)}, new Date().toISOString()); db.close()`;
    pr.reviewerAnswers(approve, `git -C '${pr.repo}' push -q origin ${merged}:refs/heads/main\ngit -C '${pr.repo}' fetch -q origin\n'${process.execPath}' -e '${sql}'`);
    const pushed: { seen: string[]; fingerprint: string; current: string }[] = [];
    const reviewer = pr.reviewer(undefined, async (card, fingerprint) => {
      pushed.push({ seen: pr.seen(card.id), fingerprint, current: pr.integration.reviewFingerprint(card) });
      pr.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
      pr.board.recordPullRequestPush(card.id, deferred.run.id, null);
      return pr.board.getCard(card.id)!;
    });
    await reviewer.tick();
    assert.equal(pushed.length, 0, "the first approval pushes nothing");
    assert.deepEqual(pr.seen(deferred.card.id), ["without-parent"]);
    assert.deepEqual({ origin: git(pr.repo, "rev-parse", "origin/main"), main: git(pr.repo, "rev-parse", "main") }, { origin: merged, main: localMain }, "only origin/main moved");
    const job = pr.board.getAutoReviewJob(deferred.run.id)!;
    assert.equal(job.state, "approved");
    assert.match(job.details, /merged during the review, so Topiary brings it up to date with main and reviews it again/);
    assert.deepEqual(pr.stage(deferred.card.id), { status: "review", wait: null, action: "agent_approved" });
    assert.equal(pr.board.hasDeferredDependentUpdate(deferred.card.id), true);

    // The next tick brings the card up to date with origin/main, reviews the updated tree, and only then pushes it.
    pr.reviewerAnswers(approve);
    await reviewer.tick();
    assert.equal(pr.board.hasDeferredDependentUpdate(deferred.card.id), false);
    assert.equal(pushed.length, 1);
    assert.deepEqual(pushed[0].seen, ["without-parent", "with-parent"], "a second review saw the update before the push");
    assert.equal(git(deferred.worktree, "merge-base", "--is-ancestor", merged, "HEAD"), "", "the card now contains origin/main");
    assert.equal(pushed[0].fingerprint, pushed[0].current, "the push carries the fingerprint of the tree it reviewed");
    assert.equal(pr.board.getAutoReviewJob(deferred.run.id)?.state, "pull_request");
    assert.equal(pr.stage(deferred.card.id).wait, "github");
  } finally { pr.close(); }
});

test("L27: an override without an open PR and a worktree mid-Git-operation skip the update without writes or a requeued review", async () => {
  const f = fixture();
  try {
    const parent = f.board.createCard({ repo: f.repo, title: "Parent", body: "" });
    const child = () => {
      const reviewed = f.reviewedCard();
      f.board.addDependency(reviewed.card.id, parent.id);
      f.board.beginAutoReview(reviewed.card.id, reviewed.run.id);
      f.board.finishAutoReview(reviewed.run.id, "approved", "Looks right");
      return reviewed;
    };
    const open = child(), override = child(), merging = child();
    f.board.recordPullRequest(open.card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
    f.board.setPullRequestOverride(override.card.id, "https://github.com/example/repo/pull/8");
    assert.equal(f.board.getCard(override.card.id)?.prState, null);
    writeFileSync(resolve(merging.worktree, git(merging.worktree, "rev-parse", "--git-path", "MERGE_HEAD")), `${git(merging.worktree, "rev-parse", "HEAD")}\n`);
    const cards = [open, override, merging];
    const snapshot = () => cards.map(({ card, worktree }) => ({
      head: git(worktree, "rev-parse", "HEAD"), branch: git(f.repo, "rev-parse", `topiary/${card.id}`),
      files: readdirSync(worktree).sort(), status: git(worktree, "status", "--porcelain"),
    }));
    const before = snapshot();
    f.commitMain("parent.txt");
    const outcomes = new Map((await f.integration.updateDependents(parent.id)).map(result => [result.cardId, result]));
    assert.deepEqual(cards.map(({ card }) => outcomes.get(card.id)?.outcome), ["current", "current", "skipped"]);
    assert.match(outcomes.get(merging.card.id)?.detail ?? "", /middle of a Git operation \(MERGE_HEAD\)/);
    assert.deepEqual(snapshot(), before, "branches, HEADs, files and worktree contents are unchanged");
    for (const { card, run, worktree } of cards) {
      assert.equal(existsSync(join(worktree, "parent.txt")), false);
      assert.equal(f.board.getAutoReviewJob(run.id)?.requeued, 0);
      assert.equal(f.board.hasDeferredDependentUpdate(card.id), false);
    }
  } finally { f.close(); }
});

test("L27: an approval that lands while the update's Git inspection runs defers it at the final check, with the branch, index and files untouched", { skip: process.platform === "win32" && "the Git shim waits on a named pipe" }, async () => {
  const f = fixture();
  // A `git` first on PATH holds the update's first `merge-tree` (its inspection of the card against main) until the
  // test releases it, through named pipes, so the test waits on the call itself rather than on time.
  const hold = join(f.dir, "hold"), shim = join(f.dir, "shim"), started = join(hold, "started"), release = join(hold, "release");
  mkdirSync(hold); mkdirSync(shim);
  for (const pipe of [started, release]) execFileSync("mkfifo", [pipe]);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(shim, "git"), `#!/bin/sh\ncase " $* " in *" merge-tree "*) if mkdir '${join(hold, "taken")}' 2>/dev/null; then echo held > '${started}'; cat '${release}' > /dev/null; fi;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const path = process.env.PATH;
  try {
    const parent = f.board.createCard({ repo: f.repo, title: "Parent", body: "" });
    const { card, run, worktree } = f.reviewedCard();
    f.board.addDependency(card.id, parent.id);
    f.board.beginAutoReview(card.id, run.id);
    f.board.finishAutoReview(run.id, "approved", "Looks right");
    f.commitMain("parent.txt");
    const index = resolve(worktree, git(worktree, "rev-parse", "--git-path", "index"));
    const snapshot = () => ({
      branch: git(f.repo, "rev-parse", `refs/heads/topiary/${card.id}`), head: git(worktree, "rev-parse", "HEAD"),
      index: createHash("sha256").update(readFileSync(index)).digest("hex"), readme: readFileSync(join(worktree, "README.md"), "utf8"),
      files: readdirSync(worktree).sort(),
    });
    const before = snapshot();
    process.env.PATH = `${shim}${delimiter}${path}`;
    const update = f.integration.updateDependents(parent.id);
    await Promise.race([readFile(started), update.then(() => { throw new Error("the update finished without inspecting the card"); })]);
    f.board.recordApproval(card.id, run.id, "candidate");
    await writeFile(release, "go");
    const [result] = await update;
    process.env.PATH = path;
    assert.equal(result.outcome, "deferred");
    assert.equal(f.board.hasDeferredDependentUpdate(card.id), true);
    assert.equal(f.board.getAutoReviewJob(run.id)?.requeued, 0);
    assert.deepEqual(snapshot(), before, "the branch, HEAD, index and files are as they were");
  } finally {
    process.env.PATH = path;
    // Frees whichever end of a pipe is still waiting when the test fails early.
    for (const pipe of [started, release]) try { closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* nobody waits on it */ }
    f.close();
  }
});

test("L28: a draft comment hands a queued review to the person and deleting it gives it back; adding has no count cap", () => {
  const f = fixture();
  try {
    const { card, run } = f.reviewedCard();
    const draft = f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", "a note");
    assert.deepEqual(f.stage(card.id), { status: "review", wait: null, action: "pr_ready" }, "review.person");
    f.board.deleteReviewComment(card.id, draft.id);
    assert.deepEqual(f.stage(card.id), { status: "review", wait: "agent_review", action: null }, "review.agent_review_queued again");

    // No cap on drafts.
    for (let index = 0; index < 30; index++) f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", `note ${index}`);
    assert.equal(f.board.listReviewComments(card.id).length, 30);

    // P2 (m3) flips this: a comment is stored while the agent review runs.
    const reviewing = f.reviewedCard();
    f.board.beginAutoReview(reviewing.card.id, reviewing.run.id);
    f.board.addReviewComment(reviewing.card.id, reviewing.run.id, "fp", "", 0, "context", "", "during the review");
    assert.deepEqual(f.board.listReviewComments(reviewing.card.id).map(item => `${item.state}:${item.body}`), ["draft:during the review"]);
    assert.equal(f.board.getAutoReviewJob(reviewing.run.id)?.state, "running");
  } finally { f.close(); }
});

test("L28: adding a comment needs the latest run, no approval and no requested changes; an approval also prevents deleting drafts", () => {
  const f = fixture({ autoReview: false });
  try {
    const { card, run, worktree } = f.reviewedCard();
    const older = f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", "on attempt 1");
    const latest = f.attempt(card.id, worktree);
    assert.throws(() => f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", "late"), /Only the latest unapproved review accepts comments/);
    f.board.deleteReviewComment(card.id, older.id);
    assert.deepEqual(f.board.listReviewComments(card.id), [], "a draft on an older attempt is deleted");

    const kept = f.board.addReviewComment(card.id, latest.id, "fp", "", 0, "context", "", "keep");
    const other = f.reviewedCard(), closed = f.reviewedCard();
    assert.throws(() => f.board.deleteReviewComment(other.card.id, kept.id), /Only draft comments can be removed/, "another card's comment");
    f.board.recordApproval(card.id, latest.id, "candidate");
    assert.throws(() => f.board.addReviewComment(card.id, latest.id, "fp", "", 0, "context", "", "late"), /Only the latest unapproved review accepts comments/);
    assert.throws(() => f.board.deleteReviewComment(card.id, kept.id), /Approval is in progress/);
    assert.deepEqual(f.board.listReviewComments(card.id), [kept], "the approval keeps the review unchanged");

    const requested = f.board.addReviewComment(other.card.id, other.run.id, "fp", "", 0, "context", "", "fix it");
    f.board.requestChanges(other.card.id, other.run.id, "fp");
    assert.throws(() => f.board.addReviewComment(other.card.id, other.run.id, "fp", "", 0, "context", "", "more"), /Changes already requested/);
    assert.throws(() => f.board.deleteReviewComment(other.card.id, requested.id), /Only draft comments can be removed/);

    // Deleting is not limited to Review: a Done card's draft is deleted too.
    const leftOver = f.board.addReviewComment(closed.card.id, closed.run.id, "fp", "", 0, "context", "", "left over");
    f.board.closeReview(closed.card.id);
    assert.equal(f.board.getCard(closed.card.id)?.status, "done");
    f.board.deleteReviewComment(closed.card.id, leftOver.id);
    assert.deepEqual(f.board.listReviewComments(closed.card.id), []);
  } finally { f.close(); }
});

test("L29: requesting changes records the drafts on the current diff as requested, with a note, and needs the latest unapproved run", () => {
  const f = fixture();
  try {
    const { card, run, worktree } = f.reviewedCard();
    assert.throws(() => f.board.requestChanges(card.id, run.id, "fp"), /Add comments on the current diff/);
    f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", "rename it");
    f.board.addReviewComment(card.id, run.id, "fp", "", 0, "context", "", "and test it");
    f.board.requestChanges(card.id, run.id, "fp");
    assert.deepEqual(f.board.listReviewComments(card.id).map(item => item.state), ["requested", "requested"]);
    assert.equal(f.lastNote(card.id), "Changes requested on attempt 1 (2 comments); they go to Pi in the next attempt");
    assert.throws(() => f.board.requestChanges(card.id, run.id, "fp"), /Changes already requested/);
    // The route then starts the next attempt (L10), or queues it (L7); a slot-queued one reads as a queued rerun.
    assert.deepEqual(f.stage(card.id), { status: "review", wait: null, action: "pr_ready" });
    f.board.queueStart(card.id, { why: "with your requested changes" });
    assert.equal(f.stage(card.id).wait, "rerun_queued");
    f.board.cancelQueuedStart(card.id);

    const latest = f.attempt(card.id, worktree);
    f.board.addReviewComment(card.id, latest.id, "fp", "", 0, "context", "", "again");
    assert.throws(() => f.board.requestChanges(card.id, run.id, "fp"), /Only the latest unapproved review can request changes/);
    f.board.recordApproval(card.id, latest.id, "candidate");
    assert.throws(() => f.board.requestChanges(card.id, latest.id, "fp"), /Only the latest unapproved review can request changes/);

    // P2 (m3) flips this: changes are requested while the agent review runs.
    const reviewing = f.reviewedCard();
    f.board.beginAutoReview(reviewing.card.id, reviewing.run.id);
    f.board.addReviewComment(reviewing.card.id, reviewing.run.id, "fp", "", 0, "context", "", "during the review");
    f.board.requestChanges(reviewing.card.id, reviewing.run.id, "fp");
    assert.deepEqual(f.board.listReviewComments(reviewing.card.id).map(item => `${item.state}:${item.body}`), ["requested:during the review"]);
    assert.equal(f.board.getAutoReviewJob(reviewing.run.id)?.state, "running");
  } finally { f.close(); }
});

test("L30: Integration refuses to accept findings during an agent review, and Board does not check (P2, m3); a queued review does not stop it", () => {
  const f = fixture();
  try {
    // Neither method reads the review sub-stage: a card whose agent review is only queued is closed too.
    const queued = f.reviewedCard({ change: false });
    assert.equal(f.stage(queued.card.id).wait, "agent_review", "review.agent_review_queued");
    f.integration.acceptFindings(f.board.getCard(queued.card.id)!, f.integration.reviewFingerprint(f.board.getCard(queued.card.id)!));
    assert.equal(f.board.getCard(queued.card.id)?.status, "done");

    const { card, run } = f.reviewedCard({ change: false });
    f.board.beginAutoReview(card.id, run.id);
    assert.throws(() => f.integration.acceptFindings(f.board.getCard(card.id)!, f.integration.reviewFingerprint(f.board.getCard(card.id)!)), /Agent review is in progress/);
    f.board.acceptFindings(card.id, run.id, 0);
    assert.equal(f.board.getCard(card.id)?.status, "done");
  } finally { f.close(); }
});
