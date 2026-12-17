// Card 8320f039 on silkcx/silk-remix: the agent reviewer approved, then the repository's pre-commit hook (lint-staged
// running a formatter) rewrote a file as Topiary committed the work for the pull request. The committed tree no longer
// matched the reviewed one, and the card went to a person instead of being reviewed again on what was committed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoReview } from "../server/auto-review.js";
import { Integration, ReviewedWorkChanged } from "../server/integration.js";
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

test("a commit hook that rewrites the approved work queues the agent review again on the committed work, which opens the pull request", async () => {
  const f = fixture();
  const reviewer = approvingReviewer(f.dir);
  try {
    const { card, run } = await autoReviewedCard(f);
    const hook = join(f.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nprintf 'formatted\\n' > feature.txt\ngit add feature.txt\n");
    chmodSync(hook, 0o755);
    const integration = new Integration(f.board, f.data);
    const auto = new AutoReview(f.board, integration, reviewer.piBin, undefined, (current, fingerprint) => integration.openPullRequest(current, fingerprint, f.github, undefined, "agent-review"));

    await auto.tick();
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.match(job.details, /^The work changed as Topiary committed it for the pull request.*: Committed work changed since review/);
    assert.equal(job.requeued, 1, "the review is queued again");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "agent_review", "the card waits on the agent reviewer, not a person");
    assert.deepEqual(f.prs(), [], "no pull request was opened");
    assert.equal(git(f.origin, "for-each-ref", `refs/heads/topiary/${card.id}`), "", "nothing was pushed");
    assert.equal(readFileSync(join(f.data, "worktrees", card.id, "feature.txt"), "utf8"), "formatted\n");

    await auto.tick();
    assert.deepEqual(reviewer.reviews(), [`feature from ${card.id}`, "formatted"], "the second review read the committed work");
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "pull_request");
    assert.deepEqual(f.prs().map(pr => pr.headRefName), [`topiary/${card.id}`]);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}^{tree}`), f.board.getAutoReviewJob(run.id)?.approvedTree, "the pushed tree is the one approved");
    await integration.reviewRecordsPosted();
  } finally { f.cleanup(); }
});

test("committed work that changes again after the requeued review goes to a person, so the review cannot loop", async () => {
  const f = fixture();
  const reviewer = approvingReviewer(f.dir);
  try {
    const { card, run } = await autoReviewedCard(f);
    let attempts = 0;
    const auto = new AutoReview(f.board, new Integration(f.board, f.data), reviewer.piBin, undefined, async () => {
      attempts++;
      throw new ReviewedWorkChanged("Committed work changed since review; refresh the diff before approving");
    });

    await auto.tick();
    assert.equal(f.board.getAutoReviewJob(run.id)?.requeued, 1);
    await auto.tick();
    await auto.tick();
    assert.equal(attempts, 2, "one requeue, then no more reviews");
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.deepEqual([job.state, job.requeued, job.details], ["needs_human", 0, "Committed work changed since review; refresh the diff before approving"]);
    assert.match(f.board.autoReviewHandoff(run.id) ?? "", /stopped before a verdict/);
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "the card is a person's");
  } finally { f.cleanup(); }
});

test("a restart during the requeued review does not grant the run a second requeue for changed committed work", async () => {
  const f = fixture();
  const reviewer = approvingReviewer(f.dir);
  try {
    const { run } = await autoReviewedCard(f);
    let attempts = 0;
    const auto = new AutoReview(f.board, new Integration(f.board, f.data), reviewer.piBin, undefined, async () => {
      attempts++;
      throw new ReviewedWorkChanged("Committed work changed since review; refresh the diff before approving");
    });

    await auto.tick();
    assert.equal(f.board.getAutoReviewJob(run.id)?.requeued, 1);
    // The requeued review is claimed, then a restart cuts it off and recovery queues it once more (L25).
    f.board.beginAutoReview(run.cardId, run.id);
    f.board.recoverAutoReviews();
    assert.match(f.board.getAutoReviewJob(run.id)?.details ?? "", /Server restarted during agent review/);
    await auto.tick();
    await auto.tick();
    assert.equal(attempts, 2, "the run's one requeue for changed committed work was spent before the restart");
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.deepEqual([job.state, job.requeued], ["needs_human", 0]);
  } finally { f.cleanup(); }
});
