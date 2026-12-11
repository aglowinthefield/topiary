import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board, RunLimitError, type Card } from "../server/board.js";
import { Integration, IntegrationConflictError } from "../server/integration.js";
import { AutoReview, sendBackReason } from "../server/auto-review.js";
import { Worker } from "../server/worker.js";

// Local boards repair merge conflicts unattended, as pull-request boards do: a conflict at Approve, or one found in
// Review after another card merges, goes to a conflict-repair run, and an agent-approved repair that changed only the
// conflicting files merges without a second Approve.

const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const commit = (repo: string, message: string) => { git(repo, "add", "-A"); git(repo, ...identity, "commit", "-qm", message); };
const reviewerSays = (verdict: object) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const approvingReviewer = reviewerSays({ verdict: "approve", reason: "The resolution keeps both sides" });
const changesReviewer = reviewerSays({ verdict: "request_changes", reason: "The resolution drops a line", changes: [{ severity: "blocker", category: "bug", title: "Drops a line", why: "The heading is lost.", fix: "Keep the main side's heading", path: "README.md" }] });

/**
 * Polls for an effect of a real fake-Pi run. A loaded Windows runner has taken over 10 s for one such run, with single
 * Git calls taking seconds, so the bound leaves room under the runner's 120 s test timeout instead.
 */
async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 60_000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * Edits `path` in `worktree` so that only Git's racy-timestamp check reveals it: same size, and the same mtime as the
 * index entry and the index file. With `core.checkStat=minimal` and `core.trustCtime=false` the stat data then matches, so a copy of the index
 * that does not keep the index file's own time hides the edit.
 */
function racyEdit(worktree: string, path: string, content: string) {
  const file = join(worktree, path), at = new Date("2001-02-03T04:05:06Z");
  assert.equal(readFileSync(file, "utf8").length, content.length);
  utimesSync(file, at, at);
  git(worktree, "update-index", "--refresh");
  utimesSync(resolve(worktree, git(worktree, "rev-parse", "--git-path", "index")), at, at);
  writeFileSync(file, content);
  utimesSync(file, at, at);
}

/**
 * A local board. The fake Pi writes the card's change to README.md; asked for a conflict repair, it commits any
 * uncommitted work, merges main and keeps both sides. With the `extra` flag file it also edits notes.txt, which never
 * conflicts. The fake reviewer approves, or asks for changes while the `picky` file exists; while the `gate` file
 * exists it first waits for `release`.
 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-local-repair-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), extra = join(dir, "extra"), gate = join(dir, "gate"), release = join(dir, "release"), picky = join(dir, "picky");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  // Size and whole-second mtime only, so `racyEdit` can hide an edit from a stat check.
  git(repo, "config", "core.checkStat", "minimal");
  git(repo, "config", "core.trustCtime", "false");
  writeFileSync(join(repo, "README.md"), "original\n");
  writeFileSync(join(repo, "notes.txt"), "notes\n");
  commit(repo, "initial");
  const pi = join(dir, "fake-pi"), reviewer = join(dir, "fake-reviewer");
  writeFileSync(pi, `#!/bin/sh
for prompt; do :; done
case "$prompt" in
  *"merge-conflict repair attempt"*)
    git add -A && git ${identity.join(" ")} commit -qm "Card work" >/dev/null 2>&1
    git ${identity.join(" ")} merge -q main >/dev/null 2>&1
    printf 'main change\\ncard change\\n' > README.md
    [ -f '${extra}' ] && printf 'tidied\\n' >> notes.txt
    git add -A && git ${identity.join(" ")} commit -qm "Resolve conflict with main" >/dev/null ;;
  *) printf 'card change\\n' > README.md ;;
esac
printf '%s\\n' '{"type":"agent_settled","aborted":false}'
`);
  writeFileSync(reviewer, `#!/bin/sh\nif [ -f '${gate}' ]; then while [ ! -f '${release}' ]; do sleep 0.05; done; fi\nif [ -f '${picky}' ]; then cat <<'EVENTS'\n${changesReviewer}EVENTS\nelse cat <<'EVENTS'\n${approvingReviewer}EVENTS\nfi\n`);
  chmodSync(pi, 0o755); chmodSync(reviewer, 0o755);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  // New boards start with unattended review on; tests turn it on when they need it, after the runs it should skip.
  board.setAutoReview(repoBoard.id, false);
  const worker = new Worker(board, data, pi), integration = new Integration(board, data), auto = new AutoReview(board, integration, reviewer, card => worker.start(card, { kind: "send-back", why: sendBackReason }));
  integration.startConflictRepair = (card, why) => worker.start(card, { kind: "conflict-repair", why });
  const latest = (card: Card) => board.listRuns(card.id)[0];
  const fresh = (card: Card) => board.getCard(card.id)!;
  return {
    dir, repo, board, repoBoard, worker, integration, auto, extra, gate, release, picky, latest, fresh,
    /** A card whose first run has reached Review with "card change" in README.md. */
    async reviewed(title = "Edit README") {
      const card = board.createCard({ title, body: "", repo });
      board.setStatus(card.id, "ready");
      const run = worker.start(fresh(card));
      await waitFor(() => board.getRun(run.id)?.status === "review");
      return fresh(card);
    },
    /** A commit on main that conflicts with the card's README change. */
    mainChange() { writeFileSync(join(repo, "README.md"), "main change\n"); commit(repo, "main change"); },
    approve: (card: Card) => integration.approve(fresh(card), integration.review(fresh(card)).fingerprint),
    notes: (card: Card) => board.listCardEvents(card.id).map(event => event.reason).filter(Boolean),
    async close() { await worker.shutdown(); await integration.dependentUpdatesSettled(); board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a conflict at Approve on a local board starts a conflict-repair run, and an agent-approved repair merges without a second Approve", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = await f.reviewed();
    f.mainChange();
    await assert.rejects(f.approve(card), IntegrationConflictError);
    // The repair is the PR path's: counted, a ciFix=2 run, started by Topiary rather than a person.
    assert.equal(f.fresh(card).conflictRepairs, 1);
    const repair = f.latest(card);
    assert.equal(repair.attempt, 2);
    assert.equal(repair.ciFix, 2);
    assert.equal(repair.startedBy, "manual");
    assert.match(f.board.listCardEvents(card.id).at(-1)!.reason, /to repair its conflict with main automatically \(repair 1 of 3\)/);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    assert.equal(f.fresh(card).status, "review");
    await f.auto.tick();
    assert.equal(f.fresh(card).status, "done", "merged without a second Approve");
    assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "main change\ncard change\n");
    assert.equal(git(f.repo, "log", "-1", "--format=%s"), "Merge card: Edit README");
    assert.equal(f.board.getAutoReviewJob(repair.id)?.state, "merged");
    assert.match(f.notes(card).at(-1)!, /without another Approve.*only files that conflicted \(README\.md\)/);
  } finally { await f.close(); }
});

test("a repair that also changed a file that did not conflict goes back to Review for a person", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = await f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    writeFileSync(f.extra, "");
    await assert.rejects(f.approve(card), IntegrationConflictError);
    const repair = f.latest(card);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    await f.auto.tick();
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main, "main is untouched");
    assert.equal(f.board.getAutoReviewJob(repair.id)?.state, "approved", "the agent approval stands as advice");
    assert.match(f.notes(card).at(-1)!, /also changed notes\.txt, which did not conflict.*waits in Review for your Approve/);
    // The person's Approve still merges it.
    assert.equal((await f.approve(card)).status, "done");
    assert.equal(readFileSync(join(f.repo, "notes.txt"), "utf8"), "notes\ntidied\n");
  } finally { await f.close(); }
});

test("after 3 automatic repairs a conflict stays on the card for a person", async () => {
  const f = fixture();
  try {
    const card = await f.reviewed();
    f.mainChange();
    // A repair that changes the card's work but never merges main, so every Approve conflicts again.
    let repairs = 0;
    const worktree = f.latest(card).worktree!;
    f.integration.startConflictRepair = current => {
      repairs++;
      const run = f.board.claim(current.id);
      f.board.startCiFix(current.id, run.id, "conflict");
      f.board.attach(run.id, process.pid, worktree);
      writeFileSync(join(worktree, "README.md"), `card change ${repairs}\n`);
      f.board.finish(run.id, "review");
    };
    for (let round = 1; round <= 3; round++) {
      await assert.rejects(f.approve(card), IntegrationConflictError);
      assert.equal(repairs, round);
      assert.equal(f.fresh(card).conflictRepairs, round);
      assert.equal(f.latest(card).ciFix, 2);
    }
    await assert.rejects(f.approve(card), IntegrationConflictError);
    assert.equal(repairs, 3, "no fourth repair");
    assert.equal(f.fresh(card).status, "review");
    assert.match(f.fresh(card).conflictRepairKey ?? "", /!$/);
    assert.deepEqual(f.board.listMergeFailures(f.repo).map(failure => failure.files), [["README.md"]], "still Merge blocked by conflicts");
    assert.match(f.notes(card).at(-1)!, /stopped repairing it automatically after 3 repairs/);
  } finally { await f.close(); }
});

test("after a card merges, a Review card that now conflicts gets a repair at once and a clean one is left alone", async () => {
  const f = fixture();
  try {
    const merging = await f.reviewed("Merges first");
    const conflicting = await f.reviewed("Conflicts after");
    const clean = await f.reviewed("Merges cleanly");
    // The clean card's work is in another file, uncommitted as a run leaves it.
    const cleanWorktree = f.latest(clean).worktree!;
    git(cleanWorktree, "checkout", "-q", "--", "README.md");
    writeFileSync(join(cleanWorktree, "other.txt"), "other\n");
    const cleanHead = git(cleanWorktree, "rev-parse", "HEAD"), cleanStatus = git(cleanWorktree, "status", "--porcelain");
    const cleanFingerprint = f.integration.reviewFingerprint(f.fresh(clean));
    const started: string[] = [];
    f.integration.startConflictRepair = card => { started.push(card.id); };
    writeFileSync(join(f.latest(merging).worktree!, "README.md"), "main change\n");
    assert.equal((await f.approve(merging)).status, "done");
    await f.integration.dependentUpdatesSettled();
    assert.deepEqual(started, [conflicting.id]);
    assert.equal(f.fresh(conflicting).conflictRepairs, 1);
    assert.equal(f.board.getCiFeedback(conflicting.id)?.source, "conflict");
    assert.deepEqual(f.board.getMergeFailure(conflicting.id)?.files, ["README.md"]);
    assert.equal(git(f.latest(conflicting).worktree!, "status", "--porcelain"), "M README.md", "the conflicting card's worktree is untouched");
    assert.equal(f.board.getMergeFailure(clean.id), undefined);
    assert.equal(f.board.getCiFeedback(clean.id), undefined);
    assert.equal(git(cleanWorktree, "rev-parse", "HEAD"), cleanHead);
    assert.equal(git(cleanWorktree, "status", "--porcelain"), cleanStatus);
    // The diff loaded before the merge is still the one Approve takes, and it merges with the new main.
    assert.equal(f.integration.reviewFingerprint(f.fresh(clean)), cleanFingerprint);
    assert.equal((await f.integration.approve(f.fresh(clean), cleanFingerprint)).status, "done");
    assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "main change\n");
    assert.equal(readFileSync(join(f.repo, "other.txt"), "utf8"), "other\n");
  } finally { await f.close(); }
});

test("a repair refused for want of an agent slot waits in the slot queue", async () => {
  const f = fixture();
  try {
    const card = await f.reviewed();
    f.mainChange();
    f.integration.startConflictRepair = () => { throw new RunLimitError("Topiary is at its limit of 2 agents at once across all boards"); };
    await assert.rejects(f.approve(card), IntegrationConflictError);
    assert.deepEqual(f.board.listSlotQueuedStarts().map(item => [item.card.id, item.why]), [[card.id, "to repair its conflict with main automatically (repair 1 of 3)"]]);
    assert.equal(f.fresh(card).reviewWait, "rerun_queued");
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict", "the slot's run gets the conflict repair");
  } finally { await f.close(); }
});

test("a repair's edit to a file that did not conflict counts even when only Git's racy-timestamp check reveals it", async () => {
  const f = fixture();
  try {
    const card = await f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    await assert.rejects(f.approve(card), IntegrationConflictError);
    const repair = f.latest(card);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    racyEdit(repair.worktree!, "notes.txt", "NOTES\n");
    // The reviewer's fingerprint covers the edit, and Approve would merge it. Called directly, since the tick's
    // `git status` (external-merge reconcile) rewrites the index and would reveal the edit to any copy.
    const fingerprint = f.integration.reviewFingerprint(f.fresh(card));
    assert.equal(await f.integration.mergeRepairedConflict(f.fresh(card), fingerprint, [], () => ""), null);
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main, "main is untouched");
    assert.match(f.notes(card).at(-1)!, /also changed notes\.txt, which did not conflict/);
  } finally { await f.close(); }
});

test("an agent-approved repair does not merge when unattended review is turned off during its review", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = await f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    await assert.rejects(f.approve(card), IntegrationConflictError);
    const repair = f.latest(card);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    writeFileSync(f.gate, "");
    const reviewing = f.auto.tick();
    await waitFor(() => f.board.getAutoReviewJob(repair.id)?.state === "running");
    f.board.setAutoReview(f.repoBoard.id, false);
    writeFileSync(f.release, "");
    await reviewing;
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main, "main did not move");
    assert.equal(f.board.getAutoReviewJob(repair.id)?.state, "approved");
    assert.match(f.notes(card).at(-1)!, /auto-review was disabled or its settings changed, so it waits in Review for your Approve/);
  } finally { await f.close(); }
});

test("a card in agent review when another card merges is checked for conflicts once its review finishes", async () => {
  const f = fixture();
  try {
    // Only the second card's run finishes after auto-review is on, so only it is reviewed.
    const merging = await f.reviewed("Merges first");
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const reviewed = await f.reviewed("In review");
    const started: string[] = [];
    f.integration.startConflictRepair = card => { started.push(card.id); };
    writeFileSync(f.gate, "");
    const reviewing = f.auto.tick();
    await waitFor(() => f.board.getAutoReviewJob(f.latest(reviewed).id)?.state === "running");
    writeFileSync(join(f.latest(merging).worktree!, "README.md"), "main change\n");
    assert.equal((await f.approve(merging)).status, "done");
    await f.integration.dependentUpdatesSettled();
    assert.deepEqual(started, [], "its worktree is in use");
    assert.deepEqual(f.board.listDeferredConflictChecks(), [reviewed.id]);
    writeFileSync(f.release, "");
    await reviewing;
    await f.auto.tick();
    assert.deepEqual(started, [reviewed.id]);
    assert.deepEqual(f.board.getMergeFailure(reviewed.id)?.files, ["README.md"]);
    assert.deepEqual(f.board.listDeferredConflictChecks(), []);
  } finally { await f.close(); }
});

test("the check after a merge sees a Review card's edit that only Git's racy-timestamp check reveals", async () => {
  const f = fixture();
  try {
    const merging = await f.reviewed("Merges first");
    const hidden = await f.reviewed("Same-size edit");
    const worktree = f.latest(hidden).worktree!;
    git(worktree, "checkout", "-q", "--", "README.md");
    racyEdit(worktree, "README.md", "cardedt!\n");
    const started: string[] = [];
    f.integration.startConflictRepair = card => { started.push(card.id); };
    writeFileSync(join(f.latest(merging).worktree!, "README.md"), "main change\n");
    assert.equal((await f.approve(merging)).status, "done");
    await f.integration.dependentUpdatesSettled();
    assert.deepEqual(started, [hidden.id]);
  } finally { await f.close(); }
});

test("a repair whose merge would carry its edits into a path main renamed after the conflict waits in Review", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = await f.reviewed();
    f.mainChange();
    await assert.rejects(f.approve(card), IntegrationConflictError);
    const repair = f.latest(card);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    // Main renames the conflicted file. Merged now, the repair's README.md edit would land in DOC.md, which did not conflict.
    git(f.repo, "mv", "README.md", "DOC.md");
    commit(f.repo, "rename README");
    const main = git(f.repo, "rev-parse", "main");
    await f.auto.tick();
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main, "main did not move");
    assert.equal(f.board.getApproval(card.id), undefined, "the refused merge leaves no approval behind");
    assert.match(f.notes(card).at(-1)!, /also changed DOC\.md, which did not conflict.*waits in Review for your Approve/);
    assert.equal((await f.approve(card)).status, "done", "a person can still approve it");
    assert.equal(readFileSync(join(f.repo, "DOC.md"), "utf8"), "main change\ncard change\n");
  } finally { await f.close(); }
});

test("a queued repair that was cancelled and then started by a person waits in Review after the agent approves it", async () => {
  const f = fixture();
  try {
    const card = await f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    f.integration.startConflictRepair = () => { throw new RunLimitError("Topiary is at its limit of 2 agents at once across all boards"); };
    await assert.rejects(f.approve(card), IntegrationConflictError);
    assert.equal(f.board.cancelQueuedStart(card.id), true);
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const run = f.worker.start(f.fresh(card), { kind: "person" });
    await waitFor(() => f.board.getRun(run.id)?.status === "review");
    assert.equal(f.board.getRun(run.id)?.ciFix, 2, "the person's run still repairs the conflict");
    await f.auto.tick();
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "approved");
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main, "main did not move");
  } finally { await f.close(); }
});

test("an agent reviewer asking for changes to an automatic repair leaves its findings for a person instead of another run", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const card = await f.reviewed();
    f.mainChange();
    const main = git(f.repo, "rev-parse", "main");
    await assert.rejects(f.approve(card), IntegrationConflictError);
    const repair = f.latest(card);
    await waitFor(() => f.board.getRun(repair.id)?.status === "review");
    writeFileSync(f.picky, "");
    await f.auto.tick();
    await f.worker.drain();
    assert.equal(f.latest(card).id, repair.id, "no new run started");
    assert.deepEqual(f.board.listSlotQueuedStarts(), [], "and none queued");
    assert.equal(f.fresh(card).status, "review");
    assert.equal(git(f.repo, "rev-parse", "main"), main);
    const job = f.board.getAutoReviewJob(repair.id)!;
    assert.equal(job.state, "needs_human");
    assert.match(job.handoff ?? "", /automatic conflict repair, which goes to a person[\s\S]*Keep the main side's heading/);
  } finally { await f.close(); }
});
