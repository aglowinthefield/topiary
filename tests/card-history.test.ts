import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { insertCard, preMigrationDatabase } from "./pre-migration.js";
import { Board } from "../server/board.js";
import { cardHistory } from "../server/card-history.js";

const withBoard = (fn: (board: Board, dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try { const board = new Board(join(dir, "board.sqlite")); try { fn(board, dir); } finally { board.close(); } }
  finally { rmSync(dir, { recursive: true, force: true }); }
};
const reasons = (board: Board, id: string) => board.listCardEvents(id).map(e => `${e.fromStatus ?? "-"}>${e.toStatus ?? "-"}: ${e.reason}`);

test("every status change is recorded with a reason, including a Done card reopened to Review", () => {
  withBoard((board, dir) => {
    const card = board.createCard({ title: "T", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id, { kind: "send-back", why: "to apply the agent reviewer's requested changes" });
    board.finish(run.id, "review");
    board.closeReview(card.id);
    board.setStatus(card.id, "ready");
    assert.deepEqual(reasons(board, card.id), [
      "triage>ready: Moved to Ready",
      "ready>running: Attempt 1 started to apply the agent reviewer's requested changes",
      "running>review: Attempt 1 finished; waiting for review",
      "review>done: Closed without merging; the worktree and branch stay, and Reopen brings it back to Review",
      "done>review: Reopened; its work was never merged, so it is back for review",
    ]);
  });
});

test("a failed run records its error, and a status change made outside a named path still gets a line", () => {
  withBoard((board, dir) => {
    const card = board.createCard({ title: "T", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "failed", "Pi exited (1)");
    board.noteCard(card.id, "The agent reviewer sent this back, but Topiary could not start the new attempt: limit");
    const events = board.listCardEvents(card.id);
    assert.equal(events.at(-2)?.reason, "Attempt 1 failed: Pi exited (1)");
    assert.deepEqual([events.at(-1)?.toStatus, events.at(-1)?.reason.slice(0, 20)], [null, "The agent reviewer s"]);
    const raw = new DatabaseSync(join(dir, "board.sqlite"));
    raw.exec(`UPDATE cards SET status='archived' WHERE id='${card.id}'`);
    raw.close(); // An open handle keeps the file locked on Windows, so the directory cannot be removed.
    assert.deepEqual([board.listCardEvents(card.id).at(-1)?.toStatus, board.listCardEvents(card.id).at(-1)?.reason], ["archived", ""]);
  });
});

test("history rebuilds runs from before events were recorded and labels agent reviews", () => {
  withBoard((board, dir) => {
    const card = board.createCard({ title: "T", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "review");
    const raw = new DatabaseSync(join(dir, "board.sqlite"));
    raw.exec("DELETE FROM card_events");
    raw.prepare(`INSERT INTO auto_review_jobs (cardId, runId, state, details, startedAt, finishedAt)
      VALUES (?, ?, 'needs_human', 'Sent back to the implementer: fix the budget check', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z')`).run(card.id, run.id);
    raw.close();
    const old = { ...board.getCard(card.id)!, createdAt: "2026-01-01T00:00:00.000Z" };
    const history = cardHistory(old, board.listCardEvents(card.id), board.listRuns(card.id), board.listAutoReviewJobs(card.id));
    assert.deepEqual(history.map(h => h.text), ["Card created", "Agent reviewer requested changes of attempt 1", "Attempt 1 started", "Attempt 1 finished; waiting for review"]);
    assert.equal(history[1].detail, "fix the budget check");
  });
});

test("closing without merging stores the picked reason on the close event; skipping it still closes", () => {
  withBoard((board, dir) => {
    const picked = board.createCard({ title: "Picked", body: "", repo: dir });
    const other = board.createCard({ title: "Other", body: "", repo: dir });
    const skipped = board.createCard({ title: "Skipped", body: "", repo: dir });
    assert.equal(board.closeReview(picked.id, { reason: "duplicate" }).status, "done");
    board.closeReview(other.id, { reason: "other", note: "  The API changed under it  " });
    assert.equal(board.closeReview(skipped.id).status, "done");
    const close = (id: string) => board.listCardEvents(id).at(-1)!;
    assert.deepEqual([close(picked.id).closeReason, close(picked.id).closeNote], ["duplicate", ""]);
    assert.deepEqual([close(other.id).closeReason, close(other.id).closeNote], ["other", "The API changed under it"]);
    assert.deepEqual([close(skipped.id).closeReason, close(skipped.id).reason], ["", "Closed from triage without merging"]);
    // Reopening is a separate event and leaves the close's reason alone.
    board.setStatus(picked.id, "ready");
    assert.deepEqual(board.listCardEvents(picked.id).map(event => event.closeReason), ["duplicate", null]);
    const detail = (id: string) => cardHistory(board.getCard(id)!, board.listCardEvents(id), [], []).find(entry => entry.to === "done")?.detail;
    assert.equal(detail(picked.id), "Reason: Duplicate");
    assert.equal(detail(other.id), "Reason: Other\nThe API changed under it");
    assert.equal(detail(skipped.id), undefined);
    assert.deepEqual(board.statsInput().closes.map(item => item.reason).sort(), ["", "duplicate", "other"]);
  });
});

test("a close whose reason cannot be saved leaves the card where it was", () => {
  withBoard((board, dir) => {
    const card = board.createCard({ title: "T", body: "", repo: dir });
    const db = new DatabaseSync(join(dir, "board.sqlite"));
    try {
      db.exec("ALTER TABLE card_events DROP COLUMN closeNote");
      assert.throws(() => board.closeReview(card.id, { reason: "duplicate" }), /closeNote/);
      assert.equal(board.getCard(card.id)?.status, "triage");
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM card_events WHERE cardId=?").get(card.id) as { count: number }).count, 0, "the trigger's status event rolled back too");
    } finally { db.close(); }
  });
});

test("an upgrade interrupted after adding closeReason finishes on the next start", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const file = join(dir, "board.sqlite");
    const db = preMigrationDatabase(file), card = { id: "old" };
    db.exec("ALTER TABLE card_events DROP COLUMN closeNote");
    insertCard(db, { id: card.id, repo: dir });
    db.prepare("UPDATE cards SET status='done' WHERE id=?").run(card.id);
    db.exec("UPDATE card_events SET reason='Closed from triage without merging'");
    db.close();
    const board = new Board(file);
    try {
      assert.deepEqual(board.listCardEvents(card.id).map(event => [event.closeReason, event.closeNote]), [["", ""]]);
      const next = board.createCard({ title: "New", body: "", repo: dir });
      board.closeReview(next.id, { reason: "other", note: "works again" });
      assert.equal(board.listCardEvents(next.id).at(-1)?.closeNote, "works again");
    } finally { board.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("closes recorded before reasons existed count as closes without a reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const file = join(dir, "board.sqlite");
    const db = preMigrationDatabase(file), card = { id: "old" };
    db.exec("ALTER TABLE card_events DROP COLUMN closeReason; ALTER TABLE card_events DROP COLUMN closeNote");
    insertCard(db, { id: card.id, repo: dir });
    for (const status of ["ready", "running", "review", "done"]) db.prepare("UPDATE cards SET status=? WHERE id=?").run(status, card.id);
    db.exec("UPDATE card_events SET reason='Closed without merging; the worktree and branch stay, and Reopen brings it back to Review' WHERE toStatus='done'");
    db.close();
    const board = new Board(file);
    try {
      assert.deepEqual(board.listCardEvents(card.id).map(event => event.closeReason), [null, null, null, ""]);
      assert.deepEqual(board.statsInput().closes.map(item => item.reason), [""]);
    } finally { board.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
