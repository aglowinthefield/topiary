import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Integration } from "../server/integration.js";
import { AutoReview } from "../server/auto-review.js";
import { Worker } from "../server/worker.js";
import { GitHubSync, maxCiReworks } from "../server/github.js";
import { loopGuards } from "../server/repo-limits.js";
import type { Card } from "../server/board.js";
import type { MergeProof } from "../server/lifecycle.js";
import { fixture as prFixture, type Fixture, git, commitArgs, approve, externalRow } from "./github-pr-fixture.js";

// Lifecycle plan subtask c4 (docs/lifecycle.md): pins today's behaviour for review on a pull-request board (rows L50 to
// L66) and "Automatic PR feedback". Nothing here changes behaviour. Where an assertion pins a gap a planned change
// closes, the comment names the change (P3, P4, P7) so the subtask that flips it updates the assertion. m6 flipped the
// P11 ones: a retry of stored feedback now starts only from a clean worktree at the PR head.

const done = () => new Date(Date.now() - 1000).toISOString();
const lint = () => ({ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done(), completedAt: done(), detailsUrl: "https://ci.example/lint" });
const worktreeOf = (f: Fixture, cardId: string) => join(f.data, "worktrees", cardId);
const eventCount = (f: Fixture, cardId: string) => f.board.listCardEvents(cardId).length;
const requests = JSON.stringify([{ author: "sam", comment: "/topiary rename it" }]);
const noted = (f: Fixture, cardId: string, pattern: RegExp) => f.board.listCardEvents(cardId).some(event => pattern.test(event.reason));

/**
 * The shared GitHub fixture, plus `finished(runId)`: a promise the board's own run-finished event resolves. The timer is
 * only a ceiling that fails the test; nothing polls.
 */
function fixture() {
  const f = prFixture(), done = new Set<string>(), waiting = new Map<string, () => void>();
  f.board.onRun((event, run) => { if (event === "finished") { done.add(run.id); waiting.get(run.id)?.(); } });
  const finished = (runId: string) => new Promise<void>((resolve, reject) => {
    if (done.has(runId)) { resolve(); return; }
    const ceiling = setTimeout(() => reject(new Error(`Run ${runId} did not finish within 30 s`)), 30_000);
    waiting.set(runId, () => { clearTimeout(ceiling); resolve(); });
  });
  return Object.assign(f, { finished });
}
type C4 = ReturnType<typeof fixture>;

/** Runs the fake Pi on a new card so it reaches Review with an uncommitted feature.txt. */
async function reviewed(f: C4, title = "Add feature") {
  const card = f.board.createCard({ title, body: "Card body text.", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
  await f.finished(run.id);
  assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
  return f.board.getCard(card.id)!;
}

/** A Review card whose work Approve pushed to PR #100, with the PR as the fake GitHub holds it. */
async function pushedCard(f: C4, title = "Add feature") {
  const card = await reviewed(f, title);
  await approve(f, card.id);
  const pr = f.prs().find(item => item.headRefName === `topiary/${card.id}`)!;
  const head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
  return { card: f.board.getCard(card.id)!, pr, head };
}

/** A sync whose rework callback records each start, and throws while `refuse` is set (a board at its run limit). */
function recordingSync(f: Fixture, autoApprove?: (card: Card) => Promise<unknown>) {
  const state = { started: [] as string[], refuse: false };
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => {
    if (state.refuse) throw new Error("Repository is at its 1-run concurrency limit");
    state.started.push(card.id);
  }, autoApprove);
  return { sync, state };
}

/** A Review run made without Pi: claimed, attached to the card worktree, finished. */
function bareRun(f: Fixture, cardId: string, worktree = worktreeOf(f, cardId)) {
  const run = f.board.claim(cardId);
  f.board.attach(run.id, process.pid, worktree);
  f.board.finish(run.id, "review");
  return f.board.getRun(run.id)!;
}

/** A card in Review on a run made without Pi or Git, for rows that only touch the board. */
function boardOnlyCard(f: Fixture, title = "Board only") {
  const card = f.board.createCard({ title, body: "b", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  const run = bareRun(f, card.id, join(f.dir, "none", card.id));
  return { card: f.board.getCard(card.id)!, run };
}

/** Moves the card worktree to a new commit, clean, so its `HEAD` is no longer the PR head. */
function commitAhead(f: Fixture, cardId: string) {
  const worktree = worktreeOf(f, cardId);
  writeFileSync(join(worktree, "ahead.txt"), "ahead\n"); git(worktree, "add", "ahead.txt"); git(worktree, ...commitArgs, "unpushed work");
  assert.equal(git(worktree, "status", "--porcelain"), "");
}

/** main changes `feature.txt` after the card's PR was pushed, so GitHub reports the PR conflicting. */
function conflictWithMain(f: Fixture, pr: ReturnType<Fixture["prs"]>[number], head: string, rollup: unknown[] = []) {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  writeFileSync(join(f.upstream, "feature.txt"), "main version\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "main edits it"); git(f.upstream, "push", "-q", "origin", "main");
  f.setPrs([{ ...pr, headRefOid: head, mergeable: "CONFLICTING", statusCheckRollup: rollup }]);
}

test("c4 L50: the operator's Approve checks the link, comments and fingerprint before the PR lookup, and the fingerprint again after it", async () => {
  const f = fixture();
  try {
    const card = await reviewed(f);
    const integration = new Integration(f.board, f.data);
    const fingerprint = integration.review(card).fingerprint, run = f.board.listRuns(card.id)[0], worktree = worktreeOf(f, card.id);
    const lookups = () => f.calls().filter(call => call[0] === "pr" && call[1] === "list" && call.includes("--head")).length;

    await assert.rejects(integration.openPullRequest(card, "0".repeat(64), f.github), /Work changed since review/);
    const draft = f.board.addReviewComment(card.id, run.id, fingerprint, "", 0, "context", "", "Rename it");
    await assert.rejects(integration.openPullRequest(card, fingerprint, f.github), /Submit or remove draft review comments/);
    f.board.deleteReviewComment(card.id, draft.id);
    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/5");
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /linked to https:\/\/github.com\/acme\/widgets\/pull\/5/);
    f.board.setPullRequestOverride(card.id, "");
    assert.equal(lookups(), 0, "each refusal comes before GitHub is asked for the PR");

    // A fresh fingerprint check refuses before commitReviewed can stage anything.
    const find = f.github.findByBranch.bind(f.github);
    f.github.findByBranch = async (repo, branch) => { writeFileSync(join(worktree, "late.txt"), "late\n"); return find(repo, branch); };
    try { await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /Work changed since review/); }
    finally { f.github.findByBranch = find; }
    assert.equal(lookups(), 1);
    assert.equal(git(f.origin, "for-each-ref", "refs/heads/topiary"), "", "nothing was pushed");
    assert.equal(f.prs().length, 0);
    assert.match(git(worktree, "status", "--porcelain", "late.txt"), /^\?\? late\.txt$/, "Approve did not stage the unseen edit");
    rmSync(join(worktree, "late.txt")); git(worktree, "reset", "-q");

    f.board.addReviewComment(card.id, run.id, fingerprint, "", 0, "context", "", "Rename it");
    f.board.requestChanges(card.id, run.id, fingerprint);
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /Changes requested/);
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, null);
  } finally { f.cleanup(); }
});

test("c4 L51: an agent approval pushes while its review job is still running, and a deferred dependent update stops the push", async () => {
  const f = fixture();
  const reviewer = join(f.dir, "reviewer");
  const verdict = JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop",
    content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
  writeFileSync(reviewer, `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${verdict}' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(reviewer, 0o755);
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    const card = await reviewed(f);
    const run = f.board.listRuns(card.id)[0];
    assert.equal(card.reviewWait, "agent_review");
    const during: { job?: string; status?: string }[] = [];
    // A parent merging during a review defers the card's update; the review reads the diff after its job starts.
    const integration = new Integration(f.board, f.data), summary = integration.reviewSummary.bind(integration);
    let deferDuringReview: string | undefined;
    integration.reviewSummary = (...args) => { if (args[0].id === deferDuringReview) f.board.deferDependentUpdate(args[0].id, card.id); return summary(...args); };
    const auto = new AutoReview(f.board, integration, reviewer, undefined, async (latest, fingerprint) => {
      during.push({ job: f.board.getAutoReviewJob(run.id)?.state, status: f.board.getCard(latest.id)?.status });
      return integration.openPullRequest(latest, fingerprint, f.github, undefined, "agent-review");
    });
    await auto.tick();
    assert.deepEqual(during, [{ job: "running", status: "review" }], "the push happens inside the review, before its verdict is recorded");
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "pull_request", job.details);
    assert.equal(job.approvedTree, git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}^{tree}`));
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), git(worktreeOf(f, card.id), "rev-parse", "HEAD"), "the approval pushed the real branch to origin");
    assert.equal(f.prs().length, 1);

    // A parent merged during the review: the approval is recorded and no push starts.
    const deferred = await reviewed(f, "Deferred");
    deferDuringReview = deferred.id;
    await auto.tick();
    assert.equal(during.length, 1, "no second push");
    assert.equal(f.board.getAutoReviewJob(f.board.listRuns(deferred.id)[0].id)?.state, "approved");
  } finally { f.cleanup(); }
});

test("c4 L52: an automatic PR is claimed for a run that is not a CI fix, not pushed, and has no link, closed or merged PR, once per run, and holds an agent slot; a PR found by sync does not stop it", async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  try {
    f.board.setAutoPullRequest(f.repoBoard.id, true);
    t.mock.timers.tick(1000);
    const [plain, found, linked, ciFix, pushed, closed, drafted] = ["Plain", "Found", "Linked", "CI fix", "Pushed", "Closed", "Drafted"].map(title => boardOnlyCard(f, title));
    f.board.setPullRequestOverride(linked.card.id, "https://github.com/acme/widgets/pull/5");
    f.board.startCiFix(ciFix.card.id, ciFix.run.id, "ci");
    f.board.recordPullRequestPush(pushed.card.id, pushed.run.id, null);
    f.board.sqlite.prepare("UPDATE cards SET prClosedNumber=9 WHERE id=?").run(closed.card.id);
    f.board.addReviewComment(drafted.card.id, drafted.run.id, "f".repeat(64), "", 0, "context", "", "Wait");
    for (const item of [linked, ciFix, pushed, closed, drafted]) assert.equal(f.board.claimAutoPullRequest(item.card.id, item.run.id), false, item.card.title);

    const before = f.board.machineCapacity().active;
    assert.equal(f.board.claimAutoPullRequest(plain.card.id, plain.run.id), true);
    assert.equal(f.board.machineCapacity().active, before + 1, "the claim holds an agent slot");
    assert.equal(f.board.claimAutoPullRequest(plain.card.id, plain.run.id), false, "a run is tried once");
    f.board.finishAutoPullRequest(plain.run.id);
    assert.equal(f.board.machineCapacity().active, before);
    assert.equal(f.board.claimAutoPullRequest(plain.card.id, plain.run.id), false, "still tried once after the slot is freed");

    // A merged PR still waiting for origin/main (review.github) takes no more pushes.
    const merged = boardOnlyCard(f, "Merged");
    f.board.recordPullRequest(merged.card.id, { number: 8, url: "https://github.com/acme/widgets/pull/8", state: "MERGED", error: "Merged on GitHub; waiting for abc to reach origin/main" });
    assert.equal(f.board.getCard(merged.card.id)!.reviewWait, "github");
    assert.equal(f.board.claimAutoPullRequest(merged.card.id, merged.run.id), false);

    // An open PR that sync found on the card's branch is not a push record, so it does not stop the claim.
    f.board.recordPullRequest(found.card.id, { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN" });
    assert.equal(f.board.claimAutoPullRequest(found.card.id, found.run.id), true);
    f.board.finishAutoPullRequest(found.run.id);
  } finally { f.cleanup(); }
});

test("c4 L53 and L54: a CI fix that changed nothing counts as pushed past every gate; a changed one waits on each gate, and its push comes before any send-back", async () => {
  const f = fixture();
  const approved: string[] = [];
  const { sync, state } = recordingSync(f, async card => { approved.push(card.id); });
  try {
    const { card, pr, head } = await pushedCard(f);
    const worktree = worktreeOf(f, card.id), fingerprint = "f".repeat(64);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [] }]);

    // L54: the worktree is still the PR head and clean, so the run counts as pushed whatever would hold a changed fix.
    // Each case is a new unchanged fix run with that one condition and nothing else in the way.
    const said = () => f.comments().filter(item => /made no change, so nothing was pushed/.test(item.body)).length;
    let unchanged = f.board.listRuns(card.id)[0];
    const cases: [string, GitHubSync, (runId: string) => () => void][] = [
      ["no push callback", f.sync, () => () => {}],
      ["a draft comment", sync, runId => { const draft = f.board.addReviewComment(card.id, runId, fingerprint, "", 0, "context", "", "Hold on"); return () => f.board.deleteReviewComment(card.id, draft.id); }],
      ["an approval in progress", sync, runId => { f.board.recordApproval(card.id, runId, head); return () => f.board.cancelApproval(card.id, runId); }],
      ["requested changes", sync, runId => { f.board.addReviewComment(card.id, runId, fingerprint, "", 0, "context", "", "Rename it"); f.board.requestChanges(card.id, runId, fingerprint); return () => {}; }],
    ];
    for (const [condition, pass, set] of cases) {
      unchanged = bareRun(f, card.id);
      f.board.startCiFix(card.id, unchanged.id, "ci");
      const clear = set(unchanged.id), before = said();
      await pass.syncBoard(f.repoBoard.id);
      assert.equal(f.board.getCard(card.id)!.prPushedRunId, unchanged.id, condition);
      assert.equal(said(), before + 1, condition);
      clear();
    }
    assert.deepEqual(approved, [], "an unchanged fix never reaches the push callback");

    // L53: a fix with new work, and a stored request. The unpushed fix leaves the worktree dirty, so P11 drops the
    // request rather than retry it (see L60).
    const changed = bareRun(f, card.id);
    writeFileSync(join(worktree, "fix.txt"), "fix\n");
    f.board.startCiFix(card.id, changed.id, "ci");
    f.board.recordCommentRequests(card.id, head, requests, new Date().toISOString());
    const gates: [string, () => () => void][] = [
      ["a draft comment", () => { const draft = f.board.addReviewComment(card.id, changed.id, fingerprint, "", 0, "context", "", "Hold on"); return () => f.board.deleteReviewComment(card.id, draft.id); }],
      ["an approval in progress", () => { f.board.recordApproval(card.id, changed.id, head); return () => f.board.cancelApproval(card.id, changed.id); }],
    ];
    for (const [gate, set] of gates) {
      const clear = set();
      await sync.syncBoard(f.repoBoard.id);
      assert.deepEqual(approved, [], `${gate} holds the push`);
      clear();
    }
    assert.deepEqual(state.started, [], "with the push held, no pass retried the stored request");
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the first dropped it");
    assert.ok(f.board.listCardEvents(card.id).some(event => /dropped the pull request requests .* uncommitted changes/.test(event.reason)));

    // With no gate the push runs.
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(approved, [card.id]);
    assert.deepEqual(state.started, []);

    // A sync without the push callback only records what it read: no push, no push error.
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [{ ...lint(), conclusion: "SUCCESS" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual([after.prState, after.prChecks, after.prError, after.prPushedRunId], ["OPEN", "passing", null, unchanged.id]);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), head);

    // Requested changes hold the push too. A request stored again still waits on the unpushed fix (P11).
    f.board.addReviewComment(card.id, changed.id, fingerprint, "", 0, "context", "", "Rename it");
    f.board.requestChanges(card.id, changed.id, fingerprint);
    f.board.recordCommentRequests(card.id, head, requests, new Date().toISOString());
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(approved, [card.id], "requested changes hold the push");
    assert.deepEqual(state.started, []);
    after = f.board.getCard(card.id)!;
    assert.equal(after.prPushedRunId, unchanged.id);
  } finally { f.cleanup(); }
});

test("c4 L55 and L57: a failed PR create leaves the branch pushed and the card unlinked; the next push links the PR for its run; a CI fix's failed push is noted on the card", async () => {
  const f = fixture();
  try {
    const card = await reviewed(f);
    const integration = new Integration(f.board, f.data), run = f.board.listRuns(card.id)[0];
    writeFileSync(join(f.ghDir, "create-error"), "pull request create failed: HTTP 502\n");
    await assert.rejects(integration.openPullRequest(card, integration.review(card).fingerprint, f.github), /HTTP 502/);
    let after = f.board.getCard(card.id)!;
    // The operator's Approve reports the error in its reply and push progress; prError is only written by automatic paths.
    assert.deepEqual([after.status, after.prNumber, after.prPushedRunId, after.prError], ["review", null, null, null]);
    assert.match(integration.pushProgress(card.id)?.error ?? "", /HTTP 502/);
    assert.notEqual(git(f.origin, "for-each-ref", `refs/heads/topiary/${card.id}`), "", "the branch reached origin before the create failed");

    rmSync(join(f.ghDir, "create-error"));
    after = await integration.openPullRequest(after, integration.review(after).fingerprint, f.github);
    assert.deepEqual([after.prNumber, after.prState, after.prPushedRunId, after.reviewWait], [100, "OPEN", run.id, "github"]);
    // L50 checks no wait: Approve again while the card waits on GitHub updates the same PR.
    const previousHead = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    writeFileSync(join(worktreeOf(f, card.id), "repeat.txt"), "changed while waiting on GitHub\n");
    after = await integration.openPullRequest(after, integration.review(after).fingerprint, f.github);
    const repeatedHead = git(worktreeOf(f, card.id), "rev-parse", "HEAD");
    assert.notEqual(repeatedHead, previousHead);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), repeatedHead, "the repeat Approve pushes the new work");
    assert.deepEqual([after.prNumber, after.prPushedRunId, f.prs().length], [100, run.id, 1], "it keeps the same PR");

    // A CI fix's automatic push that throws is noted on the card, and that pass sends nothing back, not even a stored request.
    const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [lint()] }]);
    const fix = bareRun(f, card.id);
    writeFileSync(join(worktreeOf(f, card.id), "fix.txt"), "fix\n");
    f.board.startCiFix(card.id, fix.id, "ci");
    f.board.recordCommentRequests(card.id, head, requests, new Date().toISOString());
    const { sync, state } = recordingSync(f, async () => { throw new Error("GitHub is down"); });
    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    assert.match(f.board.getCard(card.id)!.prError ?? "", /could not push the CI fix: GitHub is down/);
    assert.deepEqual(state.started, []);
  } finally { f.cleanup(); }
});

test("c4 L58: a stored CI failure is retried only from a clean worktree at the PR head, and only for CI feedback (P11)", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    const worktree = worktreeOf(f, card.id);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [lint()] }]);

    // A linked PR gets no automatic feedback. The batched PR query may read comments, but none is sent back.
    f.board.setPullRequestOverride(card.id, pr.url);
    const graphql = () => f.calls().filter(call => call[0] === "api" && call[1] === "graphql" && call.some(arg => arg.includes("reviews(last:"))).length;
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, []);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0);
    f.board.setPullRequestOverride(card.id, "");

    // First admission at the run limit: the comments are read, the round is counted and the failure kept.
    state.refuse = true;
    await sync.syncBoard(f.repoBoard.id);
    assert.ok(graphql() > 0, "unlinked, the same PR's comments are read");
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1);
    assert.equal(f.board.getCard(card.id)!.ciReworkSha, head);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "ci");

    // Another waiting feedback source does not use the CI retry: this refused push starts nothing here.
    const failure = f.board.getCiFeedback(card.id)!;
    f.board.clearCiFeedback(card.id);
    f.board.recordPushFailure(card.id, head, "the pre-push hook said no", "push");
    state.refuse = false;
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, []);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "a retry is not a new round");
    f.board.clearCiFeedback(card.id);
    f.board.restoreCiFeedback(card.id, failure);

    // P11: a dirty worktree stops the retry. The failure is dropped with a note and its round given back.
    writeFileSync(join(worktree, "scratch.txt"), "wip\n");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, []);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.deepEqual([f.board.getCard(card.id)!.ciReworks, f.board.getCard(card.id)!.ciReworkSha], [0, null]);
    assert.ok(noted(f, card.id, /dropped the CI failures .* uncommitted changes/), JSON.stringify(f.board.listCardEvents(card.id).map(e => e.reason)));

    // Clean again, the same head is sent back as a first admission, charged once.
    rmSync(join(worktree, "scratch.txt"));
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1);

    // The fake rework took nothing, so the failure still waits: a clean worktree at another commit stops its retry too.
    commitAhead(f, card.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.ok(noted(f, card.id, /dropped the CI failures .* not the pull request head/));
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0, "no round is charged twice");
  } finally { f.cleanup(); }
});

test("c4 L58: a failure waits for checks still running, but no longer than 10 minutes after it finished", async t => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    const failedAt = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: failedAt });
    const failed = { ...lint(), startedAt: new Date(failedAt - 60_000).toISOString(), completedAt: new Date(failedAt).toISOString() };
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [failed, { name: "test", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" }] }]);

    t.mock.timers.tick(10 * 60_000 - 1);
    await sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual(state.started, [], "one millisecond before the cutoff it still waits");
    assert.deepEqual([after.ciReworks, after.reviewWait], [0, "ci_fix"]);

    t.mock.timers.tick(1);
    await sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.deepEqual(state.started, [card.id], "at the cutoff the failure goes back with the other check still running");
    assert.deepEqual([after.ciReworks, after.ciReworkSha], [1, head]);
  } finally { f.cleanup(); }
});

test("c4 L59: conflict repair waits while CI feedback is stored, and its retry waits for a worktree that is both clean and at the PR head", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    const worktree = worktreeOf(f, card.id);
    conflictWithMain(f, pr, head);

    // Stored CI feedback blocks conflict admission. With no failing checks the sync then drops it as stale (L61).
    f.board.recordCiFailure(card.id, head, "lint failed");
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 0);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.deepEqual(state.started, []);

    state.refuse = true;
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 1);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix");

    state.refuse = false;
    writeFileSync(join(worktree, "scratch.txt"), "wip\n");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [], "a dirty worktree holds the retry");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix", "and the card still shows the fix as coming");
    rmSync(join(worktree, "scratch.txt"));
    commitAhead(f, card.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [], "so does a clean worktree at another commit");
    git(worktree, "reset", "-q", "--hard", head);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 1, "the retry is the same round");
  } finally { f.cleanup(); }
});

test("c4 L53, L54 and L59: an unresolved reviewer handoff holds a changed or unchanged fix, but not an eligible conflict", async () => {
  const f = fixture();
  const approved: string[] = [];
  const { sync, state } = recordingSync(f, async card => { approved.push(card.id); });
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    const handoff = (cardId: string, runId: string) => {
      f.board.beginAutoReview(cardId, runId);
      f.board.finishAutoReview(runId, "needs_human", "A person must decide", "", [{ severity: "major", category: "bug", title: "Check this", why: "It may be wrong.", fix: "Check this", path: "feature.txt" }], "Review findings for a person");
    };
    const { card, pr, head } = await pushedCard(f);
    const originalRun = f.board.listRuns(card.id)[0], worktree = worktreeOf(f, card.id);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [] }]);

    const changed = bareRun(f, card.id);
    writeFileSync(join(worktree, "fix.txt"), "fix\n");
    f.board.startCiFix(card.id, changed.id, "ci");
    handoff(card.id, changed.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(approved, [], "a changed fix does not call the push callback");
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, originalRun.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), head);

    git(worktree, "reset", "-q", "--hard", head);
    const unchanged = bareRun(f, card.id);
    f.board.startCiFix(card.id, unchanged.id, "ci");
    handoff(card.id, unchanged.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, originalRun.id, "an unchanged fix is not recorded as pushed");

    const conflict = await pushedCard(f, "Conflict handed to a person");
    handoff(conflict.card.id, f.board.listRuns(conflict.card.id)[0].id);
    conflictWithMain(f, conflict.pr, conflict.head);
    await sync.syncBoard(f.repoBoard.id);
    // Cards 8320f039 and 45e20de0 sat conflicted behind their hand-offs; merging main in is mechanical.
    assert.equal(f.board.getCard(conflict.card.id)!.conflictRepairs, 1, "a repair round is reserved");
    assert.deepEqual(state.started, [conflict.card.id], "only the conflict run starts");
  } finally { f.cleanup(); }
});

test("c4 L60 and the order: from a clean worktree at the PR head, a new /topiary request goes before an eligible conflict, and the conflict before failing CI", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    const worktree = worktreeOf(f, card.id);
    conflictWithMain(f, pr, head, [lint()]);
    assert.equal(git(worktree, "rev-parse", "HEAD"), head);
    assert.equal(git(worktree, "status", "--porcelain"), "");
    // Topiary already looked at the PR once, so the next trusted request counts.
    f.board.markCommentsSeen(card.id, new Date(Date.now() - 60_000).toISOString());
    writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] }, comments: { nodes: [
      { id: "7", createdAt: new Date().toISOString(), authorAssociation: "MEMBER", author: { login: "sam" }, body: "/topiary rename it" },
    ] } } } } }));

    await sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "comment");
    assert.deepEqual([after.conflictRepairs, after.ciReworks], [0, 0], "the request went first");

    // The run took the request: the conflict, eligible all along, is next, still ahead of the failing CI.
    f.board.clearCiFeedback(card.id);
    await sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.deepEqual(state.started, [card.id, card.id]);
    assert.deepEqual([after.conflictRepairs, after.ciReworks], [1, 0]);

    // With no conflict left, the same head's failing CI goes back too.
    f.board.clearCiFeedback(card.id);
    f.setPrs([{ ...pr, headRefOid: head, mergeable: "MERGEABLE", statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id, card.id, card.id]);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1);
  } finally { f.cleanup(); }
});

test("c4 L60: a stored /topiary request is retried only from a clean worktree at the PR head (P11)", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [] }]);
    f.board.recordCommentRequests(card.id, head, requests, new Date().toISOString());
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id], "clean at the head, the retry starts");

    // P11: a dirty worktree stops it, as it stops a first admission; the request is dropped with a note.
    writeFileSync(join(worktreeOf(f, card.id), "scratch.txt"), "wip\n");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.ok(noted(f, card.id, /dropped the pull request requests .* uncommitted changes\. Ask again/));

    // So does a clean worktree at another commit.
    rmSync(join(worktreeOf(f, card.id), "scratch.txt"));
    f.board.recordCommentRequests(card.id, head, requests, new Date().toISOString());
    commitAhead(f, card.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(state.started, [card.id]);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
  } finally { f.cleanup(); }
});

test("c4 L61: stale failures drop only CI feedback, and uncount its round", async () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed");
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1);
    f.board.dropCiFeedback(card.id);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0);
    assert.equal(f.board.getCard(card.id)!.ciReworkSha, null);

    const kept: [string, () => void][] = [
      ["conflict", () => f.board.recordConflictRepair(card.id, "b".repeat(40), "b".repeat(40), ["x"], "conflict")],
      ["comment", () => f.board.recordCommentRequests(card.id, "b".repeat(40), "[]", new Date().toISOString())],
      ["push", () => f.board.recordPushFailure(card.id, "b".repeat(40), "hook said no", "push")],
    ];
    for (const [source, record] of kept) {
      record();
      f.board.dropCiFeedback(card.id);
      assert.equal(f.board.getCiFeedback(card.id)?.source, source);
    }
  } finally { f.cleanup(); }
});

test("c4 L62: out of CI fixes the card is the person's turn, but out of conflict repairs it still waits on GitHub while checks pass", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const ci = await pushedCard(f, "Out of CI fixes");
    f.board.sqlite.prepare("UPDATE cards SET ciReworks=? WHERE id=?").run(maxCiReworks, ci.card.id);
    f.setPrs([{ ...ci.pr, headRefOid: ci.head, statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    let card = f.board.getCard(ci.card.id)!;
    assert.match(card.prError ?? "", /after 3 automatic fix runs/);
    assert.equal(card.ciReworkSha, ci.head);
    assert.equal(card.reviewWait, null);
    assert.equal(card.reviewAction, null, "failing checks offer no Approve");

    // Answers the open question on L62: the conflict out of repairs keeps reviewWait 'github', so a person's start is refused too.
    const conflict = await pushedCard(f, "Out of repairs");
    f.board.sqlite.prepare("UPDATE cards SET conflictRepairs=? WHERE id=?").run(loopGuards.conflictRepairs, conflict.card.id);
    conflictWithMain(f, conflict.pr, conflict.head, [{ ...lint(), conclusion: "SUCCESS" }]);
    await sync.syncBoard(f.repoBoard.id);
    card = f.board.getCard(conflict.card.id)!;
    assert.match(card.prError ?? "", /a person needs to resolve it/);
    assert.equal(card.conflictRepairKey, `${conflict.head}!`);
    assert.equal(card.prChecks, "passing");
    assert.equal(card.reviewWait, "github");
    assert.deepEqual(state.started, []);
  } finally { f.cleanup(); }
});

test("c4 L63: recordPullRequest overwrites the PR fields on any card, and sync selects attempted Review cards and linked Failed ones", async () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    f.board.recordPullRequest(card.id, { number: 5, url: "https://github.com/acme/widgets/pull/5", state: "OPEN", checks: "failing", error: "x", ciPending: true });
    f.board.recordPullRequest(card.id, { number: 4, url: "https://github.com/acme/widgets/pull/4", state: "CLOSED" });
    const after = f.board.getCard(card.id)!;
    // Observed now, with no earlier read, an older PR still replaces a newer one; m5a (P5) drops a stale sync read.
    // A closed PR now fails the Review card in the same write (L64).
    assert.deepEqual([after.prNumber, after.prState, after.prChecks, after.prCiPending, after.status], [4, "CLOSED", null, 0, "failed"], "an older observation replaces a newer one");
    f.board.sqlite.prepare("UPDATE cards SET status='review' WHERE id=?").run(card.id);

    const ready = f.board.createCard({ title: "Never ran", body: "", repo: f.repo });
    f.board.recordPullRequest(ready.id, { number: 6, url: "https://github.com/acme/widgets/pull/6", state: "MERGED" });
    assert.equal(f.board.getCard(ready.id)!.prState, "MERGED");

    // Sync calls it only for the cards it selects: attempted Review cards, linked or not, and Failed cards only while linked.
    const unlinked = boardOnlyCard(f, "Unlinked review").card;
    const failedLinked = boardOnlyCard(f, "Failed, linked").card, failedUnlinked = boardOnlyCard(f, "Failed, unlinked").card;
    f.board.recordPullRequest(failedLinked.id, { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN" });
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id IN (?, ?)").run(failedLinked.id, failedUnlinked.id);
    const running = f.board.createCard({ title: "Running", body: "", repo: f.repo });
    f.board.setStatus(running.id, "ready");
    f.board.claim(running.id);
    f.board.recordPullRequest(running.id, { number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN" });
    const selected = new Set(f.board.listPullRequestCards(f.repo).map(item => item.id));
    assert.deepEqual([card.id, unlinked.id, failedLinked.id].map(id => selected.has(id)), [true, true, true]);
    assert.deepEqual([failedUnlinked.id, ready.id, running.id].map(id => selected.has(id)), [false, false, false]);
  } finally { f.cleanup(); }
});

test("c4 L64: a closed PR fails only a Review card; a Failed card keeps its stage", async () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    f.board.recordPullRequest(card.id, { number: 5, url: "https://github.com/acme/widgets/pull/5", state: "OPEN" });
    // m5a: one observation records the closed PR and fails the Review card (closePullRequestUnmerged is gone).
    f.board.recordPullRequest(card.id, { number: 5, url: "https://github.com/acme/widgets/pull/5", state: "CLOSED" });
    let after = f.board.getCard(card.id)!;
    assert.equal(after.status, "failed");
    assert.equal(after.prState, "CLOSED");
    assert.match(after.prError ?? "", /^Pull request #5 was closed without merging/);
    assert.match(f.board.listCardEvents(card.id).at(-1)!.reason, /^Pull request closed without merging: Pull request #5/);

    // On a card that is no longer in Review it records the PR state only, with no event.
    const failed = boardOnlyCard(f, "Failed");
    f.board.recordPullRequest(failed.card.id, { number: 6, url: "https://github.com/acme/widgets/pull/6", state: "OPEN" });
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id=?").run(failed.card.id);
    const events = eventCount(f, failed.card.id);
    f.board.recordPullRequest(failed.card.id, { number: 6, url: "https://github.com/acme/widgets/pull/6", state: "CLOSED" });
    after = f.board.getCard(failed.card.id)!;
    assert.deepEqual([after.status, after.prState, after.prError], ["failed", "CLOSED", null]);
    assert.equal(eventCount(f, failed.card.id), events);
  } finally { f.cleanup(); }
});

test("c4 L64 via sync: a closed PR is recorded on a Review or Failed card, fails only the Review one, and is skipped as prClosedNumber only while unlinked", async () => {
  const f = fixture();
  try {
    const { card, pr } = await pushedCard(f);
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id=?").run(card.id);
    let events = eventCount(f, card.id);
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual([after.status, after.prState], ["failed", "CLOSED"], "the Failed card records the closed PR and stays Failed");
    assert.equal(eventCount(f, card.id), events);

    // The card ran past #100 (a rerun sets prClosedNumber and unlinks it): sync leaves it alone.
    f.board.sqlite.prepare("UPDATE cards SET status='review', prClosedNumber=100, prNumber=NULL, prUrl=NULL, prState=NULL WHERE id=?").run(card.id);
    await f.sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.deepEqual([after.status, after.prNumber, after.prState], ["review", null, null]);

    // Linked to #100 again, the same closed PR counts: it is recorded and the Review card fails.
    f.board.sqlite.prepare("UPDATE cards SET prNumber=100 WHERE id=?").run(card.id);
    events = eventCount(f, card.id);
    await f.sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.deepEqual([after.status, after.prState], ["failed", "CLOSED"]);
    assert.equal(eventCount(f, card.id), events + 1);
  } finally { f.cleanup(); }
});

/** L65 as GitHub sync applies it to a merge it proved: Done under the cleanup hold, which this releases straight away. */
function settleMerge(f: Fixture, cardId: string, proof: MergeProof, number = 100) {
  const read = f.board.lifecycle.linkRead(cardId)!, pr = { number, url: `https://github.com/acme/widgets/pull/${number}` };
  f.board.lifecycle.end(f.board.lifecycle.begin(cardId, "cleanup", { merge: { read, pr, mergeCommit: "d".repeat(40), head: "c".repeat(40), proof } }));
  return f.board.getCard(cardId)!;
}
const mergedPr = (f: Fixture, cardId: string) => f.board.recordPullRequest(cardId, { number: 100, url: "https://github.com/acme/widgets/pull/100", state: "MERGED" });

test("c4 L65: a PR merge proved by push names the pushed run as integrated, by content the latest run, from Review or Failed, once", async () => {
  const f = fixture();
  try {
    const { card, run: pushed } = boardOnlyCard(f);
    f.board.recordPullRequestPush(card.id, pushed.id, "a".repeat(40));
    bareRun(f, card.id, join(f.dir, "none", card.id));
    assert.throws(() => f.board.recordPullRequestPush(card.id, pushed.id, "stale"), /run changed while pushing/);
    assert.equal(f.board.getCard(card.id)?.prPushedSha, "a".repeat(40));
    mergedPr(f, card.id);
    const merged = settleMerge(f, card.id, "push");
    assert.equal(merged.status, "done");
    assert.equal(merged.prState, "MERGED");
    assert.equal((externalRow(f, card.id) as { runId?: string } | undefined)?.runId, pushed.id, "P6: the pushed run, not the newer one");
    assert.match(f.board.listCardEvents(card.id).at(-1)!.reason, /merged without attempt 2, which is newer than the attempt Topiary pushed \(attempt 1\)/);
    assert.throws(() => settleMerge(f, card.id, "push"), /Card changed during pull request reconciliation/);

    const failed = boardOnlyCard(f, "Failed");
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id=?").run(failed.card.id);
    mergedPr(f, failed.card.id);
    assert.throws(() => settleMerge(f, failed.card.id, "push"), /Card changed/, "no recorded push names no run");
    assert.equal(settleMerge(f, failed.card.id, "content").status, "done");
    assert.equal((externalRow(f, failed.card.id) as { runId?: string } | undefined)?.runId, failed.run.id);

    const ready = f.board.createCard({ title: "Ready", body: "", repo: f.repo });
    assert.throws(() => settleMerge(f, ready.id, "content"), /Card changed/);
  } finally { f.cleanup(); }
});

test("c4 L66: a PR link is set or cleared on any card but a Done or Archived one, with no event, and keeps the push record", async () => {
  const f = fixture();
  try {
    const url = "https://github.com/acme/widgets/pull/5";
    const triage = f.board.createCard({ title: "Triage", body: "", repo: f.repo, triage: true });
    assert.equal(f.board.setPullRequestOverride(triage.id, url).prNumber, 5);
    const running = f.board.createCard({ title: "Running", body: "", repo: f.repo });
    f.board.setStatus(running.id, "ready");
    f.board.claim(running.id);
    assert.equal(f.board.setPullRequestOverride(running.id, url).prOverrideUrl, url, "a running card can be linked");

    const { card, run } = boardOnlyCard(f);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://example.com/pr/5"), /must look like/);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://github.com/other/repo/pull/5"), /is in other\/repo, but this board's remote is acme\/widgets/);
    f.board.recordPullRequest(card.id, { number: 4, url: "https://github.com/acme/widgets/pull/4", state: "OPEN", checks: "failing", error: "x", ciPending: true });
    f.board.recordPullRequestPush(card.id, run.id, null);
    f.board.sqlite.prepare("UPDATE cards SET prClosedNumber=3 WHERE id=?").run(card.id);
    const events = eventCount(f, card.id);
    let after = f.board.setPullRequestOverride(card.id, url);
    assert.deepEqual([after.prNumber, after.prUrl, after.prState, after.prChecks, after.prError], [5, url, null, null, null]);
    assert.deepEqual([after.prPushedRunId, after.prCiPending, after.prClosedNumber], [run.id, 1, 3], "these are not reset");
    after = f.board.setPullRequestOverride(card.id, "");
    assert.deepEqual([after.prOverrideUrl, after.prNumber, after.prUrl], [null, null, null]);
    assert.equal(eventCount(f, card.id), events);

    f.board.closeReview(card.id);
    assert.throws(() => f.board.setPullRequestOverride(card.id, url), /already Done/);
    f.board.setArchived(f.repo, [card.id], true);
    assert.throws(() => f.board.setPullRequestOverride(card.id, url), /already Done/);
  } finally { f.cleanup(); }
});

test("c4 L56: a refused agent-review push settles its review job and hands the hook output to the next attempt", async () => {
  const f = fixture();
  try {
    const worker = new Worker(f.board, f.data, f.fakePi), integration = new Integration(f.board, f.data);
    integration.startHookFix = (op, hook) => worker.finishHookFailure(op, hook);
    f.board.setAutoReview(f.repoBoard.id, true);
    const card = await reviewed(f), run = f.board.listRuns(card.id)[0];
    f.board.beginAutoReview(card.id, run.id);
    const hook = join(f.repo, ".git", "hooks", "pre-push");
    writeFileSync(hook, "#!/bin/sh\necho 'lint refused the review push' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const fingerprint = integration.reviewFingerprint(card);
    await assert.rejects(integration.openPullRequest(card, fingerprint, f.github), /Agent review is in progress/);
    const next = await integration.openPullRequest(card, fingerprint, f.github, undefined, "agent-review");
    assert.equal(next.status, "running");
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "needs_human");
    assert.match(job.details, /hook refused the push; sent back/);
    const fix = f.board.listRuns(card.id)[0];
    assert.equal(fix.attempt, run.attempt + 1);
    await f.finished(fix.id);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the fix consumed the hook output");
    assert.ok(f.board.listCardEvents(card.id).some(event => /started to fix the failing pre-push hook/.test(event.reason)));
    assert.deepEqual(f.prs(), []);
  } finally { f.cleanup(); }
});


test("c4 automatic PR feedback: a Failed card's failing CI is recorded but stores no feedback, counts no round and sets no pending flag, where a Review card's would", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const { card, pr, head } = await pushedCard(f);
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id=?").run(card.id);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.equal(after.prChecks, "failing", "the check is recorded");
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.deepEqual([after.ciReworks, after.ciReworkSha, after.prCiPending, after.prCommentsSeen], [0, null, 0, null]);
    assert.deepEqual(state.started, []);

    // The same PR on the card back in Review: the failure is stored and counted, the pending flag is set, and a run is asked for.
    f.board.sqlite.prepare("UPDATE cards SET status='review' WHERE id=?").run(card.id);
    await sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.equal(f.board.getCiFeedback(card.id)?.source, "ci");
    assert.deepEqual([after.ciReworks, after.ciReworkSha, after.prCiPending], [1, head, 1]);
    assert.notEqual(after.prCommentsSeen, null);
    assert.deepEqual(state.started, [card.id]);
  } finally { f.cleanup(); }
});

test("c4 L58 to L60: a PR Topiary never pushed gets CI, conflict and /topiary feedback, while the card shows no wait", async () => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    // Someone pushed the card's work to topiary/<id> and opened the PR by hand: no prPushedRunId.
    const card = await reviewed(f), worktree = worktreeOf(f, card.id);
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "pushed by hand"); git(worktree, "push", "-q", "origin", `HEAD:refs/heads/topiary/${card.id}`);
    const head = git(worktree, "rev-parse", "HEAD");
    const pr = { number: 100, url: "https://github.com/acme/widgets/pull/100", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}`, headRefOid: head, isDraft: false };
    f.setPrs([{ ...pr, statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual([after.prNumber, after.prPushedRunId, after.reviewWait], [100, null, null]);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "ci");
    assert.equal(after.ciReworks, 1);
    assert.deepEqual(state.started, [card.id]);

    f.board.clearCiFeedback(card.id);
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "main version\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "main edits it"); git(f.upstream, "push", "-q", "origin", "main");
    f.setPrs([{ ...pr, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict");
    assert.deepEqual([after.conflictRepairs, after.reviewWait], [1, null]);
    assert.deepEqual(state.started, [card.id, card.id]);

    f.board.clearCiFeedback(card.id);
    writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] }, comments: { nodes: [
      { id: "7", createdAt: new Date(Date.parse(after.prCommentsSeen!) + 1000).toISOString(), authorAssociation: "MEMBER", author: { login: "sam" }, body: "/topiary rename it" },
    ] } } } } }));
    await sync.syncBoard(f.repoBoard.id);
    after = f.board.getCard(card.id)!;
    assert.equal(f.board.getCiFeedback(card.id)?.source, "comment");
    assert.equal(after.reviewWait, null);
    assert.deepEqual(state.started, [card.id, card.id, card.id]);
  } finally { f.cleanup(); }
});
