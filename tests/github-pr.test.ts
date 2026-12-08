import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { AutoReview } from "../server/auto-review.js";
import { checksState, fastForwardMain, findCardPullRequests, GitHubSync, type PullRequest } from "../server/github.js";
import { githubRepo, parsePullRequestUrl } from "../server/github-url.js";
import { worktrunkVersion } from "../server/platform.js";
import { fixture, type Fixture, git, commitArgs, waitFor, waitForRun, reviewedCard, approve, externalRow } from "./github-pr-fixture.js";

// github-pr boards: Approve pushes topiary/<id> and opens the PR, the card is Done once the merge reaches origin/main,
// and work on a diverged PR branch or a stale base is brought up to date. Fixtures are in github-pr-fixture.ts.

test("GitHub remotes and pull request links parse without the network", () => {
  assert.equal(githubRepo("https://github.com/acme/widgets"), "acme/widgets");
  assert.equal(githubRepo("git@github.com:acme/widgets.git"), "acme/widgets");
  assert.equal(githubRepo("https://gitlab.com/acme/widgets"), undefined);
  assert.deepEqual(parsePullRequestUrl("https://github.com/acme/widgets/pull/42"), { repo: "acme/widgets", number: 42 });
  assert.equal(parsePullRequestUrl("https://github.com/acme/widgets/issues/42"), undefined);
  assert.equal(checksState({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }] } as PullRequest), "pending");
  assert.equal(checksState({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }] } as PullRequest), "failing");
  assert.equal(checksState({ statusCheckRollup: [{ state: "SUCCESS" }] } as PullRequest), "passing");
});

test("github-pr needs a GitHub remote, and the remote stays GitHub while the mode is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-github-"));
  try {
    execFileSync("git", ["init", "-q", join(dir, "repo")]);
    const board = new Board(join(dir, "board.sqlite"));
    const repoBoard = board.addRepo(join(dir, "repo"));
    assert.equal(repoBoard.integration, "local");
    assert.throws(() => board.setIntegration(repoBoard.id, "github-pr"), /GitHub repository link/);
    board.setRemoteUrl(repoBoard.id, "https://gitlab.com/acme/widgets");
    assert.throws(() => board.setIntegration(repoBoard.id, "github-pr"), /GitHub repository link/);
    board.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
    assert.equal(board.setIntegration(repoBoard.id, "github-pr").integration, "github-pr");
    assert.throws(() => board.setRemoteUrl(repoBoard.id, "https://gitlab.com/acme/widgets"), /must stay/);
    assert.throws(() => board.setIntegration(repoBoard.id, "svn"), /local or github-pr/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a card's PR is found by its topiary/<id> branch, and an attached PR link overrides the lookup", async () => {
  const f = fixture();
  try {
    const card = f.board.createCard({ title: "Lookup", body: "", repo: f.repo });
    f.setPrs([
      { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "CLOSED", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}` },
      { number: 8, url: "https://github.com/acme/widgets/pull/8", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}` },
      { number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: "feature/custom-name" },
    ]);
    const linked = async (current: typeof card) => (await findCardPullRequests(f.github, "acme/widgets", [current])).get(current.id) as PullRequest | undefined;
    assert.equal((await linked(card))?.number, 8, "the newest PR from the branch");
    assert.ok(f.calls().at(-1)?.includes(`p0=topiary/${card.id}`), "looked up by branch");
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://example.com/pull/9"), /must look like/);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://github.com/other/repo/pull/9"), /this board's remote is acme\/widgets/);
    const overridden = f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/9");
    assert.equal(overridden.prNumber, 9);
    assert.equal(overridden.prUrl, "https://github.com/acme/widgets/pull/9");
    assert.equal((await linked(overridden))?.headRefName, "feature/custom-name");
    assert.ok(f.calls().at(-1)?.includes("p0=9"), "looked up by number");
    const cleared = f.board.setPullRequestOverride(card.id, "");
    assert.equal(cleared.prOverrideUrl, null);
    assert.equal((await linked(cleared))?.number, 8);
  } finally { f.cleanup(); }
});

test("github-pr: a reviewer handoff opens ready with the findings first and leaves failing CI to the person", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0];
    f.board.recordChangedFiles(run.id, 1);
    f.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,details,handoff,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','x','The agent reviewer left this for a person:\n\nProduct call','')").run(card.id, run.id);
    writeFileSync(join(f.ghDir, "comment-error"), "");
    const integration = new Integration(f.board, f.data);
    const opened = await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request", undefined, f.board.autoReviewHandoff(run.id)!);
    const pr = f.prs()[0];
    assert.match(pr.body, /^🔍 The agent reviewer left this for a person:\n\nProduct call/);
    assert.equal(pr.isDraft, false);
    f.setPrs([{ ...pr, headRefOid: git(run.worktree!, "rev-parse", "HEAD"), statusCheckRollup: [{ name: "tests", conclusion: "FAILURE" }] }]);
    const fixes: string[] = [];
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { fixes.push(card.id); });
    await sync.tick(true);
    assert.deepEqual(fixes, []);
    assert.equal(opened.prState, "OPEN");
    const current = f.board.getCard(card.id)!;
    assert.equal(current.prChecks, "failing", "checks stay visible");
    assert.equal(current.reviewWait, null, "the card is not waiting on GitHub: a person decides");
    assert.equal(current.reviewAction, "needs_you", "the reviewer handed it to a person");
    // An explicit approval releases the hold; it does not mark an already-ready PR ready again.
    await integration.openPullRequest(current, integration.review(current).fingerprint, f.github);
    assert.ok(!f.calls().some(call => call[0] === "pr" && call[1] === "ready"));
    assert.equal(f.board.autoReviewHandoff(run.id), null);
    await sync.tick(true);
    assert.deepEqual(fixes, [card.id], "the same failed check is actionable after approval");
  } finally { f.cleanup(); }
});

test("github-pr: findings for an already open pull request that fail to post are kept and delivered by a later sync", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0];
    const integration = new Integration(f.board, f.data);
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
    f.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,details,handoff,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','x','Findings to post','')").run(card.id, run.id);
    writeFileSync(join(f.ghDir, "comment-error"), "");
    const again = f.board.getCard(card.id)!;
    await integration.openPullRequest(again, integration.review(again).fingerprint, f.github, undefined, "auto-pull-request", undefined, "Findings to post");
    assert.equal(f.comments().some(item => /Findings to post/.test(item.body)), false);
    await f.sync.tick(true);
    assert.equal(f.comments().some(item => /Findings to post/.test(item.body)), false, "still failing, still pending");
    rmSync(join(f.ghDir, "comment-error"));
    await f.sync.tick(true);
    assert.equal(f.comments().filter(item => /Findings to post/.test(item.body)).length, 1);
    await f.sync.tick(true);
    assert.equal(f.comments().filter(item => /Findings to post/.test(item.body)).length, 1, "delivered once");
  } finally { f.cleanup(); }
});

test("github-pr: a PR is counted for telemetry when it is created, not when an open one is updated", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    const delivered: string[] = [];
    integration.onDelivered = kind => { delivered.push(kind); };
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
    assert.deepEqual(delivered, ["pr"]);
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.deepEqual(delivered, ["pr"], "the second push reuses the open PR");
  } finally { f.cleanup(); }
});

test("github-pr: Approve catches up with commits someone pushed to the PR branch, and refuses to overwrite them", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const branch = `topiary/${card.id}`;
    await approve(f, card.id);
    const commentsAfterFirstPush = f.status().length;
    /** Pushes a commit onto the PR branch from another clone, as merging main into the PR on GitHub would. */
    const pushToPr = (name: string) => {
      git(f.upstream, "fetch", "-q", "origin", branch);
      git(f.upstream, "checkout", "-q", "-B", branch, "FETCH_HEAD");
      writeFileSync(join(f.upstream, name), `${name}\n`); git(f.upstream, "add", name); git(f.upstream, ...commitArgs, `someone else's ${name}`);
      git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      git(f.upstream, "checkout", "-q", "main");
      return git(f.upstream, "rev-parse", branch);
    };

    // Origin is ahead and the card has nothing new: no push, the worktree fast-forwards, no "Topiary pushed" comment.
    const theirs = pushToPr("theirs.txt");
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "origin's branch is untouched");
    assert.equal(git(worktree, "rev-parse", "HEAD"), theirs, "the card worktree caught up with origin");
    assert.equal(f.status().length, commentsAfterFirstPush, "nothing pushed, nothing announced");

    // Both sides moved: origin's commit is merged in, nothing is pushed, and the merged result needs a new approval.
    const again = pushToPr("again.txt");
    writeFileSync(join(worktree, "ours.txt"), "ours\n");
    await assert.rejects(approve(f, card.id), new RegExp(`Merged 1 commit from origin/${branch} into the card worktree.*Nothing was pushed`));
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), again, "origin keeps its commit");
    assert.equal(git(worktree, "rev-list", "--count", "--merges", `${again}..HEAD`), "1");
    git(worktree, "merge-base", "--is-ancestor", again, "HEAD");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), git(worktree, "rev-parse", "HEAD"), "the merged result fast-forwards origin on the next approval");
  } finally { f.cleanup(); }
});

test("github-pr: a card starts from origin/main, Approve pushes and opens a PR, and the card is Done only once the merge is on origin/main", async () => {
  const f = fixture();
  try {
    // Origin moved since the clone; local main is stale until the next sync.
    const staleMain = git(f.repo, "rev-parse", "main");
    const upstreamTip = f.landUpstream("other.txt");
    assert.notEqual(staleMain, upstreamTip);
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    assert.equal(git(worktree, "rev-parse", "HEAD"), upstreamTip, "the worktree starts at the fetched origin/main, not stale HEAD");

    // Local-merge approval is refused on this board; Approve opens a PR instead.
    const integration = new Integration(f.board, f.data);
    assert.equal(card.reviewWait, null, "an unpushed run needs your Approve");
    await assert.rejects(integration.approve(card, integration.review(card).fingerprint), /GitHub pull requests/);
    const approved = await approve(f, card.id);
    assert.equal(approved.status, "review");
    assert.equal(approved.prNumber, 100);
    assert.equal(approved.prUrl, "https://github.com/acme/widgets/pull/100");
    const [pr] = f.prs();
    assert.equal(pr.title, "Add feature");
    assert.equal(pr.base, "main");
    assert.match(pr.body, /^Card body text\./);
    assert.match(pr.body, /Run summary[\s\S]*Added feature\.txt/);
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.equal(pushed, git(worktree, "rev-parse", "HEAD"), "the reviewed work was committed and pushed");
    assert.equal(git(f.repo, "rev-parse", "main"), staleMain, "nothing merged into local main");
    assert.equal(git(f.repo, "rev-list", "--count", `origin/main..${pushed}`), "1", "one card commit on top of the fetched origin/main");

    f.board.setAutoMerge(f.repoBoard.id, false); // Count PR lookups without the live check on main.
    // Open: stays in Review with the PR number and checks state; local main catches up with origin.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] }]);
    const before = f.calls().length;
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "");
    let current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.prState, "OPEN");
    assert.equal(current.prChecks, "pending");
    assert.equal(current.reviewWait, "github", "a pushed PR waiting on CI is not your turn");
    assert.deepEqual(f.board.cardCounts()[f.repo], { reviewWaiting: 1 });
    assert.equal(git(f.repo, "rev-parse", "main"), upstreamTip, "local main fast-forwarded to origin/main");
    assert.equal(f.calls().slice(before).filter(call => call[0] === "pr" || call[1] === "graphql").length, 1, "one pull request query per board per tick");

    // Merged on GitHub, but the merge commit is not on origin/main yet: stay in Review.
    const elsewhere = join(f.dir, "elsewhere");
    execFileSync("git", ["clone", "-q", f.origin, elsewhere], { stdio: "ignore" });
    writeFileSync(join(elsewhere, "x.txt"), "x\n"); git(elsewhere, "add", "x.txt"); git(elsewhere, ...commitArgs, "unpublished");
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: git(elsewhere, "rev-parse", "HEAD") }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.match(current.prError ?? "", /waiting for .* to reach origin\/main/);
    assert.equal(current.reviewWait, "github");
    assert.equal(externalRow(f, card.id), undefined);

    // Squash-merged and on origin/main: Done, recorded, main fast-forwarded, worktree and branch removed.
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.status, "done");
    assert.equal(current.prState, "MERGED");
    assert.deepEqual({ ...externalRow(f, card.id) }, { ...externalRow(f, card.id), candidate: pushed, mergeCommit: merge });
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
    assert.equal(readFileSync(join(f.repo, "feature.txt"), "utf8"), `feature from ${card.id}\n`);
    assert.equal(existsSync(worktree), false, "the Done card's worktree was removed");
    assert.equal(git(f.repo, "branch", "--list", `topiary/${card.id}`), "", "the squash-merged branch was force-deleted after GitHub confirmed the merge");
  } finally { f.cleanup(); }
});

test("github-pr: when a PR merges, a Review card that depends on it is brought up to date with origin/main", async () => {
  const f = fixture();
  try {
    const parent = await reviewedCard(f, "Parent");
    // The dependent was cut from origin/main before the parent merged and holds uncommitted work, as runs leave it.
    const child = f.board.createCard({ title: "Child", body: "", repo: f.repo });
    f.board.setStatus(child.id, "ready");
    const run = f.board.claim(child.id), worktree = join(f.data, "worktrees", child.id);
    git(f.repo, "worktree", "add", "-qb", `topiary/${child.id}`, worktree, "origin/main");
    f.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "child.txt"), "child\n");
    f.board.finish(run.id, "review");
    f.board.addDependency(child.id, parent.id);
    const integration = new Integration(f.board, f.data);
    f.sync.onMerged = id => integration.updateDependents(id);

    await approve(f, parent.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${parent.id}`);
    const merge = f.squashMerge(`topiary/${parent.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);

    assert.equal(f.board.getCard(parent.id)!.status, "done");
    assert.equal(git(worktree, "rev-parse", "HEAD"), merge, "the dependent's branch moved to the new origin/main");
    assert.equal(readFileSync(join(worktree, "feature.txt"), "utf8"), `feature from ${parent.id}\n`);
    assert.equal(git(worktree, "status", "--porcelain"), "?? child.txt", "its own work is still uncommitted");
    assert.equal(f.board.getCard(child.id)!.status, "review");
    assert.match(f.board.listCardEvents(child.id).at(-1)?.reason ?? "", /Brought up to date with origin\/main \([0-9a-f]{12}\) after "Parent" merged/);
  } finally { f.cleanup(); }
});

test("github-pr: a board switched to Local during the sync that merges a PR checks its Review cards against the fast-forwarded main", async () => {
  const f = fixture();
  try {
    const parent = await reviewedCard(f, "Parent");
    // Another Review card, cut from origin/main before the merge, adds the same file with other content.
    const other = f.board.createCard({ title: "Other", body: "", repo: f.repo });
    f.board.setStatus(other.id, "ready");
    const run = f.board.claim(other.id), worktree = join(f.data, "worktrees", other.id);
    git(f.repo, "worktree", "add", "-qb", `topiary/${other.id}`, worktree, "origin/main");
    f.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "feature.txt"), "other feature\n");
    f.board.finish(run.id, "review");
    const integration = new Integration(f.board, f.data);
    const started: string[] = [];
    integration.startConflictRepair = card => { started.push(card.id); };
    // The operator switches the board to Local while the sync settles the merged PR, before it fast-forwards main.
    f.sync.onMerged = async () => { f.board.setIntegration(f.repoBoard.id, "local"); };
    f.sync.onMainMoved = repo => integration.mainMoved(repo);

    await approve(f, parent.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${parent.id}`);
    const merge = f.squashMerge(`topiary/${parent.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);

    assert.equal(git(f.repo, "rev-parse", "main"), merge, "local main fast-forwarded");
    assert.deepEqual(started, [other.id], "the conflict with the new main went to a repair");
    assert.match(f.board.getMergeFailure(other.id)?.details ?? "", new RegExp(`main \\(${merge.slice(0, 12)}\\) would conflict in feature\\.txt`));
  } finally { f.cleanup(); }
});

test("github-pr: an approval during which a parent merged does not open the PR until the updated card is reviewed again", async () => {
  const f = fixture();
  const log = join(f.dir, "reviews.log"), release = join(f.dir, "release"), piBin = join(f.dir, "fake-reviewer");
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  // The fake reviewer records whether the parent's feature.txt is in the tree it reviews, then waits to be released.
  writeFileSync(piBin, `#!/bin/sh\nif [ -f feature.txt ]; then echo with-parent >> '${log}'; else echo without-parent >> '${log}'; fi\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(piBin, 0o755);
  try {
    // The parent reaches Review before auto-review is on, so only the child is reviewed.
    const parent = await reviewedCard(f, "Parent");
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The child's run must finish after auto-review was enabled. */ }
    const child = f.board.createCard({ title: "Child", body: "", repo: f.repo });
    f.board.setStatus(child.id, "ready");
    const run = f.board.claim(child.id), worktree = join(f.data, "worktrees", child.id);
    git(f.repo, "worktree", "add", "-qb", `topiary/${child.id}`, worktree, "origin/main");
    f.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "child.txt"), "child\n");
    f.board.finish(run.id, "review");
    f.board.addDependency(child.id, parent.id);
    const integration = new Integration(f.board, f.data);
    f.sync.onMerged = id => integration.updateDependents(id);
    const auto = new AutoReview(f.board, integration, piBin, undefined, (card, fingerprint) => integration.openPullRequest(card, fingerprint, f.github, undefined, "agent-review"));

    const first = auto.tick();
    await waitFor(() => existsSync(log));
    await approve(f, parent.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${parent.id}`);
    const merge = f.squashMerge(`topiary/${parent.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(parent.id)!.status, "done");
    assert.equal(f.board.hasDeferredDependentUpdate(child.id), true, "the child's update waits for its review");

    writeFileSync(release, "");
    await first;
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "approved");
    assert.match(f.board.getAutoReviewJob(run.id)?.details ?? "", /reviews it again before opening the pull request/);
    assert.deepEqual(f.prs().map(item => item.headRefName), [`topiary/${parent.id}`], "the first verdict opened no pull request");

    await auto.tick();
    assert.equal(git(worktree, "rev-parse", "HEAD~"), merge, "the child was brought up to date with origin/main, then committed for its PR");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["without-parent", "with-parent"], "the second review saw the parent's changes");
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "pull_request");
    assert.deepEqual(f.prs().map(item => item.headRefName), [`topiary/${parent.id}`, `topiary/${child.id}`]);
    // The child's PR posts its review record in the background; let it finish before the fake GitHub goes away.
    await integration.reviewRecordsPosted();
  } finally { f.cleanup(); }
});

test("main fast-forward: clean main fast-forwards; dirty, diverged, or not-checked-out main is left alone and pauses pickup", async () => {
  const f = fixture();
  try {
    const tip = f.landUpstream("a.txt");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(git(f.repo, "rev-parse", "main"), tip, "clean fast-forward");
    assert.equal(await fastForwardMain(f.repo), false, "already current");

    // Dirty: tracked change on main.
    f.landUpstream("b.txt");
    writeFileSync(join(f.repo, "README.md"), "local edit\n");
    await f.sync.syncBoard(f.repoBoard.id);
    let error = f.board.getBoard(f.repoBoard.id)!.integrationError;
    assert.match(error, /uncommitted changes \(README\.md\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip);
    assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "local edit\n", "nothing stashed or reset");

    // Pickup pauses while the board has an integration error.
    const repoBoard = f.board.setAutoPickup(f.repoBoard.id, true, 1, 5);
    const waiting = f.board.createCard({ title: "Waiting", body: "", repo: f.repo });
    f.board.setStatus(waiting.id, "ready");
    assert.ok(f.board.getBoard(repoBoard.id)!.integrationError);
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), []);
    assert.throws(() => f.board.claim(waiting.id, "auto"), /not eligible/);
    git(f.repo, "checkout", "--", "README.md");

    // Diverged: a local commit on main.
    writeFileSync(join(f.repo, "local.txt"), "local\n"); git(f.repo, "add", "local.txt"); git(f.repo, ...commitArgs, "local commit");
    const local = git(f.repo, "rev-parse", "main");
    await f.sync.syncBoard(f.repoBoard.id);
    error = f.board.getBoard(f.repoBoard.id)!.integrationError;
    assert.match(error, /Local main has diverged from origin\/main \(1 local commit, 1 behind\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), local, "no reset or rebase");
    git(f.repo, "reset", "-q", "--hard", tip);

    // Not checked out: the root is on another branch.
    git(f.repo, "checkout", "-q", "-b", "scratch");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /on branch scratch, not main/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip);
    git(f.repo, "checkout", "-q", "main");

    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "");
    assert.equal(git(f.repo, "rev-parse", "main"), git(f.repo, "rev-parse", "origin/main"));
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [waiting.id], "pickup resumes once main is back in step");
  } finally { f.cleanup(); }
});

test("github-pr: a retry of an unpushed card whose base is behind is rebased onto origin/main before Pi starts, or told to do it when the rebase conflicts", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    // Commit the attempt so the worktree is clean, as after the operator commits it; then origin moves on.
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt one");
    const tip = f.landUpstream("moved.txt");
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review");
    assert.match(f.board.getRun(run.id)!.output, /Rebasing the card branch onto origin\/main/);
    assert.equal(git(worktree, "rev-parse", "HEAD~1"), tip);

    // A conflicting origin/main leaves the branch unchanged, and the attempt starts by bringing the work onto it.
    // The fake Pi rewrote the same feature.txt, so the worktree is clean again.
    const before = git(worktree, "rev-parse", "HEAD");
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "conflicting\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "conflict"); git(f.upstream, "push", "-q", "origin", "main");
    const conflictTip = git(f.upstream, "rev-parse", "HEAD");
    const argsFile = join(f.dir, "args"), argsPi = join(f.dir, "pi-args");
    writeFileSync(argsPi, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(argsPi, 0o755);
    f.board.setStatus(card.id, "ready");
    const conflicted = new Worker(f.board, f.data, argsPi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, conflicted.id);
    assert.equal(f.board.getRun(conflicted.id)?.status, "review", f.board.getRun(conflicted.id)?.error ?? "");
    assert.equal(git(worktree, "rev-parse", "HEAD"), before, "the branch is unchanged");
    const behind = readFileSync(argsFile, "utf8");
    assert.match(behind, new RegExp(`origin/main \\(${conflictTip}\\) has moved past this card's branch, and Topiary could not bring the branch up to date itself: merging it conflicts in feature\\.txt`));
    assert.match(behind, /authorized to merge origin\/main into the card branch/);
    assert.equal(f.board.getMergeFailure(card.id), undefined, "the attempt resolves it, so no repair is queued");

    // A conflict recorded elsewhere (Approve, or the pull request) still starts a repair run against origin/main.
    f.board.recordMergeFailure(card.id, ["feature.txt"], "conflicts with origin/main");
    // A refused push is still waiting: the hook-fix run failed on the conflict before Pi saw it, so the repair gets it.
    f.board.recordPushFailure(card.id, before, "Unused files (1)\nscripts/unused.ts");
    const repair = new Worker(f.board, f.data, argsPi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, repair.id);
    assert.equal(f.board.getRun(repair.id)?.status, "review", f.board.getRun(repair.id)?.error ?? "");
    const prompt = readFileSync(argsFile, "utf8");
    assert.match(prompt, /merge-conflict repair attempt/);
    assert.match(prompt, /pre-push hook refused it/);
    assert.match(prompt, /scripts\/unused\.ts/);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the hook output is handed over once");
    assert.equal(f.board.getRun(repair.id)?.ciFix, 0, "the repair still waits for Approve");
    assert.match(prompt, /could not merge this card into origin\/main/);
    assert.ok(prompt.includes(git(f.repo, "rev-parse", "origin/main")), "prompt names the fetched origin/main tip");
    assert.equal(f.board.getMergeFailure(card.id), undefined, "cleared once the repair run reaches review");
  } finally { f.cleanup(); }
});

test("github-pr: a retry after a merge-based conflict repair merges the newer origin/main instead of replaying the conflict", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt one");
    // origin/main changes the same file, and the retry's rebase conflicts.
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "conflicting\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "conflict"); git(f.upstream, "push", "-q", "origin", "main");
    f.board.setStatus(card.id, "ready");
    const conflicted = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, conflicted.id);
    assert.equal(f.board.getRun(conflicted.id)?.status, "review", "the attempt starts and is told to merge origin/main");

    // The repair resolves it the way the repair prompt allows: merge origin/main into the card branch and commit.
    assert.throws(() => git(worktree, "merge", "--no-edit", "origin/main"));
    writeFileSync(join(worktree, "feature.txt"), "resolved\n"); git(worktree, "add", "feature.txt"); git(worktree, ...commitArgs, "--no-edit");
    f.board.clearMergeFailure(card.id);
    const repaired = git(worktree, "rev-parse", "HEAD");

    // origin/main moves on before the next start. Rebasing would drop the merge and replay attempt one onto the
    // conflicting commit again, so the retry merges the new tip instead and keeps the resolution.
    const tip = f.landUpstream("later.txt");
    f.board.setStatus(card.id, "ready");
    const retry = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, retry.id);
    assert.equal(f.board.getRun(retry.id)?.status, "review", f.board.getRun(retry.id)?.error ?? "");
    assert.match(f.board.getRun(retry.id)!.output, /Merged origin\/main into the card branch/);
    assert.equal(git(worktree, "rev-parse", "HEAD^1"), repaired, "the repair merge is kept");
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), tip, "the new origin/main tip is merged");
    assert.equal(f.board.getMergeFailure(card.id), undefined);
  } finally { f.cleanup(); }
});

// Worktrunk itself, when installed: `wt remove` cleans up a squash-merged card and `wt step rebase` rebases a retry.
test("github-pr with Worktrunk: wt removes a squash-merged Done card and rebases an unpushed retry", { skip: !worktrunkVersion("wt") && "wt is not installed" }, async () => {
  const f = fixture("wt");
  try {
    const retried = await reviewedCard(f, "Retry");
    const retryTree = join(f.data, "worktrees", retried.id);
    git(retryTree, "add", "-A"); git(retryTree, ...commitArgs, "attempt one");
    const tip = f.landUpstream("moved.txt");
    f.board.setStatus(retried.id, "ready");
    const run = new Worker(f.board, f.data, f.fakePi, "wt").start(f.board.getCard(retried.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    assert.equal(git(retryTree, "rev-parse", "HEAD~1"), tip, "wt step rebase put the attempt on origin/main");

    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    await approve(f, card.id);
    const [pr] = f.prs().filter(item => item.headRefName === `topiary/${card.id}`);
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done", f.board.getBoard(f.repoBoard.id)?.integrationError);
    assert.equal(existsSync(worktree), false, "wt removed the worktree");
    assert.equal(git(f.repo, "branch", "--list", `topiary/${card.id}`), "", "wt force-deleted the squash-merged branch");
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
  } finally { f.cleanup(); }
});

/** Two clones' worth of divergence on topiary/<id>: pushes a commit from another clone onto the PR branch. */
function pushToBranch(f: Fixture, branch: string, name: string, content = `${name}\n`) {
  git(f.upstream, "fetch", "-q", "origin", branch);
  git(f.upstream, "checkout", "-q", "-B", branch, "FETCH_HEAD");
  writeFileSync(join(f.upstream, name), content); git(f.upstream, "add", name); git(f.upstream, ...commitArgs, `someone else's ${name}`);
  git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  git(f.upstream, "checkout", "-q", "main");
  return git(f.upstream, "rev-parse", branch);
}

/** A card approved and pushed once, then given an origin-only commit and a local-only commit. */
async function divergedCard(f: Fixture, remoteFile = "remote.txt", remoteContent = "remote\n", localFile = "local.txt", localContent = "local\n") {
  const card = await reviewedCard(f);
  const worktree = join(f.data, "worktrees", card.id), branch = `topiary/${card.id}`;
  await approve(f, card.id);
  const theirs = pushToBranch(f, branch, remoteFile, remoteContent);
  writeFileSync(join(worktree, localFile), localContent);
  return { card, worktree, branch, theirs };
}

test("github-pr: Approve merges a diverged PR branch into the worktree, keeps both sides, and then needs a fresh approval", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f);
    const pushesBefore = f.status().length;
    await assert.rejects(approve(f, card.id), new RegExp(`Merged 1 commit from origin/${branch}.*Nothing was pushed.*verification and review run on it again`));
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), theirs, "origin's tip is the merge's second parent");
    assert.equal(git(worktree, "show", "HEAD:local.txt"), "local");
    assert.equal(git(worktree, "show", "HEAD:remote.txt"), "remote");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "the merge pushed nothing");
    assert.equal(f.status().length, pushesBefore);
    // The old fingerprint no longer matches the merged tree, so the earlier approval cannot push it.
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), git(worktree, "rev-parse", "HEAD"), "the fresh approval fast-forwards origin");
  } finally { f.cleanup(); }
});

test("github-pr: a conflicting merge of the PR branch is aborted and leaves everything as it was", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f, "shared.txt", "remote\n", "shared.txt", "local\n");
    await assert.rejects(approve(f, card.id), /Merging them conflicts in shared\.txt\. Topiary aborted the merge and changed nothing; nothing was pushed/);
    assert.equal(git(worktree, "status", "--porcelain"), "", "no conflict markers or staged merge left behind");
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0");
    assert.equal(git(worktree, "show", "HEAD:shared.txt"), "local", "the card's own commit is intact");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "origin is untouched");
  } finally { f.cleanup(); }
});

test("github-pr: an unsafe worktree (rebase in progress, detached HEAD) is not merged into and keeps its work", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f);
    // A rebase left half-done in the card worktree: Topiary must not merge on top of it.
    mkdirSync(join(git(worktree, "rev-parse", "--absolute-git-dir"), "rebase-merge"));
    await assert.rejects(approve(f, card.id), /could not merge them: the card worktree is in the middle of a rebase\. Nothing was changed or pushed/);
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0", "no merge was made");
    assert.equal(git(worktree, "show", "HEAD:local.txt"), "local", "the card's work was committed, not lost");
    // A detached HEAD is refused before any merge is tried.
    rmSync(join(git(worktree, "rev-parse", "--absolute-git-dir"), "rebase-merge"), { recursive: true });
    git(worktree, "checkout", "-q", "--detach");
    await assert.rejects(approve(f, card.id));
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs);
  } finally { f.cleanup(); }
});
