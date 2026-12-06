import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { PullRequestFeed } from "../server/pull-request-feed.js";
import { StaleMergeError, detectMergeMethod, mergeMethodOf, mergePullRequest } from "../server/github.js";
import { fixture, type Fixture, git, commitArgs, mainEdits, reviewedCard, approve, waitFor, waitForRun } from "./github-pr-fixture.js";

// A board's merge method: read from main's config on GitHub unless the operator chose one, used by the Pull requests
// page's merge button and automatic merging. A PR Topiary queued is taken out with the queue's own command before any
// push to it, and queue commands and pushes to one PR never interleave.

/** Removes `file` from origin/main, as a merged pull request would. */
const mainRemoves = (f: Fixture, file: string) => {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  git(f.upstream, "rm", "-q", file); git(f.upstream, ...commitArgs, `remove ${file}`); git(f.upstream, "push", "-q", "origin", "main");
};
const merges = (f: Fixture) => f.calls().filter(call => call[0] === "pr" && call[1] === "merge");
const methodOf = (f: Fixture) => { const { mergeMethod, mergeMethodChosen } = f.board.getBoard(f.repoBoard.id)!; return { mergeMethod, mergeMethodChosen }; };
const board = (f: Fixture) => f.board.getBoard(f.repoBoard.id)!;
/** Sets the fake PR's head to what Topiary pushed for the card, as GitHub would report it. */
const headOf = (f: Fixture, cardId: string, number = 100) => {
  const head = git(f.origin, "rev-parse", `topiary/${cardId}`);
  f.setPrs(f.prs().map(pr => pr.number === number ? { ...pr, headRefOid: head } : pr));
  return head;
};

test("merge method: main's config on GitHub decides it, parsed as YAML, and Mergify wins", async () => {
  const f = fixture();
  try {
    const detected = () => detectMergeMethod(f.github, "acme/widgets");
    assert.equal(await detected(), "direct", "no queue config");
    mainEdits(f, ".trunk/trunk.yaml", "version: 0.1\nlint:\n  enabled:\n    - eslint\n");
    assert.equal(await detected(), "direct", "trunk.yaml for Trunk Check only");
    mainEdits(f, ".trunk/trunk.yaml", "version: 0.1\nlint:\n  merge: nested is not the queue\n");
    assert.equal(await detected(), "direct", "a nested merge key");
    mainEdits(f, ".trunk/trunk.yaml", "version: 0.1\nmerge:\n  required_statuses:\n    - CI\n");
    assert.equal(await detected(), "trunk", "Trunk's merge queue");
    mainEdits(f, ".trunk/trunk.yaml", "version: 0.1\n\"merge\":\n  required_statuses: [CI]\n");
    assert.equal(await detected(), "trunk", "a quoted merge key");
    mainEdits(f, ".trunk/trunk.yaml", "{ version: 0.1, 'merge': { required_statuses: [CI] } }\n");
    assert.equal(await detected(), "trunk", "flow style");
    mainEdits(f, ".trunk/trunk.yaml", "merge: [unclosed\n");
    await assert.rejects(detected(), /\.trunk\/trunk\.yaml on main is not valid YAML/);
    mainEdits(f, ".mergify.yml", "queue_rules:\n  - name: default\n");
    assert.equal(await detected(), "mergify", ".mergify.yml, over Trunk");
    for (const file of [".mergify/config.yml", ".github/mergify.yml"]) {
      mainRemoves(f, ".mergify.yml");
      mainEdits(f, file, "queue_rules:\n  - name: default\n");
      assert.equal(await detected(), "mergify", file);
      mainEdits(f, ".mergify.yml", "queue_rules: []\n");
      mainRemoves(f, file);
    }
  } finally { f.cleanup(); }
});

test("merge method: an unreadable main is recorded as unknown, not as merging directly, and nothing merges", async () => {
  const f = fixture();
  try {
    mainEdits(f, ".mergify.yml", "queue_rules: []\n");
    assert.equal(await mergeMethodOf(f.board, f.github, board(f)), "mergify");
    writeFileSync(join(f.ghDir, "config-fail"), "");
    await assert.rejects(mergeMethodOf(f.board, f.github, board(f)), /could not read how acme\/widgets merges pull requests .*so it merges nothing until it can: .*502/);
    assert.deepEqual(methodOf(f), { mergeMethod: null, mergeMethodChosen: false });
    await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head: "a".repeat(40) }), /merges nothing until it can/);
    assert.deepEqual(merges(f), []);
    assert.deepEqual(f.comments(), []);
  } finally { f.cleanup(); }
});

test("merge method: a Trunk config GitHub has but cannot return whole is unknown, and nothing merges directly", async () => {
  for (const [name, trunk] of [["no text (binary)", { oid: "blob", text: null, isTruncated: false }], ["truncated", { oid: "blob", text: "version: 0.1\n", isTruncated: true }], ["not a blob", { oid: "tree" }]] as const) {
    const f = fixture();
    try {
      writeFileSync(join(f.ghDir, "config-override.json"), JSON.stringify({ trunk }));
      await assert.rejects(detectMergeMethod(f.github, "acme/widgets"), /did not return the whole of \.trunk\/trunk\.yaml/, name);
      await assert.rejects(mergeMethodOf(f.board, f.github, board(f)), /merges nothing until it can/, name);
      assert.deepEqual(methodOf(f), { mergeMethod: null, mergeMethodChosen: false }, name);
      await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head: "a".repeat(40) }), /merges nothing until it can/, name);
      assert.deepEqual(merges(f), [], name);
    } finally { f.cleanup(); }
  }
});

test("merge method: GitHub sync records it until the operator chooses, and choosing detection reads main again", async () => {
  const f = fixture();
  try {
    mainEdits(f, ".mergify.yml", "queue_rules: []\n");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(methodOf(f), { mergeMethod: "mergify", mergeMethodChosen: false });
    f.board.setMergeMethod(f.repoBoard.id, "direct");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(methodOf(f), { mergeMethod: "direct", mergeMethodChosen: true }, "an override survives detection");
    f.board.setMergeMethod(f.repoBoard.id, null);
    assert.deepEqual(methodOf(f), { mergeMethod: null, mergeMethodChosen: false });
    await f.sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(methodOf(f), { mergeMethod: "mergify", mergeMethodChosen: false });
  } finally { f.cleanup(); }
});

test("merge method: a Local merge board with a GitHub remote gets it from the Pull requests feed, which GitHub sync skips", async () => {
  const f = fixture(undefined, "default");
  try {
    assert.equal(board(f).integration, "local");
    mainEdits(f, ".trunk/trunk.yaml", "merge:\n  required_statuses: [CI]\n");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(board(f).mergeMethod, null, "sync skips a Local merge board");
    await new PullRequestFeed(f.board, f.github).refresh(f.repoBoard.id);
    await waitFor(() => board(f).mergeMethod === "trunk");
  } finally { f.cleanup(); }
});

test("merge button: posts the board's queue command at the head it showed and records the queue by PR, or squash-merges at that head", async () => {
  for (const [method, command] of [["mergify", "@mergifyio queue"], ["trunk", "/trunk merge"]] as const) {
    const f = fixture();
    try {
      const card = await reviewedCard(f);
      await approve(f, card.id);
      const head = headOf(f, card.id);
      f.board.setMergeMethod(f.repoBoard.id, method);
      assert.deepEqual(await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method, head }), { outcome: "posted" }, "GitHub confirmed the comment, not the queue");
      assert.deepEqual(f.comments(), [{ number: 100, body: command }], method);
      assert.deepEqual(f.board.queuesOf("ACME/Widgets", 100), [method], "recorded by repository and number, whatever the case");
      assert.deepEqual(merges(f), []);
    } finally { f.cleanup(); }
  }
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = headOf(f, card.id);
    writeFileSync(join(f.ghDir, "merge-outcome"), "noop");
    assert.deepEqual(await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head }), { outcome: "open" }, "gh exiting 0 is not a merge");
    writeFileSync(join(f.ghDir, "merge-outcome"), "");
    assert.deepEqual(await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head }), { outcome: "merged" });
    assert.deepEqual(merges(f).at(-1), ["pr", "merge", "100", "--repo", "acme/widgets", "--squash", "--match-head-commit", head]);
    assert.deepEqual(f.comments(), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
  } finally { f.cleanup(); }
});

test("merge button: a method override made while Topiary reads the PR is refused before any comment", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = headOf(f, card.id);
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    const view = f.github.mergeState.bind(f.github);
    let views = 0;
    f.github.mergeState = async (repo, number) => {
      const pr = await view(repo, number);
      // The second read is the one made holding the branch, just before the comment.
      if (++views === 2) f.board.setMergeMethod(f.repoBoard.id, "trunk");
      return pr;
    };
    await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "mergify", head }),
      (error: unknown) => error instanceof StaleMergeError && /now merge with \/trunk merge, not @mergifyio queue, so nothing was merged or queued/.test(error.message));
    assert.equal(views, 2);
    assert.deepEqual(f.comments(), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
  } finally { f.cleanup(); }
});

test("merge button: a config change or a new head between showing and clicking is refused, not merged another way", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = headOf(f, card.id);
    // The page showed Merge; main gained a Mergify config before the click.
    mainEdits(f, ".mergify.yml", "queue_rules: []\n");
    await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head }),
      (error: unknown) => error instanceof StaleMergeError && /now merge with @mergifyio queue, not a direct squash merge, so nothing was merged/.test(error.message));
    // The page showed Queue merge at an older head.
    await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "mergify", head: "b".repeat(40) }),
      (error: unknown) => error instanceof StaleMergeError && /changed since the page loaded .*nothing was queued/.test(error.message));
    // A direct board whose head moved: GitHub refuses the merge at the head the page showed.
    f.board.setMergeMethod(f.repoBoard.id, "direct");
    await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "direct", head: "b".repeat(40) }), /Head branch was modified/);
    assert.deepEqual(f.comments(), []);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
    assert.equal(f.prs()[0].state, "OPEN");
  } finally { f.cleanup(); }
});

/** A card whose PR the merge button queued with `@mergifyio queue`, and whose next run has reached Review with new work. */
async function queuedWithNewAttempt(f: Fixture, { queue = true } = {}) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const pushed = headOf(f, card.id);
  f.board.setMergeMethod(f.repoBoard.id, "mergify");
  if (queue) await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "mergify", head: pushed });
  const morePi = join(f.dir, "pi-more");
  writeFileSync(morePi, `#!/bin/sh\necho more >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(morePi, 0o755);
  const run = new Worker(f.board, f.data, morePi).start(f.board.getCard(card.id)!);
  await waitForRun(f.board, run.id);
  assert.deepEqual([run.attempt, f.board.getRun(run.id)?.status], [2, "review"], f.board.getRun(run.id)?.error ?? "");
  return { card, pushed };
}

test("dequeue: Approve takes a PR Topiary queued out of its queue before it pushes a new attempt", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f);
    await approve(f, card.id);
    assert.deepEqual(f.comments().map(item => item.body), ["@mergifyio queue", "@mergifyio dequeue"]);
    assert.notEqual(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed, "the new attempt was pushed");
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
  } finally { f.cleanup(); }
});

test("dequeue: a PR queued with Mergify and then Trunk is taken out of both before a push, each cleared only by its own dequeue", async () => {
  for (const failing of [null, "/trunk cancel"]) {
    const f = fixture();
    try {
      const { card, pushed } = await queuedWithNewAttempt(f);
      f.board.setMergeMethod(f.repoBoard.id, "trunk");
      assert.deepEqual(await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "trunk", head: pushed }), { outcome: "posted" });
      assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify", "trunk"], "switching provider keeps the first queue on record");
      const post = f.github.comment.bind(f.github);
      f.github.comment = async (repo, number, body) => { if (body === failing) throw new Error("comment failed"); return post(repo, number, body); };
      if (failing) {
        await assert.rejects(approve(f, card.id), /with \/trunk cancel, so it pushed nothing/);
        assert.equal(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
        assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["trunk"], "Mergify's own dequeue succeeded; Trunk's did not");
      } else {
        await approve(f, card.id);
        assert.deepEqual(f.comments().map(item => item.body), ["@mergifyio queue", "/trunk merge", "@mergifyio dequeue", "/trunk cancel"]);
        assert.notEqual(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
        assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
      }
    } finally { f.cleanup(); }
  }
});

test("dequeue: an older queued PR from the branch, hidden behind a newer PR from the same branch, is taken out before a push", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f);
    // Someone opened another PR from the card's branch; GitHub now lists it first.
    const [older] = f.prs();
    f.setPrs([older, ...Array.from({ length: 101 }, (_, i) => ({ ...older, number: 101 + i, url: `https://github.com/acme/widgets/pull/${101 + i}`, title: "Newer" }))]);
    assert.equal((await f.github.findByBranch("acme/widgets", `topiary/${card.id}`))?.number, 201);
    await approve(f, card.id);
    assert.deepEqual(f.comments(), [{ number: 100, body: "@mergifyio queue" }, { number: 100, body: "@mergifyio dequeue" }]);
    assert.notEqual(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
  } finally { f.cleanup(); }
});

test("dequeue: when the dequeue comment fails, nothing is pushed and the PR stays recorded as queued", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f);
    writeFileSync(join(f.ghDir, "comment-error"), "");
    await assert.rejects(approve(f, card.id), /could not take pull request #100 out of the merge queue with @mergifyio dequeue, so it pushed nothing/);
    assert.equal(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify"]);
  } finally { f.cleanup(); }
});

test("dequeue: a fork push waits for an upstream queue comment, then takes the PR out before pushing", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f, { queue: false });
    const post = f.github.comment.bind(f.github), seen: { body: string; branch: string }[] = [];
    // Each wait is on the event itself, not a deadline: on a Windows runner the Git and gh calls before each event take seconds.
    let release!: () => void, posting!: () => void, locking!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const posted = new Promise<void>(resolve => { posting = resolve; }), locked = new Promise<void>(resolve => { locking = resolve; });
    f.github.comment = async (repo, number, body) => {
      seen.push({ body, branch: git(f.origin, "rev-parse", `topiary/${card.id}`) });
      if (body === "@mergifyio queue") { posting(); await slow; }
      return post(repo, number, body);
    };
    const target = f.board.addRepo(f.upstream), repo = "upstream/widgets", url = `https://github.com/${repo}/pull/20`;
    f.board.setRemoteUrl(target.id, `https://github.com/${repo}`);
    f.board.setMergeMethod(target.id, "mergify");
    const original = f.prs()[0];
    f.setPrs([original, { ...original, repo, number: 20, url, headRepo: "acme/widgets" }]);
    const queued = mergePullRequest(f.board, f.github, f.board.getBoard(target.id)!, 20, { url, method: "mergify", head: pushed });
    await Promise.race([posted, queued]);
    assert.equal(seen.length, 1, "the queue comment is being posted");
    const lock = f.github.exclusive.bind(f.github);
    f.github.exclusive = (repo, branch, work) => { if (branch === `topiary/${card.id}`) locking(); return lock(repo, branch, work); };
    const integration = new Integration(f.board, f.data), fresh = f.board.getCard(card.id)!;
    const pushing = integration.openPullRequest(fresh, integration.review(fresh).fingerprint, f.github);
    await Promise.race([locked, pushing]);
    assert.match(integration.pushProgress(card.id)?.step ?? "", /Waiting for Topiary's earlier queue comments and pushes on topiary\//);
    assert.equal(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed, "the push waits for the queue comment");
    release();
    await Promise.all([queued, pushing]);
    assert.deepEqual(seen, [{ body: "@mergifyio queue", branch: pushed }, { body: "@mergifyio dequeue", branch: pushed }], "dequeued before the push");
    assert.notEqual(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.deepEqual(f.board.queuesOf(repo, 20), []);
  } finally { f.cleanup(); }
});

/**
 * A card Topiary merged into local main, then the board switched to pull requests, with an open PR #100 from its branch
 * that no card links and the merge button queued. `diverged` puts another commit on origin's branch first.
 */
async function queuedLocalMerge(f: Fixture, { diverged = false } = {}) {
  f.board.setIntegration(f.repoBoard.id, "local");
  const card = await reviewedCard(f);
  const integration = new Integration(f.board, f.data);
  assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
  f.board.setIntegration(f.repoBoard.id, "github-pr");
  const branch = `topiary/${card.id}`;
  let head = "c".repeat(40);
  if (diverged) {
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    git(f.upstream, "checkout", "-q", "-b", "other");
    writeFileSync(join(f.upstream, "other.txt"), "other\n"); git(f.upstream, "add", "other.txt"); git(f.upstream, ...commitArgs, "someone else's commit");
    git(f.upstream, "push", "-q", "origin", `other:${branch}`);
    head = git(f.upstream, "rev-parse", "HEAD");
  }
  f.setPrs([{ number: 100, url: "https://github.com/acme/widgets/pull/100", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: branch, headRefOid: head, statusCheckRollup: [], title: "Earlier", body: "", isDraft: false }]);
  f.board.setMergeMethod(f.repoBoard.id, "trunk");
  await mergePullRequest(f.board, f.github, board(f), 100, { url: "https://github.com/acme/widgets/pull/100", method: "trunk", head });
  assert.equal(f.board.getCard(card.id)!.prNumber, null, "no card links the PR");
  return { card, integration, branch, head };
}

test("dequeue: publishing a card as a PR takes the queued PR from its branch out first, on both push paths", async () => {
  for (const diverged of [false, true]) {
    const f = fixture();
    try {
      const { card, integration, branch, head } = await queuedLocalMerge(f, { diverged });
      await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
      assert.deepEqual(f.comments().map(item => item.body), ["/trunk merge", "/trunk cancel"], `diverged: ${diverged}`);
      assert.notEqual(git(f.origin, "rev-parse", branch), head);
      assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
    } finally { f.cleanup(); }
  }
});

test("dequeue: publishing pushes nothing when the queued PR cannot be taken out", async () => {
  for (const diverged of [false, true]) {
    const f = fixture();
    try {
      const { card, integration, branch, head } = await queuedLocalMerge(f, { diverged });
      writeFileSync(join(f.ghDir, "comment-error"), "");
      await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /could not take pull request #100 out of the merge queue with \/trunk cancel, so it pushed nothing/);
      if (diverged) assert.equal(git(f.origin, "rev-parse", branch), head);
      else assert.throws(() => git(f.origin, "rev-parse", "--verify", "--quiet", branch));
      assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["trunk"]);
      assert.equal(f.board.getCard(card.id)!.status, "done", "the card stays merged locally");
    } finally { f.cleanup(); }
  }
});


test("merge button: an old repository's row cannot authorize a matching PR in the new repository", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = headOf(f, card.id), url = f.prs()[0].url;
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/new");
    for (const method of ["direct", "mergify"] as const) {
      f.board.setMergeMethod(f.repoBoard.id, method);
      await assert.rejects(mergePullRequest(f.board, f.github, board(f), 100, { url, method, head }), StaleMergeError);
    }
    assert.deepEqual(merges(f), []);
    assert.deepEqual(f.comments(), []);
  } finally { f.cleanup(); }
});

test("dequeue: pushing the fork removes its queued upstream PR but leaves a different fork alone", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f, { queue: false });
    const target = "upstream/widgets", upstream = f.board.addRepo(f.upstream);
    f.board.setRemoteUrl(upstream.id, `https://github.com/${target}`);
    f.board.setMergeMethod(upstream.id, "trunk");
    const original = f.prs()[0];
    const upstreamPrs = ["acme/widgets", "different/widgets"].map((headRepo, i) => ({ ...original, repo: target, headRepo, number: 300 + i, url: `https://github.com/${target}/pull/${300 + i}` }));
    f.setPrs([...upstreamPrs, original]);
    for (const pr of upstreamPrs) await mergePullRequest(f.board, f.github, f.board.getBoard(upstream.id)!, pr.number, { url: pr.url, method: "trunk", head: pushed });
    await approve(f, card.id);
    assert.notEqual(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.deepEqual(f.calls().filter(call => call.includes("/trunk cancel")), [["pr", "comment", "300", "--repo", target, "--body", "/trunk cancel"]]);
    assert.deepEqual(f.board.queuesOf(target, 301), ["trunk"]);
  } finally { f.cleanup(); }
});

test("dequeue: a fetched no-op that becomes a fast-forward during push still dequeues", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const head = headOf(f, card.id), ref = `refs/heads/topiary/${card.id}`;
    f.board.setMergeMethod(f.repoBoard.id, "mergify");
    await mergePullRequest(f.board, f.github, board(f), 100, { url: f.prs()[0].url, method: "mergify", head });
    git(f.repo, "config", "remote.origin.receivepack", `git -C '${f.origin}' update-ref '${ref}' main && git-receive-pack`);
    await approve(f, card.id);
    assert.deepEqual(f.comments().map(item => item.body), ["@mergifyio queue", "@mergifyio dequeue"]);
    assert.equal(git(f.origin, "rev-parse", ref), head);
  } finally { f.cleanup(); }
});

test("queue destination: refuse a different, ambiguous, or unidentifiable explicit push URL before posting or pushing", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f, { queue: false });
    const queue = () => mergePullRequest(f.board, f.github, board(f), 100, { url: f.prs()[0].url, method: "mergify", head: pushed });
    for (const urls of [["https://github.com/other/widgets"], ["https://github.com/acme/widgets", "https://github.com/other/widgets"], [f.origin]]) {
      for (const url of urls) git(f.repo, "config", "--add", "remote.origin.pushurl", url);
      await assert.rejects(queue(), /set remote.origin.pushurl to a single GitHub URL for acme\/widgets/);
      assert.deepEqual(f.comments(), []);
      assert.deepEqual(f.board.queuesOf("acme/widgets", 100), []);
      git(f.repo, "config", "--unset-all", "remote.origin.pushurl");
    }
    git(f.repo, "config", "remote.origin.pushurl", "git@github.com:ACME/widgets.git");
    await queue(); // Matching explicit destination; only the fake GitHub receives the comment.
    git(f.repo, "config", "remote.origin.pushurl", f.upstream);
    f.board.setMergeMethod(f.repoBoard.id, "direct"); // The earlier queue remains even after the method changes.
    await assert.rejects(approve(f, card.id), /set remote.origin.pushurl to a single GitHub URL/);
    assert.deepEqual(f.comments().map(item => item.body), ["@mergifyio queue"]);
    assert.deepEqual(f.board.queuesOf("acme/widgets", 100), ["mergify"]);
    assert.equal(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.equal(git(f.upstream, "branch", "--list", `topiary/${card.id}`), "");
  } finally { f.cleanup(); }
});


test("dequeue: a queue recorded before head refs were stored still blocks a push if its PR is unreadable", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await queuedWithNewAttempt(f, { queue: false });
    f.board.sqlite.prepare("INSERT INTO pr_queues(repo, number, method, queuedAt) VALUES (?, ?, ?, ?)").run("upstream/widgets", 404, "trunk", "2026-12-02");
    await assert.rejects(approve(f, card.id), /GitHub did not return pull request #404/);
    assert.equal(git(f.origin, "rev-parse", `topiary/${card.id}`), pushed);
    assert.deepEqual(f.board.queuesOf("upstream/widgets", 404), ["trunk"]);
    assert.deepEqual(f.comments(), []);
  } finally { f.cleanup(); }
});
