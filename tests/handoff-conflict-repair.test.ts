// Cards 8320f039 and 45e20de0 on silkcx/silk-remix: the agent reviewer handed each to a person, and their pull requests
// (#9593, #9592) then conflicted with main. GitHub sync skipped conflict repair while a hand-off waited, so both sat
// until a person resolved conflicts that were only a matter of merging main in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoReview } from "../server/auto-review.js";
import { Integration } from "../server/integration.js";
import { GitHubSync } from "../server/github.js";
import { Worker } from "../server/worker.js";
import { fixture, git, mainEdits, reviewedCard, waitForRun } from "./github-pr-fixture.js";

/** A reviewer that leaves every card for a person, logging each review it runs. */
function handingOffReviewer(dir: string) {
  const piBin = join(dir, "reviewer-pi"), log = join(dir, "reviews.log");
  const verdict = '{"verdict":"needs_human","reason":"The motion change needs a person to watch it"}';
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: verdict }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  writeFileSync(piBin, `#!/bin/sh\necho reviewed >> '${log}'\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(piBin, 0o755);
  return { piBin, reviews: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0 };
}

/** A repair that merges main and keeps both sides of feature.txt. */
const mergeRepair = `git merge origin/main >/dev/null 2>&1\n{ git show origin/main:feature.txt; echo card; } > feature.txt\ngit add feature.txt\ngit -c user.name=t -c user.email=t@t commit -qm resolve`;

test("github-pr: a pull request handed to a person that conflicts with main is repaired, and the hand-off still waits on the person", async () => {
  const f = fixture();
  const reviewer = handingOffReviewer(f.dir);
  const repairPi = join(f.dir, "pi-repair");
  writeFileSync(repairPi, `#!/bin/sh\n${mergeRepair}\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(repairPi, 0o755);
  const integration = new Integration(f.board, f.data), worker = new Worker(f.board, f.data, repairPi);
  // As the server starts it: Topiary's own rework, which P13 counts.
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, (card, feedback) => worker.start(card, { kind: "rework", why: "to repair the conflict", feedback }),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  const auto = new AutoReview(f.board, integration, reviewer.piBin);
  try {
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was enabled. */ }
    const card = await reviewedCard(f);
    await auto.tick();
    const first = f.board.listRuns(card.id)[0], handoff = f.board.autoReviewHandoff(first.id);
    assert.match(handoff ?? "", /needs a person to watch it/);
    // As AutoPullRequest opens it: a draft carrying the hand-off.
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request", undefined, handoff!);
    await integration.reviewRecordsPosted();
    const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    mainEdits(f, "feature.txt", "main 1\n");
    f.setPrs([{ ...pr, headRefOid: head, mergeable: "CONFLICTING", statusCheckRollup: [] }]);

    await sync.syncBoard(f.repoBoard.id);
    const repair = f.board.listRuns(card.id)[0];
    assert.deepEqual([repair.attempt, repair.ciFix], [2, 2], "a conflict repair run started");
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 1);
    await waitForRun(f.board, repair.id);
    assert.equal(f.board.getRun(repair.id)?.status, "review");

    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    git(f.repo, "fetch", "-q", "origin");
    assert.equal(git(f.repo, "merge-base", "--is-ancestor", "origin/main", fixed), "", "the repair merged main and was pushed");

    await auto.tick();
    assert.equal(reviewer.reviews(), 1, "the repair's review keeps the hand-off instead of paying for another (P13)");
    assert.equal(f.board.autoReviewHandoff(repair.id), handoff);
    assert.equal(f.board.hasReviewHandoff(card.id), true, "the pull request still waits on the person");
  } finally { f.cleanup(); }
});

test("github-pr: failing CI on a pull request handed to a person still waits for the person", async () => {
  const f = fixture();
  const reviewer = handingOffReviewer(f.dir);
  const started: string[] = [];
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was enabled. */ }
    const card = await reviewedCard(f);
    await new AutoReview(f.board, integration, reviewer.piBin).tick();
    const handoff = f.board.autoReviewHandoff(f.board.listRuns(card.id)[0].id)!;
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request", undefined, handoff);
    await integration.reviewRecordsPosted();
    const [pr] = f.prs(), head = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    f.setPrs([{ ...pr, headRefOid: head, isDraft: false, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done }] }]);

    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0);
  } finally { f.cleanup(); }
});
