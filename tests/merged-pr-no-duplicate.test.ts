import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import settledPullRequest from "../server/migrations/20261210T0502-settled-pull-request.js";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { GitHubSync } from "../server/github.js";
import { approve, externalRow, fixture, git, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";

// A squash merge leaves the card's branch out of origin/main's ancestry, so the merged PR, not Git, says the work
// landed. Until GitHub sync records that merge, nothing may push the branch or open a second PR from it.

const pi = (f: Fixture, name: string, script: string) => {
  const path = join(f.dir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(path, 0o755);
  return path;
};
const creates = (f: Fixture) => f.calls().filter(call => call[0] === "pr" && call[1] === "create").length;
const merged = (merge: string) => ({ state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge } });
/** Reopens a Done card and runs a follow-up attempt to Review on a branch GitHub deleted on merge. */
async function followUp(f: Fixture, cardId: string, file: string) {
  try { git(f.origin, "branch", "-D", `topiary/${cardId}`); } catch { /* Already deleted. */ }
  f.board.setStatus(cardId, "ready");
  const run = new Worker(f.board, f.data, pi(f, `pi-${file}`, `echo more > ${file}`)).start(f.board.getCard(cardId)!);
  await waitForRun(f.board, run.id);
  assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
}
const isAncestor = (repo: string, ancestor: string, descendant: string) => {
  try { git(repo, "merge-base", "--is-ancestor", ancestor, descendant); return true; } catch { return false; }
};

test("github-pr: a PR squash-merged while sync pushes a CI fix settles the card Done and opens no second PR", async () => {
  const f = fixture();
  const worker = new Worker(f.board, f.data, pi(f, "pi-fix", "echo fixed >> feature.txt"));
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), branch = `topiary/${card.id}`, pushed = git(f.origin, "rev-parse", branch);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    assert.equal(f.board.getCard(card.id)!.status, "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 1, "a CI fix run is waiting to be pushed");

    // Someone squash-merges the PR on GitHub just after this pass read it as open, before the fix is pushed.
    const read = f.github.cardPullRequests.bind(f.github);
    let merge = "";
    f.github.cardPullRequests = async (...args) => {
      const found = await read(...args);
      if (!merge) {
        merge = f.squashMerge(branch);
        f.setPrs([{ ...pr, headRefOid: pushed, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, statusCheckRollup: [lint] }]);
      }
      return found;
    };
    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    f.github.cardPullRequests = read;
    assert.ok(merge, "the merge landed during the pass");
    assert.equal(isAncestor(f.origin, pushed, merge), false, "a squash merge: the PR head is not an ancestor of main");
    assert.equal(creates(f), 1, "no second pull request");
    assert.equal(git(f.origin, "rev-parse", branch), pushed, "nothing was pushed to the merged PR's branch");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /#100 has merged/);

    await sync.syncBoard(f.repoBoard.id);
    const settled = f.board.getCard(card.id)!;
    assert.equal(settled.status, "done");
    assert.equal(settled.prState, "MERGED");
    assert.equal(settled.prNumber, pr.number);
    assert.equal(creates(f), 1, "still one pull request");
    assert.equal(f.prs().length, 1);
  } finally { f.cleanup(); }
});

test("github-pr: Approve opens nothing while the card's PR merged unrecorded, and a reopened Done card opens a new one", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), branch = `topiary/${card.id}`, pushed = git(f.origin, "rev-parse", branch);
    const merge = f.squashMerge(branch);
    f.setPrs([{ ...pr, headRefOid: pushed, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge } }]);

    // Approve again before sync has seen the merge: the card still records the PR as open.
    assert.equal(f.board.getCard(card.id)!.prState, "OPEN");
    await assert.rejects(approve(f, card.id), /#100 has merged, so Topiary pushed nothing and opened no other/);
    assert.equal(creates(f), 1, "no second pull request");

    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.status, "done");

    // Reopened for follow-up work, the card's next Approve opens a new PR from the same branch.
    await followUp(f, card.id, "follow-up.txt");
    const opened = await approve(f, card.id);
    assert.equal(creates(f), 2, "the follow-up gets its own pull request");
    assert.equal(opened.prState, "OPEN");
    assert.equal(opened.prNumber, f.prs().at(-1)!.number);
  } finally { f.cleanup(); }
});

test("github-pr: a reopened card squash-merged twice settles each merge, and its PR merged unsettled opens no third", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const branch = `topiary/${card.id}`;
    const [first] = f.prs();
    f.setPrs([{ ...first, headRefOid: git(f.origin, "rev-parse", branch), ...merged(f.squashMerge(branch)) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.status, "done");
    assert.equal(f.board.settledPullRequest(card.id), first.number);

    await followUp(f, card.id, "follow-up.txt");
    // Still linked to the settled first PR, the reopened card is neither settled again nor sent an error.
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.status, "review");
    assert.equal(f.board.getCard(card.id)!.prError, null);
    await approve(f, card.id);
    const [, second] = f.prs();
    assert.equal(f.board.getCard(card.id)!.prNumber, second.number);

    const pushed = git(f.origin, "rev-parse", branch), merge = f.squashMerge(branch);
    f.setPrs([f.prs()[0], { ...second, headRefOid: pushed, ...merged(merge) }]);
    assert.equal(isAncestor(f.origin, pushed, merge), false, "a squash merge: the PR head is not an ancestor of main");
    // The earlier settlement does not stand for this merge: Approve refuses, and so does a run, until sync settles it.
    await assert.rejects(approve(f, card.id), new RegExp(`#${second.number} has merged`));
    assert.equal(creates(f), 2, "no third pull request");
    assert.equal(f.board.lifecycle.facts(card.id)?.mergeUnsettled, true);
    await f.sync.syncBoard(f.repoBoard.id);
    const settled = f.board.getCard(card.id)!;
    assert.equal(settled.status, "done", settled.prError ?? "");
    assert.equal(settled.prNumber, second.number);
    assert.equal(f.board.settledPullRequest(card.id), second.number);
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
    assert.equal(creates(f), 2);
  } finally { f.cleanup(); }
});

test("github-pr: publishing a local merge whose branch PR already squash-merged links that merge and opens nothing", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    const candidate = git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD"), branch = `topiary/${card.id}`;
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    // The approved commit already went out from the branch as a PR, squash-merged on GitHub; the card never heard.
    git(f.repo, "push", "-q", "origin", `${candidate}:refs/heads/${branch}`);
    const merge = f.squashMerge(branch);
    f.setPrs([{ number: 200, url: "https://github.com/acme/widgets/pull/200", headRefName: branch, headRefOid: candidate, statusCheckRollup: [], ...merged(merge) }]);
    assert.equal(isAncestor(f.origin, candidate, merge), false, "a squash merge");

    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    assert.equal(creates(f), 0, "no pull request opened");
    assert.equal(published.card.prNumber, 200);
    assert.equal(published.card.prState, "MERGED");
    assert.equal(published.card.locallyMerged, false);
    assert.equal(published.main?.resettable, true, published.main?.reason);
    await integration.resetLocalMain(f.repo, published.main!.tip);
    await f.sync.syncBoard(f.repoBoard.id);
    const done = f.board.getCard(card.id)!;
    assert.equal(done.status, "done", done.prError ?? "");
    assert.equal(f.board.settledPullRequest(card.id), 200);
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
    assert.equal(creates(f), 0);
  } finally { f.cleanup(); }
});

test("github-pr: publishing a local merge whose branch PR merged without the approved commit opens nothing", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    await integration.approve(card, integration.review(card).fingerprint);
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    const branch = `topiary/${card.id}`, other = f.landUpstream("other.txt");
    f.setPrs([{ number: 200, url: "https://github.com/acme/widgets/pull/200", headRefName: branch, headRefOid: other, statusCheckRollup: [], ...merged(other) }]);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /#200 from topiary\/.* merged without this card's approved commit/);
    assert.equal(creates(f), 0);
    assert.equal(f.board.getCard(card.id)!.status, "done");
    assert.equal(f.board.getCard(card.id)!.locallyMerged, true, "the local merge record is kept");
  } finally { f.cleanup(); }
});

test("the upgrade records which PR each earlier settlement was, leaving a reopened card's later merge unsettled", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-settled-pr-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const db = board.sqlite;
    db.exec("ALTER TABLE external_integrations DROP COLUMN prNumber");
    /** A card settled through `settled` at attempt 1, now linked to PR `link` (state `state`) pushed from `pushedAttempt`. */
    const card = (title: string, link: number, state: string, pushedAttempt: number, status = "done") => {
      const { id } = board.createCard({ title, body: "", repo: dir });
      for (const attempt of new Set([1, pushedAttempt])) db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId) VALUES (?, ?, ?, 'review', '')").run(`${id}-${attempt}`, id, attempt);
      db.prepare("INSERT INTO external_integrations(cardId, runId, candidate, mergeCommit, integratedAt) VALUES (?, ?, 'c', 'm', 't')").run(id, `${id}-1`);
      db.prepare("UPDATE cards SET status=?, prNumber=?, prState=?, prPushedRunId=? WHERE id=?").run(status, link, state, `${id}-${pushedAttempt}`, id);
      return id;
    };
    const settled = card("settled", 100, "MERGED", 1);
    const reopened = card("reopened, still linked to its settled PR", 101, "MERGED", 1, "review");
    const followUp = card("reopened, follow-up PR open", 102, "OPEN", 2, "review");
    const stuck = card("reopened, follow-up PR merged unsettled", 103, "MERGED", 2, "review");
    settledPullRequest(db);
    assert.equal(board.settledPullRequest(settled), 100);
    assert.equal(board.settledPullRequest(reopened), 101);
    assert.equal(board.settledPullRequest(followUp), null);
    assert.equal(board.settledPullRequest(stuck), null);
    assert.deepEqual([settled, reopened, followUp, stuck].map(id => board.lifecycle.facts(id)?.mergeUnsettled), [false, false, false, true]);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
