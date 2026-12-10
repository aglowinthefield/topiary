import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Board } from "../server/board.js";
import { buildStats } from "../server/stats.js";
import { historicTimeout } from "./fixtures/run-errors.js";

const hour = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * hour).toISOString();

/** A file-backed board at a fresh path, removed after `body`; `reopen` plays a server restart. */
function withBoardFile(body: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-interventions-"));
  try { body(join(dir, "board.sqlite")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Three alpha cards that end merged, closed and open, and one beta card. The derived kinds come from the rows Topiary
// already writes; the rest go through recordIntervention.
function fixture(board: Board) {
  const db = board.sqlite;
  const card = (id: string, status: string, repo = "/code/alpha") =>
    db.prepare("INSERT INTO cards(id, title, body, repo, status, source, createdAt, updatedAt) VALUES (?, ?, '', ?, ?, 'manual', ?, ?)").run(id, id, repo, status, ago(48), ago(1));
  const run = (id: string, cardId: string, attempt: number, cost: number, { status = "review", ciFix = 0, error = null as string | null, retryScheduled = 0, startedBy = "manual" } = {}) =>
    db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, finishedAt, cost, ciFix, error, retryScheduled, startedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, cardId, attempt, status, `s-${cardId}`, ago(10 - attempt), ago(9.5 - attempt), cost, ciFix, error, retryScheduled, startedBy);
  const event = (cardId: string, reason: string, at: string, toStatus: string | null = null) =>
    db.prepare("INSERT INTO card_events(cardId, at, fromStatus, toStatus, reason) VALUES (?, ?, NULL, ?, ?)").run(cardId, at, toStatus, reason);
  const started = (cardId: string, reason: string) => event(cardId, reason, ago(5), "running");

  // Merged: the stuck steer, on a run that reached Review.
  card("merged", "done");
  run("m1", "merged", 1, 1);
  db.prepare("INSERT INTO approvals(cardId, runId, candidate, merged) VALUES ('merged', 'm1', 'abc', 1)").run();
  board.recordIntervention("merged", "m1", "stuck_steer");

  // Closed without merging: the wrap-up message, on a run the run timeout stopped.
  card("closed", "done");
  run("c1", "closed", 1, 1, { status: "failed", error: historicTimeout });
  board.recordIntervention("closed", "c1", "wrap_up");

  // Open: every other kind, each on its own attempt.
  card("open", "review");
  run("o1", "open", 1, 1);
  db.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, details, changes, startedAt, finishedAt, cost) VALUES ('open', 'o1', 'needs_human', 'Sent back to the implementer: no tests', ?, ?, ?, 0.5)")
    .run(JSON.stringify([{ severity: "major", category: "tests", title: "Add a test", why: "None", fix: "Add one", path: "a.ts" }]), ago(8), ago(8));
  run("o2", "open", 2, 2);
  started("open", "Attempt 2 started to apply the agent reviewer's requested changes");
  run("o3", "open", 3, 3);
  started("open", "Attempt 3 started to fix the failing pre-push hook");
  run("o4", "open", 4, 4, { ciFix: 1 });
  run("o5", "open", 5, 5, { ciFix: 2, status: "failed", retryScheduled: 1, startedBy: "auto" });
  run("o6", "open", 6, 6, { startedBy: "auto" });
  started("open", "Attempt 6 started by auto-pickup");
  // Two keeps of the hand-off: their card events are the record, on the run current then.
  for (const hours of [2, 1.5]) event("open", "Kept the agent reviewer's hand-off without reviewing again: the card is out of reviewer send-backs, and only main moved under its changes since that review.", ago(hours));
  board.recordIntervention("open", "o6", "known_gaps");

  // Another board, for the board filter.
  card("beta", "review", "/code/beta");
  run("b1", "beta", 1, 1);
  board.recordIntervention("beta", "b1", "known_gaps");
}

test("each intervention is recorded, survives a restart, and shows its counts, spend and endings in Statistics", () => withBoardFile(path => {
  const first = new Board(path);
  fixture(first);
  first.close();
  const board = new Board(path);
  try {
    const input = board.statsInput({ churn: true });
    assert.ok(input.interventions?.every(item => item.cardId && item.runId && item.kind && item.at), "each record names its card, run, kind and time");
    assert.equal(board.statsInput().interventions, undefined, "/metrics does not read them");

    const rows = buildStats(input, { days: 7, repo: "/code/alpha" }).interventions;
    const row = (kind: string) => { const found = rows.find(item => item.kind === kind)!; return [found.count, found.runsStarted, found.cost, found.merged, found.closed, found.open, found.reachedReview, found.timedOut]; };
    // count, runs started, their spend, cards merged / closed / open, steered runs that reached Review / timed out.
    assert.deepEqual(row("stuck_steer"), [1, 0, 0, 1, 0, 0, 1, 0]);
    assert.deepEqual(row("wrap_up"), [1, 0, 0, 0, 1, 0, 0, 1]);
    assert.deepEqual(row("send_back"), [1, 1, 2, 0, 0, 1, null, null]);
    assert.deepEqual(row("hook_send_back"), [1, 1, 3, 0, 0, 1, null, null]);
    assert.deepEqual(row("ci_fix"), [1, 1, 4, 0, 0, 1, null, null]);
    assert.deepEqual(row("conflict_repair"), [1, 1, 5, 0, 0, 1, null, null]);
    assert.deepEqual(row("retry"), [1, 1, 6, 0, 0, 1, null, null]);
    assert.deepEqual(row("kept_handoff"), [2, 0, 0, 0, 0, 1, null, null], "two keeps on one card");
    assert.deepEqual(row("known_gaps"), [1, 0, 0, 0, 0, 1, null, null]);
    assert.deepEqual(input.interventions!.filter(item => item.kind === "kept_handoff").map(item => item.runId), ["o6", "o6"]);

    // The board and time filters the other tables use.
    assert.equal(buildStats(input, { days: 7, repo: null }).interventions.find(item => item.kind === "known_gaps")?.count, 2);
    board.sqlite.prepare("UPDATE interventions SET at=? WHERE kind='known_gaps'").run(ago(24 * 10));
    assert.equal(buildStats(board.statsInput({ churn: true }), { days: 7, repo: null }).interventions.find(item => item.kind === "known_gaps")?.count, 0);
  } finally { board.close(); }
}));

test("a provider backoff retry and a restart retry count once each, and link only the run that took them up", () => withBoardFile(path => {
  const first = new Board(path);
  const repoBoard = first.addRepo("/code/alpha", false);
  first.setAutoPickup(repoBoard.id, true, 4);
  const ready = (title: string) => { const card = first.createCard({ title, body: "", repo: "/code/alpha" }); first.setStatus(card.id, "ready"); return card; };
  const backoff = (title: string) => { const card = ready(title); const run = first.claim(card.id, { kind: "pickup" }); first.finish(run.id, "failed", "overloaded", "transient"); return { card, run }; };
  // Pickup takes up one card's backoff retry once its time comes.
  const pickedUp = backoff("Picked up");
  first.sqlite.prepare("UPDATE cards SET autoRetryAt=? WHERE id=?").run(ago(0.1), pickedUp.card.id);
  const retry = first.claim(pickedUp.card.id, { kind: "pickup" });
  // A person starts the other card while its retry waits, which uses the retry up.
  const superseded = backoff("Superseded");
  const manual = first.claim(superseded.card.id, { kind: "person" });
  for (const run of [retry, manual]) first.finish(run.id, "review");
  // A third card's run is cut off by a restart while its Pi is gone.
  const cut = ready("Cut off");
  const cutRun = first.claim(cut.id, { kind: "person" });
  first.attach(cutRun.id, 4_194_305, join(path, "..", "gone"));
  first.close();

  const second = new Board(path);
  second.recoverInterruptedRuns();
  const [queued] = second.listSlotQueuedStarts();
  assert.equal(queued.card.id, cut.id);
  const restarted = second.claim(cut.id, { kind: "queued", why: queued.why });
  second.close();

  const board = new Board(path);
  try {
    const retries = board.statsInput({ churn: true }).interventions!.filter(item => item.kind === "retry").map(item => [item.cardId, item.runId, item.startedRunId]);
    const sorted = (list: (string | null)[][]) => list.map(item => item.join(" ")).sort();
    assert.deepEqual(sorted(retries), sorted([
      [pickedUp.card.id, pickedUp.run.id, retry.id],
      [superseded.card.id, superseded.run.id, null],
      [cut.id, cutRun.id, restarted.id],
    ]), `the manual start ${manual.id} is not the superseded retry's`);
  } finally { board.close(); }
}));
