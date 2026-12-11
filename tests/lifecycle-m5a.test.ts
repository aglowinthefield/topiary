// Lifecycle plan subtask m5a (docs/lifecycle.md, "Observations (m5a, P5)"): a GitHub sync result carries what the
// card looked like when the sync read it, and is dropped when the link, the latest run or the push changed since.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, fixture, git, reviewedCard, type Fixture } from "./github-pr-fixture.js";

const passing = () => ({ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: new Date().toISOString(), completedAt: new Date().toISOString() });

/** Runs `during` once, inside the sync's PR lookup: after the sync read its cards and before GitHub's answer is used. */
function duringLookup(f: Fixture, t: { mock: { method: typeof import("node:test").mock.method } }, during: () => Promise<unknown> | unknown) {
  const original = f.github.cardPullRequests.bind(f.github);
  let ran = false;
  t.mock.method(f.github, "cardPullRequests", async (...args: Parameters<typeof original>) => {
    const answer = await original(...args);
    if (!ran) { ran = true; await during(); }
    return answer;
  });
}

/** A second attempt in Review on the card's worktree, with a change of its own, made without Pi. */
function secondAttempt(f: Fixture, cardId: string) {
  const worktree = join(f.data, "worktrees", cardId);
  const run = f.board.claim(cardId);
  f.board.attach(run.id, process.pid, worktree);
  writeFileSync(join(worktree, "second.txt"), "second attempt\n");
  f.board.finish(run.id, "review");
  return f.board.getRun(run.id)!;
}

test("m5a: a same-PR result read before Topiary pushed a newer head is dropped, and the next sync reads the new head", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const branch = `topiary/${card.id}`, headA = git(f.origin, "rev-parse", branch);
    const run2 = secondAttempt(f, card.id);
    // GitHub reports PR #100 at head A with passing checks; Topiary pushes run 2 as head B while the sync waits on it.
    f.setPrs(f.prs().map(pr => ({ ...pr, headRefOid: headA, statusCheckRollup: [passing()] })));
    duringLookup(f, t, () => approve(f, card.id));
    await f.sync.syncBoard(f.repoBoard.id);
    const pushed = f.board.getCard(card.id)!, headB = git(f.origin, "rev-parse", branch);
    assert.notEqual(headB, headA);
    assert.deepEqual([pushed.prNumber, pushed.prPushedRunId, pushed.prPushedHead], [100, run2.id, headB], "run 2 was pushed to the same PR");
    assert.equal(pushed.prChecks, null, "head A's checks were not written over run 2's push");

    f.setPrs(f.prs().map(pr => ({ ...pr, headRefOid: headB, statusCheckRollup: [passing()] })));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.prChecks, "passing");
  } finally { f.cleanup(); }
});

test("m5a: a result that arrives after the override changed is dropped", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    // #100 closed on GitHub, but the operator links #200 while the sync is waiting for that answer.
    f.setPrs(f.prs().map(pr => ({ ...pr, state: "CLOSED" })));
    const link = "https://github.com/acme/widgets/pull/200";
    duringLookup(f, t, () => f.board.setPullRequestOverride(card.id, link));
    const events = f.board.listCardEvents(card.id).length;
    await f.sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.deepEqual([after.status, after.prOverrideUrl, after.prNumber, after.prState, after.prError], ["review", link, 200, null, null]);
    assert.equal(f.board.listCardEvents(card.id).length, events);
  } finally { f.cleanup(); }
});

// The open m5a question: every sync write compares the same repository, link, run and push generation, and a sync
// result waits out a push or publish in flight. `review.merged_unproven` comes with prMergeUnproven in m5b (P6).
test("m5a: an observation applies only to the repository, link, run and push it was read with, and never during a push", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run1 = f.board.listRuns(card.id)[0];
    const url = "https://github.com/acme/widgets/pull/5";
    const observed = { number: 5, url, state: "OPEN" as const, headRefOid: "a".repeat(40), checks: "failing" };
    const checks = () => f.board.getCard(card.id)!.prChecks;
    const dropped = (change: () => void, why: string) => {
      f.board.sqlite.prepare("UPDATE cards SET prChecks=NULL WHERE id=?").run(card.id);
      const read = f.board.lifecycle.linkRead(card.id)!;
      change();
      f.board.recordPullRequest(card.id, observed, read);
      assert.equal(checks(), null, why);
    };

    // The read still holds: the observation is written, and links the card to the PR it found by branch.
    f.board.recordPullRequest(card.id, observed, f.board.lifecycle.linkRead(card.id)!);
    assert.deepEqual([f.board.getCard(card.id)!.prNumber, checks()], [5, "failing"]);

    dropped(() => f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/6"), "the link changed");
    f.board.setPullRequestOverride(card.id, "");
    f.board.recordPullRequest(card.id, observed);
    dropped(() => f.board.sqlite.prepare("UPDATE cards SET prUrl=? WHERE id=?").run(`${url}/`, card.id), "a new link at the same number");
    dropped(() => f.board.sqlite.prepare("UPDATE cards SET prClosedNumber=4 WHERE id=?").run(card.id), "the closed PR the card ran past changed");
    dropped(() => f.board.recordPullRequestPush(card.id, run1.id, "b".repeat(40)), "Topiary pushed another head");
    // A push recorded at exactly the observed head (an unchanged CI fix counted in the same sync) agrees with it.
    f.board.sqlite.prepare("UPDATE cards SET prChecks=NULL WHERE id=?").run(card.id);
    let read = f.board.lifecycle.linkRead(card.id)!;
    f.board.recordPullRequestPush(card.id, run1.id, null, null, observed.headRefOid);
    f.board.recordPullRequest(card.id, observed, read);
    assert.equal(checks(), "failing", "a push at the observed head keeps the observation");
    dropped(() => f.board.sqlite.prepare("UPDATE cards SET linkGeneration=linkGeneration+1 WHERE id=?").run(card.id), "the link generation moved");
    // The repository: a PR in another repository than the one the card's link or board points at now.
    dropped(() => f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/other"), "the board's repository changed");
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/widgets");
    dropped(() => { const run = f.board.claim(card.id); f.board.attach(run.id, process.pid, join(f.data, "worktrees", card.id)); f.board.finish(run.id, "review"); }, "a newer run");

    // A push holds the card: a sync result is dropped while it runs, and applies again once it ends.
    read = f.board.lifecycle.linkRead(card.id)!;
    const op = f.board.lifecycle.begin(card.id, "push", { runId: f.board.listRuns(card.id)[0].id, source: "operator" });
    try {
      f.board.sqlite.prepare("UPDATE cards SET prChecks=NULL WHERE id=?").run(card.id);
      f.board.recordPullRequest(card.id, observed, read);
      assert.equal(checks(), null, "dropped during a push");
    } finally { f.board.lifecycle.end(op); }
    f.board.recordPullRequest(card.id, observed, read);
    assert.equal(checks(), "failing");
  } finally { f.cleanup(); }
});

/** Every PR lookup fails; `during.next` runs once inside the next failing lookup, after the sync read its cards. */
function failingLookups(f: Fixture, t: { mock: { method: typeof import("node:test").mock.method } }) {
  const during: { next?: () => unknown } = {};
  t.mock.method(f.github, "cardPullRequests", async () => {
    const run = during.next;
    during.next = undefined;
    run?.();
    throw new Error("GitHub is unavailable");
  });
  return during;
}

test("m5a: a failed PR lookup writes no note while a push holds the card, and the next sync's does", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const lookups = failingLookups(f, t);
    let op: ReturnType<typeof f.board.lifecycle.begin> | undefined;
    lookups.next = () => { op = f.board.lifecycle.begin(card.id, "push", { runId: f.board.listRuns(card.id)[0].id, source: "operator" }); };
    try {
      await f.sync.syncBoard(f.repoBoard.id);
      assert.equal(f.board.getCard(card.id)!.prError, null, "the push owns the card meanwhile");
    } finally { if (op) f.board.lifecycle.end(op); }
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /^Could not check the pull request: .*GitHub is unavailable/);
  } finally { f.cleanup(); }
});

test("m5a: a failed PR lookup in a repository the board no longer points at writes no note", async t => {
  const f = fixture();
  try {
    // No PR link and no push yet: only the board's remote names the repository the sync asked.
    const card = await reviewedCard(f);
    assert.deepEqual([card.prNumber, card.prPushedRunId, card.prOverrideUrl], [null, null, null]);
    const lookups = failingLookups(f, t);
    lookups.next = () => f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/other");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.prError, null, "acme/widgets' error is not acme/other's");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /GitHub is unavailable/, "the new repository's own lookup error is written");
  } finally { f.cleanup(); }
});
