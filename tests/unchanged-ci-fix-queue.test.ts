import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { GitHubSync } from "../server/github.js";
import type { Card } from "../server/board.js";
import { fixture, type Fixture, git, commitArgs, mainEdits, reviewedCard, approve, waitFor, setCardColumns, conflictingPr } from "./github-pr-fixture.js";

// delivery/I5: a later run that changed nothing keeps the proof of Topiary's own earlier push of that exact head, so the
// agent-approved PR is queued. Card 45e20de0 (silkcx/silk-remix#9592) waited on GitHub until a person posted @mergifyio queue.

const failing = (at: string) => [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: at, completedAt: at, detailsUrl: "https://ci.example/lint" }];
const passing = [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-02T00:00:00Z" }];

const setChecks = (f: Fixture, states: Record<string, string>) => {
  const file = join(f.ghDir, "commit-checks.json");
  writeFileSync(file, JSON.stringify({ ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}), ...states }));
};
const queueComments = (f: Fixture) => f.comments().filter(item => item.body === "@mergifyio queue");

/** GitHub sync wired as server/index.ts wires it: send-backs start rework runs, here with a Pi that changes nothing. */
function idleSync(f: Fixture) {
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  return new GitHubSync(f.board, f.data, f.github, undefined, 60_000,
    (card, feedback) => worker.start(card, { kind: "rework", why: "to fix failing CI on the pull request", feedback }),
    async () => { throw new Error("an unchanged run is not pushed"); });
}

/** The agent reviewer approves the card's latest run as AutoReview does: the push (a no-op here) happens before the verdict is recorded. */
async function agentApproves(f: Fixture, card: Card, humanChecks: string[]) {
  const integration = new Integration(f.board, f.data), run = f.board.listRuns(card.id)[0];
  const tree = integration.reviewState(f.board.getCard(card.id)!).work.split(":")[1];
  f.board.beginAutoReview(card.id, run.id);
  await integration.openPullRequest(f.board.getCard(card.id)!, integration.reviewFingerprint(f.board.getCard(card.id)!), f.github, undefined, "agent-review");
  f.board.finishAutoReview(run.id, "pull_request", "Looks right", "", undefined, "", { humanChecks, approvedTree: tree });
  humanChecks.forEach((_, index) => f.board.tickHumanCheck(card.id, run.id, f.board.getAutoReviewJob(run.id)!.humanChecksRevision, index, true));
}

/**
 * Card 45e20de0's sequence on a Mergify board: Topiary pushes attempt 1 at `pushed`, CI fails there, the
 * automatic CI fix run (attempt 2) changes nothing, the agent reviewer approves attempt 2 at that tree, a person ticks every check it left, and CI goes green. `beforeFix` runs after the push, before CI fails. With `approveFirst` the agent reviewer's
 * no-op push lands before the sync records the unchanged run (L54), the other order of the same race.
 */
async function unchangedCiFix(f: Fixture, beforeFix: (cardId: string) => void = () => {}, approveFirst = false) {
  const sync = idleSync(f);
  mainEdits(f, ".mergify.yml", "queue_rules: []\n");
  f.board.setAutoReview(f.repoBoard.id, true);
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const [pr] = f.prs();
  const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
  beforeFix(card.id);
  f.setPrs([{ ...pr, headRefOid: pushed, mergeable: "MERGEABLE", statusCheckRollup: failing(new Date(Date.now() - 1000).toISOString()) }]);
  await sync.syncBoard(f.repoBoard.id);
  await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
  const run = f.board.listRuns(card.id)[0];
  assert.equal(run.ciFix, 1);
  assert.equal(run.byPerson, 0, "started by the sync's send-back, not a person");
  if (approveFirst) await agentApproves(f, card, ["Watch the clips"]);
  await sync.syncBoard(f.repoBoard.id);
  assert.equal(f.board.getCard(card.id)!.prPushedRunId, run.id, "the unchanged fix run counts as pushed");

  if (!approveFirst) await agentApproves(f, card, ["Watch the clips"]);
  assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing was pushed");
  f.setPrs([{ ...f.prs()[0], headRefOid: pushed, mergeable: "MERGEABLE", statusCheckRollup: passing }]);
  setChecks(f, { [pushed]: "SUCCESS", [git(f.origin, "rev-parse", "main")]: "SUCCESS" });
  await sync.syncBoard(f.repoBoard.id);
  await sync.syncBoard(f.repoBoard.id);
  return { card, run, pushed };
}

test("unchanged CI fix: the agent-approved PR at the head Topiary pushed earlier is queued once", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await unchangedCiFix(f);
    assert.equal(f.board.getCard(card.id)!.prPushedSha, pushed, "Topiary's push of attempt 1 still proves the head");
    assert.deepEqual(queueComments(f).map(item => item.number), [100], "posted once over two syncs");
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify"]);
    assert.match(f.board.listCardEvents(card.id).at(-1)?.reason ?? "", /posted @mergifyio queue on pull request #100 automatically: the agent reviewer approved attempt 2.*the head \w+ is the commit Topiary pushed,/);
  } finally { f.cleanup(); }
});

test("unchanged CI fix: approved before the sync records the unchanged run, the PR is still queued once", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await unchangedCiFix(f, undefined, true);
    assert.equal(f.board.getCard(card.id)!.prPushedSha, pushed, "the reviewer's up-to-date push keeps Topiary's earlier proof");
    assert.deepEqual(queueComments(f).map(item => item.number), [100]);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify"]);
  } finally { f.cleanup(); }
});

test("unchanged CI fix: a head Topiary's push did not move there stays unproven, and nothing is queued", async () => {
  const f = fixture();
  try {
    // As an earlier push that found origin already at its commit records it.
    const { card, run, pushed } = await unchangedCiFix(f, cardId => setCardColumns(f, cardId, { prPushedSha: null as unknown as string }));
    assert.equal(f.board.getCard(card.id)!.prPushedSha, null);
    assert.equal(f.board.getCard(card.id)!.prPushedHead, pushed);
    assert.deepEqual(queueComments(f), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
    // A recorded push proves only its own commit: an unchanged run at another head inherits nothing.
    setCardColumns(f, card.id, { prPushedSha: pushed });
    const other = git(f.origin, "rev-parse", "main");
    f.board.recordPullRequestPush(card.id, run.id, null, null, other);
    assert.equal(f.board.getCard(card.id)!.prPushedSha, null);
    assert.equal(f.board.getCard(card.id)!.prPushedHead, other);
  } finally { f.cleanup(); }
});

/** A conflict repair (attempt 2) that changes nothing, on a PR whose head is `head` when the repair starts. */
async function unchangedRepair(f: Fixture, moveHead: (card: Card) => string | undefined) {
  const sync = idleSync(f);
  const { card, pr, pushed } = await conflictingPr(f, "feature.txt", "main version\n");
  const head = moveHead(card) ?? pushed;
  f.setPrs([{ ...pr, headRefOid: head, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
  await sync.syncBoard(f.repoBoard.id);
  await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
  const run = f.board.listRuns(card.id)[0];
  assert.equal(run.ciFix, 2, "a conflict repair run");
  await sync.syncBoard(f.repoBoard.id);
  assert.equal(f.board.getCard(card.id)!.prPushedRunId, run.id, "the unchanged repair counts as pushed");
  assert.equal(f.board.getCard(card.id)!.prPushedHead, head);
  return { card, pushed, head };
}

test("unchanged conflict repair: proof is kept at the head Topiary pushed, and not at a head someone else pushed", async () => {
  const same = fixture();
  try {
    const { card, pushed } = await unchangedRepair(same, () => undefined);
    assert.equal(same.board.getCard(card.id)!.prPushedSha, pushed);
  } finally { same.cleanup(); }
  const moved = fixture();
  try {
    const { card, pushed, head } = await unchangedRepair(moved, card => {
      // Someone else pushes a commit on top of Topiary's, and the card worktree picks it up.
      const branch = `topiary/${card.id}`, worktree = join(moved.data, "worktrees", card.id);
      git(moved.upstream, "fetch", "-q", "origin", branch);
      git(moved.upstream, "checkout", "-q", "-B", branch, "FETCH_HEAD");
      writeFileSync(join(moved.upstream, "theirs.txt"), "theirs\n");
      git(moved.upstream, "add", "theirs.txt"); git(moved.upstream, ...commitArgs, "their commit"); git(moved.upstream, "push", "-q", "origin", branch);
      git(worktree, "fetch", "-q", "origin");
      git(worktree, "merge", "-q", "--ff-only", `origin/${branch}`);
      return git(moved.origin, "rev-parse", `refs/heads/${branch}`);
    });
    assert.notEqual(head, pushed);
    assert.equal(moved.board.getCard(card.id)!.prPushedSha, null, "a head Topiary did not push stays unproven");
  } finally { moved.cleanup(); }
});
