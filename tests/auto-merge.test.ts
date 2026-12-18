import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, migrations } from "../server/migrate.js";
import { GitHubSync, pushToPullRequest } from "../server/github.js";
import { Integration } from "../server/integration.js";
import { fixture, type Fixture, git, commitArgs, mainEdits, reviewedCard, approve, waitFor } from "./github-pr-fixture.js";

// delivery/I5: GitHub sync squash-merges an agent-approved card's PR on its own when every condition holds.

const passing = [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z" }];

/** Sets fields on one PR (all of them when `number` is omitted), keeping the rest. */
const setPr = (f: Fixture, fields: Record<string, unknown>, number?: number) =>
  f.setPrs(f.prs().map(pr => number === undefined || pr.number === number ? { ...pr, ...fields } : pr));
/** Sets the combined checks GitHub reports for commits, by sha. */
const setChecks = (f: Fixture, states: Record<string, string>) => {
  const file = join(f.ghDir, "commit-checks.json");
  writeFileSync(file, JSON.stringify({ ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}), ...states }));
};
const mainSha = (f: Fixture) => git(f.origin, "rev-parse", "main");
const merges = (f: Fixture) => f.calls().filter(call => call[0] === "pr" && call[1] === "merge");
const sync = (f: Fixture) => f.sync.syncBoard(f.repoBoard.id);
/** PR comments other than the review record Topiary posts when it opens the PR (see tests/review-record.test.ts). */
const laterComments = (f: Fixture) => f.comments().filter(item => !item.body.startsWith("🔍 Topiary's agent reviewer checked this work"));
const db = <T>(f: Fixture, use: (db: DatabaseSync) => T) => { const handle = new DatabaseSync(join(f.dir, "board.sqlite")); try { return use(handle); } finally { handle.close(); } };

/**
 * A card whose run reached Review and that Topiary pushed as a PR, open, mergeable, its head's checks passing and main
 * passing. `verdict` "approve" records the agent reviewer's approval of the exact tree Topiary pushed (as AutoReview
 * does); "handoff" records a hand-off to a person, which the operator's Approve then resolves.
 */
async function pushedCard(f: Fixture, { humanChecks, verdict = "approve" }: { humanChecks?: string[]; verdict?: "approve" | "handoff" } = {}) {
  f.board.setAutoReview(f.repoBoard.id, true);
  const card = await reviewedCard(f, `Card ${f.prs().length + 1}`);
  const run = f.board.listRuns(card.id)[0];
  const tree = new Integration(f.board, f.data).reviewState(card).work.split(":")[1];
  f.board.beginAutoReview(card.id, run.id);
  if (verdict === "approve") f.board.finishAutoReview(run.id, "pull_request", "Looks right", "", undefined, "", { humanChecks, approvedTree: tree });
  else f.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: product call", "", undefined, "The agent reviewer left this for a person", { humanChecks });
  await approve(f, card.id);
  const head = git(f.origin, "rev-parse", `topiary/${card.id}`), number = f.board.getCard(card.id)!.prNumber!;
  setPr(f, { headRefOid: head, mergeable: "MERGEABLE", statusCheckRollup: passing }, number);
  setChecks(f, { [head]: "SUCCESS", [mainSha(f)]: "SUCCESS" });
  return { card, run, head, number, tree };
}

test("auto-merge: an agent-approved PR with every condition met is squash-merged at the pushed head, and the PR says why", async () => {
  const f = fixture();
  try {
    const { card, head } = await pushedCard(f);
    assert.equal(f.board.getCard(card.id)!.prPushedSha, head);
    await sync(f);
    assert.deepEqual(merges(f), [["pr", "merge", "100", "--repo", "acme/widgets", "--squash", "--match-head-commit", head]]);
    assert.ok(!f.calls().some(call => call.includes("--admin")));
    const comment = f.comments().find(item => item.body.includes("Topiary squash-merged this pull request"));
    assert.ok(comment, "a PR comment says Topiary merged it");
    assert.match(comment.body, /agent reviewer approved attempt 1 at this exact tree.*no checks for a person.*commit Topiary pushed.*no conflict.*combined checks passed/);
    assert.equal(f.board.getCard(card.id)!.prError, null);
  } finally { f.cleanup(); }
});

// One test per condition: each builds a pushed card from scratch, which takes about ten seconds on a Windows runner.
const unmet: [string, (f: Fixture, ctx: Awaited<ReturnType<typeof pushedCard>>) => void][] = [
  ["Merge automatically is off", f => f.board.setAutoMerge(f.repoBoard.id, false)],
  ["Topiary requeued the review after changing the work", (f, { card, run }) => f.board.requeueAutoReview(card.id, run.id)],
  ["the PR list shows a failing check", f => setPr(f, { statusCheckRollup: [{ ...passing[0], conclusion: "FAILURE" }] })],
  ["the PR list shows a running check", f => setPr(f, { statusCheckRollup: [{ ...passing[0], status: "IN_PROGRESS", conclusion: "" }] })],
  ["the head has no checks", (f, { head }) => { setPr(f, { statusCheckRollup: [] }); setChecks(f, { [head]: "" }); }],
  ["GitHub's combined state for the head is failing though the list looks green", (f, { head }) => setChecks(f, { [head]: "FAILURE" })],
  ["a stale check: the list counts it as passing, GitHub's combined state does not", (f, { head }) => { setPr(f, { statusCheckRollup: [{ ...passing[0], conclusion: "STALE" }] }); setChecks(f, { [head]: "PENDING" }); }],
  ["GitHub reports a conflict", f => setPr(f, { mergeable: "CONFLICTING" })],
  ["GitHub has not worked out whether it conflicts", f => setPr(f, { mergeable: "UNKNOWN" })],
  ["the PR is a draft", f => setPr(f, { isDraft: true })],
  ["the PR was retargeted to another branch", f => setPr(f, { baseRefName: "release" })],
  ["a person requested changes", (f, { card, run }) => db(f, handle => handle.prepare("INSERT INTO review_comments(id, cardId, runId, fingerprint, path, line, fileLine, kind, code, body, state, createdAt) VALUES ('c1', ?, ?, '', 'a', 1, 1, 'add', '', 'no', 'requested', '2026-01-01')").run(card.id, run.id))],
];
for (const [name, change] of unmet) {
  test(`auto-merge: the PR is left for a person when ${name}`, async () => {
    const f = fixture();
    try {
      const ctx = await pushedCard(f);
      change(f, ctx);
      await sync(f);
      assert.deepEqual(merges(f), []);
      assert.equal(f.prs()[0].state, "OPEN");
    } finally { f.cleanup(); }
  });
}

test("auto-merge: every check for a person must be ticked", async () => {
  const f = fixture();
  try {
    const { card, run, head } = await pushedCard(f, { humanChecks: ["Open it on a phone", "Check dark mode"] });
    f.board.tickHumanCheck(card.id, run.id, f.board.getAutoReviewJob(run.id)!.humanChecksRevision, 0, true);
    await sync(f);
    assert.deepEqual(merges(f), [], "one of two checks for a person is unticked");
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "the unticked check is the person's turn, not GitHub's");
    // As after a real run, whose changed files are counted; the fixture leaves the count unknown.
    db(f, handle => handle.prepare("UPDATE runs SET changedFiles=1 WHERE id=?").run(run.id));
    assert.equal(f.board.getCard(card.id)!.reviewAction, "needs_you");
    f.board.tickHumanCheck(card.id, run.id, f.board.getAutoReviewJob(run.id)!.humanChecksRevision, 1, true);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github", "with every check ticked, the merge is GitHub's again");
    await sync(f);
    assert.deepEqual(merges(f).map(call => call.at(-1)), [head]);
    assert.match(f.comments().at(-1)!.body, /all 2 of its checks for a person are ticked/);
  } finally { f.cleanup(); }
});

test("auto-merge: work re-pushed within the same attempt needs a new agent approval (delivery/I2)", async () => {
  const f = fixture();
  try {
    const { card, head } = await pushedCard(f);
    writeFileSync(join(f.data, "worktrees", card.id, "feature.txt"), "edited after the agent approved\n");
    await approve(f, card.id);
    const repushed = git(f.origin, "rev-parse", `topiary/${card.id}`);
    assert.notEqual(repushed, head);
    assert.equal(f.board.getCard(card.id)!.prPushedSha, repushed, "Topiary pushed it, in the same attempt");
    setPr(f, { headRefOid: repushed });
    setChecks(f, { [repushed]: "SUCCESS" });
    await sync(f);
    assert.deepEqual(merges(f), []);
  } finally { f.cleanup(); }
});

test("auto-merge: a hand-off a person approved and a review from before approvals were kept are not agent approvals", async () => {
  const handoff = fixture();
  try {
    const { run } = await pushedCard(handoff, { verdict: "handoff" });
    assert.equal(handoff.board.getAutoReviewJob(run.id)!.state, "pull_request", "the operator's Approve resolved the hand-off");
    await sync(handoff);
    assert.deepEqual(merges(handoff), []);
  } finally { handoff.cleanup(); }
  const legacy = fixture();
  try {
    const { run } = await pushedCard(legacy);
    db(legacy, handle => handle.prepare("UPDATE auto_review_jobs SET approvedTree='' WHERE runId=?").run(run.id));
    await sync(legacy);
    assert.deepEqual(merges(legacy), []);
  } finally { legacy.cleanup(); }
});

test("auto-merge: a PR head moved by someone else's commit is not merged", async () => {
  const f = fixture();
  try {
    const { card, head } = await pushedCard(f);
    git(f.upstream, "fetch", "-q", "origin", `topiary/${card.id}`);
    git(f.upstream, "checkout", "-q", "-b", "theirs", "FETCH_HEAD");
    writeFileSync(join(f.upstream, "theirs.txt"), "someone else's change\n");
    git(f.upstream, "add", "theirs.txt"); git(f.upstream, ...commitArgs, "their commit");
    git(f.upstream, "push", "-q", "origin", `HEAD:topiary/${card.id}`);
    const moved = git(f.upstream, "rev-parse", "HEAD");
    setPr(f, { headRefOid: moved });
    setChecks(f, { [moved]: "SUCCESS" });
    await sync(f);
    assert.notEqual(moved, head);
    assert.deepEqual(merges(f), []);
  } finally { f.cleanup(); }
});

test("auto-merge: a clean local commit beyond the PR head blocks the merge, and a merge on GitHub keeps it (delivery/I3)", async () => {
  const f = fixture();
  try {
    const { card, head, number } = await pushedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "local.txt"), "not pushed\n");
    git(worktree, "add", "local.txt"); git(worktree, ...commitArgs, "local only");
    const local = git(worktree, "rev-parse", "HEAD");
    await sync(f);
    assert.deepEqual(merges(f), [], "the local commit is not in the PR");

    // A person merges the older head on GitHub: the card is Done, but its worktree and branch keep the local commit.
    const merge = f.squashMerge(`topiary/${card.id}`);
    setPr(f, { state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: head }, number);
    await sync(f);
    assert.equal(f.board.getCard(card.id)!.status, "done");
    assert.ok(existsSync(worktree), "the worktree is kept");
    assert.equal(git(f.repo, "rev-parse", `topiary/${card.id}`), local, "the branch is kept");
    assert.ok(f.board.listCardEvents(card.id).some(event => /kept the worktree and branch topiary\/[\w-]+: the card's worktree has commits the pull request lacks/.test(event.reason)));
  } finally { f.cleanup(); }
});

test("auto-merge: eligibility is checked again after the GitHub lookups, just before the merge", async () => {
  const cases: [string, (f: Fixture, ctx: Awaited<ReturnType<typeof pushedCard>>) => void][] = [
    ["Merge automatically turned off", f => f.board.setAutoMerge(f.repoBoard.id, false)],
    ["a tick revoked", (f, { card, run }) => f.board.tickHumanCheck(card.id, run.id, f.board.getAutoReviewJob(run.id)!.humanChecksRevision, 0, false)],
    ["the PR link changed", (f, { card }) => f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/555")],
    ["the board switched to Local merge", f => f.board.setIntegration(f.repoBoard.id, "local")],
    ["the board's remote changed", f => f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/other")],
    ["a newer attempt", (f, { card }) => db(f, handle => handle.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, finishedAt) VALUES ('newer', ?, 2, 'review', 's', '2026-01-02', '2026-01-02')").run(card.id))],
  ];
  for (const [name, change] of cases) {
    const f = fixture();
    try {
      const ctx = await pushedCard(f, { humanChecks: ["Look at it"] });
      f.board.tickHumanCheck(ctx.card.id, ctx.run.id, f.board.getAutoReviewJob(ctx.run.id)!.humanChecksRevision, 0, true);
      const lookup = f.github.mergeState.bind(f.github);
      let changed = false;
      f.github.mergeState = async (repo, number) => {
        const state = await lookup(repo, number);
        if (!changed) { changed = true; change(f, ctx); }
        return state;
      };
      await sync(f);
      assert.ok(changed, name);
      assert.deepEqual(merges(f), [], name);
    } finally { f.cleanup(); }
  }
});

test("auto-merge: a gh refusal goes on the card, that head is not tried again, and the card waits for a person", async () => {
  const f = fixture();
  try {
    const { card, head } = await pushedCard(f);
    writeFileSync(join(f.ghDir, "merge-error"), "X Pull request acme/widgets#100 is not mergeable: the base branch policy prohibits the merge.\n");
    await sync(f);
    assert.equal(merges(f).length, 1);
    const error = f.board.getCard(card.id)!.prError ?? "";
    assert.match(error, new RegExp(`did not merge this pull request automatically at ${head.slice(0, 12)}: GitHub refused it: .*base branch policy prohibits the merge`));
    assert.match(error, /tries again only after it pushes a new commit that meets every condition/);
    assert.ok(!f.comments().some(item => item.body.includes("squash-merged")));
    rmSync(join(f.ghDir, "merge-error"));
    await sync(f);
    assert.equal(merges(f).length, 1, "the refused head is not tried again");
    const after = f.board.getCard(card.id)!;
    assert.equal(after.prError, error, "the refusal stays on the card");
    assert.equal(after.status, "review");
    assert.equal(after.reviewWait, "github");
  } finally { f.cleanup(); }
});

test("auto-merge: a sign-out refusal goes on the card with its retry guard before the board stops", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    writeFileSync(join(f.ghDir, "merge-error"), "HTTP 401: Bad credentials (https://api.github.com/graphql)\n");
    await sync(f);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /not signed in/);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /GitHub refused it: .*HTTP 401: Bad credentials/);
    rmSync(join(f.ghDir, "merge-error"));
    await sync(f);
    assert.equal(merges(f).length, 1, "the refused head is not tried again after signing back in");
  } finally { f.cleanup(); }
});

test("auto-merge: gh exiting 0 is not proof Topiary merged it", async () => {
  for (const [outcome, expected] of [["queue", /still open and in the merge queue/], ["noop", /still open\./]] as const) {
    const f = fixture();
    try {
      const { card } = await pushedCard(f);
      writeFileSync(join(f.ghDir, "merge-outcome"), outcome);
      await sync(f);
      assert.equal(merges(f).length, 1, outcome);
      assert.match(f.board.getCard(card.id)!.prError ?? "", expected, outcome);
      assert.ok(!f.comments().some(item => item.body.includes("squash-merged")), outcome);
      await sync(f);
      assert.equal(merges(f).length, 1, `${outcome}: not tried again`);
    } finally { f.cleanup(); }
  }
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    writeFileSync(join(f.ghDir, "merge-outcome"), "other");
    await sync(f);
    assert.ok(!f.comments().some(item => item.body.includes("squash-merged")), "someone else merged it first; Topiary claims nothing");
    assert.ok(!f.board.listCardEvents(card.id).some(event => event.reason.includes("squash-merged")));
  } finally { f.cleanup(); }
});

test("auto-merge: a branch that requires a merge queue is left for a person", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    setPr(f, { isMergeQueueEnabled: true });
    await sync(f);
    assert.deepEqual(merges(f), []);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /main requires a merge queue/);
  } finally { f.cleanup(); }
});

test("auto-merge: on a board whose main has .mergify.yml, the PR is queued with @mergifyio queue once, not merged", async () => {
  const f = fixture();
  try {
    mainEdits(f, ".mergify.yml", "queue_rules: []\n");
    const { card } = await pushedCard(f);
    await sync(f);
    await sync(f);
    assert.deepEqual(merges(f), []);
    assert.deepEqual(laterComments(f).map(item => item.body), ["@mergifyio queue"]);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify"]);
    assert.match(f.board.listCardEvents(card.id).at(-1)?.reason ?? "", /posted @mergifyio queue on pull request #100 automatically: the agent reviewer approved attempt 1/);
  } finally { f.cleanup(); }
});

test("auto-merge: GitHub's own merge queue stops it whatever the board's method, and a method changed during the lookups merges nothing", async () => {
  const cases: [string, "direct" | "mergify", (f: Fixture) => void][] = [
    ["a native merge queue on a Mergify board", "mergify", f => setPr(f, { isMergeQueueEnabled: true })],
    ["a native merge queue, switched to direct during the lookups", "mergify", f => { setPr(f, { isMergeQueueEnabled: true }); }],
    ["Mergify switched to direct during the lookups", "mergify", () => {}],
    ["direct switched to Mergify during the lookups", "direct", () => {}],
  ];
  for (const [name, method, arrange] of cases) {
    const f = fixture();
    try {
      await pushedCard(f);
      f.board.setMergeMethod(f.repoBoard.id, method);
      arrange(f);
      const lookup = f.github.mergeState.bind(f.github);
      let switched = false;
      f.github.mergeState = async (repo, number) => {
        const state = await lookup(repo, number);
        if (!switched && name.includes("switched")) { switched = true; f.board.setMergeMethod(f.repoBoard.id, method === "direct" ? "mergify" : "direct"); }
        return state;
      };
      await sync(f);
      assert.deepEqual(merges(f), [], name);
      assert.deepEqual(f.comments().filter(item => /mergifyio|trunk/.test(item.body)), [], name);
      if (name.includes("native")) assert.match(f.board.getCard(f.board.listCards(f.repo)[0].id)!.prError ?? "", /main requires a merge queue/, name);
    } finally { f.cleanup(); }
  }
});

test("auto-merge: a head changed during the last locked Git check receives no queue command", async () => {
  const f = fixture();
  try {
    await pushedCard(f);
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    const inner = f.sync as unknown as { localBlocker: (...args: unknown[]) => Promise<string | undefined> };
    const check = inner.localBlocker.bind(f.sync);
    let calls = 0;
    inner.localBlocker = async (...args) => {
      const result = await check(...args);
      if (++calls === 3) setPr(f, { headRefOid: "e".repeat(40) });
      return result;
    };
    await sync(f);
    assert.equal(calls, 3);
    assert.deepEqual(laterComments(f), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
  } finally { f.cleanup(); }
});

test("auto-merge: a PR head GitHub reports changed after Topiary waited for the branch is not queued", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    // The first lookup sees the pushed head; by the time the queue path holds the branch, someone pushed another commit.
    const lookup = f.github.mergeState.bind(f.github);
    let calls = 0;
    f.github.mergeState = async (repo, number) => {
      const state = await lookup(repo, number);
      if (++calls === 1) setPr(f, { headRefOid: "d".repeat(40) });
      return state;
    };
    await sync(f);
    assert.equal(calls, 2, "the queue path read GitHub again after taking the branch");
    assert.deepEqual(laterComments(f), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
    assert.equal(f.board.beginAutoMerge(card.id), true, "the card is not left held");
  } finally { f.cleanup(); }
});

test("auto-merge: no run starts on a card while its queue comment is in flight, and a push that ended during the lookups stops the comment", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    // A push to the PR that ends while Topiary looks the PR up changes what it checked, so nothing is queued.
    const lookup = f.github.mergeState.bind(f.github);
    let pushed = false;
    f.github.mergeState = async (repo, number) => {
      const state = await lookup(repo, number);
      if (!pushed) { pushed = true; await pushToPullRequest(f.board, f.github, f.board.getBoard(f.repoBoard.id)!, f.repo, `topiary/${card.id}`, () => {}, async () => {}); }
      return state;
    };
    await sync(f);
    assert.ok(pushed);
    assert.deepEqual(laterComments(f), []);
    // The next pass queues it, holding the card while the comment is slow.
    const post = f.github.comment.bind(f.github);
    let release!: () => void, posting = false;
    const slow = new Promise<void>(resolve => { release = resolve; });
    f.github.comment = async (repo, number, body) => { posting = true; await slow; return post(repo, number, body); };
    const pass = sync(f);
    await waitFor(() => posting);
    assert.throws(() => f.board.claim(card.id), /Topiary is merging this card's pull request/);
    release();
    await pass;
    assert.deepEqual(laterComments(f).map(item => item.body), ["@mergifyio queue"]);
    assert.equal(f.board.beginAutoMerge(card.id), true, "the hold ends with the comment");
    f.board.endAutoMerge(card.id);
  } finally { f.cleanup(); }
});

test("auto-merge: a rerun that turns the failed main commit green resumes merging", async () => {
  const f = fixture();
  try {
    const red = mainSha(f);
    setChecks(f, { [red]: "FAILURE" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red);
    const { head } = await pushedCard(f);
    setChecks(f, { [red]: "FAILURE" });
    await sync(f);
    assert.deepEqual(merges(f), [], "paused");
    setChecks(f, { [red]: "SUCCESS" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, "", "the same commit going green clears the pause");
    assert.deepEqual(merges(f).map(call => call.at(-1)), [head]);
  } finally { f.cleanup(); }
});

test("auto-merge: a failing main pauses merging even with no PR ready, and a newer passing commit resumes it", async () => {
  const f = fixture();
  try {
    const red = mainSha(f);
    setChecks(f, { [red]: "FAILURE" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red, "the banner shows with no card on the board");
    const { head } = await pushedCard(f);
    setChecks(f, { [red]: "FAILURE" });
    await sync(f);
    assert.deepEqual(merges(f), [], "paused");

    // A newer commit on main whose checks are still running keeps the pause; once it passes, merging resumes.
    const newer = f.landUpstream("newer.txt");
    setChecks(f, { [newer]: "PENDING" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red);
    assert.deepEqual(merges(f), []);
    setChecks(f, { [newer]: "SUCCESS" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, "");
    assert.deepEqual(merges(f).map(call => call.at(-1)), [head]);
  } finally { f.cleanup(); }
});

test("auto-merge: main going red during a pass stops the next merge in that pass", async () => {
  const f = fixture();
  try {
    const first = await pushedCard(f), second = await pushedCard(f);
    const merge = f.github.merge.bind(f.github);
    f.github.merge = async (repo, number, head) => { const result = await merge(repo, number, head); setChecks(f, { [mainSha(f)]: "FAILURE" }); return result; };
    await sync(f);
    assert.equal(merges(f).length, 1, "only the first card in the pass merged");
    assert.ok([first.head, second.head].includes(merges(f)[0].at(-1)!));
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, mainSha(f));
  } finally { f.cleanup(); }
});

test("auto-merge: Merge automatically turned off during the last Git check stops the merge", async () => {
  const f = fixture();
  try {
    await pushedCard(f);
    const inner = f.sync as unknown as { localBlocker: (...args: unknown[]) => Promise<string | undefined> };
    const check = inner.localBlocker.bind(f.sync);
    let calls = 0;
    inner.localBlocker = async (...args) => {
      const result = await check(...args);
      // The second check is the last await before the merge.
      if (++calls === 2) f.board.setAutoMerge(f.repoBoard.id, false);
      return result;
    };
    await sync(f);
    assert.equal(calls, 2);
    assert.deepEqual(merges(f), []);
  } finally { f.cleanup(); }
});

test("auto-merge: no run starts on the card while gh is merging it (runs/I1), and the merge is credited to the attempt it checked", async () => {
  const f = fixture();
  try {
    const { card, run } = await pushedCard(f);
    const merge = f.github.merge.bind(f.github);
    let refused = "";
    f.github.merge = async (repo, number, head) => {
      try { f.board.claim(card.id); } catch (error) { refused = (error as Error).message; }
      return merge(repo, number, head);
    };
    await sync(f);
    assert.match(refused, /merging this card's pull request/);
    assert.deepEqual(f.board.listRuns(card.id).map(item => item.id), [run.id], "no new attempt");
    assert.ok(f.board.listCardEvents(card.id).some(event => /squash-merged pull request #100 automatically: the agent reviewer approved attempt 1/.test(event.reason)));
    assert.ok(f.board.beginAutoMerge(card.id), "the hold ends with the merge");
  } finally { f.cleanup(); }
});

test("auto-merge: a push that found origin already at the commit is not Topiary's, unless Topiary pushed it for this attempt", async () => {
  const theirs = fixture();
  try {
    theirs.board.setAutoReview(theirs.repoBoard.id, true);
    const card = await reviewedCard(theirs);
    const run = theirs.board.listRuns(card.id)[0], worktree = join(theirs.data, "worktrees", card.id);
    const tree = new Integration(theirs.board, theirs.data).reviewState(card).work.split(":")[1];
    theirs.board.beginAutoReview(card.id, run.id);
    theirs.board.finishAutoReview(run.id, "pull_request", "Looks right", "", undefined, "", { approvedTree: tree });
    // Someone else commits the reviewed work and pushes that exact commit first, so Topiary's push changes nothing.
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "pushed by someone else");
    git(worktree, "push", "-q", "origin", `HEAD:refs/heads/topiary/${card.id}`);
    await approve(theirs, card.id);
    assert.equal(git(theirs.origin, "rev-parse", `topiary/${card.id}`), git(worktree, "rev-parse", "HEAD"));
    assert.equal(theirs.board.getCard(card.id)!.prPushedSha, null);
  } finally { theirs.cleanup(); }
  const again = fixture();
  try {
    const { card, head } = await pushedCard(again);
    await approve(again, card.id);
    assert.equal(again.board.getCard(card.id)!.prPushedSha, head, "approving the same attempt again keeps Topiary's own push");
    await sync(again);
    assert.deepEqual(merges(again).map(call => call.at(-1)), [head]);
  } finally { again.cleanup(); }
});

test("auto-merge: a refused head starts no fix after its checks turn pending or fail or it conflicts", async () => {
  const f = fixture();
  try {
    const { card, head } = await pushedCard(f);
    writeFileSync(join(f.ghDir, "merge-error"), "X Pull request acme/widgets#100 is not mergeable: the base branch policy prohibits the merge.\n");
    await sync(f);
    const error = f.board.getCard(card.id)!.prError;
    assert.match(error ?? "", /GitHub refused it/);
    setPr(f, { statusCheckRollup: [{ ...passing[0], status: "IN_PROGRESS", conclusion: "" }] });
    setChecks(f, { [head]: "PENDING" });
    await sync(f);
    assert.equal(f.board.getCard(card.id)!.prError, error);
    let starts = 0;
    const poll = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => { starts++; });
    setPr(f, { statusCheckRollup: [{ ...passing[0], conclusion: "FAILURE" }] });
    await poll.syncBoard(f.repoBoard.id);
    setPr(f, { mergeable: "CONFLICTING" });
    await poll.syncBoard(f.repoBoard.id);
    assert.equal(starts, 0);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
    assert.equal(f.board.getCard(card.id)!.prError, error);
    assert.equal(merges(f).length, 1);
  } finally { f.cleanup(); }
});

test("auto-merge: gh reporting the PR already merged, even by the same account, is not Topiary's merge", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    writeFileSync(join(f.ghDir, "merge-outcome"), "already");
    await sync(f);
    assert.equal(merges(f).length, 1);
    assert.ok(!f.comments().some(item => item.body.includes("squash-merged")));
    assert.ok(!f.board.listCardEvents(card.id).some(event => event.reason.includes("squash-merged")));
    assert.equal(f.board.getCard(card.id)!.autoMergeRefusal, null);
    assert.equal(f.board.getCard(card.id)!.prState, "MERGED");
    assert.throws(() => f.board.claim(card.id), /has merged/);
    await sync(f);
    assert.equal(f.board.getCard(card.id)!.status, "review", "origin/main does not contain the reported merge commit");
    assert.throws(() => f.board.claim(card.id), /has merged/);
    assert.equal(f.board.listRuns(card.id).length, 1);
    await assert.rejects(approve(f, card.id), /has merged/);
    const [original] = f.prs();
    f.setPrs([original, { ...original, number: 101, state: "OPEN" }]);
    await sync(f);
    assert.equal(f.board.getCard(card.id)!.prNumber, original.number);
    assert.throws(() => f.board.claim(card.id), /has merged/);
  } finally { f.cleanup(); }
});

test("auto-merge: rolling main back to an older green commit does not resume merging", async () => {
  const f = fixture();
  try {
    const old = mainSha(f), red = f.landUpstream("red.txt");
    setChecks(f, { [old]: "SUCCESS", [red]: "FAILURE" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red);
    git(f.origin, "update-ref", "refs/heads/main", old);
    assert.equal(mainSha(f), old);
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red, "the older commit is not newer than the failure");
  } finally { f.cleanup(); }
});

test("auto-merge: Merge automatically is on for new boards, and its migration keeps Silk and unidentified remotes off regardless of checkout name", () => {
  const f = fixture();
  try {
    assert.equal(f.repoBoard.autoMergeEnabled, true);
    const path = join(f.dir, "upgrade.sqlite"), name = migrations.find(item => item.name.endsWith("-auto-merge"))!.name;
    const handle = new DatabaseSync(path);
    try {
      migrate(handle, migrations.filter(item => item.name < name));
      const insert = handle.prepare("INSERT INTO boards(id, repo, remoteUrl) VALUES (?, ?, ?)");
      insert.run("remix", f.repo, "git@github.com:SilkCX/silk-remix.git");
      insert.run("widgets", f.upstream.replace(/upstream$/, "silk-remix"), "https://github.com/acme/widgets");
      insert.run("unknown", f.upstream, "");
      migrate(handle);
      const rows = handle.prepare("SELECT id, autoMergeEnabled, autoMergePausedSha FROM boards ORDER BY id").all();
      assert.deepEqual(rows.map(row => ({ ...row })), [{ id: "remix", autoMergeEnabled: 0, autoMergePausedSha: "" }, { id: "unknown", autoMergeEnabled: 0, autoMergePausedSha: "" }, { id: "widgets", autoMergeEnabled: 1, autoMergePausedSha: "" }]);
    } finally { handle.close(); }
  } finally { f.cleanup(); }
});


test("auto-merge: another writer sets the candidate after the fetch but before Git negotiates the push", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
    const ref = `refs/heads/topiary/${card.id}`;
    // At receive-pack startup the card commit exists, and Approve has already fetched origin.
    git(worktree, "config", "remote.origin.receivepack", `git -C '${f.origin}' fetch -q '${worktree}' HEAD:${ref} && git-receive-pack`);
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", ref), git(worktree, "rev-parse", "HEAD"));
    assert.equal(f.board.getCard(card.id)!.prPushedSha, null);
  } finally { f.cleanup(); }
});

test("auto-merge: an unreadable or waiting GitHub request holds a green PR", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    f.board.markCommentsSeen(card.id, "2026-01-01");
    setPr(f, { reviewsError: true });
    await sync(f);
    assert.deepEqual(merges(f), []);
    setPr(f, { reviewsError: false });
    writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: [{ id: "change", createdAt: "2026-01-02", author: { login: "sam" }, authorAssociation: "OWNER", body: "/topiary change this" }] }, reviews: { nodes: [] } } } } }));
    rmSync(join(f.data, "worktrees", card.id), { recursive: true });
    let starts = 0;
    const poll = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => { starts++; });
    await poll.syncBoard(f.repoBoard.id);
    assert.deepEqual(merges(f), []);
    assert.equal(starts, 0);
    assert.equal(f.board.getCard(card.id)!.prCommentsSeen, "2026-01-01");
  } finally { f.cleanup(); }
});

test("auto-merge: switching repositories clears the old push evidence and pause and discards its in-flight main check", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    const red = mainSha(f);
    setChecks(f, { [red]: "FAILURE" });
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, red);
    f.github.mainChecks = async () => {
      f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/new");
      return { sha: "e".repeat(40), state: "FAILURE" };
    };
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.autoMergePausedSha, "");
    assert.equal(f.board.getCard(card.id)!.prPushedSha, null);
    assert.deepEqual(merges(f), []);
  } finally { f.cleanup(); }
});

test("auto-merge: a ready handoff stays Needs you with passing checks and the exact pushed head", async () => {
  const f = fixture();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    const card = await reviewedCard(f), [run] = f.board.listRuns(card.id);
    f.board.recordChangedFiles(run.id, 1);
    f.board.beginAutoReview(card.id, run.id);
    f.board.finishAutoReview(run.id, "needs_human", "Product decision", "", undefined, "Check the new behavior");
    const integration = new Integration(f.board, f.data);
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request", undefined, f.board.autoReviewHandoff(run.id)!);
    const head = f.board.getCard(card.id)!.prPushedSha!;
    assert.equal(head, git(f.origin, "rev-parse", `topiary/${card.id}`));
    assert.equal(f.prs()[0].isDraft, true, "a hand-off opens as a draft");
    // A person marks it ready on GitHub; that is not an approval Topiary merges on.
    setPr(f, { isDraft: false, headRefOid: head, mergeable: "MERGEABLE", statusCheckRollup: passing });
    setChecks(f, { [head]: "SUCCESS", [mainSha(f)]: "SUCCESS" });
    await sync(f);
    assert.deepEqual(merges(f), []);
    // As after a real run, whose changed files are counted; the fixture leaves the count unknown.
    db(f, handle => handle.prepare("UPDATE runs SET changedFiles=1 WHERE id=?").run(run.id));
    assert.equal(f.board.getCard(card.id)!.reviewAction, "needs_you");
  } finally { f.cleanup(); }
});

test("auto-merge: an explicit push URL outside the board stops automatic queuing", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    git(f.repo, "config", "remote.origin.pushurl", "https://github.com/other/widgets");
    await sync(f);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /set remote.origin.pushurl to a single GitHub URL/);
    assert.deepEqual(laterComments(f), []);
  } finally { f.cleanup(); }
});


test("auto-merge: a config error in an otherwise healthy PR batch leaves the method unknown and posts nothing", async () => {
  const f = fixture();
  try {
    const { card } = await pushedCard(f);
    mainEdits(f, ".mergify.yml", "queue_rules: []\n");
    writeFileSync(join(f.ghDir, "config-fail"), "");
    await sync(f);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.mergeMethod, null);
    assert.equal(f.board.getCard(card.id)!.prChecks, "passing");
    assert.deepEqual(merges(f), []);
    assert.deepEqual(laterComments(f), []);
  } finally { f.cleanup(); }
});
