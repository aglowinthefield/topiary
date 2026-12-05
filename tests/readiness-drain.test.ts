import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { CommitHookError, type Integration } from "../server/integration.js";
import { Readiness } from "../server/readiness.js";
import type { PullRequestDraft } from "../server/pr-draft.js";

// A restart drain waits for the pull request drafts and hook checks Review has under way, and leaves those still
// queued to the next server.

/** Lets queued promise callbacks and immediates run, without waiting on real time. */
async function settle(check: () => boolean = () => false) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
}

/** A promise and the functions that settle it. */
function gate<T>() {
  let open!: (value: T) => void, fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

test("a restart drain waits for Review's draft and hook check under way, and starts the queued ones on the next server instead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-readiness-drain-")), repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const repoBoard = board.addRepo(repo);
    board.setAutoReview(repoBoard.id, false);
    board.setRemoteUrl(repoBoard.id, "https://github.com/example/repo");
    board.setIntegration(repoBoard.id, "github-pr");
    // One agent slot is free: the first card's draft takes it, and the second card's draft queues for one.
    board.updateSettings({ maxActiveAgents: 2 });
    const review = (title: string) => {
      const card = board.setStatus(board.createCard({ title, body: "", repo }).id, "ready"), run = board.claim(card.id);
      board.attach(run.id, process.pid, repo);
      board.finish(run.id, "review");
      return board.getCard(card.id)!;
    };
    const [first, second, later] = [review("First"), review("Second"), review("Later")];
    const held = board.claim(board.setStatus(board.createCard({ title: "Held", body: "", repo }).id, "ready").id);

    const drafted: string[] = [], checked: string[] = [], sentBack: string[] = [];
    const draft = gate<PullRequestDraft>(), hooks = gate<never>();
    const checks = { checkHooks: (card: { title: string }) => { checked.push(card.title); return hooks.promise; } } as unknown as Integration;
    const readiness = new Readiness(board, checks, {
      draft: card => { drafted.push(card.title); return draft.promise; },
      sendBack: card => { sentBack.push(card.title); return true; },
    });
    readiness.prepare(first);
    readiness.prepare(second);
    await settle(() => drafted.length === 1 && checked.length === 1);
    assert.deepEqual(drafted, ["First"], "the second draft waits for an agent slot");
    assert.deepEqual(checked, ["First"], "the second hook check waits behind the first in the repository's queue");
    assert.equal(readiness.activeCount, 2, "a draft and a hook check under way");

    let drained = false;
    const draining = readiness.drain().then(() => { drained = true; });
    readiness.prepare(later);
    // The hook refuses the first card's commit during the drain. No run can start now, so it is neither kept nor sent back.
    hooks.fail(new CommitHookError("pre-commit refused", "lint failed"));
    await settle();
    assert.equal(drained, false, "the draft under way still holds the drain");
    assert.equal(readiness.activeCount, 1);
    assert.deepEqual(checked, ["First"], "the queued hook check never started");
    assert.deepEqual(sentBack, []);
    assert.equal(JSON.parse(board.getReadiness(board.listRuns(first.id)[0].id) ?? "{}").hooks, undefined, "the next server checks again");

    draft.open({ title: "t", body: "b", source: "agent", problem: "", templatePath: null, semantic: null });
    await draining;
    assert.equal(readiness.activeCount, 0);
    assert.deepEqual(drafted, ["First"], "neither the queued draft nor one for a card prepared during the drain started");
    assert.equal(board.waitingForAgentSlot(), 0, "the queued draft gave up its place");
    board.finish(held.id, "failed");
    assert.equal(board.machineCapacity().active, 0, "every agent slot came back");
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
