import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AutoPickup } from "../server/auto-pickup.js";
import { Integration } from "../server/integration.js";
import { Worker } from "../server/worker.js";
import { parseDiff } from "../src/diff-lines.js";
import { approveAction } from "../shared/card-state.js";
import { approve, commitArgs, fixture, git, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";
import { startServer } from "./server.js";

/** What the card dialog reads to name its approve button. */
async function dialog(f: Fixture, cardId: string) {
  const card = f.board.getCard(cardId)!, review = await new Integration(f.board, f.data).reviewWithPullRequest(card, true);
  return { draft: card.prDraft, head: review.pullRequestHead, label: approveAction(f.board.getBoard(f.repoBoard.id)!, card, review).label };
}

test("the approve label follows the pull request's real draft state and head", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id), branch = `topiary/${card.id}`;
    assert.deepEqual(await dialog(f, card.id), { draft: null, head: null, label: "Open PR…" });
    // The agent opened a draft with the work in it, as on silk-remix #10321.
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "by the agent"); git(worktree, "push", "-q", "origin", branch);
    const pr = { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: branch, headRefOid: git(worktree, "rev-parse", "HEAD"), isDraft: true, statusCheckRollup: [] };
    const sync = async (change: object = {}) => { f.setPrs([{ ...pr, ...change }]); await f.sync.syncBoard(f.repoBoard.id); };
    await sync();
    assert.deepEqual(await dialog(f, card.id), { draft: true, head: "same", label: "Mark PR #7 ready" });

    writeFileSync(join(worktree, "more.txt"), "more\n");
    assert.deepEqual(await dialog(f, card.id), { draft: true, head: "lacks", label: "Push to PR #7" }, "uncommitted work");
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "more");
    await sync({ isDraft: false });
    assert.deepEqual(await dialog(f, card.id), { draft: false, head: "lacks", label: "Push to PR #7" }, "unpushed commit");

    const ahead = git(worktree, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "someone else");
    await sync({ headRefOid: ahead });
    assert.equal((await dialog(f, card.id)).label, "Update from PR #7");
    await sync({ headRefOid: "d".repeat(40) });
    assert.deepEqual(await dialog(f, card.id), { draft: true, head: null, label: "Approve PR #7" }, "a head this machine never fetched");

    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/9");
    assert.deepEqual(await dialog(f, card.id), { draft: null, head: null, label: "Open PR…" }, "a new link forgets both");
  } finally { f.cleanup(); }
});

test("a push forgets the draft state and head until the next sync reads them", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    assert.deepEqual([f.board.getCard(card.id)!.prState, f.board.getCard(card.id)!.prDraft, f.board.pullRequestHead(card.id)], ["OPEN", null, null]);
  } finally { f.cleanup(); }
});

test("a reviewed card moved to Ready keeps its worktree, session and draft comments, and pickup sends them to Pi", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), [first] = f.board.listRuns(card.id);
    const { fingerprint } = new Integration(f.board, f.data).review(card);
    f.board.addReviewComment(card.id, first.id, fingerprint, "", 0, "context", "", "Keep the retry");
    f.board.setStatus(card.id, "ready", undefined, { fingerprint });
    assert.equal(f.board.getCard(card.id)!.status, "ready");
    assert.deepEqual(f.board.listReviewComments(card.id).map(item => [item.body, item.state]), [["Keep the retry", "requested"]]);
    assert.match(f.board.listCardEvents(card.id).map(item => item.reason).join("\n"), /1 draft comment on attempt 1 goes to Pi in the next attempt/);

    f.board.setAutoReview(f.repoBoard.id, false);
    f.board.setAutoPickup(f.repoBoard.id, true, 1);
    const recorder = join(f.dir, "pi-records"), prompts = join(f.dir, "prompts");
    writeFileSync(recorder, `#!/bin/sh\nfor prompt; do :; done\nprintf '%s\\n' "$prompt" >> '${prompts}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`, { mode: 0o755 });
    const worker = new Worker(f.board, f.data, recorder);
    new AutoPickup(f.board, worker).tick();
    const [second] = f.board.listRuns(card.id);
    assert.deepEqual([second.attempt, second.startedBy, second.sessionId], [2, "auto", first.sessionId]);
    await waitForRun(f.board, second.id);
    assert.equal(f.board.getRun(second.id)!.worktree, first.worktree ?? f.board.getRun(first.id)!.worktree);
    assert.match(readFileSync(prompts, "utf8"), /Keep the retry/);
  } finally { f.cleanup(); }
});

/** Resolves once `check` holds; a check that never does fails on the test's own timeout. */
async function until(check: () => boolean | Promise<boolean>) {
  while (!(await check())) await new Promise(resolve => setTimeout(resolve, 25));
}

test("Move to Ready refuses a draft on an older diff, and a review counts files on the attempt it read", { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-card-dialog-")), repo = join(home, "code", "alpha"), data = join(home, "data"), bin = join(home, "bin");
  const hold = join(home, "hold"), held = join(home, "held"), finish = join(home, "finish");
  mkdirSync(repo, { recursive: true }); mkdirSync(bin);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, ...commitArgs, "initial", "--allow-empty");
  // Holds the review's read of the branch head, the first thing it awaits, while `hold` exists.
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"rev-parse HEAD HEAD^{tree}"*) if [ -e '${hold}' ]; then : > '${held}'; while [ -e '${hold}' ]; do sleep 0.05; done; fi;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  // The first attempt writes a file and finishes; the second runs until `finish` exists.
  const pi = join(home, "fake-pi");
  writeFileSync(pi, `#!/bin/sh\nif [ -e work.txt ]; then while [ ! -e '${finish}' ]; do sleep 0.05; done; else echo one > work.txt; fi\necho '{"type":"agent_settled","aborted":false}'\n`, { mode: 0o755 });
  const { child, url } = await startServer({ HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: pi, TOPIARY_WT_BIN: join(home, "no-wt"), PATH: `${bin}${delimiter}${process.env.PATH}` });
  try {
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    };
    const board = (await request("/boards", "POST", { repo })).data;
    await request(`/boards/${board.id}/settings`, "PATCH", { autoReviewEnabled: false });
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Write a file", body: "" })).data;
    const base = `/boards/${board.id}/cards/${card.id}`, runs = async () => (await request(`${base}/runs`)).data as { id: string; status: string; changedFiles: number | null }[];
    const status = async () => (await request(`/boards/${board.id}/cards`)).data.find((item: { id: string }) => item.id === card.id).status;
    await request(`${base}/status`, "POST", { status: "ready" });
    assert.equal((await request(`${base}/start`, "POST")).status, 202);
    await until(async () => (await runs())[0]?.status === "review");

    const { fingerprint, files } = (await request(`${base}/review`)).data;
    const line = parseDiff(files[0].patch).findIndex(item => item.kind !== "meta") + 1;
    const comment = await request(`${base}/comments`, "POST", { fingerprint, path: "work.txt", line, body: "Say two" });
    assert.equal(comment.status, 201, JSON.stringify(comment.data));
    writeFileSync(join(data, "worktrees", card.id, "work.txt"), "changed since\n");
    for (const input of [{ status: "ready" }, { status: "ready", withDependencies: true }]) {
      const refused = await request(`${base}/status`, "POST", input);
      assert.ok(refused.status >= 400, JSON.stringify(input));
      assert.equal(refused.data.error, "Remove draft comments on older diffs before moving the card to Ready");
    }
    assert.equal(await status(), "review");
    assert.deepEqual((await request(`${base}/comments`)).data.map((item: { state: string }) => item.state), ["draft"]);
    assert.equal((await request(`${base}/comments/${comment.data.id}`, "DELETE")).status, 200);

    // A review still reading Git when the next attempt starts.
    const db = new DatabaseSync(join(data, "topiary.sqlite"));
    db.prepare("UPDATE cards SET prState='OPEN', prNumber=7, prHead=? WHERE id=?").run("d".repeat(40), card.id);
    db.close();
    writeFileSync(hold, "");
    const slow = request(`${base}/review`);
    await until(() => existsSync(held));
    assert.equal((await request(`${base}/status`, "POST", { status: "ready" })).status, 200);
    assert.equal((await request(`${base}/start`, "POST")).status, 202);
    await until(async () => (await runs()).length === 2);
    rmSync(hold);
    assert.equal((await slow).status, 200);
    assert.deepEqual((await runs()).map(run => run.changedFiles), [null, 1]);
  } finally {
    rmSync(hold, { force: true }); writeFileSync(finish, "");
    if (child.exitCode === null) { child.kill("SIGTERM"); await new Promise(resolve => child.once("close", resolve)); }
    rmSync(home, { recursive: true, force: true });
  }
});

test("a failed card moves to Ready with its drafts, whatever diff they are on", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), [run] = f.board.listRuns(card.id);
    f.board.addReviewComment(card.id, run.id, "b".repeat(64), "", 0, "context", "", "Keep the retry");
    assert.throws(() => f.board.setStatus(card.id, "ready"), /Remove draft comments on older diffs/);
    f.board.sqlite.prepare("UPDATE cards SET status='failed' WHERE id=?").run(card.id);
    f.board.setStatus(card.id, "ready");
    assert.deepEqual(f.board.listReviewComments(card.id).map(item => item.state), ["requested"]);
  } finally { f.cleanup(); }
});
