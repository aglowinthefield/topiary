import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { worktrunkVersion } from "../server/platform.js";
import { deriveStage } from "../server/lifecycle.js";
import { fixture, type Fixture, git, commitArgs, waitFor, reviewedCard, approve } from "./github-pr-fixture.js";

// When a card's PR merges, Topiary removes its worktree and branch only if they hold nothing the merge may have left
// out (delivery/I3): no attempt newer than the pushed one, and no uncommitted or untracked files. The card must
// still be the one this sync read when each merge write lands, and it cannot be reopened while cleanup runs. A merge
// no push or clean worktree ties to a run settles nothing (P6); `tests/lifecycle-m5b.test.ts` has the rest of P6.

const branchTip = (f: Fixture, cardId: string) => {
  try { return git(f.repo, "rev-parse", "--verify", "-q", `refs/heads/topiary/${cardId}`); }
  catch { return undefined; }
};
const notes = (f: Fixture, cardId: string) => f.board.listCardEvents(cardId).map(event => event.reason).filter(reason => /Topiary kept the worktree/.test(reason));
const merged = (merge: string) => ({ state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, statusCheckRollup: [] });
const branchPr = (cardId: string, head: string) => ({ number: 200, url: "https://github.com/acme/widgets/pull/200", headRefName: `topiary/${cardId}`, headRefOid: head });
const pr9 = { number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", headRefName: "elsewhere", headRefOid: "0".repeat(40), statusCheckRollup: [] };

/** Runs another attempt on the card and commits work in it that is never pushed; returns that commit. */
async function unpushedAttempt(f: Fixture, cardId: string) {
  const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(cardId)!);
  await waitFor(() => f.board.getRun(run.id)?.status !== "running");
  const worktree = join(f.data, "worktrees", cardId);
  writeFileSync(join(worktree, "attempt-2.txt"), "unpushed\n");
  git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt 2");
  return git(worktree, "rev-parse", "HEAD");
}

/** Commits the reviewed card's work and pushes its branch by hand, as a person would; Topiary records no push. */
function pushByHand(f: Fixture, cardId: string) {
  const worktree = join(f.data, "worktrees", cardId);
  git(worktree, "add", "-A"); git(worktree, ...commitArgs, "by hand");
  git(worktree, "push", "-q", "origin", `topiary/${cardId}`);
  return git(worktree, "rev-parse", "HEAD");
}

/**
 * Puts a wrapper for `tool` (git, gh or wt) first on the fixture's PATH. When armed, the next call whose arguments
 * contain the armed text connects to the test's TCP server and waits until the test ends that connection.
 */
function installPause(f: Fixture, tool: string) {
  const dir = join(f.dir, "pause"), wrapper = join(f.dir, "bin", tool), real = join(dir, `${tool}.real`);
  if (existsSync(real)) return;
  mkdirSync(dir, { recursive: true });
  // The fake gh already sits in the fixture's bin; git and wt are the installed ones.
  if (existsSync(wrapper)) renameSync(wrapper, real);
  else writeFileSync(real, `#!/bin/sh\nexec "${execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim()}" "$@"\n`);
  chmodSync(real, 0o755);
  const helper = join(dir, "hold.cjs"), armed = join(dir, `${tool}.armed`);
  writeFileSync(helper, `const socket = require("node:net").connect(Number(require("node:fs").readFileSync(process.argv[2], "utf8")), "127.0.0.1");\nfor (const event of ["data", "end", "close", "error"]) socket.on(event, () => process.exit(0));\n`);
  writeFileSync(wrapper, `#!/bin/sh\nif [ -f "${armed}" ]; then\n  case " $* " in *" $(cat "${armed}") "*) rm -f "${armed}"; "${process.execPath}" "${helper}" "${join(dir, "port")}";; esac\nfi\nexec "${real}" "$@"\n`);
  chmodSync(wrapper, 0o755);
}

/**
 * Starts `sync`, holds its next `tool` call whose arguments contain `args`, runs `during` while it waits, then lets it
 * finish. The held call is released and the server closed in every outcome, so a failure leaves nothing running.
 */
async function whileHeld(f: Fixture, tool: string, args: string, sync: () => Promise<void>, during: () => unknown) {
  installPause(f, tool);
  const armed = join(f.dir, "pause", `${tool}.armed`), held: Socket[] = [];
  const server = createServer();
  const connected = new Promise<true>(resolve => server.on("connection", socket => { held.push(socket); resolve(true); }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(join(f.dir, "pause", "port"), String((server.address() as AddressInfo).port));
  writeFileSync(armed, args);
  let pass: Promise<void> | undefined;
  try {
    pass = sync();
    if (!await Promise.race([connected, pass.then(() => false)])) throw new Error(`the sync never ran ${tool} ${args}`);
    await during();
  } finally {
    rmSync(armed, { force: true });
    for (const socket of held) socket.end();
    server.close();
    await pass?.catch(() => undefined);
  }
  await pass;
}

test("a merge with a newer unpushed attempt keeps the worktree and branch, with that attempt's commit, and names it", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    // A second attempt, as a conflict repair would start, commits in the worktree and is never pushed.
    const tip = await unpushedAttempt(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.ok(existsSync(join(f.data, "worktrees", card.id)), "the worktree is kept");
    assert.equal(branchTip(f, card.id), tip, "the unpushed commit is still on the branch");
    const [note] = notes(f, card.id);
    assert.match(note, /Pull request #100 merged without attempt 2, which is newer than the attempt Topiary pushed \(attempt 1\)\./);
  } finally { f.cleanup(); }
});

test("a merge of the latest pushed run waits for a pending local approval, then cleans up and allows reopen", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    // A local approval recorded before a restart survives its in-memory hold.
    const [run] = f.board.listRuns(card.id), tip = branchTip(f, card.id)!;
    f.board.recordApproval(card.id, run.id, tip);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "review");
    assert.equal(branchTip(f, card.id), tip);
    assert.ok(existsSync(join(f.data, "worktrees", card.id)));
    f.board.cancelApproval(card.id, run.id);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(existsSync(join(f.data, "worktrees", card.id)), false, "the worktree is removed");
    assert.equal(branchTip(f, card.id), undefined, "the branch is removed");
    assert.deepEqual(notes(f, card.id), []);
    assert.equal(f.board.setStatus(card.id, "ready").status, "ready", "cleanup released the card");
  } finally { f.cleanup(); }
});

test("a merge with untracked files in the worktree keeps the worktree and branch", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    writeFileSync(join(f.data, "worktrees", card.id, "scratch.txt"), "wip\n");
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.ok(existsSync(join(f.data, "worktrees", card.id, "scratch.txt")), "the worktree is kept");
    assert.ok(branchTip(f, card.id), "the branch is kept");
    const [note] = notes(f, card.id);
    assert.match(note, /Topiary kept the worktree and branch topiary\/[\w-]+: the card's worktree has uncommitted changes/);
  } finally { f.cleanup(); }
});

test("a merged PR found by branch that Topiary never pushed settles by content when its head holds the clean worktree", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    // A person pushed the branch and opened the PR. With no push recorded, the clean worktree at that head proves it (P6).
    const tip = pushByHand(f, card.id);
    f.setPrs([{ ...branchPr(card.id, tip), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(existsSync(join(f.data, "worktrees", card.id)), false, "the worktree is removed");
    assert.equal(branchTip(f, card.id), undefined, "the branch is removed");
    assert.deepEqual(notes(f, card.id), []);
  } finally { f.cleanup(); }
});

test("a card linked by override with no pushed run is cleaned up as before", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const tip = pushByHand(f, card.id);
    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/9");
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr9, headRefOid: tip, ...merged(merge) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(f.board.getCard(card.id)?.prPushedRunId, null);
    assert.equal(existsSync(join(f.data, "worktrees", card.id)), false, "the worktree is removed");
    assert.equal(branchTip(f, card.id), undefined, "the branch is removed");
    assert.deepEqual(notes(f, card.id), []);
  } finally { f.cleanup(); }
});

test("a recorded push missing from the merged head proves nothing: the card waits for a person and keeps everything", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const worktree = join(f.data, "worktrees", card.id), head = git(worktree, "rev-parse", "HEAD^");
    git(worktree, "reset", "--hard", head);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: head, ...merged(f.landUpstream("other.txt")) }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "review");
    assert.equal(f.board.lifecycle.facts(card.id) && deriveStage(f.board.lifecycle.facts(card.id)!).stage, "review.merged_unproven");
    assert.equal(branchTip(f, card.id), head);
    assert.ok(existsSync(worktree), "the worktree is kept");
    assert.match(f.board.listCardEvents(card.id).at(-1)!.reason, /could not tie that merge to a run: its head \w+ does not contain \w+, which Topiary pushed\. Topiary deleted nothing/);
  } finally { f.cleanup(); }
});

// The rest hold a real Git, gh or Worktrunk call open to change the card while the sync awaits it.
const posix = process.platform === "win32" ? "holds a call through a shell-script wrapper" : false;

test("an attempt started and committed while GitHub is queried is not deleted by that merge", { skip: posix }, async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    let tip = "";
    await whileHeld(f, "gh", "p0=100", () => f.sync.syncBoard(f.repoBoard.id), async () => { tip = await unpushedAttempt(f, card.id); });
    assert.notEqual(f.board.getCard(card.id)?.status, "done", "the stale check settles nothing");
    assert.equal(branchTip(f, card.id), tip, "the new commit is still on the branch");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.ok(existsSync(join(f.data, "worktrees", card.id)), "the worktree is kept");
    assert.equal(branchTip(f, card.id), tip, "the new commit is still on the branch");
    assert.match(notes(f, card.id)[0], /merged without attempt 2/);
  } finally { f.cleanup(); }
});

test("Approve during the batch read opens no second PR for an attempt whose PR merged, and the merge settles the card", { skip: posix }, async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [old] = f.prs(), tip = branchTip(f, card.id)!;
    f.setPrs([{ ...old, headRefOid: tip, ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    await whileHeld(f, "gh", "p0=100", () => f.sync.syncBoard(f.repoBoard.id), () => assert.rejects(approve(f, card.id), /#100 has merged/));
    // The refusal linked the merge to the card, so the pass that read it before then settles nothing; the next one does.
    await f.sync.syncBoard(f.repoBoard.id);
    const fresh = f.board.getCard(card.id)!;
    assert.equal(fresh.prNumber, 100);
    assert.equal(fresh.status, "done");
    assert.equal(f.prs().length, 1, "no second pull request for the merged attempt");
  } finally { f.cleanup(); }
});

test("an override set before GitHub reports the merge stops an old branch-linked PR from settling the card", { skip: posix }, async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const tip = pushByHand(f, card.id);
    f.setPrs([{ ...branchPr(card.id, tip), ...merged(f.squashMerge(`topiary/${card.id}`)) }, pr9]);
    await whileHeld(f, "gh", `p0=topiary/${card.id}`, () => f.sync.syncBoard(f.repoBoard.id), () => f.board.setPullRequestOverride(card.id, pr9.url));
    assert.equal(f.board.getCard(card.id)?.status, "review", "PR #200 no longer speaks for the card");
    assert.equal(branchTip(f, card.id), tip, "the branch is kept");
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.prNumber, 9, "the next sync follows the override");
    assert.ok(existsSync(join(f.data, "worktrees", card.id)), "the worktree is kept");
    assert.equal(branchTip(f, card.id), tip, "the branch is kept");
  } finally { f.cleanup(); }
});

test("a confirmed merge waiting for origin/main blocks a new attempt and a relink during the ancestry check", { skip: posix }, async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const tip = pushByHand(f, card.id);
    f.setPrs([{ ...branchPr(card.id, tip), ...merged("f".repeat(40)) }, pr9]);
    await whileHeld(f, "git", "merge-base --is-ancestor", () => f.sync.syncBoard(f.repoBoard.id), () => {
      assert.throws(() => f.board.setPullRequestOverride(card.id, pr9.url), /merge to finish/);
      assert.throws(() => f.board.claim(card.id), /has merged/);
    });
    const current = f.board.getCard(card.id)!;
    assert.equal(current.prNumber, 200);
    assert.match(current.prError ?? "", /waiting for .* to reach origin\/main/);
  } finally { f.cleanup(); }
});

test("an override set while GitHub is asked about a merge with no merge commit keeps that error off the card", { skip: posix }, async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const tip = pushByHand(f, card.id);
    f.setPrs([{ ...branchPr(card.id, tip), state: "MERGED", mergedAt: new Date().toISOString(), statusCheckRollup: [] }, pr9]);
    await whileHeld(f, "gh", `p0=topiary/${card.id}`, () => f.sync.syncBoard(f.repoBoard.id), () => f.board.setPullRequestOverride(card.id, pr9.url));
    const current = f.board.getCard(card.id)!;
    assert.equal(current.prNumber, 9, "PR #200 did not overwrite the override's link");
    assert.equal(current.prError, null);
  } finally { f.cleanup(); }
});

/** Merges the card's latest pushed run and holds its removal: the card cannot be reopened or run until removal ends. */
async function reopenDuringRemoval(f: Fixture, tool: string, args: string) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const [pr] = f.prs();
  f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `topiary/${card.id}`), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
  await whileHeld(f, tool, args, () => f.sync.syncBoard(f.repoBoard.id), () => {
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.throws(() => f.board.setStatus(card.id, "ready"), /removing this finished card's worktree/);
    assert.throws(() => new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!), /Reopen this card before starting a run/);
  });
  assert.equal(existsSync(join(f.data, "worktrees", card.id)), false, "the worktree is removed");
  assert.equal(branchTip(f, card.id), undefined, "the branch is removed");
  assert.equal(f.board.setStatus(card.id, "ready").status, "ready", "the card can be reopened once removal ends");
}

test("a merged card cannot be reopened while Git removes its worktree and branch", { skip: posix }, async () => {
  const f = fixture();
  try { await reopenDuringRemoval(f, "git", "worktree remove"); }
  finally { f.cleanup(); }
});

test("a merged card cannot be reopened while Worktrunk removes its worktree and branch", { skip: posix || (!worktrunkVersion("wt") && "wt is not installed") }, async () => {
  const f = fixture("wt");
  try { await reopenDuringRemoval(f, "wt", "remove"); }
  finally { f.cleanup(); }
});

/** A real server on a private port, with only the fixture's GitHub, agent and data directory. */
function fixtureServer(f: Fixture, wt: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: { ...process.env, HOME: f.dir, TOPIARY_HOST: "127.0.0.1", TOPIARY_DATA_DIR: f.data, TOPIARY_PORT: "0", TOPIARY_GH_BIN: "gh", TOPIARY_PI_BIN: f.fakePi, TOPIARY_WT_BIN: wt },
    stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 30_000, killSignal: "SIGKILL",
  });
  let output = "";
  const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
  child.stderr!.on("data", chunk => { output += chunk; });
  const listening = new Promise<string | undefined>(resolve => {
    child.stdout!.on("data", chunk => {
      output += chunk;
      const url = /Topiary listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (url) resolve(url);
    });
    void exited.then(() => resolve(undefined));
  });
  return { child, exited, listening, output: () => output };
}

test("graceful restart keeps the data directory locked until removal finishes, then allows reopen", { skip: posix }, async () => {
  const f = fixture(), wt = worktrunkVersion("wt") ? "wt" : "";
  const servers: ReturnType<typeof fixtureServer>[] = [];
  const launch = () => { const server = fixtureServer(f, wt); servers.push(server); return server; };
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: branchTip(f, card.id), ...merged(f.squashMerge(`topiary/${card.id}`)) }]);
    f.board.setAutoPickup(f.repoBoard.id, false);
    f.board.sqlite.prepare("VACUUM INTO ?").run(join(f.data, "topiary.sqlite"));
    await whileHeld(f, wt || "git", wt ? "remove" : "worktree remove", async () => {
      const owner = launch();
      assert.equal(await owner.exited, 0, owner.output());
    }, async () => {
      servers[0].child.kill("SIGTERM");
      const early = launch();
      assert.equal(await early.listening, undefined, "replacement must not accept writes during old removal");
      assert.match(early.output(), /already owns this data directory/);
    });
    assert.equal(branchTip(f, card.id), undefined);
    const replacement = launch(), url = await replacement.listening;
    assert.ok(url, replacement.output());
    const response = await fetch(`${url}/api/boards/${f.repoBoard.id}/cards/${card.id}/status`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "ready" }),
    });
    assert.equal((await response.json()).status, "ready");
  } finally {
    for (const server of servers) { server.child.kill("SIGTERM"); await server.exited; }
    f.cleanup();
  }
});
