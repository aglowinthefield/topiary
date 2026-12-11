import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Integration } from "../server/integration.js";
import { loopGuards } from "../server/repo-limits.js";
import { fixture, git, reviewedCard, approve } from "./github-pr-fixture.js";

// With automatic pull requests on, every attempt reaches the card's pull request, so GitHub always holds the latest
// work and conflict repair can run on it. Work nobody approved sits in a draft, which no merge queue takes.

const isDraft = (f: ReturnType<typeof fixture>) => !!(f.prs()[0] as { isDraft?: boolean }).isDraft;

test("an automatic push opens a draft, turns a ready pull request back into a draft before pushing, and an approval marks it ready", async () => {
  const f = fixture();
  try {
    const integration = new Integration(f.board, f.data), branch = (id: string) => `topiary/${id}`;
    const card = await reviewedCard(f);
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request");
    assert.equal(isDraft(f), true, "a new pull request nobody approved opens as a draft");
    await approve(f, card.id);
    assert.equal(isDraft(f), false, "Approve marks it ready");

    // A later attempt nobody approved: the PR becomes a draft while origin still has the approved head.
    const approvedHead = git(f.origin, "rev-parse", branch(card.id));
    writeFileSync(join(f.board.listRuns(card.id)[0].worktree!, "later.txt"), "later\n");
    const markDraft = f.github.markDraft.bind(f.github);
    let headWhenDrafted = "";
    f.github.markDraft = async (repo, number) => { headWhenDrafted = git(f.origin, "rev-parse", branch(card.id)); await markDraft(repo, number); };
    const current = f.board.getCard(card.id)!;
    await integration.openPullRequest(current, integration.review(current).fingerprint, f.github, undefined, "auto-pull-request");
    assert.equal(headWhenDrafted, approvedHead, "drafted before the push");
    assert.notEqual(git(f.origin, "rev-parse", branch(card.id)), approvedHead, "the attempt is on GitHub");
    assert.equal(isDraft(f), true);
    assert.equal(f.prs().length, 1, "the same pull request");

    await approve(f, card.id);
    assert.equal(isDraft(f), false, "Approve marks it ready again");
  } finally { f.cleanup(); }
});

test("each attempt after a push is a candidate, and the push cap counts only attempts since the last push", () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, false);
    f.board.setAutoPullRequest(f.repoBoard.id, true);
    f.board.sqlite.prepare("UPDATE boards SET autoPullRequestEnabledAt='2000-01-01' WHERE id=?").run(f.repoBoard.id);
    const card = f.board.createCard({ title: "Many attempts", body: "b", repo: f.repo });
    const attempt = () => {
      f.board.setStatus(card.id, "ready");
      const run = f.board.claim(card.id);
      f.board.attach(run.id, process.pid, join(f.dir, "none", card.id));
      f.board.finish(run.id, "review");
      return run;
    };
    const candidates = () => f.board.listAutoPullRequestCandidates().map(item => item.run.id);
    const first = attempt();
    f.board.recordPullRequest(card.id, { number: 100, url: "https://github.com/acme/widgets/pull/100", state: "OPEN" });
    f.board.recordPullRequestPush(card.id, first.id, null);
    assert.deepEqual(candidates(), [], "the pushed attempt is on its pull request");

    let latest = attempt();
    assert.deepEqual(candidates(), [latest.id], "a later attempt goes to the open pull request");
    for (let tried = 0; tried < loopGuards.autoPullRequestPushes; tried++) {
      assert.equal(f.board.claimAutoPullRequest(card.id, latest.id), true);
      f.board.finishAutoPullRequest(latest.id);
      latest = attempt();
    }
    assert.deepEqual(candidates(), [], "attempts refused since the last push reach the cap");
    f.board.recordPullRequestPush(card.id, latest.id, null);
    latest = attempt();
    assert.deepEqual(candidates(), [latest.id], "a push starts the count again");

    f.board.recordPullRequest(card.id, { number: 100, url: "https://github.com/acme/widgets/pull/100", state: "MERGED" });
    assert.deepEqual(candidates(), [], "a merged pull request takes no more pushes");
  } finally { f.cleanup(); }
});

test("an automatic push never replaces a pull request that closed, even before sync records it", async () => {
  const f = fixture();
  try {
    const integration = new Integration(f.board, f.data);
    const card = await reviewedCard(f);
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request");
    f.setPrs(f.prs().map(pr => ({ ...pr, state: "CLOSED" })));
    writeFileSync(join(f.board.listRuns(card.id)[0].worktree!, "later.txt"), "later\n");
    const current = f.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(current, integration.review(current).fingerprint, f.github, undefined, "auto-pull-request"), /#100 is closed/);
    assert.equal(f.prs().length, 1, "no second pull request");
  } finally { f.cleanup(); }
});
