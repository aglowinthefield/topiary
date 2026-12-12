// Lifecycle plan subtask m8 (docs/lifecycle.md, "Queued starts", rows L7 and L8): P10, a queued start keeps the intent
// that queued it until a claim takes it. The intent decides which statuses it may still start from (G5) and whether it
// is a person's start (runs/I3, P13); a wait keeps the row, and anything else that makes it stale drops it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { AutoPickup } from "../server/auto-pickup.js";
import type { StartIntent } from "../server/lifecycle.js";
import upQueuedStartIntent from "../server/migrations/20261216T0100-queued-start-intent.js";
import type { Worker } from "../server/worker.js";

function localBoard() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-m8-")), repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo, false);
  const ready = (title: string) => board.setStatus(board.createCard({ title, body: "", repo }).id, "ready");
  /** A card whose latest run ended with `status`, claimed and finished without a worker. */
  const ran = (title: string, status: "review" | "failed") => {
    const card = ready(title), run = board.claim(card.id);
    board.attach(run.id, process.pid, repo);
    board.finish(run.id, status, status === "failed" ? "boom" : null);
    return { card: board.getCard(card.id)!, run: board.getRun(run.id)! };
  };
  // A worker stub that claims for real, as `Worker.start` does, and records each start's intent.
  const started: [string, string, boolean][] = [];
  const worker = { start: (card: { id: string }, intent: StartIntent) => { started.push([card.id, intent.kind, !!intent.fromQueue]); return board.claim(card.id, intent); } } as unknown as Worker;
  const pickup = new AutoPickup(board, worker);
  const queued = (cardId: string) => board.lifecycle.facts(cardId)!.queued;
  const byPerson = (runId: string) => (board.sqlite.prepare("SELECT byPerson FROM runs WHERE id=?").get(runId) as { byPerson: number }).byPerson;
  return { dir, repo, board, repoBoard, ready, ran, started, pickup, queued, byPerson, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a cut-off queues one restart retry, which waits for the machine limit and starts only from the Failed attempt it retries (runs/I4, P10)", () => {
  const f = localBoard();
  try {
    const card = f.ready("Cut off"), first = f.board.claim(card.id, { kind: "person" });
    f.board.recoverInterruptedRuns();
    assert.deepEqual(f.queued(card.id), { untilSlot: true, kind: "restart-retry" });
    // A person's start of another kind finds the row stale, and a person's own claim takes it.
    assert.throws(() => f.board.claim(card.id, { kind: "send-back", fromQueue: true }), /cancelled before it could run/);
    f.board.updateSettings({ maxActiveAgents: 1 });
    const busy = f.board.claim(f.ready("Holds the machine's agent").id, { kind: "person" });
    f.pickup.tick();
    assert.deepEqual(f.started, [], "Topiary retries on its own, so the machine limit holds it (runs/I3)");
    f.board.finish(busy.id, "review");
    f.pickup.tick();
    assert.deepEqual(f.started, [[card.id, "restart-retry", true]]);
    const retry = f.board.listRuns(card.id)[0];
    assert.notEqual(retry.id, first.id);
    assert.equal(f.byPerson(retry.id), 1, "P13: it may replay a person's start, so it is not proven Topiary's own");
    assert.equal(f.queued(card.id), null, "the claim took the row, so it runs at most once");
    f.board.finish(retry.id, "failed", "boom");
    assert.throws(() => f.board.claim(card.id, { kind: "restart-retry", fromQueue: true }), /cancelled before it could run/);

    // A retry whose card left Failed before a slot freed is dropped, not started from Ready.
    const moved = f.ready("Moved back to Ready");
    f.board.claim(moved.id);
    f.board.recoverInterruptedRuns();
    f.board.setStatus(moved.id, "ready");
    assert.throws(() => f.board.claim(moved.id, { kind: "restart-retry", fromQueue: true }), /is ready now, so the queued start no longer applies/);
    f.started.length = 0;
    f.pickup.tick();
    assert.deepEqual(f.started, []);
    assert.equal(f.queued(moved.id), null, "AutoPickup dropped the stale row");
    // Any claim takes the card's row, so it never outlives the run it was queued after.
    const claimed = f.ready("Started by hand first");
    f.board.claim(claimed.id);
    f.board.recoverInterruptedRuns();
    f.board.claim(claimed.id, { kind: "person" });
    assert.equal(f.queued(claimed.id), null);
  } finally { f.close(); }
});

test("a reviewer send-back waits on dependencies and the machine limit, and is dropped once its card leaves Review (P10, G5)", () => {
  const f = localBoard();
  try {
    const { card, run } = f.ran("Sent back", "review"), parent = f.ready("Parent");
    f.board.queueStart(card.id, "send-back", { why: "to apply the agent reviewer's requested changes" });
    f.board.addDependency(card.id, parent.id);
    f.pickup.tick();
    assert.deepEqual(f.started, [], "a dependency is a wait");
    assert.deepEqual(f.queued(card.id), { untilSlot: true, kind: "send-back" });
    f.board.closeReview(parent.id);
    f.board.updateSettings({ maxActiveAgents: 1 });
    const busy = f.board.claim(f.ready("Holds the machine's agent").id, { kind: "person" });
    f.pickup.tick();
    assert.deepEqual(f.started, [], "Topiary's own send-back waits for the machine's limit");
    f.board.finish(busy.id, "review");
    f.board.closeReview(card.id);
    f.pickup.tick();
    assert.deepEqual(f.started, [], "closed meanwhile: nothing starts");
    assert.equal(f.queued(card.id), null, "the stale send-back is dropped");
    assert.equal(f.board.listRuns(card.id)[0].id, run.id);

    // In Review it starts as Topiary's own, with no byPerson.
    const other = f.ran("Sent back and started", "review");
    f.board.queueStart(other.card.id, "send-back", { why: "to apply the agent reviewer's requested changes" });
    f.pickup.tick();
    assert.deepEqual(f.started, [[other.card.id, "send-back", true]]);
    assert.equal(f.byPerson(f.board.listRuns(other.card.id)[0].id), 0);
  } finally { f.close(); }
});

test("L7 refuses Triage and a pending approval, and only a slot row may wait on dependencies; L8 drops whatever is queued", () => {
  const f = localBoard();
  try {
    const triage = f.board.createCard({ title: "Triage", body: "", repo: f.repo, triage: true });
    assert.throws(() => f.board.queueStart(triage.id, "person"), /Move this card to Ready/);
    const { card: approving, run } = f.ran("Approving", "review");
    f.board.recordApproval(approving.id, run.id, "candidate");
    assert.throws(() => f.board.queueStart(approving.id, "requested-changes"), /Approval is in progress/);
    const child = f.ready("Child"), parent = f.ready("Parent");
    f.board.addDependency(child.id, parent.id);
    assert.throws(() => f.board.queueStart(child.id, "person"), /Waiting on/);
    f.board.queueStart(child.id, "person", { why: "with a slot" });
    assert.deepEqual(f.queued(child.id), { untilSlot: true, kind: "person" });
    assert.equal(f.board.cancelQueuedStart(child.id), true);
    assert.equal(f.board.cancelQueuedStart(child.id), false, "nothing left to drop");
  } finally { f.close(); }
});

test("a drain start the replay deferred keeps its intent and is claimed exactly once", () => {
  const f = localBoard();
  try {
    const { card } = f.ran("Waited", "review");
    f.board.queueStart(card.id, "requested-changes");
    f.board.deferDrainStart(card.id, "from a start queued during the last restart");
    assert.deepEqual(f.queued(card.id), { untilSlot: true, kind: "requested-changes" });
    f.pickup.tick();
    f.pickup.tick();
    assert.deepEqual(f.started, [[card.id, "requested-changes", true]]);
    const runs = f.board.listRuns(card.id);
    assert.equal(runs.length, 2, "one new attempt");
    assert.equal(f.byPerson(runs[0].id), 1);
    assert.match(f.board.listCardEvents(card.id).find(event => event.reason.startsWith("Attempt 2 started"))!.reason, /from a start queued during the last restart$/);
  } finally { f.close(); }
});

test("the P10 migration gives rows from before it the intent their why names, and cancels with a note the ones it cannot tell", () => {
  const f = localBoard();
  try {
    const db = f.board.sqlite;
    const retried = f.ready("Cut off");
    f.board.claim(retried.id);
    f.board.recoverInterruptedRuns();
    const stale = f.ready("Cut off, then moved");
    f.board.claim(stale.id);
    f.board.recoverInterruptedRuns();
    f.board.setStatus(stale.id, "ready");
    const cards = Object.fromEntries(["drain", "replayed", "requested", "sentBack", "repair", "unknown"].map(name => [name, f.ran(name, "review").card.id]));
    // The schema before P10: no intent, and every kind of row the code then wrote.
    db.exec("DELETE FROM queued_starts; ALTER TABLE queued_starts DROP COLUMN intent");
    const insert = db.prepare("INSERT INTO queued_starts(cardId, queuedAt, untilSlot, why) VALUES (?, '2026-01-01T00:00:00.000Z', ?, ?)");
    for (const [cardId, untilSlot, why] of [[retried.id, 1, "after a server restart cut off attempt 1"], [stale.id, 1, "after a server restart cut off attempt 1"],
      [cards.drain, 0, ""], [cards.replayed, 1, "from a start queued during the last restart"], [cards.requested, 1, "with your requested changes"],
      [cards.sentBack, 1, "to apply the agent reviewer's requested changes"], [cards.repair, 1, "to repair its conflict with main automatically (repair 1 of 3)"],
      [cards.unknown, 1, ""]] as const) insert.run(cardId, untilSlot, why);
    upQueuedStartIntent(db);
    const intents = Object.fromEntries((db.prepare("SELECT cardId, intent FROM queued_starts").all() as { cardId: string; intent: string }[]).map(row => [row.cardId, row.intent]));
    assert.deepEqual(intents, { [retried.id]: "restart-retry", [cards.drain]: "person", [cards.replayed]: "person", [cards.requested]: "requested-changes",
      [cards.sentBack]: "send-back", [cards.repair]: "conflict-repair" });
    for (const id of [stale.id, cards.unknown]) assert.match(f.board.listCardEvents(id).at(-1)!.reason, /cancelled this card's queued start while upgrading/);
  } finally { f.close(); }
});
