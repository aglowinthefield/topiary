// Lifecycle plan subtask m6 (docs/lifecycle.md, "Automatic PR feedback" and "Retry of stored feedback"): the feedback
// writers and their cursors moved into the lifecycle owner. A sync's write checks what it read (P5), and a retry of
// stored feedback starts only while that very row still holds, which its claim then takes (P11).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubSync } from "../server/github.js";
import { Worker } from "../server/worker.js";
import type { FeedbackRef } from "../server/lifecycle.js";
import type { Card } from "../server/board.js";
import { approve, commitArgs, conflictingPr, fixture, git, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";

const done = () => new Date(Date.now() - 1000).toISOString();
const lint = () => ({ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done(), completedAt: done(), detailsUrl: "https://ci.example/lint" });
const ref = (f: Fixture, cardId: string) => f.board.lifecycle.facts(cardId)!.feedbackRef!;
const noted = (f: Fixture, cardId: string, pattern: RegExp) => f.board.listCardEvents(cardId).some(event => pattern.test(event.reason));

/** A card in Review on a run made without Pi or Git, for rows that only touch the board. */
function boardOnlyCard(f: Fixture) {
  const card = f.board.createCard({ title: "Board only", body: "b", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  return { card, run: reviewRun(f, card.id) };
}
function reviewRun(f: Fixture, cardId: string) {
  const run = f.board.claim(cardId);
  f.board.attach(run.id, process.pid, join(f.dir, "none", cardId));
  f.board.finish(run.id, "review");
  return f.board.getRun(run.id)!;
}
const rework = (feedback: FeedbackRef) => ({ kind: "rework" as const, why: "to fix failing CI on the pull request", feedback });

test("m6: a rework's claim takes exactly the stored row it was started for, and refuses one that changed (P11)", () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed");
    const stored = ref(f, card.id);
    assert.equal(stored.source, "ci");

    // Superseded by a newer head, a different source, a new run, or a new PR link: the claim refuses and keeps the row.
    const stale: FeedbackRef[] = [{ ...stored, headSha: "b".repeat(40) }, { ...stored, source: "comment" }, { ...stored, runId: "other-run" }, { ...stored, prNumber: 7 }];
    for (const feedback of stale) {
      assert.throws(() => f.board.claim(card.id, rework(feedback)), /feedback this run was for changed/);
      assert.equal(f.board.getCiFeedback(card.id)?.source, "ci", "a refused claim takes nothing");
    }
    assert.equal(f.board.listRuns(card.id).length, 1, "and starts no run");

    const run = f.board.claim(card.id, rework(stored));
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the claim consumed the row");
    assert.equal(f.board.getRun(run.id)!.ciFix, 1);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "the claim does not charge the round again");
  } finally { f.cleanup(); }
});

test("m6: a sync's feedback names the PR it judged, so the same pass linking that PR keeps it current; an override does not", () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    const read = f.board.lifecycle.linkRead(card.id)!, pr = { number: 100, url: "https://github.com/acme/widgets/pull/100" };
    f.board.recordCommentRequests(card.id, "a".repeat(40), "[]", new Date().toISOString(), { read, pr });
    const stored = ref(f, card.id);
    assert.equal(stored.prNumber, 100, "judged on #100 before the card recorded it");
    f.board.recordPullRequest(card.id, { ...pr, state: "OPEN", headRefOid: "a".repeat(40), checks: null }, read);
    assert.equal(f.board.getCard(card.id)!.prNumber, 100);

    const run = f.board.claim(card.id, rework(stored));
    assert.equal(f.board.getRun(run.id)!.ciFix, 0, "a request run is not an automatic fix");
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    f.board.finish(run.id, "review");

    f.board.recordCommentRequests(card.id, "a".repeat(40), "[]", new Date().toISOString());
    const next = ref(f, card.id);
    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/100");
    assert.throws(() => f.board.claim(card.id, rework(next)), /feedback this run was for changed/, "an override takes the card out of automatic feedback");
    f.board.setPullRequestOverride(card.id, "");
    assert.throws(() => f.board.claim(card.id, rework(next)), /feedback this run was for changed/, "and clearing it unlinks the PR the row was for");
  } finally { f.cleanup(); }
});

test("m6: dropping stored feedback gives its reserved round back once, and leaves newer feedback alone", () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed");
    const ci = ref(f, card.id);
    f.board.lifecycle.apply(card.id, { type: "drop-feedback", ref: ci, note: "Dropped for the test" });
    f.board.lifecycle.apply(card.id, { type: "drop-feedback", ref: ci, note: "Dropped twice" });
    assert.deepEqual([f.board.getCard(card.id)!.ciReworks, f.board.getCard(card.id)!.ciReworkSha], [0, null], "one round given back, not two");
    assert.ok(noted(f, card.id, /Dropped for the test/));
    assert.ok(!noted(f, card.id, /Dropped twice/), "a drop of a row already gone says nothing");

    f.board.recordConflictRepair(card.id, "b".repeat(40), "b".repeat(40), ["README.md"], "conflict");
    const conflict = ref(f, card.id);
    f.board.recordCiFailure(card.id, "c".repeat(40), "newer failure");
    f.board.lifecycle.apply(card.id, { type: "drop-feedback", ref: conflict });
    assert.equal(f.board.getCiFeedback(card.id)?.headSha, "c".repeat(40), "the newer row stays");
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 1, "and the replaced conflict's round stays counted");

    f.board.recordConflictRepair(card.id, "d".repeat(40), "d".repeat(40), ["README.md"], "conflict");
    f.board.lifecycle.apply(card.id, { type: "drop-feedback", ref: ref(f, card.id) });
    const after = f.board.getCard(card.id)!;
    assert.deepEqual([after.conflictRepairs, after.conflictRepairKey, f.board.getMergeFailure(card.id)], [1, null, undefined], "a dropped conflict gives back its round and key");
  } finally { f.cleanup(); }
});

test("m6: a sync's feedback write is dropped when the card changed since the sync read it, or a push holds it (P5)", () => {
  const f = fixture();
  try {
    const { card } = boardOnlyCard(f);
    const read = f.board.lifecycle.linkRead(card.id)!, pr = { number: 100, url: "https://github.com/acme/widgets/pull/100" };
    reviewRun(f, card.id);
    assert.throws(() => f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed", { read, pr }), /changed since GitHub sync read it/);
    assert.throws(() => f.board.markCommentsSeen(card.id, new Date().toISOString(), { read, pr }), /changed since GitHub sync read it/);
    const after = f.board.getCard(card.id)!;
    assert.deepEqual([after.ciReworks, after.ciReworkSha, after.prCommentsSeen, f.board.getCiFeedback(card.id)], [0, null, null, undefined], "nothing was written");

    const current = { read: f.board.lifecycle.linkRead(card.id)!, pr };
    const op = f.board.lifecycle.begin(card.id, "push");
    try { assert.throws(() => f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed", current), /changed since GitHub sync read it/); }
    finally { f.board.lifecycle.end(op); }
    f.board.recordCiFailure(card.id, "a".repeat(40), "lint failed", current);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "the same read applies once nothing holds the card");
  } finally { f.cleanup(); }
});

test("m6: a stored CI failure whose card ran again since is dropped with a note, and the new run is judged afresh (P11)", async () => {
  const f = fixture();
  const started: string[] = [];
  let refuse = true;
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => {
    if (refuse) throw new Error("Repository is at its 1-run concurrency limit");
    started.push(card.id);
  });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "ci", "the refused first start kept the failure");

    // A person's attempt reached Review on the same worktree, changing nothing: the failure was for the attempt before.
    const run = f.board.claim(card.id);
    f.board.attach(run.id, process.pid, join(f.data, "worktrees", card.id));
    f.board.finish(run.id, "review");
    assert.equal(f.board.getCiFeedback(card.id)?.headSha, head, "a person's start leaves the failure waiting");

    refuse = false;
    await sync.syncBoard(f.repoBoard.id);
    assert.ok(noted(f, card.id, /dropped the CI failures .* the card ran again since/));
    // The new run's failure at the same head is a first admission: stored for that run, its round charged once.
    assert.deepEqual(started, [card.id]);
    assert.equal(ref(f, card.id).runId, run.id);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1);
  } finally { f.cleanup(); }
});

test("m6: a rework the worker starts takes its feedback at the claim, and one that fails before Pi gives it back", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const worker = new Worker(f.board, f.data, f.fakePi);
    f.board.recordCiFailure(card.id, head, "FAILED lint: SENTINEL");
    const fix = worker.start(f.board.getCard(card.id)!, rework(ref(f, card.id)));
    assert.equal(f.board.getCiFeedback(card.id), undefined, "taken when the run was claimed");
    assert.equal(fix.ciFix, 1);
    await waitForRun(f.board, fix.id);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "a run that reached Pi keeps what it took");

    // A plain file where the card worktree would go, so the run fails before Pi starts.
    const again = f.board.getCard(card.id)!;
    f.board.recordCiFailure(card.id, git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD"), "FAILED lint: SENTINEL");
    mkdirSync(join(f.dir, "elsewhere", "worktrees"), { recursive: true });
    writeFileSync(join(f.dir, "elsewhere", "worktrees", card.id), "not a worktree\n");
    const failed = new Worker(f.board, join(f.dir, "elsewhere"), f.fakePi).start(again, rework(ref(f, card.id)));
    assert.equal(f.board.getRun(failed.id)!.status, "failed");
    assert.equal(f.board.getCiFeedback(card.id)?.failures, "FAILED lint: SENTINEL", "given back for the next run");
  } finally { f.cleanup(); }
});

/** A sync whose rework callback records each start, and throws while `refuse` is set (a board at its run limit). */
function recordingSync(f: Fixture) {
  const state = { started: [] as string[], refuse: true };
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => {
    if (state.refuse) throw new Error("Repository is at its 1-run concurrency limit");
    state.started.push(card.id);
  });
  return { sync, state };
}
/** Pushes a new commit B to the card's PR branch from its worktree; `follow` leaves the worktree at B, else back at A. */
function moveHead(f: Fixture, cardId: string, follow: boolean) {
  const worktree = join(f.data, "worktrees", cardId), a = git(worktree, "rev-parse", "HEAD");
  writeFileSync(join(worktree, "later.txt"), "pushed by someone\n"); git(worktree, "add", "later.txt"); git(worktree, ...commitArgs, "later push");
  const b = git(worktree, "rev-parse", "HEAD");
  git(worktree, "push", "-q", "origin", `HEAD:refs/heads/topiary/${cardId}`);
  if (!follow) git(worktree, "reset", "-q", "--hard", a);
  return b;
}

for (const follow of [true, false]) {
  test(`m6: CI feedback left at head A is dropped once the PR moves to B, with the worktree ${follow ? "at B" : "still at A"} (P11)`, async () => {
    const f = fixture();
    const { sync, state } = recordingSync(f);
    try {
      const card = await reviewedCard(f);
      await approve(f, card.id);
      const [pr] = f.prs(), a = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
      f.setPrs([{ ...pr, headRefOid: a, statusCheckRollup: [lint()] }]);
      await sync.syncBoard(f.repoBoard.id);
      assert.deepEqual([f.board.getCiFeedback(card.id)?.headSha, f.board.getCard(card.id)!.ciReworks], [a, 1], "the refused start kept A's failure");

      const b = moveHead(f, card.id, follow);
      f.setPrs([{ ...pr, headRefOid: b, statusCheckRollup: [lint()] }]);
      state.refuse = false;
      await sync.syncBoard(f.repoBoard.id);
      const after = f.board.getCard(card.id)!;
      assert.ok(noted(f, card.id, new RegExp(`dropped the CI failures at ${a.slice(0, 12)} .* head moved to ${b.slice(0, 12)}`)));
      if (follow) {
        assert.deepEqual(state.started, [card.id], "B is admitted afresh");
        assert.deepEqual([f.board.getCiFeedback(card.id)?.headSha, after.ciReworks, after.ciReworkSha], [b, 1, b], "and charged once, not twice");
      } else {
        assert.deepEqual(state.started, []);
        assert.deepEqual([f.board.getCiFeedback(card.id), after.ciReworks, after.ciReworkSha], [undefined, 0, null], "nothing stale is left to block later feedback");
      }
    } finally { f.cleanup(); }
  });

  test(`m6: conflict feedback left at head A is dropped once the PR moves to B, with the worktree ${follow ? "at B" : "still at A"} (P11)`, async () => {
    const f = fixture();
    const { sync, state } = recordingSync(f);
    try {
      const { card, pr, pushed: a } = await conflictingPr(f, "feature.txt", "main version\n");
      await sync.syncBoard(f.repoBoard.id);
      assert.deepEqual([f.board.getCiFeedback(card.id)?.source, f.board.getCard(card.id)!.conflictRepairs], ["conflict", 1], "the refused start kept A's conflict");

      const b = moveHead(f, card.id, follow);
      f.setPrs([{ ...pr, headRefOid: b, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
      state.refuse = false;
      await sync.syncBoard(f.repoBoard.id);
      const after = f.board.getCard(card.id)!;
      assert.ok(noted(f, card.id, new RegExp(`dropped the conflict at ${a.slice(0, 12)} .* head moved to ${b.slice(0, 12)}`)));
      if (follow) {
        assert.deepEqual(state.started, [card.id], "B's conflict is admitted afresh");
        assert.deepEqual([f.board.getCiFeedback(card.id)?.headSha, after.conflictRepairs, after.conflictRepairKey], [b, 1, b], "and charged once, not twice");
      } else {
        assert.deepEqual(state.started, []);
        assert.deepEqual([f.board.getCiFeedback(card.id), after.conflictRepairs, after.conflictRepairKey, f.board.getMergeFailure(card.id)], [undefined, 0, null, undefined]);
      }
    } finally { f.cleanup(); }
  });
}

/** Runs `during` at the sync's last await before it judges CI (its conflict check), after it read the card and the PR. */
function beforeCi(sync: GitHubSync, t: { mock: { method: typeof import("node:test").mock.method } }, during: () => unknown) {
  t.mock.method(sync as unknown as { sendBackConflict(): Promise<undefined> }, "sendBackConflict", async () => { during(); return undefined; });
}

const passing = () => ({ ...lint(), conclusion: "SUCCESS" });
const changes: [string, (f: Fixture, cardId: string, head: string) => void][] = [
  ["the card ran again", (f, cardId, head) => {
    const run = f.board.claim(cardId);
    f.board.attach(run.id, process.pid, join(f.data, "worktrees", cardId));
    f.board.finish(run.id, "review");
    f.board.recordCiFailure(cardId, head, "failures for the new run");
  }],
  // Linked by override and back again: the same PR number, but a link the sync did not read.
  ["the PR link changed", (f, cardId) => { f.board.setPullRequestOverride(cardId, "https://github.com/acme/widgets/pull/5"); f.board.setPullRequestOverride(cardId, ""); }],
];
for (const [change, apply] of changes) {
  test(`m6: green checks read before ${change} do not drop the feedback stored since (P5)`, async t => {
    const f = fixture();
    const { sync } = recordingSync(f);
    try {
      const card = await reviewedCard(f);
      await approve(f, card.id);
      const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
      f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [passing()] }]);
      if (change === "the PR link changed") f.board.recordCiFailure(card.id, head, "failures stored before the read");
      const before = f.board.lifecycle.facts(card.id)?.feedbackRef;
      beforeCi(sync, t, () => apply(f, card.id, head));
      await sync.syncBoard(f.repoBoard.id);
      const stored = f.board.lifecycle.facts(card.id)!.feedbackRef;
      assert.ok(stored, "the feedback is still waiting");
      if (change === "the card ran again") assert.notDeepEqual(stored, before, "it is the new run's");
      assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "and its round is still counted");
      assert.ok(!noted(f, card.id, /dropped the CI failures/));
    } finally { f.cleanup(); }
  });
}

test("m6: a retry's drop writes nothing when a push took the card during its worktree check (P5)", async t => {
  const f = fixture();
  const { sync, state } = recordingSync(f);
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: head, statusCheckRollup: [lint()] }]);
    await sync.syncBoard(f.repoBoard.id);
    const stored = f.board.lifecycle.facts(card.id)!.feedbackRef;
    assert.equal(stored?.source, "ci");

    // The retry finds the worktree dirty, but a push holds the card by the time the drop would be written.
    const target = sync as unknown as { worktreeBlock(card: Card, head: string): Promise<string | undefined> };
    let op: ReturnType<typeof f.board.lifecycle.begin> | undefined;
    t.mock.method(target, "worktreeBlock", async () => { op = f.board.lifecycle.begin(card.id, "push"); return "the card's worktree has uncommitted changes"; });
    state.refuse = false;
    try { await sync.syncBoard(f.repoBoard.id); }
    finally { if (op) f.board.lifecycle.end(op); }
    assert.ok(op, "the retry reached its worktree check");
    assert.deepEqual(f.board.lifecycle.facts(card.id)!.feedbackRef, stored, "the row is kept");
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "and its round still counted");
    assert.ok(!noted(f, card.id, /dropped the CI failures/));
    assert.deepEqual(state.started, []);
  } finally { f.cleanup(); }
});
