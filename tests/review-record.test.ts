import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import type { CriterionCheck, Finding } from "../shared/findings.js";
import { Integration } from "../server/integration.js";
import { Worker } from "../server/worker.js";
import { AutoReview, reviewerVerdict, sendBackReason } from "../server/auto-review.js";
import { findingComment, reviewRecord, reviewSummary, type RecordedFinding, type ReviewRound } from "../server/review-record.js";
import { approve, commitArgs, fixture, git, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";

const finding = (title: string, fields: Partial<Finding> = {}): Finding =>
  ({ severity: "major", category: "bug", title, why: `${title}: why.`, fix: `${title}: fix.`, path: "server/a.ts", ...fields });
const tokenLogged = finding("Token logged", { severity: "blocker", line: 12 }), noTest = finding("No retry test", { severity: "minor", category: "testing", path: "tests/a.test.ts" });
const round = (runId: string, verdict: string, findings: Finding[], fields: Partial<ReviewRound> = {}): ReviewRound =>
  ({ runId, verdict, reason: "reason", reviewedTree: `tree-${runId}`, findings, fixItems: findings.map(() => null), criteria: [], ...fields });
/** A re-review's criterion on fix-list item `n`. */
const fix = (n: number, verdict: CriterionCheck["verdict"], evidence = "Checked.") => ({ id: `Fix ${n}`, verdict, evidence });
const docsFinding = finding("Docs out of date", { severity: "minor", category: "documentation", path: "README.md" });
/** A record as counts of its settled findings and the titles of its open ones. */
const titles = (record: ReturnType<typeof reviewRecord>) => record && {
  rounds: record.rounds, fixed: record.findings.filter(item => item.state === "fixed").length, dropped: record.findings.filter(item => item.state === "dropped").length,
  open: record.findings.filter(item => item.state === "open").map(item => `${item.finding.title}${item.unverified ? " (unverified)" : ""}`),
};
const opened = (record: ReturnType<typeof reviewRecord>) => record!.findings.filter(item => item.state === "open");
const fixList = [tokenLogged, noTest];

test("a fix-list item asked for again across attempts counts once, as fixed when a later review confirms it", () => {
  const stillLogged = { ...tokenLogged, why: "The retry path still logs it." };
  const rounds = [
    round("r1", "request_changes", fixList),
    // Attempt 2: the test was added, the token is still logged and asked for again as fix-list item 1.
    round("r2", "request_changes", [stillLogged], { fixItems: [1], criteria: [fix(1, "unmet"), fix(2, "met")] }),
    round("r3", "approve", [], { criteria: [fix(1, "met"), fix(2, "met")] }),
  ];
  const record = reviewRecord(rounds, fixList)!;
  assert.deepEqual(titles(record), { rounds: 3, fixed: 2, dropped: 0, open: [] });
  assert.equal(reviewSummary(record), [
    "Topiary's agent reviewer checked this work in 3 review rounds before this pull request opened.", "",
    "- Fixed before this pull request, as a later review confirmed: 2 findings",
    "- Left for a person: none", "",
    "Topiary is posting each finding as a review thread on the diff.",
  ].join("\n"), "before its threads are posted, the summary claims none of them");
  assert.match(reviewSummary(record, { posted: 2, failed: 0, resolved: 2, unresolved: 0 }),
    /- Left for a person: none\n\nPosted as review threads on the diff: 2 of 2 findings\. Resolved after the replies that settled them: 2 of 2 fixed or dropped findings\.$/);
  // Left unmet by the final review, the item is open once, as the final review worded it.
  const unmet = reviewRecord(rounds.slice(0, 2), fixList)!;
  assert.deepEqual(titles(unmet), { rounds: 2, fixed: 1, dropped: 0, open: ["Token logged"] });
  assert.equal(opened(unmet)[0].finding.why, "The retry path still logs it.");
  // A re-review's own change asked for again word for word is the same finding too.
  const regression = finding("Retry loops forever", { path: "server/retry.ts" });
  assert.deepEqual(titles(reviewRecord([round("r1", "approve", []), round("r2", "request_changes", [regression]), round("r3", "request_changes", [regression])], [])),
    { rounds: 3, fixed: 0, dropped: 0, open: ["Retry loops forever"] });
});

test("a second review of the same attempt is its own round and settles what the first one left", () => {
  const stillLogged = { ...tokenLogged, why: "Main's new retry path logs it again." };
  const rounds = [
    round("r1", "request_changes", fixList),
    round("r2", "approve", [], { criteria: [fix(1, "met"), fix(2, "met", "Not valid: the retry is covered by tests/retry.test.ts.")] }),
    // Main moved, so attempt 2 was reviewed again: the token leaks through main's new code.
    round("r2", "request_changes", [stillLogged], { fixItems: [1], criteria: [fix(1, "unmet"), fix(2, "met", "Not valid: covered already.")] }),
  ];
  const record = reviewRecord(rounds, fixList)!;
  assert.deepEqual(titles(record), { rounds: 3, fixed: 0, dropped: 1, open: ["Token logged"] }, "two attempts, three rounds");
  assert.match(reviewSummary(record, { posted: 2, failed: 0, resolved: 1, unresolved: 0 }),
    /- Judged not valid by a later review: 1 finding\n- Left for a person: 1 finding\n\n[^\n]+settled them: 1 of 1 fixed or dropped finding\. The findings left for a person stay open for you to resolve\.$/);
});

test("each fix-list item keeps its own status, so items the reviewer asks for again as one change are each settled once", () => {
  const both = finding("Secrets logged on every retry path", { severity: "blocker", path: "server/retry.ts" });
  const rounds = [
    round("r1", "request_changes", [...fixList, docsFinding]),
    // Items 1 and 2 are one kind of problem, asked for again as one change citing item 1.
    round("r2", "request_changes", [both], { fixItems: [1], criteria: [fix(1, "unmet"), fix(2, "unmet"), fix(3, "met")] }),
  ];
  const list = [...fixList, docsFinding];
  assert.deepEqual(titles(reviewRecord(rounds, list)), { rounds: 2, fixed: 1, dropped: 0, open: ["Secrets logged on every retry path", "No retry test"] });
  const settled = reviewRecord([...rounds, round("r3", "approve", [], { criteria: [fix(1, "met"), fix(2, "met"), fix(3, "met")] })], list)!;
  assert.deepEqual(titles(settled), { rounds: 3, fixed: 3, dropped: 0, open: [] }, "the consolidated change is item 1, counted once");
});

test("a fix list and a round stored before findings had a severity keep their identity when read back", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-rounds-")), repo = join(dir, "repo");
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const board = new Board(join(dir, "board.sqlite"));
  try {
    board.addRepo(repo);
    const card = board.createCard({ repo, title: "t", body: "b" });
    const runs = [1, 2].map(() => { board.setStatus(card.id, "ready"); const run = board.claim(card.id); board.finish(run.id, "review"); return run.id; });
    // An upgraded card: its fix list and first round hold the old shape, `{path, line, comment}`.
    const old = JSON.stringify([{ path: "server/a.ts", line: 4, comment: "Logs the token." }]);
    board.sqlite.prepare("UPDATE cards SET fixList=? WHERE id=?").run(old, card.id);
    board.sqlite.prepare("INSERT INTO review_rounds(cardId, runId, at, verdict, findings) VALUES (?, ?, ?, 'request_changes', ?)").run(card.id, runs[0], "2026-12-01T01:00:00Z", old);
    board.recordReviewRound(card.id, round(runs[1], "approve", [], { criteria: [fix(1, "met")] }));
    const rounds = board.listReviewRounds(card.id, runs[1]);
    assert.deepEqual(rounds[0].findings, [{ path: "server/a.ts", why: "Logs the token.", line: 4 }]);
    assert.deepEqual(rounds[1].criteria, [fix(1, "met")]);
    assert.deepEqual(titles(reviewRecord(rounds, board.fixList(card.id)!)), { rounds: 2, fixed: 1, dropped: 0, open: [] });
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("findings no later review recorded a status for stay open and are told apart from fixes", () => {
  // The re-review listed no fix-list criteria (an older reviewer, or it skipped them), and a person approved.
  const record = reviewRecord([round("r1", "request_changes", fixList), round("r2", "approve", [])], fixList)!;
  assert.deepEqual(titles(record), { rounds: 2, fixed: 0, dropped: 0, open: ["Token logged (unverified)", "No retry test (unverified)"] });
  assert.match(reviewSummary(record), /Fixed before this pull request, as a later review confirmed: none\n- Left for a person: 2 findings; no later review recorded a status for 2 of them\n/);
  assert.match(findingComment(opened(record)[0]), /Left for a person by Topiary's agent reviewer\. No review after the one that raised it recorded whether it was fixed$/);
  // A re-review's new change gets no fix-list status, so one a later review approved past stays unverified.
  const regression = finding("Retry loops forever", { path: "server/retry.ts" });
  assert.deepEqual(titles(reviewRecord([round("r1", "approve", []), round("r2", "request_changes", [regression]), round("r3", "approve", [])], [])),
    { rounds: 3, fixed: 0, dropped: 0, open: ["Retry loops forever (unverified)"] });
  // A send-back a person approved anyway: its findings are open, and checked by the review that raised them.
  assert.deepEqual(titles(reviewRecord([round("r1", "request_changes", [tokenLogged])], [tokenLogged])), { rounds: 1, fixed: 0, dropped: 0, open: ["Token logged"] });
  const asked = reviewRecord([round("r1", "needs_human", [], { reason: "Check it on a phone." })], [])!;
  assert.match(reviewSummary(asked), /in 1 review round before[\s\S]*- Left for a person: no findings, but the reviewer asked for a person to check it: Check it on a phone\.$/);
  assert.equal(reviewRecord([], []), null, "no agent review, no record");
});

test("an inline comment reads Severity · Category: title, then why and the fix; one moved off its line names the line and the tree", () => {
  const item: RecordedFinding = { id: "f1", finding: finding("Timeout ignored", { path: "feature.txt", line: 3 }), tree: "a".repeat(40), state: "open", unverified: false, evidence: "", checkedTree: "" };
  assert.equal(findingComment(item), "🔍 **Major · Bug: Timeout ignored**\n\nTimeout ignored: why.\n\nFix: Timeout ignored: fix.\n\nLeft for a person by Topiary's agent reviewer");
  assert.equal(findingComment(item, true).split("\n\n")[0], "🔍 `feature.txt:3` in the work the reviewer saw (tree aaaaaaaaaaaa)");
  assert.match(findingComment({ ...item, state: "fixed" }), /\n\nRaised by Topiary's agent reviewer$/, "a settled finding was not left for a person");
});

test("a re-review's changes keep the fix-list item each asks for again, in severity order", () => {
  const reply = (fields: Record<string, unknown>) => [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(fields) }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }), "",
  ].join("\n");
  const scope = { body: "## Acceptance criteria\n- AC1: it works", fixList: 2 };
  const parsed = reviewerVerdict(reply({ verdict: "request_changes", reason: "r", changes: [{ ...noTest, fixItem: 2 }, { ...tokenLogged, criterion: "AC1" }] }), scope);
  assert.deepEqual(parsed.changes?.map(item => item.title), ["Token logged", "No retry test"], "blockers first");
  assert.deepEqual(parsed.fixItems, [null, 2]);
  assert.equal(reviewerVerdict(reply({ verdict: "request_changes", reason: "r", changes: [{ ...tokenLogged, criterion: "AC1" }] }), scope).fixItems, undefined, "none asked for again");
});

/** The card worktree's work, committed so a review round can name the tree the reviewer saw. */
function commitWork(f: Fixture, cardId: string): string {
  const worktree = join(f.data, "worktrees", cardId);
  git(worktree, "add", "-A"); git(worktree, ...commitArgs, "work");
  return git(worktree, "rev-parse", "HEAD^{tree}");
}
async function rerun(f: Fixture, cardId: string) {
  f.board.setStatus(cardId, "ready");
  const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(cardId)!);
  await waitForRun(f.board, run.id);
}
const latestRun = (f: Fixture, cardId: string) => f.board.listRuns(cardId)[0].id;
/** The review record's summary comments, as GitHub has them now: edited once the threads are posted. */
const summaries = (f: Fixture) => f.statusComments().filter(item => item.body.includes("Topiary's agent reviewer checked this work"));
const timeout = finding("Timeout ignored", { path: "feature.txt", line: 1 }), docs = finding("Docs out of date", { severity: "minor", category: "documentation", path: "README.md" });

test("opening a pull request posts the review record and a thread for every finding, resolving the settled ones", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), first = latestRun(f, card.id);
    f.board.recordReviewScope(card.id, { fixList });
    f.board.recordReviewRound(card.id, round(first, "request_changes", fixList));
    await rerun(f, card.id);
    const tree = commitWork(f, card.id), second = latestRun(f, card.id);
    f.board.recordReviewRound(card.id, round(second, "request_changes", [timeout, docs], { reviewedTree: tree, criteria: [fix(1, "met"), fix(2, "met")] }));
    assert.equal(f.board.listReviewRounds(card.id, first).length, 1, "rounds of later attempts are not the earlier attempt's");
    const opened = await approve(f, card.id);
    assert.equal(opened.prState, "OPEN");

    const [summary, ...others] = summaries(f);
    assert.equal(others.length, 0, "one summary");
    assert.equal(summary.number, opened.prNumber);
    assert.match(summary.body, /^🔍 Topiary's agent reviewer checked this work in 2 review rounds[\s\S]*as a later review confirmed: 2 findings\n- Left for a person: 2 findings\n\nPosted as review threads on the diff: 4 of 4 findings\. Resolved after the replies that settled them: 2 of 2 fixed or dropped findings\. The findings left for a person stay open for you to resolve\.\n\nPosted by Topiary$/);
    assert.doesNotMatch(summary.body, /Token logged/, "the summary counts findings; their threads name them");
    const head = git(f.origin, "rev-parse", `topiary/${card.id}`);
    // The fixed findings were raised on a tree Git can't compare with the head, so they go on their files.
    assert.deepEqual(f.reviewComments().map(({ id, body, ...fields }) => ({ id, ...fields, heading: body.split("\n")[0] })), [
      { id: 5000, number: opened.prNumber, commit_id: head, path: "server/a.ts", subject_type: "file", heading: "🔍 `server/a.ts:12` in the work the reviewer saw (tree " + `tree-${first}`.slice(0, 12) + ")" },
      { id: 5001, number: opened.prNumber, commit_id: head, path: "tests/a.test.ts", subject_type: "file", heading: "🔍 **Minor · Testing: No retry test**" },
      { id: 5002, number: opened.prNumber, commit_id: head, path: "feature.txt", line: 1, side: "RIGHT", heading: "🔍 **Major · Bug: Timeout ignored**" },
      { id: 5003, number: opened.prNumber, commit_id: head, path: "README.md", subject_type: "file", heading: "🔍 **Minor · Documentation: Docs out of date**" },
    ]);
    assert.match(f.reviewComments()[2].body, /Timeout ignored: why\.\n\nFix: Timeout ignored: fix\.\n\nLeft for a person by Topiary's agent reviewer\n\n<!-- topiary-finding \w+ -->$/);
    assert.match(f.reviewComments()[1].body, /\n\nRaised by Topiary's agent reviewer\n\n<!-- topiary-finding \w+ -->$/);
    // Each fixed finding names the tree the confirming review saw, then that review confirms it, and its thread is resolved.
    const fixedIn = `🛠️ Fixed in tree ${tree.slice(0, 12)}, the work the review below checked.`;
    assert.deepEqual(f.reviewReplies().map(item => [item.in_reply_to, item.body]), [
      [5000, fixedIn], [5000, "🔍 Confirmed fixed: Checked.\n\n<!-- topiary-settled -->"],
      [5001, fixedIn], [5001, "🔍 Confirmed fixed: Checked.\n\n<!-- topiary-settled -->"],
    ]);
    assert.deepEqual(f.resolvedThreads(), ["T_5000", "T_5001"], "the findings left for a person stay open");

    // Pushing again to the open pull request posts no second record, and the sync has nothing to settle.
    await approve(f, card.id);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual([summaries(f).length, f.reviewComments().length, f.reviewReplies().length, f.resolvedThreads().length], [1, 4, 4, 2]);
  } finally { f.cleanup(); }
});

test("reviews through the agent reviewer become rounds, a second review of one attempt included, and Approve posts their record", async () => {
  const f = fixture();
  try {
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was turned on. */ }
    const card = f.board.createCard({ title: "Cache lookups", body: "Cache lookups.\n\n## Acceptance criteria\n- AC1: a miss loads once", repo: f.repo });
    f.board.setStatus(card.id, "ready");
    await waitForRun(f.board, new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!).id);
    const integration = new Integration(f.board, f.data), worker = new Worker(f.board, f.data, f.fakePi);
    /** One agent review answering `verdict`, with the send-back hook on; resolves once an attempt it started reaches Review. */
    const review = async (name: string, verdict: object) => {
      const bin = join(f.dir, name), reply = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } });
      writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ncat <<'EVENTS'\n${reply}\n{"type":"agent_settled","aborted":false}\nEVENTS\n`); chmodSync(bin, 0o755);
      let started: string | undefined;
      await new AutoReview(f.board, integration, bin, latest => { started = worker.start(latest, { kind: "send-back", why: sendBackReason }).id; }).tick();
      if (started) await waitForRun(f.board, started);
    };
    const loads = finding("Loads twice on a miss", { path: "feature.txt", line: 1 });
    await review("first-pi", { verdict: "request_changes", reason: "AC1 not met", changes: [loads] });
    const attempt = latestRun(f, card.id);
    await review("second-pi", { verdict: "approve", reason: "Fixed.", criteria: [fix(1, "unmet", "Still loads twice.")] });
    // Main moved, say: the approval no longer counts and the same attempt is reviewed again.
    assert.equal(f.board.requeueAutoReview(card.id, attempt), true);
    await review("third-pi", { verdict: "approve", reason: "Fixed.", criteria: [fix(1, "met", "Loads once now.")] });
    assert.deepEqual(f.board.listReviewRounds(card.id, attempt).map(item => [item.runId === attempt, item.verdict, item.criteria.map(entry => entry.verdict)]),
      [[false, "request_changes", []], [true, "approve", ["unmet"]], [true, "approve", ["met"]]]);

    await approve(f, card.id);
    assert.equal(summaries(f).length, 1);
    assert.ok(summaries(f)[0].body.startsWith([
      "🔍 Topiary's agent reviewer checked this work in 3 review rounds before this pull request opened.", "",
      "- Fixed before this pull request, as a later review confirmed: 1 finding",
      "- Left for a person: none\n",
    ].join("\n")), summaries(f)[0].body);
    assert.deepEqual(f.reviewComments().map(item => item.path), ["feature.txt"], "the fixed finding has its thread");
    assert.deepEqual(f.reviewReplies().map(item => item.body.split("\n")[0]), [`🛠️ Fixed in tree ${f.board.listReviewRounds(card.id, attempt).at(-1)!.reviewedTree.slice(0, 12)}, the work the review below checked.`, "🔍 Confirmed fixed: Loads once now."]);
    assert.deepEqual(f.resolvedThreads(), ["T_5000"]);
  } finally { f.cleanup(); }
});

test("a finding whose file changed after the review goes on its file, naming the line and the tree the reviewer saw", async () => {
  // Git quotes café.txt in its plain output, so only its exact path shows the file changed.
  for (const file of ["feature.txt", "café.txt"]) {
    const f = fixture();
    try {
      const card = await reviewedCard(f), branch = `topiary/${card.id}`;
      writeFileSync(join(f.data, "worktrees", card.id, file), "the bug\n");
      const tree = commitWork(f, card.id);
      f.board.recordReviewRound(card.id, round(latestRun(f, card.id), "request_changes", [finding("Timeout ignored", { path: file, line: 1 })], { reviewedTree: tree }));
      // Someone pushed the work to the branch and then a line above the finding, before any pull request opened.
      git(join(f.data, "worktrees", card.id), "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      git(f.upstream, "fetch", "-q", "origin", branch); git(f.upstream, "checkout", "-q", "FETCH_HEAD");
      writeFileSync(join(f.upstream, file), "inserted above\nthe bug\n");
      git(f.upstream, "add", file); git(f.upstream, ...commitArgs, "insert a line"); git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      const head = git(f.origin, "rev-parse", branch);

      await approve(f, card.id);
      const [moved] = f.reviewComments();
      assert.deepEqual([moved.commit_id, moved.path, moved.line, moved.subject_type], [head, file, undefined, "file"], file);
      assert.ok(moved.body.startsWith(`🔍 \`${file}:1\` in the work the reviewer saw (tree ${tree.slice(0, 12)})\n\n**Major · Bug: Timeout ignored**`), moved.body);
    } finally { f.cleanup(); }
  }
});

test("Approve returns once the pull request is recorded, while its review record is still posting, and a later failure is logged", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data);
    f.board.recordReviewRound(card.id, round(latestRun(f, card.id), "request_changes", [timeout]));
    let release!: () => void, posting = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // GitHub holds the summary comment until the test lets it fail.
    f.github.createComment = async () => { posting = true; await gate; throw new Error("GitHub timed out"); };
    const errors = t.mock.method(console, "error", () => {});
    const opened = await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
    assert.equal(posting, true, "posting started");
    assert.deepEqual([opened.prState, opened.prNumber, f.board.getCard(card.id)!.prPushedRunId], ["OPEN", 100, latestRun(f, card.id)], "the pull request and its push are recorded");
    assert.deepEqual(f.reviewComments(), [], "nothing past the held comment has posted");
    release();
    await integration.reviewRecordsPosted();
    assert.ok(errors.mock.calls.some(call => String(call.arguments[0]) === "Could not post the review record's summary on acme/widgets#100: GitHub timed out"));
    assert.equal(f.reviewComments().length, 1, "the inline comment still posts after the summary fails");
  } finally { f.cleanup(); }
});

test("a review record that fails to prepare or post never changes the pull request Topiary opened and recorded", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    f.board.listReviewRounds = () => { throw new Error("rounds unreadable"); };
    const errors = t.mock.method(console, "error", () => {});
    const opened = await approve(f, card.id);
    assert.deepEqual([opened.prState, opened.prNumber, f.board.getCard(card.id)!.prPushedRunId], ["OPEN", 100, latestRun(f, card.id)], "the pull request and its push are recorded");
    assert.ok(errors.mock.calls.some(call => String(call.arguments[0]).includes("Could not post the review record on acme/widgets#100: rounds unreadable")));
    assert.deepEqual([summaries(f).length, f.reviewComments().length], [0, 0]);
  } finally { f.cleanup(); }
});

// One fixture per test: each takes up to 40 s on a loaded Windows runner, and a test the runner times out restores PATH
// in its late `finally` while the next test runs, which then reaches the real gh.
test("a finding whose line GitHub refuses goes on its file, naming the line", async () => {
  const g = fixture();
  try {
    const card = await reviewedCard(g);
    g.board.recordReviewRound(card.id, round(latestRun(g, card.id), "request_changes", [timeout, docs], { reviewedTree: commitWork(g, card.id) }));
    // GitHub refuses the line, so the finding goes on its file.
    writeFileSync(join(g.ghDir, "review-line-error"), "");
    await approve(g, card.id);
    assert.deepEqual(g.reviewComments().map(item => [item.path, item.line, item.subject_type]), [["feature.txt", undefined, "file"], ["README.md", undefined, "file"]]);
    assert.match(g.reviewComments()[0].body, /^🔍 `feature\.txt:1` in the work the reviewer saw/);
  } finally { g.cleanup(); }
});

test("a pull request still opens when every comment of its review record fails", async t => {
  t.mock.method(console, "error", () => {});
  const h = fixture();
  try {
    const card = await reviewedCard(h);
    h.board.recordReviewRound(card.id, round(latestRun(h, card.id), "request_changes", [timeout]));
    writeFileSync(join(h.ghDir, "comment-error"), "");
    writeFileSync(join(h.ghDir, "review-comment-error"), "");
    const opened = await approve(h, card.id);
    assert.equal(opened.prState, "OPEN", "every comment failed and the pull request still opened");
    assert.deepEqual([h.prs().length, summaries(h).length, h.reviewComments().length], [1, 0, 0]);
  } finally { h.cleanup(); }
});

test("publishing a local merge as a pull request posts the review record of the approved attempt", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f), integration = new Integration(f.board, f.data);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    const candidate = git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD");
    // The person approved while the reviewer's finding was still open.
    f.board.recordReviewRound(card.id, round(latestRun(f, card.id), "request_changes", [timeout], { reviewedTree: git(f.repo, "rev-parse", `${candidate}^{tree}`) }));
    f.board.setIntegration(f.repoBoard.id, "github-pr");

    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    await integration.reviewRecordsPosted();
    assert.equal(published.card.prNumber, 100);
    assert.match(summaries(f)[0].body, /in 1 review round[\s\S]*- Left for a person: 1 finding/);
    assert.deepEqual(f.reviewComments().map(item => [item.number, item.commit_id, item.path, item.line]), [[100, candidate, "feature.txt", 1]]);
  } finally { f.cleanup(); }
});

test("a review on the open pull request's head settles its threads through the sync, without another push", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), first = latestRun(f, card.id), tree = commitWork(f, card.id);
    f.board.recordReviewScope(card.id, { fixList: [timeout, docs] });
    f.board.recordReviewRound(card.id, round(first, "request_changes", [timeout, docs], { reviewedTree: tree }));
    // A person approved past the reviewer's findings, so both are left for a person.
    await approve(f, card.id);
    const head = git(f.origin, "rev-parse", `topiary/${card.id}`), pushes = () => f.calls().filter(call => call[0] === "pr" && call[1] === "create").length;
    assert.equal(git(f.origin, "rev-parse", `${head}^{tree}`), tree, "the pull request holds the reviewed work");
    assert.deepEqual([f.reviewComments().map(item => item.id), f.reviewReplies(), f.resolvedThreads()], [[5000, 5001], [], []]);

    // A re-review of the same head hands off to a person: it judges the docs finding not valid, and confirms a fix
    // to the timeout that is only in a tree the pull request does not hold yet.
    f.board.recordReviewRound(card.id, round(first, "needs_human", [], { reviewedTree: "f".repeat(40), criteria: [fix(1, "met", "Reads the timeout now."), fix(2, "met", "Not valid: README.md has no such section.")] }));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.reviewReplies().map(item => [item.in_reply_to, item.body]), [[5001, "🔍 Not valid: README.md has no such section.\n\n<!-- topiary-settled -->"]]);
    assert.deepEqual(f.resolvedThreads(), ["T_5001"], "the unpublished fix leaves its thread open");
    assert.deepEqual([git(f.origin, "rev-parse", `topiary/${card.id}`), pushes()], [head, 1], "nothing was pushed");
    assert.deepEqual(f.board.listReviewThreadsPending(f.repo), [], "settled as far as the head allows");

    // The same review confirming the fix in the tree the pull request holds settles it, naming the head.
    f.board.recordReviewRound(card.id, round(first, "needs_human", [], { reviewedTree: tree, criteria: [fix(1, "met", "Reads the timeout now."), fix(2, "met", "Not valid: README.md has no such section.")] }));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.reviewReplies().slice(1).map(item => [item.in_reply_to, item.body]), [
      [5000, `🛠️ Fixed in ${head.slice(0, 12)}, this pull request's head, which is the work the review below checked.`],
      [5000, "🔍 Confirmed fixed: Reads the timeout now.\n\n<!-- topiary-settled -->"],
    ]);
    assert.deepEqual(f.resolvedThreads(), ["T_5001", "T_5000"]);
    assert.deepEqual([summaries(f).length, f.reviewComments().length], [1, 2], "no second record and no new threads");
  } finally { f.cleanup(); }
});

test("a push carrying a reviewed fix to an open pull request settles its thread on the next sync, and a thread resolved by hand is left alone", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), first = latestRun(f, card.id);
    f.board.recordReviewScope(card.id, { fixList: [timeout, docs] });
    f.board.recordReviewRound(card.id, round(first, "request_changes", [timeout, docs], { reviewedTree: commitWork(f, card.id) }));
    await approve(f, card.id);
    writeFileSync(join(f.ghDir, "resolved-threads.log"), `${JSON.stringify("T_5001")}\n`);
    await rerun(f, card.id);
    writeFileSync(join(f.data, "worktrees", card.id, "timeout.txt"), "read\n");
    const tree = commitWork(f, card.id);
    f.board.recordReviewRound(card.id, round(latestRun(f, card.id), "approve", [], { reviewedTree: tree, criteria: [fix(1, "met", "Reads the timeout now."), fix(2, "met", "Not valid: README.md has no such section.")] }));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.reviewReplies(), [], "the fix is not on the pull request yet; the dropped finding's thread was resolved by hand");

    await approve(f, card.id);
    const head = git(f.origin, "rev-parse", `topiary/${card.id}`);
    assert.equal(git(f.origin, "rev-parse", `${head}^{tree}`), tree);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.reviewReplies().map(item => [item.in_reply_to, item.body.split("\n")[0]]), [
      [5000, `🛠️ Fixed in ${head.slice(0, 12)}, this pull request's head, which is the work the review below checked.`], [5000, "🔍 Confirmed fixed: Reads the timeout now."],
    ]);
    assert.deepEqual(f.resolvedThreads(), ["T_5001", "T_5000"]);
  } finally { f.cleanup(); }
});

test("posting failures show in the summary, and a failed reply or resolve is retried by the sync without stopping the pull request", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), first = latestRun(f, card.id);
    f.board.recordReviewScope(card.id, { fixList: [timeout] });
    f.board.recordReviewRound(card.id, round(first, "request_changes", [timeout]));
    f.board.recordReviewRound(card.id, round(first, "approve", [], { criteria: [fix(1, "met", "Not valid: config.ts reads the timeout.")] }));
    const errors = t.mock.method(console, "error", () => {});
    const logged = (pattern: RegExp) => errors.mock.calls.some(call => pattern.test(String(call.arguments[0])));
    writeFileSync(join(f.ghDir, "review-reply-error"), "");
    const opened = await approve(f, card.id);
    assert.equal(opened.prState, "OPEN");
    assert.match(summaries(f)[0].body, /- Judged not valid by a later review: 1 finding\n- Left for a person: none\n\nPosted as review threads on the diff: 1 of 1 finding\. Resolved after the replies that settled them: 0 of 1 fixed or dropped finding\. Topiary retries the 1 thread a failed reply or resolve left open on its next GitHub sync\.\n/);
    assert.deepEqual([f.reviewComments().length, f.reviewReplies().length, f.resolvedThreads().length], [1, 0, 0], "unanswered, the thread stays open");
    assert.ok(logged(/^Could not reply in the review thread of feature\.txt:1 on acme\/widgets#100: /));
    assert.equal(f.board.listReviewThreadsPending(f.repo).length, 1, "queued for the sync");

    // The next sync answers it with the reviewer's evidence; resolving fails.
    rmSync(join(f.ghDir, "review-reply-error")); writeFileSync(join(f.ghDir, "resolve-error"), "");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.reviewReplies().map(item => [item.in_reply_to, item.body]), [[5000, "🔍 Not valid: config.ts reads the timeout.\n\n<!-- topiary-settled -->"]]);
    assert.ok(logged(/^Could not resolve the review thread of feature\.txt:1 on acme\/widgets#100: /));

    // Threads GitHub can't list are logged; once it can, the answered thread is resolved without a second answer.
    rmSync(join(f.ghDir, "resolve-error")); writeFileSync(join(f.ghDir, "review-threads-error"), "");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.ok(logged(/^Could not read the review threads on acme\/widgets#100: /));
    rmSync(join(f.ghDir, "review-threads-error"));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual([f.reviewReplies().length, f.resolvedThreads(), f.board.listReviewThreadsPending(f.repo)], [1, ["T_5000"], []]);
  } finally { f.cleanup(); }
});

test("a finding GitHub refuses to post is counted apart in the summary", async t => {
  t.mock.method(console, "error", () => {});
  const g = fixture();
  try {
    const card = await reviewedCard(g);
    g.board.recordReviewRound(card.id, round(latestRun(g, card.id), "request_changes", [timeout, docs]));
    // GitHub takes the first thread and refuses the second.
    const post = g.github.reviewComment.bind(g.github);
    g.github.reviewComment = async (...args) => { if (args[3] === "README.md") throw new Error("HTTP 502"); return post(...args); };
    await approve(g, card.id);
    assert.match(summaries(g)[0].body, /\n\nPosted as review threads on the diff: 1 of 2 findings\. 1 could not be posted; Topiary logged why\. The findings left for a person stay open for you to resolve\.\n/);
  } finally { g.cleanup(); }
});

test("a pull request with more review threads than one read holds is never taken as read whole", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), first = latestRun(f, card.id);
    f.board.recordReviewScope(card.id, { fixList: [timeout] });
    f.board.recordReviewRound(card.id, round(first, "request_changes", [timeout]));
    await approve(f, card.id);
    // Eleven pages of other threads come after the finding's, past the ten Topiary reads.
    writeFileSync(join(f.ghDir, "thread-page-size"), "1");
    for (let n = 0; n < 11; n++) writeFileSync(join(f.ghDir, "review-comments.log"), `${JSON.stringify({ id: 6000 + n, number: 100, body: "Someone's thread", path: "feature.txt" })}\n`, { flag: "a" });
    const read = await f.github.reviewThreads("acme/widgets", 100);
    assert.deepEqual([read.threads.length, read.complete, read.threads[0].commentId], [10, false, 5000]);

    const errors = t.mock.method(console, "error", () => {});
    f.board.recordReviewRound(card.id, round(first, "approve", [], { criteria: [fix(1, "met", "Not valid: config.ts reads the timeout.")] }));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(f.resolvedThreads(), ["T_5000"], "the thread it found is settled");
    assert.ok(errors.mock.calls.some(call => String(call.arguments[0]).startsWith("Could not read every review thread on acme/widgets#100: GitHub returned the first 10 and more follow")));
    assert.equal(f.board.listReviewThreadsPending(f.repo).length, 1, "the rest are tried again");
  } finally { f.cleanup(); }
});

test("upgrading makes each earlier review verdict one round, without reused hand-offs, merge conflicts or reviews that reached none", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-review-rounds-")), path = join(dir, "board.sqlite"), repo = join(dir, "repo");
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  let board = new Board(path);
  try {
    board.addRepo(repo);
    const card = board.createCard({ repo, title: "t", body: "b" });
    const runs = [1, 2, 3, 4, 5, 6].map(() => { board.setStatus(card.id, "ready"); const run = board.claim(card.id); board.finish(run.id, "review"); return run.id; });
    const insert = board.sqlite.prepare(`INSERT INTO auto_review_jobs(cardId, runId, state, startedAt, finishedAt, verdict, verdictReason, requests, changes, reusedFrom, reviewedTree, criteria, details, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost)
      VALUES (?, ?, 'needs_human', ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, 0, 0)`);
    const at = (hour: number) => `2026-12-01T0${hour}:00:00Z`;
    // A send-back from before verdicts were saved, a hand-off whose re-review checked the fix list, its copy kept for
    // the next attempt, Topiary's merge conflict verdict, and a review that stopped.
    insert.run(card.id, runs[0], at(1), at(1), "", "", "", JSON.stringify([tokenLogged]), "", "tree1", "");
    insert.run(card.id, runs[1], at(2), at(2), "request_changes", "handed off", JSON.stringify([noTest]), "", "", "tree2", JSON.stringify([fix(1, "met")]));
    insert.run(card.id, runs[2], at(3), at(3), "request_changes", "handed off", JSON.stringify([noTest]), "", runs[1], "tree2", "");
    insert.run(card.id, runs[3], at(4), at(4), "request_changes", "The work does not merge cleanly with current main.", JSON.stringify([docsFinding]), "", "", "", "");
    insert.run(card.id, runs[4], at(5), at(5), "", "", "", "", "", "", "");
    board.sqlite.exec("DROP TABLE review_rounds; DELETE FROM migrations WHERE name='20261206T1200-review-rounds'");
    board.close();
    board = new Board(path);
    assert.deepEqual(board.listReviewRounds(card.id, runs[5]).map(item => [item.runId, item.verdict, item.reviewedTree, item.findings.map(entry => entry.title), item.fixItems, item.criteria.map(entry => entry.id)]), [
      [runs[0], "request_changes", "tree1", ["Token logged"], [null], []],
      [runs[1], "request_changes", "tree2", ["No retry test"], [null], ["Fix 1"]],
    ]);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
