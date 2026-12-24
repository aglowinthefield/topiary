import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { AutoReview, sendBackReason } from "../server/auto-review.js";
import { worktrunkVersion } from "../server/platform.js";
import { deriveStage } from "../server/lifecycle.js";
import { fixture, type Fixture, git, commitArgs, waitFor, waitForRun, reviewedCard, approve, externalRow } from "./github-pr-fixture.js";

// m5b, P6 in docs/lifecycle.md: GitHub sync settles a merged PR only once a recorded push or the card's clean worktree
// ties it to a run, and its cleanup deletes only work the merged head holds, checking again before it writes.

const worktreeOf = (f: Fixture, cardId: string) => join(f.data, "worktrees", cardId);
const branchTip = (f: Fixture, cardId: string) => {
  try { return git(f.repo, "rev-parse", "--verify", "-q", `refs/heads/topiary/${cardId}`); }
  catch { return undefined; }
};
const merged = (merge: string) => ({ state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, statusCheckRollup: [] });
const stage = (f: Fixture, cardId: string) => deriveStage(f.board.lifecycle.facts(cardId)!).stage;
const lastReason = (f: Fixture, cardId: string) => f.board.listCardEvents(cardId).at(-1)!.reason;
const integrated = (f: Fixture, cardId: string) => (externalRow(f, cardId) as { runId?: string } | undefined)?.runId;
const commit = (worktree: string, name: string) => {
  writeFileSync(join(worktree, name), `${name}\n`); git(worktree, "add", name); git(worktree, ...commitArgs, name);
  return git(worktree, "rev-parse", "HEAD");
};

/** A card Approve pushed as PR #100, which then squash-merges on GitHub at the pushed head. */
async function mergedAtPush(f: Fixture) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const [pr] = f.prs();
  return { card, pr: { ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) } };
}

/** Commits the reviewed card's work and pushes its branch by hand as PR #200; Topiary records no push. */
function pushedByHand(f: Fixture, cardId: string) {
  const worktree = worktreeOf(f, cardId);
  git(worktree, "add", "-A"); git(worktree, ...commitArgs, "by hand");
  git(worktree, "push", "-q", "origin", `topiary/${cardId}`);
  const head = git(worktree, "rev-parse", "HEAD");
  return { head, pr: { number: 200, url: "https://github.com/acme/widgets/pull/200", headRefName: `topiary/${cardId}`, headRefOid: head, ...merged(f.squashMerge(`topiary/${cardId}`)) } };
}

test("m5b: an older PR that merges after a newer run integrates the pushed run and keeps the newer commit on its branch", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [first] = f.board.listRuns(card.id), [pr] = f.prs();
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    const tip = commit(worktreeOf(f, card.id), "attempt-2.txt");
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(integrated(f, card.id), first.id, "the run the merge holds, not the latest");
    assert.equal(branchTip(f, card.id), tip, "attempt 2's commit stays on the branch");
    assert.ok(existsSync(worktreeOf(f, card.id)));
    assert.match(lastReason(f, card.id), /merged without attempt 2, which is newer than the attempt Topiary pushed \(attempt 1\)/);
  } finally { f.cleanup(); }
});

for (const [change, edit] of [
  ["an untracked file", (worktree: string) => { writeFileSync(join(worktree, "late.txt"), "late\n"); }],
  ["a commit that moves the branch tip", (worktree: string) => { commit(worktree, "late.txt"); }],
] as const) {
  test(`m5b: cleanup holds the card from settlement, and ${change} made between its check and delete keeps everything`, async () => {
    const f = fixture();
    try {
      const { card, pr } = await mergedAtPush(f);
      f.setPrs([pr]);
      const refusals: string[] = [];
      f.sync.cleanupChecked = cardId => {
        // Assertions here would be caught as a cleanup failure, so the refusals are checked after the sync.
        for (const act of [() => f.board.setStatus(cardId, "ready"), () => f.board.claim(cardId, { kind: "person" })]) {
          try { act(); refusals.push("allowed"); } catch (error) { refusals.push((error as Error).message); }
        }
        edit(worktreeOf(f, cardId));
      };
      await f.sync.syncBoard(f.repoBoard.id);
      assert.equal(f.board.getCard(card.id)?.status, "done");
      assert.match(refusals[0], /removing this finished card's worktree/, "reopen is refused during the hold");
      assert.match(refusals[1], /Reopen this card before starting a run/, "claim is refused during the hold");
      assert.ok(existsSync(join(worktreeOf(f, card.id), "late.txt")), "the worktree is kept");
      assert.ok(branchTip(f, card.id), "the branch is kept");
      assert.match(lastReason(f, card.id), /Topiary kept the worktree and branch topiary\/[\w-]+: the card's (worktree has uncommitted changes|worktree has commits the pull request lacks)/);
      assert.equal(f.board.setStatus(card.id, "ready").status, "ready", "the hold is released");
    } finally { f.cleanup(); }
  });
}

test("m5b: a merge with no recorded push is proved by the clean worktree's content, and cleaned up", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const { pr } = pushedByHand(f, card.id);
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(integrated(f, card.id), f.board.listRuns(card.id)[0].id, "by content, the latest run");
    assert.equal(existsSync(worktreeOf(f, card.id)), false);
    assert.equal(branchTip(f, card.id), undefined);
  } finally { f.cleanup(); }
});

test("m5b: a merge with no recorded push the worktree does not match waits for a person, deletes nothing, and clears on new work or a new link", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const { pr } = pushedByHand(f, card.id);
    const local = commit(worktreeOf(f, card.id), "local.txt");
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    const events = f.board.listCardEvents(card.id).length;
    assert.equal(f.board.getCard(card.id)?.status, "review");
    assert.equal(stage(f, card.id), "review.merged_unproven");
    assert.equal(f.board.getCard(card.id)?.reviewWait, null, "the person's turn, not GitHub's");
    assert.equal(externalRow(f, card.id), undefined, "no run is guessed");
    assert.equal(branchTip(f, card.id), local, "nothing is deleted");
    assert.match(lastReason(f, card.id), /#200 merged as \w+ on origin\/main, but Topiary could not tie that merge to a run: Topiary recorded no push for it, and the card's worktree has commits the pull request lacks\. Topiary deleted nothing/);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.listCardEvents(card.id).length, events, "a later sync adds no second note");

    // A new link clears it.
    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/9");
    assert.equal(f.board.lifecycle.facts(card.id)?.pr.mergeUnproven, false);
    f.board.setPullRequestOverride(card.id, "");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(stage(f, card.id), "review.merged_unproven", "found by branch again, it is still unproven");

    // So does new work: the run sets #200 aside, and sync no longer links it.
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    await f.sync.syncBoard(f.repoBoard.id);
    const rerun = f.board.getCard(card.id)!;
    assert.deepEqual([rerun.status, rerun.prNumber, rerun.prClosedNumber, rerun.prState], ["review", null, 200, null]);
    assert.equal(f.board.lifecycle.facts(card.id)?.pr.mergeUnproven, false);
  } finally { f.cleanup(); }
});

test("m5b: an unproven merge refuses a push and says how to go on", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const { pr } = pushedByHand(f, card.id);
    commit(worktreeOf(f, card.id), "local.txt");
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    await assert.rejects(approve(f, card.id), /Pull request #200 merged without work Topiary could tie to a run\. Close the card, or move it to Ready/);
  } finally { f.cleanup(); }
});

test("m5b: an unproven merge linked by override is set aside by a rerun, so sync leaves it and Approve opens a new pull request", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const { pr } = pushedByHand(f, card.id);
    commit(worktreeOf(f, card.id), "local.txt");
    f.board.setPullRequestOverride(card.id, pr.url);
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(stage(f, card.id), "review.merged_unproven");
    assert.equal(f.board.lifecycle.facts(card.id)?.pr.overrideUrl, pr.url);

    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    const rerun = () => f.board.getCard(card.id)!;
    assert.deepEqual([rerun().prOverrideUrl, rerun().prNumber, rerun().prClosedNumber, rerun().prState], [null, null, 200, null]);
    assert.equal(f.board.lifecycle.facts(card.id)?.mergeUnsettled, false, "the old merge no longer holds the card");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual([rerun().prNumber, rerun().prState, stage(f, card.id)], [null, null, "review.person"], "sync leaves #200 set aside");

    await approve(f, card.id);
    const opened = f.prs().at(-1)!;
    assert.notEqual(opened.number, 200);
    assert.deepEqual([rerun().prNumber, rerun().prState], [opened.number, "OPEN"]);
  } finally { f.cleanup(); }
});

/** A fake reviewer that asks for changes, after `release` exists when one is given. */
function requestChangesReviewer(f: Fixture, release?: string) {
  const bin = join(f.dir, "fake-reviewer"), started = join(f.dir, "review-started");
  const verdict = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"request_changes","reason":"Needs a test","changes":[{"path":"README.md","line":1,"severity":"major","category":"testing","title":"Needs a test","why":"Untested.","fix":"Add a regression test"}]}' }] } });
  writeFileSync(bin, `#!/bin/sh\ntouch '${started}'\n${release ? `while [ ! -f '${release}' ]; do sleep 0.05; done\n` : ""}cat <<'EVENTS'\n${verdict}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\nEVENTS\n`);
  chmodSync(bin, 0o755);
  return { bin, started };
}

/** A Review card whose run finished after agent review was turned on, with work pushed by hand as merged PR #200. */
async function reviewedUnderAutoReview(f: Fixture) {
  const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
  while (new Date().toISOString() <= enabledAt) { /* The run must finish after agent review was turned on. */ }
  const card = await reviewedCard(f);
  const { pr } = pushedByHand(f, card.id);
  commit(worktreeOf(f, card.id), "local.txt");
  return { card, pr };
}

test("m5b: an unproven merge is not queued for agent review, and its queued start and automatic reruns are dropped", async () => {
  const f = fixture();
  try {
    const { card, pr } = await reviewedUnderAutoReview(f);
    const runId = f.board.listRuns(card.id)[0].id;
    assert.ok(f.board.listAutoReviewCandidates().some(item => item.card.id === card.id), "awaits review before the merge");
    f.board.queueStart(card.id, "send-back", { why: sendBackReason });
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(stage(f, card.id), "review.merged_unproven");
    assert.ok(!f.board.listAutoReviewCandidates().some(item => item.card.id === card.id));
    assert.throws(() => f.board.beginAutoReview(card.id, runId), /not eligible/);
    assert.equal(f.board.lifecycle.facts(card.id)?.queued, null, "the start queued before the merge was found is dropped");
    assert.match(lastReason(f, card.id), /Topiary deleted nothing and cancelled the queued attempt/);
    for (const kind of ["send-back", "rework", "conflict-repair", "hook-fix", "pickup"] as const)
      assert.throws(() => f.board.claim(card.id, { kind }), /merged without work Topiary could tie to a run, so only a person may start another attempt/, kind);
    assert.equal(f.board.listRuns(card.id).length, 1);
  } finally { f.cleanup(); }
});

test("m5b: an agent review that asks for changes after the merge was found unproven hands the findings to a person", async () => {
  const f = fixture();
  try {
    const { card, pr } = await reviewedUnderAutoReview(f);
    const release = join(f.dir, "release"), { bin, started } = requestChangesReviewer(f, release);
    const sentBack: string[] = [];
    const auto = new AutoReview(f.board, new Integration(f.board, f.data), bin, item => { sentBack.push(item.id); });
    const review = auto.tick();
    await waitFor(() => existsSync(started));
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(stage(f, card.id), "review.merged_unproven", "sync parks the merge while the review runs");
    writeFileSync(release, "");
    await review;
    assert.deepEqual(sentBack, [], "no automatic send-back");
    assert.equal(f.board.listRuns(card.id).length, 1);
    const job = f.board.getAutoReviewJob(f.board.listRuns(card.id)[0].id)!;
    assert.equal(job.state, "needs_human");
    assert.match(job.handoff, /merged without work Topiary could tie to a run, so a person decides whether to move the card to Ready/);
    assert.equal(stage(f, card.id), "review.merged_unproven");
  } finally { f.cleanup(); }
});

for (const wt of ["", "wt"]) {
  test(`m5b: a dirty worktree under a merged PR is kept${wt ? " with Worktrunk" : ""}`, { skip: wt !== "" && !worktrunkVersion(wt) ? "wt is not installed" : false }, async () => {
    const f = fixture(wt || undefined);
    try {
      const { card, pr } = await mergedAtPush(f);
      const tip = branchTip(f, card.id), tracked = git(worktreeOf(f, card.id), "ls-files").split("\n")[0];
      writeFileSync(join(worktreeOf(f, card.id), tracked), "edited\n");
      f.setPrs([pr]);
      await f.sync.syncBoard(f.repoBoard.id);
      assert.equal(f.board.getCard(card.id)?.status, "done");
      assert.match(git(worktreeOf(f, card.id), "status", "--porcelain"), new RegExp(tracked), "the worktree is kept, edit and all");
      assert.equal(branchTip(f, card.id), tip, "the branch is kept");
      assert.match(lastReason(f, card.id), /the card's worktree has uncommitted changes/);
    } finally { f.cleanup(); }
  });
}

// The open m5b question: removal without force still deletes ignored files, and a detached HEAD is not the branch.
test("m5b: ignored files go with a merged worktree, since they hold no work, and the branch's commits stay accounted", async () => {
  const f = fixture();
  try {
    const { card, pr } = await mergedAtPush(f);
    const worktree = worktreeOf(f, card.id);
    writeFileSync(join(worktree, "build.log"), "output\n");
    git(worktree, "config", "core.excludesFile", join(f.dir, "ignore"));
    writeFileSync(join(f.dir, "ignore"), "build.log\n");
    assert.equal(git(worktree, "status", "--porcelain", "--untracked-files=all"), "");
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(existsSync(worktree), false, "an ignored file does not keep the worktree");
    assert.equal(branchTip(f, card.id), undefined);
  } finally { f.cleanup(); }
});

test("m5b: a worktree on a detached HEAD with a commit the merged head lacks is kept, with its branch", async () => {
  const f = fixture();
  try {
    const { card, pr } = await mergedAtPush(f);
    const worktree = worktreeOf(f, card.id), tip = branchTip(f, card.id);
    git(worktree, "checkout", "-q", "--detach");
    const detached = commit(worktree, "detached.txt");
    f.setPrs([pr]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(git(worktree, "rev-parse", "HEAD"), detached, "the worktree is kept");
    assert.equal(branchTip(f, card.id), tip, "the branch is kept");
    assert.match(lastReason(f, card.id), /the card's worktree has commits the pull request lacks/);
  } finally { f.cleanup(); }
});
