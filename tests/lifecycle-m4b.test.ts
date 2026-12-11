import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { Board } from "../server/board.js";
import { GitHubSync } from "../server/github.js";
import { Integration } from "../server/integration.js";
import { approve, commitArgs, externalRow, fixture, git, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";
import { Worker } from "../server/worker.js";

test("a failed intent write leaves the existing PR and origin branch untouched", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const branch = `topiary/${card.id}`, before = git(f.origin, "rev-parse", "main");
    git(f.origin, "update-ref", `refs/heads/${branch}`, before);
    f.setPrs([{ ...pullRequest(branch, before), isDraft: false }]);
    f.board.sqlite.exec(`CREATE TRIGGER lose_intent BEFORE INSERT ON push_intents
      BEGIN SELECT RAISE(ABORT, 'lost push intent'); END`);
    const integration = new Integration(f.board, f.data);
    await assert.rejects(integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request"), /lost push intent/);
    assert.equal(git(f.origin, "rev-parse", branch), before);
    assert.equal(f.prs()[0].isDraft, false);
  } finally { f.cleanup(); }
});

// Interrupt at the storage boundary, after real Git has sent the ref and before SQLite can save the receipt.
function losePushReceipt(f: Fixture) {
  f.board.sqlite.exec(`CREATE TRIGGER lose_receipt BEFORE UPDATE OF remoteHead ON push_intents
    BEGIN SELECT RAISE(ABORT, 'lost push receipt'); END`);
}

test("an interrupted push with origin ahead and no PR waits for Approve", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0], branch = `topiary/${card.id}`;
    const integration = new Integration(f.board, f.data);
    losePushReceipt(f);
    await assert.rejects(integration.openPullRequest(card, integration.review(card).fingerprint, f.github), /lost push receipt/);
    git(f.upstream, "fetch", "origin", branch);
    git(f.upstream, "checkout", "--detach", "FETCH_HEAD");
    git(f.upstream, ...commitArgs, "follow-up from someone else", "--allow-empty");
    git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const ahead = git(f.origin, "rev-parse", branch);
    const { board, sync } = restart(f);
    try {
      await sync.tick(true);
      await sync.tick(true);
      const waiting = board.getCard(card.id)!;
      assert.deepEqual([waiting.prNumber, waiting.prPushedRunId, waiting.prPushedHead], [null, null, null]);
      assert.equal(f.prs().length, 0);
      assert.equal(board.listCardEvents(card.id).filter(event => /on origin without a pull request/.test(event.reason)).length, 1);
      const restarted = new Integration(board, f.data);
      const approved = await restarted.openPullRequest(waiting, restarted.review(waiting).fingerprint, f.github);
      await restarted.reviewRecordsPosted();
      assert.deepEqual([approved.prNumber, approved.prPushedRunId, approved.prPushedHead, approved.prPushedSha], [100, run.id, ahead, null]);
      assert.equal(git(f.origin, "rev-parse", branch), ahead, "Approve opens the PR without moving the branch");
    } finally { board.close(); }
  } finally { f.cleanup(); }
});

test("a failed PR lookup leaves a successful push receipt for the next tick", async t => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0], branch = `topiary/${card.id}`;
    const integration = new Integration(f.board, f.data);
    writeFileSync(join(f.ghDir, "create-error"), "PR creation interrupted");
    await assert.rejects(integration.openPullRequest(card, integration.review(card).fingerprint, f.github), /PR creation interrupted/);
    const head = git(f.origin, "rev-parse", branch);
    const { board, sync } = restart(f);
    try {
      f.setPrs([pullRequest(branch, head)]);
      const lookup = t.mock.method(f.github, "findByBranch", async () => { throw new Error("PR lookup unavailable"); });
      try { await sync.tick(true); } finally { lookup.mock.restore(); }
      assert.equal(board.getCard(card.id)?.prPushedRunId, null, "ordinary sync must not settle before recovery proves the push");
      await sync.tick(true);
      const recovered = board.getCard(card.id)!;
      assert.deepEqual([recovered.prNumber, recovered.prPushedRunId, recovered.prPushedHead, recovered.prPushedSha], [100, run.id, head, head]);
    } finally { board.close(); }
  } finally { f.cleanup(); }
});

function restart(f: Fixture) {
  f.board.close();
  const board = new Board(join(f.dir, "board.sqlite"));
  board.sqlite.exec("DROP TRIGGER IF EXISTS lose_receipt");
  return { board, sync: new GitHubSync(board, f.data, f.github) };
}

const pullRequest = (branch: string, headRefOid: string) => ({
  number: 100, url: "https://github.com/acme/widgets/pull/100", state: "OPEN", headRefName: branch, headRefOid, mergeCommit: null,
});

// The merged PR can be the only remaining proof: GitHub often deletes its branch after merge.
test("recovers a Review push that merged before its receipt, even with the origin branch deleted", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0], branch = `topiary/${card.id}`;
    const integration = new Integration(f.board, f.data);
    losePushReceipt(f);
    await assert.rejects(integration.openPullRequest(card, integration.review(card).fingerprint, f.github), /lost push receipt/);
    const head = git(f.origin, "rev-parse", branch);
    const merge = f.squashMerge(branch);
    git(f.origin, "update-ref", "-d", `refs/heads/${branch}`);
    f.setPrs([{ ...pullRequest(branch, head), state: "MERGED", mergeCommit: { oid: merge } }]);
    const { board, sync } = restart(f);
    try {
      await sync.tick(true);
      const settled = board.getCard(card.id)!;
      assert.deepEqual([settled.status, settled.prPushedRunId, settled.prPushedHead, settled.prPushedSha], ["done", run.id, head, null]);
      assert.equal(externalRow(f, card.id)?.candidate, head);
      assert.equal(f.calls().filter(args => args[0] === "pr" && args[1] === "create").length, 0);
    } finally { board.close(); }
  } finally { f.cleanup(); }
});

for (const state of ["CLOSED", "MERGED"] as const) {
  test(`a linked ${state} PR at a different head settles after restart without Approve`, async () => {
    const f = fixture();
    try {
      const card = await reviewedCard(f);
      const run = f.board.listRuns(card.id)[0], branch = `topiary/${card.id}`;
      const linked = await approve(f, card.id);
      const previous = git(f.origin, "rev-parse", branch);
      f.setPrs([pullRequest(branch, previous)]);
      writeFileSync(join(run.worktree!, "feature.txt"), "follow-up in Review\n");
      const integration = new Integration(f.board, f.data);
      losePushReceipt(f);
      await assert.rejects(integration.openPullRequest(linked, integration.review(linked).fingerprint, f.github), /lost push receipt/);
      git(f.upstream, "fetch", "origin", branch);
      git(f.upstream, "checkout", "--detach", "FETCH_HEAD");
      git(f.upstream, ...commitArgs, "other work at the PR head", "--allow-empty");
      git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      git(f.upstream, "checkout", "main");
      const head = git(f.origin, "rev-parse", branch);
      const mergeCommit = state === "MERGED" ? { oid: f.squashMerge(branch) } : null;
      f.setPrs([{ ...pullRequest(branch, head), state, mergeCommit },
        { ...pullRequest(branch, head), number: 101, url: "https://github.com/acme/widgets/pull/101" }]);
      const { board, sync } = restart(f);
      try {
        await sync.tick(true);
        const settled = board.getCard(card.id)!;
        assert.deepEqual([settled.status, settled.prState, settled.prNumber], [state === "MERGED" ? "done" : "failed", state, 100]);
        assert.deepEqual([settled.prPushedRunId, settled.prPushedHead, settled.prPushedSha], [run.id, previous, previous]);
        assert.equal(board.lifecycle.hasPushIntent(card.id), false, "the obsolete intent no longer blocks sync");
      } finally { board.close(); }
    } finally { f.cleanup(); }
  });
}

test("recovering an unchanged-head publish does not transfer an earlier attempt's push authority", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const pushed = await approve(f, card.id);
    const { prPushedRunId: firstRun, prPushedSha: head } = pushed, branch = `topiary/${card.id}`;
    assert.ok(head && firstRun);
    f.setPrs([pullRequest(branch, head)]);
    f.board.setIntegration(f.repoBoard.id, "local");
    const second = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitForRun(f.board, second.id);
    const integration = new Integration(f.board, f.data), review = f.board.getCard(card.id)!;
    const done = await integration.approve(review, integration.review(review).fingerprint);
    assert.equal(f.board.listLocalMerges(f.repo)[0].candidate, head, "attempt two approved the unchanged commit");
    assert.equal(done.prPushedRunId, firstRun);
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    losePushReceipt(f);
    await assert.rejects(integration.publishLocalMerge(done, f.github), /lost push receipt/);
    const { board, sync } = restart(f);
    try {
      await sync.tick(true);
      const published = board.getCard(card.id)!;
      assert.deepEqual([published.status, published.prPushedRunId, published.prPushedHead, published.prPushedSha], ["review", second.id, head, null]);
    } finally { board.close(); }
  } finally { f.cleanup(); }
});

async function locallyApproved(f: Fixture) {
  f.board.setIntegration(f.repoBoard.id, "local");
  const card = await reviewedCard(f);
  const integration = new Integration(f.board, f.data);
  const done = await integration.approve(card, integration.review(card).fingerprint);
  const { candidate } = f.board.listLocalMerges(f.repo)[0];
  f.board.setIntegration(f.repoBoard.id, "github-pr");
  return { done, candidate, integration, branch: `topiary/${card.id}`, worktree: join(f.data, "worktrees", card.id) };
}

for (const state of ["OPEN", "MERGED"] as const) {
  test(`publication refuses a changed board remote at the ${state} PR outcome`, async t => {
    const f = fixture();
    try {
      const { done, candidate, integration, branch } = await locallyApproved(f);
      const find = f.github.findByBranch.bind(f.github);
      let reads = 0;
      t.mock.method(f.github, "findByBranch", async (repo: string, ref: string) => {
        if (++reads !== (state === "MERGED" ? 1 : 2)) return find(repo, ref);
        f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/other");
        return { ...pullRequest(branch, candidate), state, mergedAt: null };
      });
      await assert.rejects(integration.publishLocalMerge(done, f.github), /remote.*changed/i);
      const current = f.board.getCard(done.id)!;
      assert.deepEqual([current.status, current.locallyMerged, current.prUrl, current.prPushedHead], ["done", true, null, null]);
      assert.equal(f.board.listLocalMerges(f.repo)[0].candidate, candidate);
    } finally { f.cleanup(); }
  });
}

async function interruptedPublishWithoutWorktree(f: Fixture) {
  const setup = await locallyApproved(f);
  const { done, candidate, integration, branch, worktree } = setup;
  losePushReceipt(f);
  await assert.rejects(integration.publishLocalMerge(done, f.github), /lost push receipt/);
  f.setPrs([pullRequest(branch, candidate)]);
  git(f.repo, "worktree", "remove", worktree);
  return setup;
}

test("a restart after restoring the checkout but before recording publication can finish the intent", async () => {
  const f = fixture();
  try {
    const { done, worktree } = await interruptedPublishWithoutWorktree(f);
    const { board, sync } = restart(f);
    try {
      board.sqlite.exec(`CREATE TRIGGER interrupt_publish BEFORE DELETE ON push_intents
        BEGIN SELECT RAISE(ABORT, 'interrupted before recording publication'); END`);
      await sync.tick(true);
      assert.ok(existsSync(worktree), "the checkout must be restored before the outcome is written");
      assert.equal(board.getCard(done.id)?.locallyMerged, true);
      assert.equal(board.lifecycle.hasPushIntent(done.id), true);
    } finally { board.close(); }
    const second = restart(f);
    try {
      second.board.sqlite.exec("DROP TRIGGER interrupt_publish");
      await second.sync.tick(true);
      const recovered = second.board.getCard(done.id)!;
      assert.equal(recovered.status, "review");
      assert.equal(second.board.lifecycle.hasPushIntent(done.id), false);
      new Integration(second.board, f.data).review(recovered);
    } finally { second.board.close(); }
  } finally { f.cleanup(); }
});

test("a blocked publish recovery checkout leaves the event loop free and its intent pending", async t => {
  const f = fixture(), gate = createServer();
  try {
    const { done } = await interruptedPublishWithoutWorktree(f);
    const listening = once(gate, "listening", { signal: t.signal });
    gate.listen(0, "127.0.0.1");
    await listening;
    const address = gate.address();
    assert.ok(address && typeof address !== "string");
    const hooks = join(f.dir, "hooks"), script = join(hooks, "checkout.cjs"), hook = join(hooks, "post-checkout");
    mkdirSync(hooks);
    writeFileSync(script, `const gate = require("node:net").connect(${address.port}, "127.0.0.1");
      gate.on("data", data => process.exit(Number(data.toString())));
      gate.on("error", () => process.exit(1));
      // Only fires on a broken implementation so a synchronous checkout cannot hang the test.
      gate.setTimeout(8000, () => process.exit(1));`);
    writeFileSync(hook, `#!/bin/sh\nexec node "${script.split("\\").join("/")}"\n`, { mode: 0o755 });
    git(f.repo, "config", "core.hooksPath", hooks);
    const { board, sync } = restart(f);
    try {
      const entered = new Promise<Socket>(resolve => gate.once("connection", resolve));
      const recovering = sync.tick(true);
      let socket: Socket | undefined;
      try {
        socket = await Promise.race([entered, recovering.then(() => { throw new Error("Recovery finished before reaching the checkout gate"); })]);
        socket.on("error", () => {});
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(board.getCard(done.id)?.status, "done", "a timer ran before checkout or its outcome finished");
        assert.ok(board.lifecycle.hasPushIntent(done.id));
        assert.throws(() => board.lifecycle.begin(done.id, "cleanup"), /publish is in progress/, "the checkout holds the card against worktree cleanup");
      } finally {
        socket?.end("1");
        await recovering;
      }
      assert.equal(board.getCard(done.id)?.locallyMerged, true, "a failed checkout did not complete the publish");
      assert.equal(board.lifecycle.hasPushIntent(done.id), true);
      rmSync(hook);
      await sync.tick(true);
      assert.equal(board.getCard(done.id)?.status, "review", "a later checkout can finish publishing");
    } finally { board.close(); }
  } finally { gate.close(); f.cleanup(); }
});

test("recovers a publish of a scratch merge only when the PR matches the expected pushed head", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0], branch = `topiary/${card.id}`;
    const integration = new Integration(f.board, f.data);
    const done = await integration.approve(card, integration.review(card).fingerprint);
    const candidate = f.board.listLocalMerges(f.repo)[0].candidate;
    git(f.upstream, ...commitArgs, "someone else's branch commit", "--allow-empty");
    const theirs = git(f.upstream, "rev-parse", "HEAD");
    git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    losePushReceipt(f);
    await assert.rejects(integration.publishLocalMerge(done, f.github), /lost push receipt/);
    const head = git(f.origin, "rev-parse", branch);
    assert.notEqual(head, candidate);
    assert.deepEqual(git(f.origin, "show", "-s", "--format=%P", head).split(" "), [candidate, theirs]);
    const { board, sync } = restart(f);
    try {
      f.setPrs([pullRequest(branch, candidate)]);
      await sync.tick(true);
      assert.equal(board.getCard(card.id)?.locallyMerged, true, "a PR at a different head does not complete publication");
      assert.equal(board.getCard(card.id)?.prPushedHead, null);
      f.setPrs([pullRequest(branch, head)]);
      await sync.tick(true);
      const published = board.getCard(card.id)!;
      assert.deepEqual([published.status, published.prNumber, published.prPushedRunId, published.prPushedHead], ["review", 100, run.id, head]);
      assert.equal(published.locallyMerged, false);
      assert.equal(f.calls().filter(args => args[0] === "pr" && args[1] === "create").length, 0);
    } finally { board.close(); }
  } finally { f.cleanup(); }
});
