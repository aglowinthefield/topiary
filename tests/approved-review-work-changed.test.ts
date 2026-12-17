// Card 67b4e74d on silkcx/silk-remix: the agent reviewer approved attempt 2, then another agent outside Topiary edited
// the card worktree before the push. Opening the pull request refused the changed work, and the card went to a person
// instead of the agent reviewer reviewing what the worktree now held.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoReview } from "../server/auto-review.js";
import { Integration } from "../server/integration.js";
import { fixture, git, reviewedCard } from "./github-pr-fixture.js";

function approvingReviewer(dir: string) {
  const piBin = join(dir, "reviewer-pi"), log = join(dir, "reviews.log");
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  // Each review logs the feature.txt it saw.
  writeFileSync(piBin, `#!/bin/sh\ncat feature.txt >> '${log}'\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(piBin, 0o755);
  return { piBin, reviews: () => readFileSync(log, "utf8").trim().split("\n") };
}

async function autoReviewedCard(f: ReturnType<typeof fixture>) {
  const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
  while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was enabled. */ }
  const card = await reviewedCard(f);
  return { card, run: f.board.listRuns(card.id)[0] };
}

test("work edited in the worktree after the agent approved it queues the review again, and that review opens the pull request", async () => {
  const f = fixture();
  const reviewer = approvingReviewer(f.dir);
  try {
    const { card, run } = await autoReviewedCard(f);
    const feature = join(f.data, "worktrees", card.id, "feature.txt");
    const integration = new Integration(f.board, f.data);
    let edits = 0;
    const auto = new AutoReview(f.board, integration, reviewer.piBin, undefined, (current, fingerprint) => {
      // Another writer edits the worktree between the verdict and the push, once.
      if (!edits++) writeFileSync(feature, "edited after approval\n");
      return integration.openPullRequest(current, fingerprint, f.github, undefined, "agent-review");
    });

    await auto.tick();
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.match(job.details, /^The work changed after the agent reviewer approved it.*: Work changed since review; refresh the diff before approving$/);
    assert.equal(job.requeued, 1, "the review is queued again");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "agent_review", "the card waits on the agent reviewer, not a person");
    assert.deepEqual(f.prs(), [], "no pull request was opened");
    assert.equal(git(f.origin, "for-each-ref", `refs/heads/topiary/${card.id}`), "", "nothing was pushed");

    await auto.tick();
    assert.deepEqual(reviewer.reviews(), [`feature from ${card.id}`, "edited after approval"], "the second review read the edited work");
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "pull_request");
    assert.deepEqual(f.prs().map(pr => pr.headRefName), [`topiary/${card.id}`]);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}^{tree}`), f.board.getAutoReviewJob(run.id)?.approvedTree, "the pushed tree is the one approved");
    await integration.reviewRecordsPosted();
  } finally { f.cleanup(); }
});

test("work edited again after the requeued review approved it goes to a person, so the review cannot loop", async () => {
  const f = fixture();
  const reviewer = approvingReviewer(f.dir);
  try {
    const { card, run } = await autoReviewedCard(f);
    const feature = join(f.data, "worktrees", card.id, "feature.txt");
    const integration = new Integration(f.board, f.data);
    let edits = 0;
    const auto = new AutoReview(f.board, integration, reviewer.piBin, undefined, (current, fingerprint) => {
      writeFileSync(feature, `edit ${++edits}\n`);
      return integration.openPullRequest(current, fingerprint, f.github, undefined, "agent-review");
    });

    await auto.tick();
    assert.equal(f.board.getAutoReviewJob(run.id)?.requeued, 1);
    await auto.tick();
    await auto.tick();
    assert.deepEqual(reviewer.reviews(), [`feature from ${card.id}`, "edit 1"], "one requeue, then no more reviews");
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.deepEqual([job.state, job.requeued, job.details], ["needs_human", 0, "Work changed since review; refresh the diff before approving"]);
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "the card is a person's");
    assert.deepEqual(f.prs(), [], "no pull request was opened");
    assert.equal(git(f.origin, "for-each-ref", `refs/heads/topiary/${card.id}`), "", "nothing was pushed");
  } finally { f.cleanup(); }
});
