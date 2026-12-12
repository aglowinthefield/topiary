import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoPickup } from "../server/auto-pickup.js";
import { Board } from "../server/board.js";
import { GitHubSync } from "../server/github.js";
import { CommitHookError, Integration } from "../server/integration.js";
import { Readiness } from "../server/readiness.js";
import { addSecret } from "../server/secrets.js";
import { loopGuards } from "../server/repo-limits.js";
import { Worker } from "../server/worker.js";
import { approve, fixture, git, reviewedCard, waitForRun } from "./github-pr-fixture.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("Approve waits for readiness before starting and reviews the work again", async () => {
  const f = fixture();
  const entered = gate(), released = gate();
  let approving: Promise<unknown> | undefined;
  try {
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data);
    const check = integration.checkHooks.bind(integration);
    const readiness = new Readiness(f.board, integration, { draft: async () => { throw new Error("No draft needed"); }, sendBack: () => false });
    // Keep the check in flight until the test releases it.
    integration.checkHooks = async (card, signal, step) => {
      const result = await check(card, signal, step);
      entered.resolve();
      await released.promise;
      return result;
    };
    readiness.prepare(card);
    await entered.promise;
    let checked = false;
    f.github.check = async () => { checked = true; };
    approving = integration.openPullRequest(card, integration.reviewFingerprint(card), f.github, undefined, "operator", () => readiness.passedCommit(card.id));
    void approving.catch(() => {});
    await Promise.resolve();
    assert.equal(checked, false, "Approve must wait before contacting GitHub");
    writeFileSync(join(f.board.listRuns(card.id)[0].worktree!, "later.txt"), "new work\n");
    released.resolve();
    await assert.rejects(approving, /Work changed since review/);
    assert.deepEqual(f.prs(), []);
  } finally { released.resolve(); await approving?.catch(() => {}); f.cleanup(); }
});

test("the hook cap blocks automatic push send-backs but a person can retry Approve", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data), worker = new Worker(f.board, f.data, f.fakePi);
    integration.startHookFix = (op, hook) => worker.finishHookFailure(op, hook);
    // First refusal at readiness, the next at an operator's push. Both spend the same streak.
    const checked = gate();
    integration.checkHooks = async () => { throw new CommitHookError("commit refused", "readiness lint output"); };
    const readiness = new Readiness(f.board, integration, {
      draft: async () => { throw new Error("No draft needed"); },
      sendBack: (_card, error, op) => {
        const result = worker.finishHookFailure(op, { source: "commit", sha: "", output: error.output });
        checked.resolve();
        return result;
      },
    });
    readiness.prepare(card);
    await checked.promise;
    assert.equal(f.board.listRuns(card.id).length, 2);
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    const hook = join(f.repo, ".git", "hooks", "pre-push");
    const secret = "m4a_capped_hook_secret_for_test";
    addSecret(secret);
    writeFileSync(hook, `#!/bin/sh\necho 'cap test hook refused: ${secret}' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const push = (source: "operator" | "auto-pull-request" | "ci-fix") => {
      const fresh = f.board.getCard(card.id)!;
      return integration.openPullRequest(fresh, integration.reviewFingerprint(fresh), f.github, undefined, source);
    };
    assert.equal((await push("operator")).status, "running");
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    for (const source of ["auto-pull-request", "ci-fix"] as const)
      await assert.rejects(push(source), /hook send-back limit/);
    f.board.setAutoReview(f.repoBoard.id, true);
    const reviewed = f.board.listRuns(card.id)[0];
    f.board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2000-01-01' WHERE id=?").run(f.repoBoard.id);
    f.board.beginAutoReview(card.id, reviewed.id);
    const atCap = f.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(atCap, integration.reviewFingerprint(atCap), f.github, undefined, "agent-review"), /hook send-back limit/);
    const reopened = new Board(join(f.dir, "board.sqlite"));
    try {
      const job = reopened.getAutoReviewJob(reviewed.id);
      assert.equal(job?.state, "needs_human");
      assert.match(job?.details ?? "", /cap test hook refused: \[redacted\]/, "the settled review retains redacted output after reopening");
      assert.ok(!job?.details.includes(secret));
      assert.equal(reopened.listRuns(card.id).length, 1 + loopGuards.hookSendBacks);
      assert.equal(reopened.hookSendBacksCapped(card.id), true);
      assert.equal(reopened.getCiFeedback(card.id), undefined, "no automatic fix is queued");
    } finally { reopened.close(); }
    assert.equal((await push("operator")).status, "running", "a person can retry even if the hook refuses again");
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    rmSync(hook);
    assert.equal((await push("operator")).prState, "OPEN");
  } finally { f.cleanup(); }
});

test("one PR push owns the card across Integration instances until its outcome", async () => {
  const f = fixture(), entered = gate(), released = gate();
  let pushing: Promise<unknown> | undefined;
  try {
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data), other = new Integration(f.board, f.data);
    const fingerprint = integration.reviewFingerprint(card);
    const find = f.github.findByBranch.bind(f.github);
    f.github.findByBranch = async (...args) => { entered.resolve(); await released.promise; return find(...args); };
    pushing = integration.openPullRequest(card, fingerprint, f.github, undefined, "auto-pull-request");
    await entered.promise;
    await assert.rejects(other.openPullRequest(card, fingerprint, f.github), /push is in progress/);
    assert.throws(() => f.board.claim(card.id), /push is in progress/);
    assert.throws(() => f.board.closeReview(card.id), /push is in progress/);
    assert.throws(() => f.board.setStatus(card.id, "ready"), /push is in progress/);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/10"), /push is in progress/);
    released.resolve();
    await pushing;
    assert.equal(f.prs().length, 1);
    assert.equal(f.board.getCard(card.id)?.prPushedRunId, f.board.listRuns(card.id)[0].id);
    assert.equal(f.board.closeReview(card.id).status, "done", "the outcome released the slot");
  } finally { released.resolve(); await pushing?.catch(() => {}); f.cleanup(); }
});

test("a run claim aborts readiness and waits for it to stop before starting", async () => {
  const f = fixture(), entered = gate(), aborted = gate(), released = gate();
  let starting: Promise<unknown> | undefined;
  try {
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data), worker = new Worker(f.board, f.data, f.fakePi);
    integration.checkHooks = async (_card, signal) => {
      signal.addEventListener("abort", aborted.resolve, { once: true });
      entered.resolve();
      await released.promise;
      throw new CommitHookError("late refusal after cancellation", "no feedback for the next run");
    };
    const readiness = new Readiness(f.board, integration, {
      draft: async () => { throw new Error("No draft needed"); },
      sendBack: (_card, error, op) => worker.finishHookFailure(op, { source: "commit", sha: "", output: error.output }),
    });
    readiness.prepare(card);
    await entered.promise;
    const claim = worker.startWhenFree(card, { kind: "person" });
    starting = claim;
    await aborted.promise;
    assert.equal(f.board.listRuns(card.id).length, 1, "aborting has not released the worktree");
    released.resolve();
    const run = await claim;
    await waitForRun(f.board, run.id);
    assert.equal(run.attempt, 2);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.equal(f.board.listRuns(card.id).length, 2, "the aborted hook started no extra run");
  } finally { released.resolve(); await starting?.catch(() => {}); f.cleanup(); }
});

for (const source of ["Ready", "requested changes"] as const) {
  test(`automatic pickup of ${source} preempts readiness and claims only after release`, async () => {
    const f = fixture();
    const worker = new Worker(f.board, f.data, f.fakePi), pickup = new AutoPickup(f.board, worker);
    try {
      const card = await reviewedCard(f), run = f.board.listRuns(card.id)[0];
      const readiness = f.board.lifecycle.begin(card.id, "readiness", { runId: run.id });
      if (source === "Ready") {
        f.board.setAutoPickup(f.repoBoard.id, true, 1);
        f.board.setStatus(card.id, "ready");
      } else {
        f.board.addReviewComment(card.id, run.id, "fingerprint", "", 0, "context", "", "Cover the empty case");
        f.board.requestChanges(card.id, run.id, "fingerprint");
        f.board.queueStart(card.id, "requested-changes", { why: "to address the requested changes" });
      }
      const finished = gate();
      f.board.onRun((event, attempt) => {
        if (event === "finished" && attempt.cardId === card.id && attempt.attempt === 2) finished.resolve();
      });
      try {
        pickup.tick();
        pickup.tick();
        if (source === "Ready") assert.equal(f.board.getBoard(f.repoBoard.id)?.autoPickupEnabled, true, "contention must not pause the board");
        else assert.equal(f.board.isStartQueued(card.id), true, "the queue row survives until the claim");
        assert.equal(readiness.signal.aborted, true);
        assert.equal(f.board.listRuns(card.id).length, 1, "the worktree is still held");
      } finally { f.board.lifecycle.end(readiness); }
      await finished.promise;
      assert.equal(f.board.listRuns(card.id).length, 2, "repeated ticks start only one attempt");
      assert.equal(f.board.isStartQueued(card.id), false);
    } finally { await worker.shutdown(); f.cleanup(); }
  });
}

test("Ready pickup checks that it is still enabled after readiness releases the slot", async () => {
  const f = fixture(), worker = new Worker(f.board, f.data, f.fakePi);
  try {
    const card = await reviewedCard(f), run = f.board.listRuns(card.id)[0];
    const readiness = f.board.lifecycle.begin(card.id, "readiness", { runId: run.id }), pickup = new AutoPickup(f.board, worker);
    f.board.setAutoPickup(f.repoBoard.id, true, 1);
    f.board.setStatus(card.id, "ready");
    pickup.tick();
    assert.equal(readiness.signal.aborted, true);
    f.board.setAutoPickup(f.repoBoard.id, false);
    f.board.lifecycle.end(readiness);
    // The pickup registered its continuation on this token before it was released.
    await Promise.resolve();
    assert.equal(f.board.getCard(card.id)?.status, "ready");
    assert.equal(f.board.listRuns(card.id).length, 1);
  } finally { await worker.shutdown(); f.cleanup(); }
});

test("publish keeps the local merge Done and refuses archive or reopen until the outcome", async () => {
  const f = fixture(), entered = gate(), released = gate();
  let publishing: Promise<unknown> | undefined;
  try {
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data);
    const run = f.board.listRuns(card.id)[0];
    git(run.worktree!, "add", "-A");
    git(run.worktree!, "-c", "user.name=Topiary", "-c", "user.email=topiary@example.com", "commit", "-m", "approved work");
    const candidate = git(run.worktree!, "rev-parse", "HEAD");
    f.board.recordApproval(card.id, run.id, candidate);
    f.board.completeApproval(card.id, run.id, candidate);
    f.github.check = async () => { entered.resolve(); await released.promise; };
    const publish = integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    publishing = publish;
    await entered.promise;
    assert.equal(f.board.getCard(card.id)?.locallyMerged, true);
    assert.throws(() => f.board.setArchived(f.repo, [card.id], true), /publish is in progress/);
    assert.throws(() => f.board.setStatus(card.id, "ready"), /publish is in progress/);
    released.resolve();
    const result = await publish;
    assert.equal(result.card.status, "review");
    assert.equal(result.card.prPushedRunId, run.id);
    assert.equal(result.card.locallyMerged, false);
  } finally { released.resolve(); await publishing?.catch(() => {}); f.cleanup(); }
});

test("sync records another card's checks while a CI fix push is in progress", async () => {
  const f = fixture(), entered = gate(), released = gate();
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, undefined, card =>
    integration.openPullRequest(card, integration.reviewFingerprint(card), f.github, undefined, "ci-fix"));
  try {
    const one = await reviewedCard(f, "First card"), two = await reviewedCard(f, "Second card");
    await approve(f, one.id);
    await approve(f, two.id);
    const prs = f.prs(), branch = `topiary/${one.id}`;
    f.setPrs(prs.map(pr => ({ ...pr, headRefOid: git(f.origin, "rev-parse", `refs/heads/${pr.headRefName}`),
      statusCheckRollup: [{ name: "tests", status: "COMPLETED", conclusion: "SUCCESS" }] })));
    const worktree = f.board.listRuns(one.id)[0].worktree!;
    const fix = f.board.claim(one.id);
    f.board.attach(fix.id, process.pid, worktree);
    f.board.startCiFix(one.id, fix.id, "ci");
    f.board.finish(fix.id, "review");
    writeFileSync(join(worktree, "fix.txt"), "the CI fix\n");

    const find = f.github.findByBranch.bind(f.github);
    f.github.findByBranch = async (repo, ref) => {
      if (ref === branch) { entered.resolve(); await released.promise; }
      return find(repo, ref);
    };
    const pass = sync.syncBoard(f.repoBoard.id);
    await entered.promise;
    await pass;
    assert.equal(f.board.getCard(two.id)?.prChecks, "passing");
    assert.notEqual(f.board.getCard(one.id)?.prPushedRunId, fix.id, "the fix is still waiting for GitHub");
    released.resolve();
    await sync.finishCiPushes();
    assert.equal(f.board.getCard(one.id)?.prPushedRunId, fix.id);
  } finally { released.resolve(); await sync.shutdown(); f.cleanup(); }
});
