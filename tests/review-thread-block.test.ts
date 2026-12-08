import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { Integration } from "../server/integration.js";
import { fixture, type Fixture, git, reviewedCard, approve } from "./github-pr-fixture.js";

// A pull request whose merge only unresolved review threads block is the operator's to unblock: the card says so, with
// a link, and automatic merging waits instead of recording GitHub's refusal as a failed merge.

const passing = [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z" }];
const setPr = (f: Fixture, fields: Record<string, unknown>) => f.setPrs(f.prs().map(pr => ({ ...pr, ...fields })));
const merges = (f: Fixture) => f.calls().filter(call => call[0] === "pr" && call[1] === "merge");
const sync = (f: Fixture) => f.sync.syncBoard(f.repoBoard.id);

/** An agent-approved card Topiary pushed as PR #100, mergeable with passing checks on its head and main, and one review thread on it. */
async function blockedCard(f: Fixture) {
  f.board.setAutoReview(f.repoBoard.id, true);
  const card = await reviewedCard(f);
  const run = f.board.listRuns(card.id)[0], tree = new Integration(f.board, f.data).reviewState(card).work.split(":")[1];
  f.board.recordChangedFiles(run.id, 1);
  f.board.beginAutoReview(card.id, run.id);
  f.board.finishAutoReview(run.id, "pull_request", "Looks right", "", undefined, "", { approvedTree: tree });
  await approve(f, card.id);
  const head = git(f.origin, "rev-parse", `topiary/${card.id}`);
  setPr(f, { headRefOid: head, mergeable: "MERGEABLE", statusCheckRollup: passing, mergeStateStatus: "BLOCKED" });
  const checks = join(f.ghDir, "commit-checks.json");
  writeFileSync(checks, JSON.stringify({ ...(existsSync(checks) ? JSON.parse(readFileSync(checks, "utf8")) : {}), [head]: "SUCCESS", [git(f.origin, "rev-parse", "main")]: "SUCCESS" }));
  // A person's comment on the diff, which the repository's rules require resolved before merging.
  appendFileSync(join(f.ghDir, "review-comments.log"), `${JSON.stringify({ id: 6000, number: 100, body: "Is this right?", path: "feature.txt", line: 1 })}\n`);
  return card;
}

test("a merge blocked only by unresolved review threads waits on the operator with a link, then merges once they are resolved", async () => {
  const f = fixture();
  try {
    const card = await blockedCard(f);
    await sync(f);
    let after = f.board.getCard(card.id)!;
    assert.deepEqual([after.prUnresolvedThreads, after.reviewWait, after.reviewAction], [1, null, "resolve_threads"], "the person's turn, not a wait on GitHub");
    assert.deepEqual([after.prError, after.autoMergeRefusal, after.status], [null, null, "review"], "not a failed or refused merge");
    assert.deepEqual(merges(f), [], "Topiary doesn't ask GitHub for a merge it would refuse");
    // The sync asks with the preview GitHub's schema lists `mergeStateStatus` under.
    assert.ok(f.calls().some(call => call.includes("Accept: application/vnd.github.merge-info-preview+json") && call.some(arg => arg.includes("fragment CardPr"))));

    // The operator resolves the thread; GitHub lifts the block, and the next sync merges.
    appendFileSync(join(f.ghDir, "resolved-threads.log"), `${JSON.stringify("T_6000")}\n`);
    setPr(f, { mergeStateStatus: "CLEAN" });
    await sync(f);
    after = f.board.getCard(card.id)!;
    assert.equal(after.prUnresolvedThreads, 0);
    assert.equal(merges(f).length, 1);
  } finally { f.cleanup(); }
});

test("threads are not the operator's call when something else blocks the merge as well", async () => {
  const f = fixture();
  try {
    const card = await blockedCard(f);
    for (const fields of [{ reviewDecision: "CHANGES_REQUESTED" }, { reviewDecision: "REVIEW_REQUIRED" }, { mergeStateStatus: "CLEAN" }]) {
      setPr(f, { reviewDecision: null, mergeStateStatus: "BLOCKED", ...fields });
      await sync(f);
      const after = f.board.getCard(card.id)!;
      assert.deepEqual([after.prUnresolvedThreads, after.reviewAction], [0, null], JSON.stringify(fields));
      if (fields.mergeStateStatus === "CLEAN") assert.equal(merges(f).length, 1, "with the merge unblocked, unresolved threads don't hold it");
      else assert.equal(after.reviewWait, "github");
    }
  } finally { f.cleanup(); }
});

test("an unresolved thread past the first page of resolved ones still blocks, and a list read only in part never counts as none", async t => {
  const f = fixture();
  try {
    const card = await blockedCard(f);
    // Two resolved threads come before the person's open one, and GitHub pages them two at a time.
    const log = join(f.ghDir, "review-comments.log"), open = readFileSync(log, "utf8");
    writeFileSync(log, [6001, 6002].map(id => `${JSON.stringify({ id, number: 100, body: "Done?", path: "feature.txt" })}\n`).join("") + open);
    writeFileSync(join(f.ghDir, "resolved-threads.log"), `${JSON.stringify("T_6001")}\n${JSON.stringify("T_6002")}\n`);
    writeFileSync(join(f.ghDir, "thread-page-size"), "2");
    await sync(f);
    assert.deepEqual([f.board.getCard(card.id)!.prUnresolvedThreads, f.board.getCard(card.id)!.reviewAction, merges(f)], [1, "resolve_threads", []]);

    // Every thread resolved, but more than Topiary reads: it can't tell, so it neither merges nor says threads block.
    appendFileSync(join(f.ghDir, "resolved-threads.log"), `${JSON.stringify("T_6000")}\n`);
    for (let id = 6003; id < 6025; id++) appendFileSync(log, `${JSON.stringify({ id, number: 100, body: "Done?", path: "feature.txt" })}\n`);
    for (let id = 6003; id < 6025; id++) appendFileSync(join(f.ghDir, "resolved-threads.log"), `${JSON.stringify(`T_${id}`)}\n`);
    const errors = t.mock.method(console, "error", () => {});
    await sync(f);
    assert.deepEqual([f.board.getCard(card.id)!.prUnresolvedThreads, merges(f)], [0, []]);
    assert.ok(errors.mock.calls.some(call => /could not read every review thread of #100: GitHub returned the first 20 and more follow/.test(String(call.arguments[0]))));
  } finally { f.cleanup(); }
});
