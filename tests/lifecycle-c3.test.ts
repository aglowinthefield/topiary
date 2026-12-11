import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, RunLimitError, type Card } from "../server/board.js";
import { Integration, IntegrationConflictError } from "../server/integration.js";
import { AutoReview } from "../server/auto-review.js";
import { loopGuards } from "../server/repo-limits.js";

// Lifecycle plan c3 (docs/lifecycle.md, "Review on a local board"): pins today's guards and outcomes for rows L31 to
// L43, so the m cards that move these writers into server/lifecycle.ts can tell a planned change from a regression.
// Each test names its row. Stages are asserted through the facts the plan derives them from (see `facts`).

const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (repo: string, message: string) => { git(repo, "add", "-A"); git(repo, ...identity, "commit", "-qm", message); };

/**
 * A local board on a fresh repository (README.md and notes.txt on main). The clock is mocked so a run finishes after
 * agent review was turned on without a real wait.
 */
function fixture(t: TestContext, { autoReview = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "topiary-lifecycle-c3-"));
  const repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  writeFileSync(join(repo, "notes.txt"), "notes\n");
  commit(repo, "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo, autoReview);
  t.mock.timers.tick(1000);
  const integration = new Integration(board, data);
  const fresh = (id: string) => board.getCard(id)!;
  const latest = (id: string) => board.listRuns(id)[0];
  /** Starts a run on the card in `worktree` and ends it in Review with `change` in README.md (none when null). */
  const runToReview = (id: string, worktree: string, change: string | null) => {
    const run = board.claim(id);
    board.attach(run.id, process.pid, worktree);
    if (change !== null) writeFileSync(join(worktree, "README.md"), change);
    board.finish(run.id, "review");
    integration.recordChangedFiles(fresh(id));
    return board.getRun(run.id)!;
  };
  return {
    dir, repo, data, board, repoBoard, integration, fresh, latest, runToReview,
    /** A card whose first run reached Review with `change` in README.md, uncommitted, as an agent leaves it. */
    reviewed(change: string | null = "card change\n", title = "Edit README") {
      const card = board.createCard({ title, body: "", repo });
      board.setStatus(card.id, "ready");
      const worktree = join(data, "worktrees", card.id);
      git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "main");
      const run = runToReview(card.id, worktree, change);
      return { id: card.id, worktree, run };
    },
    /** A commit on main that conflicts with the card's README change. */
    mainChange(content = "main change\n") { writeFileSync(join(repo, "README.md"), content); commit(repo, "main change"); },
    fingerprint: (id: string) => integration.review(fresh(id)).fingerprint,
    approve: (id: string, checkMerge?: (tree: string, main: string) => string) => integration.approve(fresh(id), integration.review(fresh(id)).fingerprint, checkMerge && { check: async (tree, main) => checkMerge(tree, main), blocker: () => "" }),
    notes: (id: string) => board.listCardEvents(id).map(event => event.reason).filter(Boolean),
    async close() { await integration.dependentUpdatesSettled(); board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
type Fixture = ReturnType<typeof fixture>;

/** The facts the plan's review sub-stages are read from: `review.approving` is a pending approval, `review.merge_conflict` a merge failure. */
function facts(f: Fixture, id: string) {
  const card = f.fresh(id), approval = f.board.getApproval(id);
  return {
    status: card.status,
    approval: approval ? (approval.preparedHead ? "prepared" : "pending") : null,
    mergeFailure: f.board.getMergeFailure(id)?.files ?? null,
    integrated: f.board.wasIntegrated(id),
    reviewWait: card.reviewWait,
    reviewAction: card.reviewAction,
  };
}

/** Commits the card's work on its branch, as Approve's `commitReviewed` or an agent would. */
function commitWork(worktree: string) { commit(worktree, "Card work"); return git(worktree, "rev-parse", "HEAD"); }

// L31: every guard before `commitReviewed` refuses with nothing committed on the card branch and no approval recorded.
// tests/integration.test.ts owns behind-origin main, overlapping dirty main files, stale-fingerprint and no-unmerged-
// commit refusals; this table keeps the guards that suite does not reach.
const refusals: { name: string; autoReview?: boolean; setup: (f: Fixture, card: ReturnType<Fixture["reviewed"]>) => void; fingerprint?: string; error: RegExp }[] = [
  { name: "the board merges through pull requests", error: /integrates through GitHub pull requests/,
    setup: f => { f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/example/repo"); f.board.setIntegration(f.repoBoard.id, "github-pr"); } },
  { name: "GitHub main only takes pull requests and nobody chose Local merge", error: /only accepts pull requests/,
    setup: f => { f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/example/repo"); f.board.recordGithubProtection(f.repoBoard.id, "https://github.com/example/repo", true, "", false); } },
  { name: "an agent review is running", autoReview: true, error: /Agent review is in progress/,
    setup: (f, card) => f.board.beginAutoReview(card.id, card.run.id) },
  { name: "the person requested changes", error: /Changes requested/,
    setup: (f, card) => {
      const fingerprint = f.fingerprint(card.id);
      f.board.addReviewComment(card.id, card.run.id, fingerprint, "README.md", 1, "add", "card change", "Say more");
      f.board.requestChanges(card.id, card.run.id, fingerprint);
    } },
  { name: "a draft comment waits", error: /Submit or remove draft review comments/,
    setup: (f, card) => { f.board.addReviewComment(card.id, card.run.id, f.fingerprint(card.id), "README.md", 1, "add", "card change", "Say more"); } },
  { name: "main is not checked out at the repository root", error: /Check out main at the repository root/,
    setup: f => git(f.repo, "checkout", "-qb", "elsewhere") },
];
for (const refusal of refusals) {
  test(`L31: local Approve refuses before committing anything when ${refusal.name}`, async t => {
    const f = fixture(t, { autoReview: refusal.autoReview });
    try {
      const card = f.reviewed(), head = git(card.worktree, "rev-parse", "HEAD");
      const fingerprint = f.fingerprint(card.id);
      refusal.setup(f, card);
      await assert.rejects(() => f.integration.approve(f.fresh(card.id), refusal.fingerprint ?? fingerprint), refusal.error);
      assert.equal(git(card.worktree, "rev-parse", "HEAD"), head, "nothing was committed on the card branch");
      assert.match(git(card.worktree, "status", "--porcelain"), /README\.md/, "the work is still uncommitted");
      assert.equal(f.board.getApproval(card.id), undefined);
      assert.equal(f.fresh(card.id).status, "review");
    } finally { await f.close(); }
  });
}

test("L31: protected GitHub main stops refusing once someone chose Local merge for the board", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/example/repo");
    f.board.recordGithubProtection(f.repoBoard.id, "https://github.com/example/repo", true, "", false);
    await assert.rejects(() => f.approve(card.id), /only accepts pull requests/);
    f.board.setIntegration(f.repoBoard.id, "local");
    assert.equal(f.board.getBoard(f.repoBoard.id)!.githubMainProtected, true, "main is still protected");
    assert.equal((await f.approve(card.id)).status, "done");
  } finally { await f.close(); }
});

test("L31 to L34: Approve records the approval, prepares the merge and completes it in one call, ending in done.merged_local", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    f.board.recordMergeFailure(card.id, ["README.md"], "an earlier conflict");
    const done = await f.approve(card.id);
    assert.equal(done.status, "done");
    assert.deepEqual(facts(f, card.id), { status: "done", approval: null, mergeFailure: null, integrated: true, reviewWait: null, reviewAction: null });
    const candidate = git(card.worktree, "rev-parse", "HEAD");
    assert.equal(git(f.repo, "rev-parse", "main^2"), candidate, "main holds a merge of the committed candidate");
    const event = f.board.listCardEvents(card.id).filter(item => item.toStatus).at(-1)!;
    assert.deepEqual([event.fromStatus, event.toStatus, event.reason], ["review", "done", "Attempt 1 approved and merged into local main"]);
  } finally { await f.close(); }
});

test("L31 then L32: a refusal after the approval is recorded leaves review.approving, which blocks a claim, and Approve again completes it", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    // Main moves while the card's work is committed, after `recordApproval`.
    const hook = join(f.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR\ngit -C '${f.repo}' -c core.hooksPath=/dev/null ${identity.join(" ")} commit --allow-empty -qm 'other change'\n`);
    chmodSync(hook, 0o755);
    await assert.rejects(() => f.approve(card.id), /Main changed during approval; approve again/);
    rmSync(hook);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: "pending", mergeFailure: null, integrated: false, reviewWait: null, reviewAction: null });
    const candidate = git(card.worktree, "rev-parse", "HEAD");
    assert.equal(f.board.getApproval(card.id)!.candidate, candidate);
    assert.equal(git(card.worktree, "status", "--porcelain"), "", "the work stays committed on the card branch");
    assert.throws(() => f.board.claim(card.id), /Approval is in progress/);
    assert.equal((await f.approve(card.id)).status, "done");
    assert.equal(git(f.repo, "rev-parse", "main^2"), candidate);
  } finally { await f.close(); }
});

for (const move of [
  { name: "a clean worktree whose HEAD moved off the candidate", apply: (worktree: string) => { writeFileSync(join(worktree, "notes.txt"), "committed after approval\n"); commit(worktree, "After approval"); } },
  { name: "uncommitted changes on top of the candidate", apply: (worktree: string) => writeFileSync(join(worktree, "notes.txt"), "edited after approval\n") },
]) {
  test(`L32: Approve again refuses ${move.name}, leaving main and the pending approval unchanged`, async t => {
    const f = fixture(t);
    try {
      const card = f.reviewed(), candidate = commitWork(card.worktree), main = git(f.repo, "rev-parse", "main");
      const approval = f.board.recordApproval(card.id, card.run.id, candidate);
      move.apply(card.worktree);
      await assert.rejects(() => f.approve(card.id), /Card worktree changed after approval/);
      assert.deepEqual(f.board.getApproval(card.id), approval);
      assert.equal(facts(f, card.id).approval, "pending");
      assert.equal(git(f.repo, "rev-parse", "main"), main);
    } finally { await f.close(); }
  });
}

test("L32: Approve again completes a prepared merge already on main, and refuses when main moved past it", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), candidate = commitWork(card.worktree);
    f.board.recordApproval(card.id, card.run.id, candidate);
    git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", candidate);
    const prepared = git(f.repo, "rev-parse", "main");
    f.board.recordPreparedMerge(card.id, card.run.id, candidate, prepared);
    assert.equal(facts(f, card.id).approval, "prepared");
    writeFileSync(join(f.repo, "other.txt"), "later\n");
    commit(f.repo, "later work");
    await assert.rejects(() => f.approve(card.id), /Main changed after Topiary merged this card/);
    assert.equal(facts(f, card.id).approval, "prepared");
    git(f.repo, "reset", "-q", "--hard", prepared);
    assert.equal((await f.approve(card.id)).status, "done");
    assert.equal(git(f.repo, "rev-parse", "main"), prepared, "no second merge");
    assert.equal(facts(f, card.id).integrated, true);
  } finally { await f.close(); }
});

test("L31: recording an approval refuses while the agent reviews that run", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = f.reviewed();
    const candidate = commitWork(card.worktree);
    f.board.beginAutoReview(card.id, card.run.id);
    assert.throws(() => f.board.recordApproval(card.id, card.run.id, candidate), /Agent review is in progress/);
    assert.equal(f.board.getApproval(card.id), undefined);
    assert.equal(f.board.getAutoReviewJob(card.run.id)?.state, "running");
  } finally { await f.close(); }
});

test("L33: recordPreparedMerge needs the same approval, run and candidate on a Review card", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), candidate = commitWork(card.worktree);
    assert.throws(() => f.board.recordPreparedMerge(card.id, card.run.id, candidate, candidate), /Approval state changed/, "no approval");
    f.board.recordApproval(card.id, card.run.id, candidate);
    assert.throws(() => f.board.recordPreparedMerge(card.id, card.run.id, "0".repeat(40), candidate), /Approval state changed/, "another candidate");
    assert.throws(() => f.board.recordPreparedMerge(card.id, "another-run", candidate, candidate), /Approval state changed/, "another run");
    f.board.recordPreparedMerge(card.id, card.run.id, candidate, candidate);
    assert.equal(f.board.getApproval(card.id)!.preparedHead, candidate);
  } finally { await f.close(); }
});

test("L34: completeApproval needs the same approval, run and candidate, and clears the merge failure and repair record", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), candidate = commitWork(card.worktree);
    f.board.recordApproval(card.id, card.run.id, candidate);
    assert.throws(() => f.board.completeApproval(card.id, card.run.id, "0".repeat(40)), /Approval state changed/);
    assert.throws(() => f.board.completeApproval(card.id, "another-run", candidate), /Approval state changed/);
    assert.equal(f.fresh(card.id).status, "review");
    f.board.recordMergeFailure(card.id, ["README.md"], "conflict");
    f.board.recordRepairMerge(card.id, candidate, ["README.md"]);
    const release = f.board.hold(card.id);
    try {
      assert.equal(f.board.completeApproval(card.id, card.run.id, candidate).status, "done");
      assert.deepEqual(facts(f, card.id), { status: "done", approval: null, mergeFailure: null, integrated: true, reviewWait: null, reviewAction: null });
      assert.equal(f.board.takeRepairMerge(card.id), undefined);
      // The optional push still holds the card after it reached Done. Archive and restore do not reopen it.
      assert.equal(f.board.setArchived(f.repo, [card.id], true)[0].status, "archived");
      assert.equal(f.board.setArchived(f.repo, [card.id], false)[0].status, "done");
      assert.throws(() => f.board.setStatus(card.id, "ready"), /Approval is in progress/);
    } finally { release(); }
  } finally { await f.close(); }
});

test("L35: a conflict at Approve cancels the approval, keeps the committed work on the branch, and leaves review.merge_conflict", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    await assert.rejects(() => f.approve(card.id), error => error instanceof IntegrationConflictError && error.files.join() === "README.md");
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: ["README.md"], integrated: false, reviewWait: null, reviewAction: null });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    assert.equal(git(card.worktree, "status", "--porcelain"), "");
    assert.equal(git(card.worktree, "rev-list", "--count", "main..HEAD"), "1", "commitReviewed's commit stays on the card branch");
  } finally { await f.close(); }
});

test("L36: a refused merge check cancels the approval and leaves review.person with main untouched", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), main = git(f.repo, "rev-parse", "main");
    let seen: string[] = [];
    await assert.rejects(() => f.approve(card.id, (tree, base) => { seen = [tree, base]; return "it also changed notes.txt"; }), /it also changed notes\.txt/);
    assert.equal(seen[1], main, "the check sees the main tip the merge was made on");
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: null, integrated: false, reviewWait: null, reviewAction: "pr_ready" });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
  } finally { await f.close(); }
});

test("L31: a fast-forward that main's ignored files refuse leaves the merge prepared (review.approving) with main untouched", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    writeFileSync(join(card.worktree, "local.txt"), "card file\n");
    writeFileSync(join(f.repo, ".gitignore"), "local.txt\n");
    commit(f.repo, "ignore local.txt");
    writeFileSync(join(f.repo, "local.txt"), "ignored data on main\n");
    git(card.worktree, "add", "-f", "local.txt");
    const main = git(f.repo, "rev-parse", "main");
    await assert.rejects(() => f.approve(card.id), /merge failed/i);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: "prepared", mergeFailure: null, integrated: false, reviewWait: null, reviewAction: null });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    assert.equal(readFileSync(join(f.repo, "local.txt"), "utf8"), "ignored data on main\n");
  } finally { await f.close(); }
});

/** A pending approval whose merge was prepared but never reached main, as a crash before the fast-forward leaves it. */
function preparedOffMain(f: Fixture) {
  const card = f.reviewed(), candidate = commitWork(card.worktree);
  f.board.recordApproval(card.id, card.run.id, candidate);
  f.board.recordPreparedMerge(card.id, card.run.id, candidate, candidate);
  return card;
}

test("L35 and L36: a retry of a prepared approval keeps it (review.approving) when the merge check refuses or the merge conflicts", async t => {
  const f = fixture(t);
  try {
    const card = preparedOffMain(f), main = git(f.repo, "rev-parse", "main");
    await assert.rejects(() => f.approve(card.id, () => "it also changed notes.txt"), /it also changed notes\.txt/);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: "prepared", mergeFailure: null, integrated: false, reviewWait: null, reviewAction: null });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    f.mainChange();
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: "prepared", mergeFailure: ["README.md"], integrated: false, reviewWait: null, reviewAction: null });
    assert.throws(() => f.board.claim(card.id), /Approval is in progress/);
  } finally { await f.close(); }
});

test("L35: a conflict on a prepared retry counts a repair round whose run the claim refuses, leaving an unbound record", async t => {
  const f = fixture(t);
  try {
    const starts: string[] = [];
    repairsStartedBy(f, starts);
    const card = preparedOffMain(f);
    f.mainChange();
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.equal(starts.length, 1);
    assert.equal(f.fresh(card.id).status, "review");
    assert.equal(f.fresh(card.id).conflictRepairs, 1);
    assert.equal(facts(f, card.id).approval, "prepared");
    assert.equal(f.board.repairMergeRun(card.id), null);
    assert.equal(f.board.takeRepairMerge(card.id)?.runId, null, "the record was written before the refused start");
    assert.ok(f.notes(card.id).some(note => note.startsWith("Topiary could not start the automatic conflict repair: Approval is in progress")));
  } finally { await f.close(); }
});

test("L37: a conflict found after main moved is recorded without touching the worktree, when no repair can start", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), head = git(card.worktree, "rev-parse", "HEAD");
    f.mainChange();
    await f.integration.mainMoved(f.repo);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: ["README.md"], integrated: false, reviewWait: null, reviewAction: null });
    assert.equal(git(card.worktree, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(card.worktree, "README.md"), "utf8"), "card change\n");
  } finally { await f.close(); }
});

test("L37: the check after main moved defers while an approval or agent review holds the card, and skips feedback, an open PR or a linked PR", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const reviewing = f.reviewed(), approving = f.reviewed(), fed = f.reviewed(), open = f.reviewed(), linked = f.reviewed(), plain = f.reviewed();
    f.board.beginAutoReview(reviewing.id, reviewing.run.id);
    f.board.recordApproval(approving.id, approving.run.id, commitWork(approving.worktree));
    f.board.recordPushFailure(fed.id, git(fed.worktree, "rev-parse", "HEAD"), "hook output", "commit");
    f.board.recordPullRequest(open.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
    f.board.setPullRequestOverride(linked.id, "https://github.com/example/repo/pull/8");
    assert.equal(f.fresh(linked.id).prState, null, "the override alone, with no PR state");
    f.mainChange();
    await f.integration.mainMoved(f.repo);
    assert.deepEqual(f.board.listDeferredConflictChecks().sort(), [reviewing.id, approving.id].sort());
    for (const id of [reviewing.id, approving.id, fed.id, open.id, linked.id]) assert.equal(f.board.getMergeFailure(id), undefined);
    assert.deepEqual(f.board.getMergeFailure(plain.id)?.files, ["README.md"], "the same work on a free card conflicts");
  } finally { await f.close(); }
});

/** `startConflictRepair` as the worker does it: claim a run started by Topiary and hand it the conflict (ciFix=2). */
function repairsStartedBy(f: Fixture, starts: string[]) {
  f.integration.startConflictRepair = (card: Card, why: string) => {
    starts.push(why);
    const run = f.board.claim(card.id, { kind: "conflict-repair", why });
    f.board.startCiFix(card.id, run.id, "conflict");
    return run;
  };
}

test("L37: with repairs left, a conflict starts a counted repair run (L10) bound to a repair merge record", async t => {
  const f = fixture(t);
  try {
    const starts: string[] = [];
    repairsStartedBy(f, starts);
    const card = f.reviewed();
    f.mainChange();
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.deepEqual(starts, [`to repair its conflict with main automatically (repair 1 of ${loopGuards.localConflictRepairs})`]);
    const run = f.latest(card.id);
    assert.equal(f.fresh(card.id).status, "running");
    assert.equal(f.fresh(card.id).conflictRepairs, 1);
    assert.equal(run.ciFix, 2);
    assert.equal(f.board.repairMergeRun(card.id), run.id);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict", "feedback stays durable until the outcome or dismissal");
  } finally { await f.close(); }
});

test("L37: a repair the run limit refuses is queued (review.rerun_queued), and the same work is not sent again", async t => {
  const f = fixture(t);
  try {
    const starts: string[] = [];
    f.integration.startConflictRepair = (_card: Card, why: string) => { starts.push(why); throw new RunLimitError("at the limit"); };
    const card = f.reviewed();
    f.mainChange();
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.equal(starts.length, 1);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: ["README.md"], integrated: false, reviewWait: "rerun_queued", reviewAction: null });
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict");
    assert.ok(f.notes(card.id).some(note => note.includes("Its automatic repair starts when an agent slot is free (at the limit)")));
    assert.equal(f.board.takeRepairMerge(card.id)?.runId, null, "the queued repair's record is unbound");
    // The same work conflicts again: its key was tried, so only the conflict is kept and no fresh record is written.
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.equal(starts.length, 1);
    assert.equal(f.fresh(card.id).conflictRepairs, 1);
    assert.equal(f.board.takeRepairMerge(card.id), undefined);
  } finally { await f.close(); }
});

test("L37: out of repairs, a conflict is marked handled and left for a person (review.merge_conflict)", async t => {
  const f = fixture(t);
  try {
    const starts: string[] = [];
    repairsStartedBy(f, starts);
    const card = f.reviewed();
    for (let round = 0; round < loopGuards.localConflictRepairs; round++) f.board.recordConflictRepair(card.id, `earlier-${round}`, "head", ["README.md"], "earlier");
    f.board.clearCiFeedback(card.id);
    f.mainChange();
    await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
    assert.deepEqual(starts, []);
    assert.match(f.fresh(card.id).conflictRepairKey ?? "", /!$/);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: ["README.md"], integrated: false, reviewWait: null, reviewAction: null });
    assert.ok(f.notes(card.id).some(note => note.includes(`stopped repairing it automatically after ${loopGuards.localConflictRepairs} repairs`)));
  } finally { await f.close(); }
});

test("L38: withdraw needs a pending approval whose prepared head is not on main, and keeps the committed work", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    assert.throws(() => f.integration.withdraw(f.fresh(card.id)), /No pending approval to withdraw/);
    const candidate = commitWork(card.worktree);
    f.board.recordApproval(card.id, card.run.id, candidate);
    // A prepared head that is not on main yet is withdrawn too.
    f.board.recordPreparedMerge(card.id, card.run.id, candidate, candidate);
    assert.equal(facts(f, card.id).approval, "prepared");
    assert.equal(f.integration.withdraw(f.fresh(card.id)).status, "review");
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: null, integrated: false, reviewWait: null, reviewAction: "pr_ready" });
    assert.equal(git(card.worktree, "rev-parse", "HEAD"), candidate);
    f.board.recordApproval(card.id, card.run.id, candidate);
    git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", candidate);
    f.board.recordPreparedMerge(card.id, card.run.id, candidate, git(f.repo, "rev-parse", "main"));
    assert.throws(() => f.integration.withdraw(f.fresh(card.id)), /reached main/);
    assert.equal(facts(f, card.id).approval, "prepared");
  } finally { await f.close(); }
});

/** A card the agent reviewer approved at its current work. */
function agentApproved(f: Fixture) {
  const card = f.reviewed();
  f.board.beginAutoReview(card.id, card.run.id);
  const state = f.integration.reviewState(f.fresh(card.id));
  f.board.finishAutoReview(card.run.id, "approved", "Looks right", state.fingerprint, undefined, "", { work: state.work });
  return card;
}

// Successful, stale and no-longer-approved Approve-all cases are owned by tests/auto-review.test.ts ("Approve all
// merges the agent-approved cards…", "Approve all stops at a card whose work changed…", and "Approve all refuses a
// card whose approval became a hand-off…"). This legacy fingerprint branch has no coverage there.
test("L39: Approve all accepts a matching legacy fingerprint when no reviewed work was stored", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = agentApproved(f);
    f.board.sqlite.prepare("UPDATE auto_review_jobs SET work='' WHERE runId=?").run(card.run.id);
    assert.equal((await f.integration.approveAgentApproved(card.id)).status, "done");
    assert.equal(facts(f, card.id).integrated, true);
  } finally { await f.close(); }
});

// L40 and L41 run through a real agent verdict (`AutoReview.tick` with a fake reviewer). The successful repair merge,
// the refusal of a repair that also changed a file that did not conflict, and the fallback when the settings change
// during the review are pinned end to end in tests/local-conflict-repair.test.ts ("a conflict at Approve on a local
// board starts a conflict-repair run…", "a repair that also changed a file that did not conflict…", "an
// agent-approved repair does not merge when unattended review is turned off…"). The cases below are the ones it lacks.

/** An agent reviewer that answers every review with `verdict`. */
function reviewer(f: Fixture, verdict: object, script = "") {
  const bin = join(f.dir, "fake-reviewer");
  const events = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }), "",
  ].join("\n");
  writeFileSync(bin, `#!/bin/sh\n${script}\ncat <<'EVENTS'\n${events}EVENTS\n`);
  chmodSync(bin, 0o755);
  return new AutoReview(f.board, f.integration, bin);
}

/**
 * A card whose Approve conflicted and whose automatic repair run reached Review, waiting for its agent review: the
 * "agent" merged main into the branch and kept both sides.
 */
async function repaired(f: Fixture) {
  const starts: string[] = [];
  repairsStartedBy(f, starts);
  const card = f.reviewed();
  f.mainChange();
  await assert.rejects(() => f.approve(card.id), IntegrationConflictError);
  const run = f.latest(card.id);
  assert.throws(() => git(card.worktree, ...identity, "merge", "-q", "main"));
  writeFileSync(join(card.worktree, "README.md"), "main change\ncard change\n");
  commit(card.worktree, "Resolve conflict with main");
  f.board.attach(run.id, process.pid, card.worktree);
  f.board.finish(run.id, "review");
  f.integration.recordChangedFiles(f.fresh(card.id));
  assert.equal(f.board.repairMergeRun(card.id), run.id);
  assert.equal(f.fresh(card.id).reviewWait, "agent_review");
  return { ...card, run: f.board.getRun(run.id)!, starts };
}

test("L40: an agent-approved run that is not a repair has no record, so it waits for Approve and nothing is noted", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = f.reviewed(), main = git(f.repo, "rev-parse", "main"), before = f.notes(card.id);
    await reviewer(f, { verdict: "approve", reason: "Looks right" }).tick();
    assert.equal(f.board.getAutoReviewJob(card.run.id)?.state, "approved");
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: null, integrated: false, reviewWait: null, reviewAction: "agent_approved" });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    assert.deepEqual(f.notes(card.id), before);
  } finally { await f.close(); }
});

test("L41: an approved repair with checks for a person keeps the approval as advice and spends the repair record", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = await repaired(f), main = git(f.repo, "rev-parse", "main");
    await reviewer(f, { verdict: "approve", reason: "The resolution keeps both sides", humanChecks: ["Open the README and read both lines"] }).tick();
    assert.equal(f.board.getAutoReviewJob(card.run.id)?.state, "approved", "the agent approval stands as advice");
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: null, integrated: false, reviewWait: null, reviewAction: "agent_approved" });
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    assert.equal(f.board.repairMergeRun(card.id), null, "the record is spent, so only Approve merges this run");
    assert.match(f.notes(card.id).at(-1)!, /listed checks only a person can do, so it waits in Review for your Approve/);
    // The person's Approve still merges it.
    assert.equal((await f.approve(card.id)).status, "done");
  } finally { await f.close(); }
});

test("L41: a new conflict during an approved repair's merge goes to L37, which binds a fresh repair record to the next repair run", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = await repaired(f);
    const main = git(f.repo, "rev-parse", "main"), notes = f.notes(card.id).length;
    // #220 pins the review's main before the reviewer starts. Move it afterwards to reach the merge-time conflict.
    const moveMain = `printf 'main changed again\\n' > '${join(f.repo, "README.md")}'\ngit -C '${f.repo}' add README.md\ngit -C '${f.repo}' ${identity.join(" ")} commit -qm 'main changed again'`;
    await reviewer(f, { verdict: "approve", reason: "The resolution keeps both sides" }, moveMain).tick();
    assert.equal(f.board.getAutoReviewJob(card.run.id)?.state, "approved", "not merged");
    const movedMain = git(f.repo, "rev-parse", "main");
    assert.notEqual(movedMain, main, "the reviewer moved main after its base was pinned");
    assert.equal(git(f.repo, "rev-parse", "main"), movedMain, "Topiary added no merge");
    assert.equal(card.starts.length, 2, "a second repair started");
    const next = f.latest(card.id);
    assert.notEqual(next.id, card.run.id);
    assert.equal(next.ciFix, 2);
    assert.equal(f.fresh(card.id).status, "running");
    assert.equal(f.fresh(card.id).conflictRepairs, 2);
    assert.equal(f.board.repairMergeRun(card.id), next.id, "the next repair may merge without Approve too");
    assert.ok(!f.notes(card.id).slice(notes).some(note => note.includes("waits in Review for your Approve")));
  } finally { await f.close(); }
});

test("L41: a new conflict during an approved repair's merge at the repair cap creates no fresh record and starts nothing", async t => {
  const f = fixture(t, { autoReview: true });
  try {
    const card = await repaired(f);
    // Two more rounds were spent elsewhere, so this repair was the last one allowed.
    for (let round = 1; round < loopGuards.localConflictRepairs; round++) f.board.recordConflictRepair(card.id, `elsewhere-${round}`, "head", ["README.md"], "elsewhere");
    f.board.clearCiFeedback(card.id);
    f.board.clearMergeFailure(card.id);
    const moveMain = `printf 'main changed again\\n' > '${join(f.repo, "README.md")}'\ngit -C '${f.repo}' add README.md\ngit -C '${f.repo}' ${identity.join(" ")} commit -qm 'main changed again'`;
    await reviewer(f, { verdict: "approve", reason: "The resolution keeps both sides" }, moveMain).tick();
    assert.equal(card.starts.length, 1, "no further repair");
    assert.equal(f.board.repairMergeRun(card.id), null);
    assert.equal(f.board.takeRepairMerge(card.id), undefined, "no fresh record: the next merge needs Approve");
    assert.match(f.fresh(card.id).conflictRepairKey ?? "", /!$/);
    assert.deepEqual(facts(f, card.id), { status: "review", approval: null, mergeFailure: ["README.md"], integrated: false, reviewWait: null, reviewAction: null });
  } finally { await f.close(); }
});

test("L42: dismissing a conflict has no stage guard and cancels a queued repair, but keeps a prepared approval", async t => {
  const f = fixture(t);
  try {
    const failed = f.reviewed();
    const retry = f.board.claim(failed.id);
    f.board.attach(retry.id, process.pid, failed.worktree);
    f.board.finish(retry.id, "failed", "Pi failed");
    f.board.recordMergeFailure(failed.id, ["README.md"], "conflict on a Failed card");
    f.board.clearMergeFailure(failed.id);
    assert.equal(f.fresh(failed.id).status, "failed");
    assert.equal(f.board.getMergeFailure(failed.id), undefined);

    const prepared = preparedOffMain(f);
    f.mainChange();
    await assert.rejects(() => f.approve(prepared.id), IntegrationConflictError);
    const approval = f.board.getApproval(prepared.id);
    assert.equal(approval?.preparedHead, git(prepared.worktree, "rev-parse", "HEAD"));
    f.board.clearMergeFailure(prepared.id);
    assert.deepEqual(f.board.getApproval(prepared.id), approval, "dismissal does not cancel the prepared retry");
    assert.equal(f.board.getCiFeedback(prepared.id), undefined);
    assert.equal(f.board.getMergeFailure(prepared.id), undefined);

    f.integration.startConflictRepair = () => { throw new RunLimitError("at the limit"); };
    const queued = f.reviewed();
    f.mainChange("main changed again\n");
    await assert.rejects(() => f.approve(queued.id), IntegrationConflictError);
    assert.equal(f.fresh(queued.id).reviewWait, "rerun_queued");
    f.board.clearMergeFailure(queued.id);
    assert.equal(f.board.getMergeFailure(queued.id), undefined);
    assert.equal(f.board.getCiFeedback(queued.id), undefined);
    assert.equal(f.fresh(queued.id).reviewWait, null);
    assert.equal(f.board.isStartQueued(queued.id), false);
  } finally { await f.close(); }
});

test("L43: a merge commit made outside Topiary moves a Review or Failed card to done.merged_external", async t => {
  const f = fixture(t);
  try {
    const review = f.reviewed();
    const failed = f.reviewed("failed card change\n", "Failed card");
    // The failed card's work is in a different file, so both merge cleanly.
    writeFileSync(join(failed.worktree, "README.md"), "original\n");
    writeFileSync(join(failed.worktree, "failed.txt"), "failed card work\n");
    const second = f.board.claim(failed.id);
    f.board.attach(second.id, process.pid, failed.worktree);
    f.board.finish(second.id, "failed", "Pi failed");
    assert.equal(f.fresh(failed.id).status, "failed");
    for (const card of [review, failed]) git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", commitWork(card.worktree));
    await f.integration.reconcileExternallyMerged();
    for (const card of [review, failed]) {
      assert.deepEqual(facts(f, card.id), { status: "done", approval: null, mergeFailure: null, integrated: true, reviewWait: null, reviewAction: null });
      assert.match(f.board.listCardEvents(card.id).filter(item => item.toStatus).at(-1)!.reason, /^Merged outside Topiary; [0-9a-f]{7} contains this card's work$/);
    }
  } finally { await f.close(); }
});

test("L43: a fast-forward, a pending approval, a dirty worktree, a pull-request board or an archived board is not reconciled", async t => {
  const f = fixture(t);
  try {
    const forwarded = f.reviewed();
    git(f.repo, "merge", "-q", "--ff-only", commitWork(forwarded.worktree));
    const pending = f.reviewed("pending change\n");
    const candidate = commitWork(pending.worktree);
    f.board.recordApproval(pending.id, pending.run.id, candidate);
    git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", "-X", "theirs", candidate);
    const dirty = f.reviewed("dirty change\n");
    git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", "-X", "theirs", commitWork(dirty.worktree));
    writeFileSync(join(dirty.worktree, "notes.txt"), "uncommitted\n");
    await f.integration.reconcileExternallyMerged();
    for (const card of [forwarded, pending, dirty]) assert.equal(f.fresh(card.id).status, "review");

    writeFileSync(join(dirty.worktree, "notes.txt"), "notes\n");
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/example/repo");
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    await f.integration.reconcileExternallyMerged();
    assert.equal(f.fresh(dirty.id).status, "review", "a clean worktree on a pull-request board is not a candidate");
    f.board.setIntegration(f.repoBoard.id, "local");
    f.board.archiveBoard(f.repoBoard.id);
    await f.integration.reconcileExternallyMerged();
    assert.equal(f.fresh(dirty.id).status, "review", "nor on an archived board");
    f.board.addRepo(f.repo);
    await f.integration.reconcileExternallyMerged();
    assert.equal(f.fresh(dirty.id).status, "done", "the same card back on a local board is");
  } finally { await f.close(); }
});

test("L43: reconciliation requires the latest run's status to match and the original card branch", async t => {
  const f = fixture(t);
  t.mock.method(console, "error", () => {});
  try {
    const mismatched = f.reviewed("mismatched run\n");
    f.board.sqlite.prepare("UPDATE runs SET status='failed' WHERE id=?").run(mismatched.run.id);
    const detached = f.reviewed("detached work\n");
    git(detached.worktree, "checkout", "-q", "--detach");
    for (const card of [mismatched, detached]) git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", "-X", "theirs", commitWork(card.worktree));
    await f.integration.reconcileExternallyMerged();
    for (const card of [mismatched, detached]) {
      assert.equal(f.fresh(card.id).status, "review");
      assert.equal(f.board.wasIntegrated(card.id), false);
    }
  } finally { await f.close(); }
});

test("L43: recordExternalIntegration refuses a run that is not the latest or a pending approval", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed(), candidate = commitWork(card.worktree);
    assert.throws(() => f.board.recordExternalIntegration(card.id, "another-run", candidate, candidate), /Card changed during external merge reconciliation/);
    f.board.recordApproval(card.id, card.run.id, candidate);
    assert.throws(() => f.board.recordExternalIntegration(card.id, card.run.id, candidate, candidate), /Card changed/);
    f.board.cancelApproval(card.id, card.run.id);
    assert.equal(f.board.recordExternalIntegration(card.id, card.run.id, candidate, candidate).status, "done");
  } finally { await f.close(); }
});

test("L43: a card merged locally, reopened and run again is never reconciled, even when its new run's work is merged by hand", async t => {
  const f = fixture(t);
  try {
    const card = f.reviewed();
    assert.equal((await f.approve(card.id)).status, "done");
    // L71: an integrated card reopens to Ready, then a new run reaches Review in the same worktree.
    assert.equal(f.board.setStatus(card.id, "ready").status, "ready");
    writeFileSync(join(card.worktree, "notes.txt"), "second run\n");
    const second = f.runToReview(card.id, card.worktree, null);
    const candidate = commitWork(card.worktree);
    git(f.repo, ...identity, "merge", "-q", "--no-ff", "--no-edit", candidate);
    assert.equal(f.board.getApproval(card.id), undefined);
    assert.ok(f.board.listExternalMergeCandidates().some(item => item.card.id === card.id), "the latest run is a candidate");
    await f.integration.reconcileExternallyMerged();
    assert.equal(f.fresh(card.id).status, "review");
    assert.throws(() => f.board.recordExternalIntegration(card.id, second.id, candidate, git(f.repo, "rev-parse", "main")), /Card changed during external merge reconciliation/);
  } finally { await f.close(); }
});
