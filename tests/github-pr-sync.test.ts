import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { GitHub, GitHubSync, topiaryRequests, checksState, fixableFailures, maxCiReworks, trimFailedLog, updatePullRequestStatus, type PullRequest } from "../server/github.js";
import type { Card } from "../server/board.js";
import { fixture, git, commitArgs, waitFor, waitForRun, reviewedCard, approve, externalRow, conflictingPr, setCardColumns } from "./github-pr-fixture.js";
import { startServer } from "./server.js";

// After the PR is open: syncing its state back to the card, sending CI failures and conflicts to the agent, and
// /topiary comments on the PR.

test("github-pr: when the board's pull request query times out, each Review card is still linked and settled on its own", async () => {
  const f = fixture();
  try {
    f.board.setAutoMerge(f.repoBoard.id, false); // Count PR lookups without the live check on main.
    // One card opened its PR through Approve; the other's PR was opened outside Topiary, so the card has no PR number yet.
    const open = await reviewedCard(f, "Open one");
    await approve(f, open.id);
    const merged = await reviewedCard(f, "Merged one");
    assert.equal(merged.prNumber, null);
    const merge = f.landUpstream("merged.txt");
    const [pr] = f.prs();
    f.setPrs([
      { ...pr, statusCheckRollup: [{ conclusion: "FAILURE" }] },
      { number: 200, url: "https://github.com/acme/widgets/pull/200", state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefName: `topiary/${merged.id}`, headRefOid: merge, statusCheckRollup: [] },
    ]);
    writeFileSync(join(f.ghDir, "query-fail"), "");
    const before = f.calls().length;
    await f.sync.syncBoard(f.repoBoard.id);

    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "", "a failed board query is not a board error");
    const queries = f.calls().slice(before).filter(call => call[1] === "graphql");
    const asked = (call: string[] | undefined) => (call ?? []).filter(arg => /^p\d+=/.test(arg)).map(arg => arg.replace(/^p\d+=/, "")).sort();
    assert.deepEqual(asked(queries[0]), ["100", `topiary/${merged.id}`].sort(), "the board query asked for both cards: the recorded PR by number, the other by branch");
    assert.deepEqual(queries.slice(1).map(asked).sort(), [["100"], [`topiary/${merged.id}`]].sort(), "then each card on its own");
    const current = f.board.getCard(open.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.prNumber, 100);
    assert.equal(current.prChecks, "failing");
    assert.equal(current.prError ?? "", "");
    const settled = f.board.getCard(merged.id)!;
    assert.equal(settled.prNumber, 200, "the PR opened outside Topiary is linked");
    // Its head is main's, not the card's uncommitted work, so the merge is unproven and waits for a person (P6).
    assert.equal(settled.status, "review");
    assert.equal(f.board.lifecycle.facts(merged.id)?.pr.mergeUnproven, true);
    assert.equal(git(f.repo, "rev-parse", "main"), merge, "main still fast-forwards");
  } finally { f.cleanup(); }
});

test("github-pr: a Failed card whose PR merges on GitHub is Done, and its open PR starts no runs", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "Failed with a PR");
    await approve(f, card.id);
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.prepare("UPDATE cards SET status='failed' WHERE id=?").run(card.id); } finally { db.close(); }
    const [pr] = f.prs();
    const runs = f.board.listRuns(card.id).length;
    f.setPrs([{ ...pr, mergeable: "CONFLICTING", statusCheckRollup: [{ conclusion: "FAILURE" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "failed");
    assert.equal(f.board.listRuns(card.id).length, runs, "no conflict repair or CI fix run on a Failed card");
    const merge = f.landUpstream("fixed-by-hand.txt");
    const head = git(f.origin, "rev-parse", `topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: head, statusCheckRollup: [] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
  } finally { f.cleanup(); }
});

test("github-pr: a PR closed without merging sends the card to Needs you with the reason", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "failed");
    assert.equal(current.prState, "CLOSED");
    assert.match(current.prError ?? "", /#100 was closed without merging/);
    assert.equal(externalRow(f, card.id), undefined);
  } finally { f.cleanup(); }
});

test("github-pr: running a card again after its PR closed waits for Approve, which opens a new PR", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "failed");

    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    new Integration(f.board, f.data).recordChangedFiles(f.board.getCard(card.id)!);
    await f.sync.syncBoard(f.repoBoard.id);
    const rerun = f.board.getCard(card.id)!;
    assert.equal(rerun.status, "review", rerun.prError ?? "");
    assert.equal(rerun.prClosedNumber, 100);
    assert.equal(rerun.prNumber, null);
    assert.equal(rerun.reviewWait, null, "the person's turn");
    assert.equal(rerun.reviewAction, "pr_ready");

    await approve(f, card.id);
    assert.equal(f.prs().length, 2, "a new PR");
    const approved = f.board.getCard(card.id)!;
    assert.equal(approved.prNumber, 101);
    assert.equal(approved.prState, "OPEN");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "review", "the new open PR keeps the card in Review");
  } finally { f.cleanup(); }
});

test("github-pr: a sync that read the Failed card before it ran again does not link the closed PR back", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "failed");

    // Hold the next sync at its PR query, by which point it has read the Failed card still linked to #100.
    const list = f.github.cardPullRequests.bind(f.github);
    let listed!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { listed = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    f.github.cardPullRequests = async (repo, lookups) => { listed(); await held; return list(repo, lookups); };
    const stale = f.sync.syncBoard(f.repoBoard.id);
    await reached;
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    release();
    await stale;
    f.github.cardPullRequests = list;
    assert.equal(f.board.getCard(card.id)?.prNumber, null, "the held sync left #100 unlinked");

    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    new Integration(f.board, f.data).recordChangedFiles(f.board.getCard(card.id)!);
    await f.sync.syncBoard(f.repoBoard.id);
    const rerun = f.board.getCard(card.id)!;
    assert.equal(rerun.status, "review", rerun.prError ?? "");
    assert.equal(rerun.prNumber, null);
    assert.equal(rerun.prClosedNumber, 100);
    assert.equal(rerun.reviewWait, null, "the person's turn");
    assert.equal(rerun.reviewAction, "pr_ready");
  } finally { f.cleanup(); }
});

test("github-pr: a closed PR reopened after the card ran again is its PR again, and closing it again sends the card to Needs you", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "review");

    f.setPrs([{ ...pr, state: "OPEN" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.prState, "OPEN", "the reopened PR is linked again");
    await approve(f, card.id);
    assert.equal(f.prs().length, 1, "Approve pushes to the reopened PR");
    assert.equal(f.board.getCard(card.id)?.prPushedRunId, run.id);

    f.setPrs(f.prs().map(item => ({ ...item, state: "CLOSED" })));
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "failed");
    assert.match(current.prError ?? "", /#100 was closed without merging/);
  } finally { f.cleanup(); }
});

test("github-pr: a PR opened outside Topiary and closed before the first sync still sends the card to Needs you", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    assert.equal(card.prNumber, null);
    f.setPrs([{ number: 200, url: "https://github.com/acme/widgets/pull/200", state: "CLOSED", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}`, headRefOid: "", statusCheckRollup: [] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "failed");
    assert.equal(current.prNumber, 200);
    assert.match(current.prError ?? "", /#200 was closed without merging/);
  } finally { f.cleanup(); }
});

test("checks: only the newest run of each check counts, and cancelled checks are not sent to the agent", () => {
  const rollup = (statusCheckRollup: PullRequest["statusCheckRollup"]) => ({ statusCheckRollup });
  const run = (name: string, conclusion: string, startedAt: string) => ({ __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, startedAt });
  assert.equal(checksState(rollup([run("pr-body", "CANCELLED", "2026-01-01T00:00:00Z"), run("pr-body", "SUCCESS", "2026-01-01T00:01:00Z")])), "passing");
  assert.equal(checksState(rollup([run("lint", "SUCCESS", "2026-01-01T00:00:00Z"), run("lint", "FAILURE", "2026-01-01T00:01:00Z")])), "failing");
  assert.equal(checksState(rollup([{ status: "IN_PROGRESS", conclusion: "" }, { status: "COMPLETED", conclusion: "SUCCESS" }])), "pending", "unnamed checks are kept apart");
  const mixed = rollup([run("lint", "FAILURE", "2026-01-01T00:00:00Z"), run("deploy", "CANCELLED", "2026-01-01T00:00:00Z"), run("ok", "SUCCESS", "2026-01-01T00:00:00Z")]);
  assert.deepEqual(fixableFailures(mixed).map(check => check.name), ["lint"]);
  const log = "CI\tCheck\t\uFEFF2026-10-27T14:18:49.5588276Z ##[group]Run node check.ts\nCI\tCheck\t2026-10-27T14:18:51.5173558Z \u001b[36;1mDB test coverage: add a test\u001b[0m\nCI\tCheck\t2026-10-27T14:18:51.5231714Z ##[error]Process completed with exit code 1.\n";
  assert.equal(trimFailedLog(log), "DB test coverage: add a test\n##[error]Process completed with exit code 1.");
});

test("github-pr: a draft PR failing CI is not sent back until it is marked ready", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    // Mergify fails its merge protection because CI skipped every job on the draft.
    const rollup = [
      { __typename: "CheckRun", name: "Mergify Merge Protections", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done },
      { __typename: "CheckRun", name: "ci-heavy", workflowName: "CI", status: "COMPLETED", conclusion: "SKIPPED", startedAt: done, completedAt: done },
    ];
    const comments = f.comments().length + f.status().length;
    f.setPrs([{ ...pr, isDraft: true, headRefOid: pushed, statusCheckRollup: rollup }]);
    await sync.syncBoard(f.repoBoard.id);
    let current = f.board.getCard(card.id)!;
    assert.deepEqual(started, []);
    assert.equal(current.ciReworks, 0);
    assert.equal(current.reviewWait, null);
    assert.match(current.prError ?? "", /draft PR.*mark the PR ready/);
    assert.equal(f.comments().length + f.status().length, comments, "nothing is posted on the draft");

    f.setPrs([{ ...pr, isDraft: false, headRefOid: pushed, statusCheckRollup: [...rollup, { ...rollup[0], name: "lint", workflowName: "CI" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.deepEqual(started, [card.id], "once ready, the failure goes back to the agent as usual");
  } finally { f.cleanup(); }
});

test("github-pr: a red Mergify merge gate is a wait, not a CI failure, and does not hold back a real one", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const check = (name: string, conclusion: string, workflowName = "CI") => ({ __typename: "CheckRun", name, workflowName, status: "COMPLETED", conclusion, startedAt: done, completedAt: done });
    const gate = check("Mergify Merge Protections", "FAILURE", "");

    // CI has passed, but Mergify has not re-evaluated yet.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [gate, check("web", "SUCCESS")] }]);
    await sync.syncBoard(f.repoBoard.id);
    let current = f.board.getCard(card.id)!;
    assert.deepEqual(started, []);
    assert.equal(current.ciReworks, 0);
    assert.equal(current.prChecks, "pending");
    assert.equal(current.reviewWait, "github");

    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [gate, check("web", "FAILURE")] }]);
    await sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.prChecks, "failing");
    assert.deepEqual(started, [card.id], "the real failure goes back without waiting for the gate");
    const feedback = f.board.getCiFeedback(card.id)?.failures ?? "";
    assert.match(feedback, /CI \/ web: failure/);
    assert.doesNotMatch(feedback, /Mergify/);
  } finally { f.cleanup(); }
});

test("github-pr: a PR failing CI goes back to the agent with the failures, once per pushed commit", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  // This Pi records its prompt, then changes the work so the retry has something new to review.
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const started: string[] = [];
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); return worker.start(card); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/55" };
    writeFileSync(join(f.ghDir, "job-55.log"), "CI\tlint\t2026-10-27T14:18:51.5173558Z feature.txt: missing newline\n");

    // Another check still running: wait so the agent gets every failure at once.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { name: "test", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.board.getCard(card.id)!.prChecks, "failing");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix", "Topiary is about to send the failure to Pi");

    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { ...lint, name: "test", conclusion: "SUCCESS", detailsUrl: "" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    const latest = f.board.listRuns(card.id)[0]; assert.equal(latest.status, "review", `${latest.error} ${latest.output}`);
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, new RegExp(`failed CI at ${pushed}`));
    assert.match(prompt, /authorized to change that pull request \(#100, https:\/\/github.com\/acme\/widgets\/pull\/100\) with `gh pr edit`/);
    assert.match(prompt, /gh run rerun <run-id> --failed/);
    assert.match(prompt, /repository's instructions and linked skills/);
    assert.match(prompt, /run the matching local checks the repository calls for/i);
    assert.match(prompt, /Do anything you can do in this worktree yourself/);
    assert.doesNotMatch(prompt, /reproducing all of CI/);
    assert.deepEqual(f.comments(), [], "routine progress is not a new comment");
    assert.equal(f.status().length, 1);
    assert.match(f.status()[0], new RegExp(`^CI failed at ${pushed.slice(0, 12)}: \`CI / lint\`\\. Topiary sent this back .*automatic fix run 1 of 3`));
    assert.match(prompt, /### CI \/ lint: failure\nhttps:\/\/github.com\/acme\/widgets\/actions\/runs\/1\/job\/55\n\n```\nfeature.txt: missing newline\n```/);
    assert.doesNotMatch(prompt, /CI \/ test/, "passing checks are left out");
    let current = f.board.getCard(card.id)!;
    assert.equal(current.ciReworks, 1);
    assert.equal(current.reviewWait, null, "the fix run's work needs your Approve to reach the PR");
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the failures went to that run");

    // The same commit is not sent back twice, even though the PR still shows it failing.
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.prError, null);

    // Approving the fix pushes to the same PR, and a new failure sends it back again.
    const updated = await approve(f, card.id);
    assert.equal(updated.prNumber, 100);
    assert.equal(f.prs().length, 1, "the open PR was reused");
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.match(f.status().at(-1)!, new RegExp(`^Topiary pushed ${fixed.slice(0, 12)}: changes the operator reviewed and approved`));
    assert.notEqual(fixed, pushed);
    f.setPrs([{ ...pr, headRefOid: fixed, statusCheckRollup: [lint] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.ciReworks, 2);
    // Send-back, push and the second send-back are three lines on one status comment, not three comments.
    const timeline = f.status();
    assert.equal(timeline.length, 3);
    assert.match(timeline[2], new RegExp(`^CI failed at ${fixed.slice(0, 12)}: .*automatic fix run 2 of 3`));
    assert.equal(current.prStatusComment, `acme/widgets#100:${f.statusComments()[0].id}`);
    assert.deepEqual(f.comments(), [], "none of it was a new comment");
  } finally { f.cleanup(); }
});

test("status comment: routine lines append to one comment per PR, a deleted one is posted again, and failures are only logged", async () => {
  const comments = new Map<string, { number: number; body: string }>();
  let nextId = 1, failing = false;
  const fake = {
    async createComment(_repo: string, number: number, body: string) { if (failing) throw new Error("HTTP 502"); const id = String(nextId++); comments.set(id, { number, body }); return id; },
    async getComment(_repo: string, id: string) { if (failing) throw new Error("HTTP 502"); return comments.get(id)?.body ?? null; },
    async editComment(_repo: string, id: string, body: string) { if (failing) throw new Error("HTTP 502"); comments.get(id)!.body = body; },
  } as unknown as GitHub;
  let stored: string | null = null;
  const store = { getCard: () => ({ prStatusComment: stored }), setPrStatusComment: (_id: string, value: string) => { stored = value; } };
  const lines = (id: string) => comments.get(id)!.body.split("\n").filter(line => line.startsWith("- ")).map(line => line.replace(/^- .*? UTC: /, ""));
  const update = (line: string, number = 7, summary?: string) => updatePullRequestStatus(fake, store, "card-1", "acme/widgets", number, line, summary);

  await update("CI failed at abc. Sent back.");
  await update("Topiary pushed def: a fix.", 7, "ran the tests\n\nall green");
  // Two updates at once (a sync pass and a push) each land, on the same comment.
  await Promise.all([update("Conflict repair 1 of 3 started."), update("Topiary pushed ghi:\nmulti-line\nwhy.")]);
  assert.equal(comments.size, 1);
  assert.equal(stored, "acme/widgets#7:1");
  assert.deepEqual(lines("1"), ["CI failed at abc. Sent back.", "Topiary pushed def: a fix.", "Conflict repair 1 of 3 started.", "Topiary pushed ghi: multi-line why."]);
  assert.match(comments.get("1")!.body, /Latest run summary<\/summary>\n\nran the tests\n\nall green\n\n<\/details>/, "the run summary is kept across edits");
  assert.match(comments.get("1")!.body, /Posted by Topiary$/);

  // Someone deleted it: the next line starts a new comment, and its id replaces the old one.
  comments.delete("1");
  await update("CI failed at jkl. Sent back.");
  assert.equal(stored, "acme/widgets#7:2");
  assert.deepEqual(lines("2"), ["CI failed at jkl. Sent back."]);

  // A new pull request for the card gets its own status comment.
  await update("Topiary pushed mno: reopened.", 8);
  assert.equal(stored, "acme/widgets#8:3");
  assert.equal(comments.get("3")!.number, 8);

  // GitHub failing is logged and never thrown, and leaves the stored comment alone.
  failing = true;
  const errors: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try { await update("lost line", 8); } finally { console.error = original; }
  assert.match(errors.join("\n"), /Could not update Topiary's status comment on acme\/widgets#8: HTTP 502/);
  assert.equal(stored, "acme/widgets#8:3");
  await update("no PR yet", 0);
  assert.equal(comments.size, 2);
});

test("github-pr: a CI fix run starts from origin/main merged in, and hears about checks that were cancelled", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt"), treeFile = join(f.dir, "tree.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nls > "${treeFile}"\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    // main moves after the PR head was pushed, and merges with the card cleanly.
    const tip = f.landUpstream("from-main.txt");
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/55" };
    const cancelled = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "CANCELLED", startedAt: done, completedAt: done };
    writeFileSync(join(f.ghDir, "job-55.log"), "CI\tlint\t2026-10-27T14:18:51.5173558Z feature.txt: missing newline\n");
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, cancelled] }]);
    await sync.syncBoard(f.repoBoard.id);
    const started = f.board.listRuns(card.id)[0];
    assert.equal(started.attempt, 2);
    await waitForRun(f.board, started.id);
    assert.equal(f.board.getCard(card.id)!.status, "review");
    const run = f.board.getRun(started.id)!;
    f.board.recordChangedFiles(run.id, 1);
    assert.equal(run.status, "review", `${run.error} ${run.output}`);
    assert.match(run.output, /Merged origin\/main into the card branch \(/);
    const worktree = join(f.data, "worktrees", card.id);
    assert.match(readFileSync(treeFile, "utf8"), /from-main\.txt/, "Pi started on a tree that includes main");
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), tip, "main is merged, not rebased in");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, new RegExp(`Topiary already merged origin/main \\(${tip}\\)`));
    assert.match(prompt, /### Not run\nThese checks were cancelled before they finished.*: CI \/ test\./);
    assert.doesNotMatch(prompt, /full local verification/, "cancelled checks do not change the repository's local checks");
  } finally { f.cleanup(); }
});

test("github-pr: CI fix runs retry a start that failed, stop at the limit, and leave work the operator is changing alone", async () => {
  const f = fixture();
  const started: string[] = [];
  let refuse = false;
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => {
    if (refuse) throw new Error("Repository is at its 1-run concurrency limit");
    started.push(card.id);
  });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);

    // Uncommitted work in the card worktree: someone is already on it.
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "scratch.txt"), "wip\n");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "a failure Topiary will not send back is yours");
    rmSync(join(worktree, "scratch.txt"));

    refuse = true;
    await sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /could not start a fix run yet: Repository is at its 1-run concurrency limit/);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix", "the fix run starts on the next sync");
    refuse = false;
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id], "the next sync started it");
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "a retried start is the same round");
    // The fake rework does not run Pi, so the failures are still waiting. A rerun that passes drops them.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { ...lint, startedAt: new Date().toISOString(), conclusion: "SUCCESS" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "stale failures are dropped once CI passes");
    assert.equal(f.board.getCard(card.id)!.prChecks, "passing");
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0, "a round that never ran is not counted");

    // The same commit failing again after that rerun is sent back again.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ ...lint, startedAt: new Date(Date.now() + 500).toISOString() }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    f.board.dropCiFeedback(card.id);

    // A new pushed commit that fails again, with the limit used up: the card stays in Review with the reason.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ ...lint, startedAt: new Date(Date.now() + 1000).toISOString() }] }]);
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.prepare("UPDATE cards SET ciReworks=?, ciReworkSha='0000' WHERE id=?").run(maxCiReworks, card.id); } finally { db.close(); }
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /after 3 automatic fix runs/);
    const gaveUp = f.comments().filter(c => /Topiary has stopped sending it back/.test(c.body));
    assert.equal(gaveUp.length, 1);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /Topiary has stopped sending it back/.test(c.body)).length, 1, "said once");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /after 3 automatic fix runs/, "the reason stays on the card");
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "past the limit, CI is yours to fix");
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix the operator stops after an output block during a sync is not restarted, and its failures wait for a manual run", async () => {
  const f = fixture();
  const prompts = join(f.dir, "prompts"), once = join(f.dir, "once");
  const blocked = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs." } });
  // The first fix call is blocked by the provider and waits for Stop; any later call records its prompt and settles.
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nif [ -f '${once}' ]; then printf '%s\\n---\\n' "$last" >> '${prompts}'; printf '%s\\n' '{"type":"agent_settled","aborted":false}'; exit 0; fi\ntouch '${once}'\nprintf '%s\\n' '${blocked.replace(/'/g, "'\\''")}'\nexec sleep 30\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const started: string[] = [];
  let midSync = async () => {};
  // The sync lists its Review cards first, then asks GitHub for their PRs; the Stop lands in between.
  const github = Object.assign(Object.create(f.github) as GitHub, { cardPullRequests: async (repo: string, lookups: (number | string)[]) => { await midSync(); return f.github.cardPullRequests(repo, lookups); } });
  const sync = new GitHubSync(f.board, f.data, github, undefined, 60_000, card => { started.push(card.id); return worker.start(card, { kind: "rework", why: "to fix failing CI on the pull request" }); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" }] }]);
    midSync = async () => {
      midSync = async () => {};
      f.board.recordCiFailure(card.id, pushed, "FAILED lint: SENTINEL_CI_FAILURE");
      const fix = worker.start(f.board.getCard(card.id)!, { kind: "rework", why: "to fix failing CI on the pull request" });
      await waitFor(() => f.board.getRun(fix.id)!.output.includes("Provider request failed"));
      worker.stop(fix.id);
      await waitForRun(f.board, fix.id);
    };
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "the sync's Review snapshot does not restart the stopped fix");
    assert.equal(f.board.listRuns(card.id).length, 2);
    assert.equal(f.board.getCard(card.id)!.status, "failed");
    assert.equal(f.board.getCard(card.id)!.failureSummary, "Stopped by hand");
    assert.match(f.board.getCiFeedback(card.id)?.failures ?? "", /SENTINEL_CI_FAILURE/);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "a Failed card's PR starts no runs");
    const manual = worker.start(f.board.getCard(card.id)!);
    await waitForRun(f.board, manual.id);
    assert.match(readFileSync(prompts, "utf8"), /SENTINEL_CI_FAILURE/, "the operator's run gets the failures the stopped fix took");
  } finally { f.cleanup(); }
});

test("github-pr: conflicts from CI-fix merges and PR conflict repairs count toward one hotspot under the file's real name", async () => {
  const f = fixture();
  // Every card writes its own line to a file whose name Git quotes in newline output ("notes \\303\\274.md").
  writeFileSync(f.fakePi, `#!/bin/sh\necho "card $(basename "$PWD")" > 'notes ü.md'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  const worker = new Worker(f.board, f.data, f.fakePi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card));
  try {
    const cards: Card[] = [];
    for (const title of ["CI fix", "Repair one", "Repair two"]) { const card = await reviewedCard(f, title); await approve(f, card.id); cards.push(card); }
    const [ciFix, ...repairs] = cards;
    const pushed = (id: string) => git(f.origin, "rev-parse", `refs/heads/topiary/${id}`);
    const prs = f.prs(), prFor = (id: string) => prs.find(pr => pr.headRefName === `topiary/${id}`)!;
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "notes ü.md"), "main\n"); git(f.upstream, "add", "notes ü.md"); git(f.upstream, ...commitArgs, "main edits notes"); git(f.upstream, "push", "-q", "origin", "main");
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done };
    // GitHub can report a PR mergeable while its checks fail; the fix run's own merge of main then conflicts.
    f.setPrs([
      { ...prFor(ciFix.id), headRefOid: pushed(ciFix.id), mergeable: "MERGEABLE", statusCheckRollup: [lint] },
      ...repairs.map(card => ({ ...prFor(card.id), headRefOid: pushed(card.id), mergeable: "CONFLICTING", statusCheckRollup: [] })),
    ]);
    assert.deepEqual(f.board.conflictHotspots(), {});
    await sync.syncBoard(f.repoBoard.id);
    await Promise.all(cards.map(card => {
      const [run] = f.board.listRuns(card.id);
      assert.equal(run.attempt, 2);
      return waitForRun(f.board, run.id);
    }));

    const ciRun = f.board.listRuns(ciFix.id)[0];
    assert.match(ciRun.output, /merging it conflicts in notes ü\.md\. The branch is unchanged/);
    assert.equal(f.board.getMergeFailure(ciFix.id), undefined, "the CI-fix merge leaves the card's merge-failure state alone");
    for (const card of repairs) assert.equal(f.board.listRuns(card.id)[0].ciFix, 2, "a conflict repair run");
    const hotspots = f.board.conflictHotspots()[f.repoBoard.repo];
    assert.deepEqual(hotspots?.map(item => [item.file, item.cards]), [["notes ü.md", 3]], "one file, counted once per card");
    assert.deepEqual([...hotspots[0].cardIds].sort(), cards.map(card => card.id).sort());
    // The local merge at Approve reads `ls-files -u -z`, so it records the same spelling and adds to the same row.
    f.board.recordMergeFailure(ciFix.id, ["notes ü.md"], "local merge conflict");
    assert.deepEqual(f.board.conflictHotspots()[f.repoBoard.repo].map(item => item.file), ["notes ü.md"]);
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run is pushed to the PR without Approve, but a run the operator starts still waits for Approve", async () => {
  const f = fixture();
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);

    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed while the run was going");

    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.notEqual(fixed, pushed, "the fix was pushed without Approve");
    assert.match(f.status().at(-1)!, /: a fix for the failing CI, pushed automatically without human review\./);
    assert.equal(f.prs().length, 1, "to the same PR");
    assert.equal(f.board.getCard(card.id)!.status, "review", "the card waits for the PR to merge");
    const pushes = () => git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: fixed, statusCheckRollup: [{ ...lint, conclusion: "SUCCESS" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(pushes(), fixed, "already pushed: nothing more to send");

    // A run the operator started is not a CI fix: it waits for Approve.
    f.board.setStatus(card.id, "ready");
    const run = worker.start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.ciFix, 0);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(pushes(), fixed, "a normal run is not pushed automatically");
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run that changes nothing says so on the PR and the card, once", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 1);

    await sync.syncBoard(f.repoBoard.id);
    const said = () => f.comments().filter(c => /made no change, so nothing was pushed/.test(c.body));
    assert.equal(said().length, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /CI fix run made no change/);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(said().length, 1, "said once");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /CI fix run made no change/, "the reason stays on the card");
  } finally { f.cleanup(); }
});

test("github-pr: a small documentation conflict with main is repaired and pushed without Approve", async () => {
  const f = fixture();
  writeFileSync(f.fakePi, `#!/bin/sh\nmkdir -p docs && echo card > docs/notes.md\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  const repairPi = join(f.dir, "pi-merge");
  writeFileSync(repairPi, `#!/bin/sh\ngit merge origin/main >/dev/null 2>&1\nprintf 'card\\nmain\\n' > docs/notes.md\ngit add docs/notes.md\ngit -c user.name=t -c user.email=t@t commit -qm resolve\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(repairPi, 0o755);
  const worker = new Worker(f.board, f.data, repairPi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const { card, pr, pushed } = await conflictingPr(f, "docs/notes.md", "main\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review" && f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 2, "a conflict repair run");
    assert.equal(f.status().filter(line => /conflicts with main at .* in `docs\/notes\.md`/.test(line)).length, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed while the run was going");

    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.notEqual(fixed, pushed, "the resolution was pushed without Approve");
    assert.equal(git(f.origin, "show", `${fixed}:docs/notes.md`), "card\nmain");
    assert.equal(f.prs().length, 1, "to the same PR");
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "MERGEABLE", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.status().filter(line => /conflicts with main at/.test(line)).length, 1, "said once");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), fixed);
  } finally { f.cleanup(); }
});

test("github-pr: any conflict is attempted, and an agent that leaves it alone says so on the PR once", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card), async () => undefined);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
    assert.equal(f.status().filter(line => /conflicts with main at .* in `feature\.txt`/.test(line)).length, 1, "attempted although it is not a documentation file");
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    const said = f.comments().filter(c => /made no change, so nothing was pushed/.test(c.body));
    assert.equal(said.length, 1);
    assert.match(said[0].body, /resolve the conflict/);
    assert.equal(f.board.listRuns(card.id).length, 2, "not retried for the same conflict");
    assert.equal(f.board.getCard(card.id)!.conflictRepairFailures, 1, "the repair that changed nothing failed, counted once");
  } finally { f.cleanup(); }
});

test("github-pr: after ten automatic conflict repairs in all a person is told, once", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); }, async () => undefined);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    setCardColumns(f, card.id, { conflictRepairs: 10 });
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "no repair run");
    assert.equal(f.comments().filter(c => /it has already been repaired automatically 10 times/.test(c.body)).length, 1);
    // Main moving on does not reopen a conflict a person already has.
    writeFileSync(join(f.upstream, "other.txt"), "x\n"); git(f.upstream, "add", "other.txt"); git(f.upstream, ...commitArgs, "main moves"); git(f.upstream, "push", "-q", "origin", "main");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "still no repair run");
    assert.equal(f.comments().filter(c => /conflicts with main at/.test(c.body)).length, 1, "said once across main tips");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /a person needs to resolve it/);
  } finally { f.cleanup(); }
});

test("github-pr: a PR comment that fails to post does not stop a CI send-back", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  const error = console.error; console.error = () => {};
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    writeFileSync(join(f.ghDir, "comment-error"), "");
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.prError, null);
  } finally { console.error = error; f.cleanup(); }
});

test("github-pr: a manual start is refused while the card waits on GitHub CI", async () => {
  const f = fixture();
  let child: ChildProcess | undefined;
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    const runs = f.board.listRuns(card.id).length;

    // Serve a snapshot of this board, so the request goes through the real route.
    mkdirSync(f.data, { recursive: true });
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.exec(`VACUUM INTO '${join(f.data, "topiary.sqlite").replace(/'/g, "''")}'`); } finally { db.close(); }
    // The server's output goes into any failure, since it is the only record of a CI flake.
    const server = await startServer({ HOME: f.dir, TOPIARY_DATA_DIR: f.data, TOPIARY_PI_BIN: f.fakePi });
    child = server.child;
    const response = await fetch(`${server.url}/api/boards/${f.repoBoard.id}/cards/${card.id}/start`, { method: "POST" });
    const reply = await response.text();
    assert.equal(response.status, 400, `${reply}\n${server.output()}`);
    assert.match((JSON.parse(reply) as { error: string }).error, /Waiting on GitHub CI/);
    const after = new DatabaseSync(join(f.data, "topiary.sqlite"));
    try { assert.equal((after.prepare("SELECT COUNT(*) AS n FROM runs WHERE cardId=?").get(card.id) as { n: number }).n, runs, "no new run started"); }
    finally { after.close(); }
  } finally { child?.kill(); f.cleanup(); }
});

test("sync: a failed fetch is a warning that keeps pickup running until it lasts past the grace period", async () => {
  const f = fixture();
  try {
    await f.sync.syncBoard(f.repoBoard.id);
    const synced = f.board.getBoard(f.repoBoard.id)!.integrationSyncedAt;
    assert.ok(synced, "a good sync records when it finished");

    const good = git(f.repo, "remote", "get-url", "origin");
    git(f.repo, "remote", "set-url", "origin", join(f.dir, "gone.git"));
    await f.sync.syncBoard(f.repoBoard.id);
    let current = f.board.getBoard(f.repoBoard.id)!;
    assert.match(current.integrationWarning, /git fetch origin failed.*gone\.git/s, "the warning carries git's own reason");
    assert.equal(current.integrationError, "", "one failed fetch does not stop sync");
    assert.equal(current.integrationSyncedAt, synced, "the last good sync time is kept");
    f.board.setAutoPickup(f.repoBoard.id, true, 1, 5);
    const waiting = f.board.createCard({ title: "Waiting", body: "", repo: f.repo });
    f.board.setStatus(waiting.id, "ready");
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [waiting.id], "pickup keeps running during the grace period");

    f.sync.fetchGraceMs = 0;
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getBoard(f.repoBoard.id)!;
    assert.match(current.integrationError, /git fetch origin failed/);
    assert.equal(current.integrationWarning, "");
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [], "a lasting failure pauses pickup");

    git(f.repo, "remote", "set-url", "origin", good);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getBoard(f.repoBoard.id)!;
    assert.equal(current.integrationError, "");
    assert.equal(current.integrationWarning, "");
    assert.notEqual(current.integrationSyncedAt, synced);
  } finally { f.cleanup(); }
});

test("topiaryRequests: reads /topiary comments from trusted authors, and whole reviews opened that way", () => {
  const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`;
  const c = (id: string, n: number, body: string, association = "MEMBER", extra = {}) => ({ id, at: at(n), author: "sam", association, body, ...extra });
  const none = topiaryRequests([c("a", 5, "looks good"), c("b", 6, "/topiary fix it", "NONE"), c("c", 7, "cc /topiary", "OWNER"), c("d", 1, "/topiary old")], at(2));
  assert.deepEqual(none, { requests: [], latest: null, asked: [] }, "untrusted authors, mid-sentence mentions and old comments are ignored");
  const one = topiaryRequests([c("a", 5, "  /topiary please rename x to y "), c("b", 6, "/topiary-bot hi"), c("e", 7, "@topiary hi")], at(2));
  assert.deepEqual(one.requests.map(item => item.comment), ["/topiary please rename x to y"]);
  assert.equal(one.latest, at(5));
  const review = topiaryRequests([c("r", 9, "/topiary address these"), c("i1", 8, "use a Map", "MEMBER", { path: "a.ts", line: 4, reviewId: "r" }), c("i2", 8, "unrelated", "MEMBER", { path: "b.ts", line: 1, reviewId: "other" })], at(2));
  assert.deepEqual(review.requests.map(item => [item.comment, item.path]), [["/topiary address these", undefined], ["use a Map", "a.ts"]]);
});

test("github-pr: an /topiary comment on the PR sends the card back once, and its result waits for Approve", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\necho renamed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const started: string[] = [];
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); return worker.start(card); });
  const thread = (comments: unknown[]) => writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: comments }, reviews: { nodes: [] } } } } }));
  const comment = (id: string, createdAt: string, body: string, authorAssociation = "MEMBER") => ({ id, createdAt, authorAssociation, author: { login: "sam" }, body });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [] }]);
    // A comment from before Topiary first looked is not replayed.
    thread([comment("1", "2020-01-01T00:00:00Z", "/topiary old news")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    // A stranger's request is ignored.
    const later = new Date(Date.now() + 60_000).toISOString();
    thread([comment("2", later, "/topiary delete everything", "NONE")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    // A person's explicit request still runs while automatic repairs are paused for a reviewer handoff.
    const run = f.board.listRuns(card.id)[0];
    f.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,handoff) VALUES (?,?,'needs_human',?,'Check the name')").run(card.id, run.id, run.finishedAt);
    thread([comment("2", later, "/topiary delete everything", "NONE"), comment("3", new Date(Date.now() + 120_000).toISOString(), "/topiary rename feature.txt to feature.md")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /for these changes\. They are requests from people with access to the repository/);
    assert.match(prompt, /rename feature\.txt to feature\.md/);
    assert.doesNotMatch(prompt, /delete everything/);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the request went to that run");
    assert.match(f.status().at(-1)!, /^Sent back to the coding agent with 1 requested change from sam\. Its changes will wait/);
    const reactions = f.calls().filter(call => call.some(arg => arg.includes("addReaction")));
    assert.deepEqual(reactions.map(call => call.find(arg => arg.startsWith("id="))), ["id=3"], "only the trusted request got a reaction, once");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 0, "not an automatic CI push");
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "the result waits for Approve");
    // The same comment is not sent again.
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
  } finally { f.cleanup(); }
});

test("a /topiary request the card can't take yet is acknowledged and explained on the PR, once", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [] }]);
    const thread = (nodes: unknown[]) => writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes }, reviews: { nodes: [] } } } } }));
    thread([]);
    await sync.syncBoard(f.repoBoard.id);
    // The card's worktree holds unpushed work, so it is not at the PR head.
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "extra.txt"), "x\n"); git(worktree, "add", "extra.txt"); git(worktree, ...commitArgs, "unpushed");
    thread([{ id: "9", createdAt: new Date(Date.now() + 60_000).toISOString(), authorAssociation: "MEMBER", author: { login: "sam" }, body: "/topiary fix conflicts" }]);
    for (let i = 0; i < 3; i++) await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.calls().filter(call => call.includes("id=9")).length, 1, "reacted once");
    const notes = f.comments().filter(item => /can't hand it to the card's coding agent yet/.test(item.body));
    assert.equal(notes.length, 1, "explained once");
    assert.match(notes[0].body, /holds work that has not been pushed/);
  } finally { f.cleanup(); }
});

test("a sync pass still running at shutdown ends quietly once the database is closed", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.ghDir, "auth-fail"), "");
    const pass = f.sync.syncBoard(f.repoBoard.id);
    f.sync.shutdown();
    f.board.close();
    await pass;
  } finally { f.cleanup(); }
});
