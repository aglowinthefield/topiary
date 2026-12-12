// m9 of docs/lifecycle.md: the dependent update (L27) writes the card's worktree under the `dependent-update` slot
// (P12). A claim and Approve wait for that write section, and the update defers while anything else holds the slot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";

const commitArgs = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
/** Lets every promise that can settle without Git or a timer settle. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A local board with a Done parent and a Review card that depends on it, its work uncommitted, and main moved since. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-m9-"));
  const repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", ".");
  git(repo, ...commitArgs, "initial");
  const board = new Board(join(dir, "board.sqlite"));
  const repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  const parent = board.createCard({ repo, title: "Parent", body: "" });
  board.setStatus(parent.id, "done");
  const card = board.createCard({ repo, title: "Child", body: "" });
  board.setStatus(card.id, "ready");
  const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "main");
  board.attach(run.id, process.pid, worktree);
  writeFileSync(join(worktree, "child.txt"), "child\n");
  board.finish(run.id, "review");
  board.addDependency(card.id, parent.id);
  // The parent's work reaches main.
  writeFileSync(join(repo, "parent.txt"), "parent\n");
  git(repo, "add", ".");
  git(repo, ...commitArgs, "parent");
  const integration = new Integration(board, data);
  return { dir, repo, worktree, board, integration, parent, card: board.getCard(card.id)!, run,
    close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * Runs the dependent update with a `git` first on PATH that holds its `update-ref` (inside the write section) until the
 * test releases it, through named pipes, so the test waits on the call itself rather than on time.
 */
async function holdingWrite(f: ReturnType<typeof fixture>) {
  const hold = join(f.dir, "hold"), shim = join(f.dir, "shim"), started = join(hold, "started"), release = join(hold, "release");
  mkdirSync(hold); mkdirSync(shim);
  for (const pipe of [started, release]) execFileSync("mkfifo", [pipe]);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(shim, "git"), `#!/bin/sh\ncase " $* " in *" update-ref "*) if mkdir '${join(hold, "taken")}' 2>/dev/null; then echo held > '${started}'; cat '${release}' > /dev/null; fi;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${shim}${delimiter}${path}`;
  const update = f.integration.updateDependents(f.parent.id);
  await Promise.race([readFile(started), update.then(() => { throw new Error("the update finished without writing"); })]);
  return {
    update,
    release: async () => { await writeFile(release, "go"); return update; },
    restore: () => {
      process.env.PATH = path;
      // Frees whichever end of a pipe is still waiting when the test fails early.
      for (const pipe of [started, release]) try { closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* nobody waits on it */ }
    },
  };
}
const skip = process.platform === "win32" && "the Git shim waits on a named pipe";

test("m9: a claim waits for the dependent update's write section, then starts on the updated work", { skip }, async () => {
  const f = fixture();
  let held: Awaited<ReturnType<typeof holdingWrite>> | undefined;
  try {
    held = await holdingWrite(f);
    assert.equal(f.board.lifecycle.holdKind(f.card.id), "dependent-update");
    // A claim that does not wait is refused, as during any hold whose policy is to wait.
    assert.throws(() => f.board.claim(f.card.id, { kind: "person" }), /dependent-update is in progress on this card; claim waits/);
    // No agent review begins on a worktree Topiary is writing.
    assert.throws(() => f.board.lifecycle.apply(f.card.id, { type: "begin-review", runId: f.run.id }), /not eligible/);
    let claimed = false;
    const claim = f.board.lifecycle.whenFree(f.card.id, "claim", () => { claimed = true; return f.board.claim(f.card.id, { kind: "person" }); });
    await settle();
    assert.equal(claimed, false, "the claim waits for the write section");
    assert.equal(f.board.getCard(f.card.id)?.status, "review");

    const [result] = await held.release();
    assert.equal(result.outcome, "updated");
    const next = await claim;
    assert.equal(next.attempt, 2);
    assert.equal(f.board.getCard(f.card.id)?.status, "running");
    assert.equal(readFileSync(join(f.worktree, "parent.txt"), "utf8"), "parent\n", "the claim starts on the updated worktree");
    assert.equal(readFileSync(join(f.worktree, "child.txt"), "utf8"), "child\n");
    assert.equal(f.board.lifecycle.holdKind(f.card.id), null);
  } finally { held?.restore(); f.close(); }
});

test("m9: Approve waits for the dependent update's write section, then refuses the work it changed", { skip }, async () => {
  const f = fixture();
  let held: Awaited<ReturnType<typeof holdingWrite>> | undefined;
  try {
    f.board.setAutoReview(f.board.boardForRepo(f.repo)!.id, false);
    const fingerprint = f.integration.review(f.card).fingerprint;
    held = await holdingWrite(f);
    let settled = false;
    const approve = f.integration.approve(f.card, fingerprint).finally(() => { settled = true; });
    approve.catch(() => {});
    await settle();
    assert.equal(settled, false, "Approve waits for the write section");
    assert.equal(f.board.lifecycle.holdKind(f.card.id), "dependent-update");
    assert.equal(f.board.getApproval(f.card.id), undefined);

    const [result] = await held.release();
    assert.equal(result.outcome, "updated");
    // delivery/I2: the person reviewed the work before main came in, so Approve asks for a fresh diff.
    await assert.rejects(approve, /Work changed since review/);
    assert.equal(f.board.getCard(f.card.id)?.status, "review");
    assert.equal(f.board.getApproval(f.card.id), undefined);
    assert.equal(f.board.lifecycle.holdKind(f.card.id), null);
  } finally { held?.restore(); f.close(); }
});

test("m9: a smudge filter failing partway through the update's write puts the branch, index and files back, and frees the slot", async () => {
  const f = fixture();
  try {
    // Main changes README.md, which the update writes first, then adds a file whose filter fails, so the rollback hands
    // README.md to `git restore` on its stdin.
    writeFileSync(join(f.repo, "README.md"), "from main\n");
    writeFileSync(join(f.repo, ".gitattributes"), "*.dat filter=boom\n"); writeFileSync(join(f.repo, "z.dat"), "data\n");
    git(f.repo, "add", "."); git(f.repo, ...commitArgs, "filtered data");
    git(f.repo, "config", "filter.boom.smudge", "false"); git(f.repo, "config", "filter.boom.required", "true");
    const snapshot = () => ({ head: git(f.worktree, "rev-parse", "HEAD"), status: git(f.worktree, "status", "--porcelain"),
      readme: readFileSync(join(f.worktree, "README.md"), "utf8"), child: readFileSync(join(f.worktree, "child.txt"), "utf8") });
    const before = snapshot();
    const [result] = await f.integration.updateDependents(f.parent.id);
    assert.equal(result.outcome, "skipped");
    assert.match(result.detail, /could not bring this card up to date after "Parent" merged: git read-tree failed: .*smudge filter boom failed/s);
    assert.deepEqual(snapshot(), before, "the branch, index and files went back");
    assert.equal(before.readme, "original\n");
    assert.equal(f.board.lifecycle.holdKind(f.card.id), null, "the failed write released the slot");
  } finally { f.close(); }
});

test("m9: the dependent update defers while another operation holds the slot, and runs once it is free", async () => {
  const f = fixture();
  try {
    const head = git(f.worktree, "rev-parse", "HEAD");
    const op = f.board.lifecycle.begin(f.card.id, "readiness");
    const [deferred] = await f.integration.updateDependents(f.parent.id);
    assert.equal(deferred.outcome, "deferred");
    assert.match(deferred.detail, /a push or worktree check is in progress/);
    assert.equal(f.board.hasDeferredDependentUpdate(f.card.id), true);
    assert.equal(git(f.worktree, "rev-parse", "HEAD"), head, "the worktree is untouched");
    assert.equal(f.board.lifecycle.holdKind(f.card.id), "readiness", "the deferral left the holder alone");

    f.board.lifecycle.end(op);
    const [updated] = await f.integration.retryDeferredDependents();
    assert.equal(updated.outcome, "updated");
    assert.equal(f.board.hasDeferredDependentUpdate(f.card.id), false);
    assert.equal(git(f.worktree, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "main"));
    assert.equal(f.board.getCard(f.card.id)?.reviewWait, "agent_review", "agent review is queued again on the result");
  } finally { f.close(); }
});
