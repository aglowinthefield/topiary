import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FinishedWorktrees, restoreWorktree } from "../server/finished-worktrees.js";
import { Worker } from "../server/worker.js";
import { fixture, git, reviewedCard, approve, waitForRun } from "./github-pr-fixture.js";

// A finished card loses its worktree and keeps its branch; reopening it checks the branch out again.

async function finishedCard(f: ReturnType<typeof fixture>, title: string) {
  const card = await reviewedCard(f, title);
  await approve(f, card.id);
  f.board.closeReview(card.id);
  if (title === "Dirty") f.board.setArchived(f.repo, [card.id], true);
  return { card, worktree: join(f.data, "worktrees", card.id), branch: `topiary/${card.id}` };
}

test("a Done card's clean worktree is removed and its branch kept, an archived one with untracked files is kept, and reopening checks the branch out again", async () => {
  const f = fixture();
  try {
    const clean = await finishedCard(f, "Clean"), dirty = await finishedCard(f, "Dirty");
    writeFileSync(join(dirty.worktree, "notes.txt"), "unsaved\n");
    const tip = git(f.repo, "rev-parse", `refs/heads/${clean.branch}`);
    await new FinishedWorktrees(f.board, f.data).release();
    assert.equal(existsSync(clean.worktree), false, "the clean worktree is gone");
    assert.equal(git(f.repo, "rev-parse", `refs/heads/${clean.branch}`), tip, "its branch keeps the work");
    assert.equal(existsSync(join(dirty.worktree, "notes.txt")), true, "untracked work is kept");

    f.board.setStatus(clean.card.id, "ready");
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(clean.card.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    assert.equal(git(clean.worktree, "symbolic-ref", "--short", "HEAD"), clean.branch);
    assert.equal(git(clean.worktree, "merge-base", "--is-ancestor", tip, "HEAD"), "", "the new attempt builds on the kept branch");
  } finally { f.cleanup(); }
});

test("a card in Review keeps its worktree", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await new FinishedWorktrees(f.board, f.data).release([card.id]);
    assert.equal(existsSync(join(f.data, "worktrees", card.id)), true);
  } finally { f.cleanup(); }
});

test("a worktree moved by hand is not replaced: Git still lists its branch, so restoring refuses", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
    renameSync(worktree, `${worktree}-moved`);
    assert.equal(restoreWorktree(f.repo, f.data, card.id), false);
    assert.equal(existsSync(worktree), false);
  } finally { f.cleanup(); }
});
