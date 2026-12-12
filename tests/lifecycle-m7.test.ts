// Lifecycle plan subtask m7 (docs/lifecycle.md, rows L20 to L27 and L40): the agent review job writers moved into the
// lifecycle owner. P13: a proven automatic CI fix or conflict repair keeps a reviewer hand-off that still waits on a
// person, so no paid review repeats findings nobody has read. P13 never keeps one for a person's start, or a start that
// may replay one; the older out-of-send-backs keep for only-main-moved work is AutoReview's and is tested there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fixture, type Fixture } from "./github-pr-fixture.js";
import type { StartIntent } from "../server/lifecycle.js";

const handoff = "The agent reviewer left this for a person:\n\n- Binary files need a person";

/** A card whose first attempt the agent reviewer handed to a person, on a board with agent review on. */
function handedOff(f: Fixture) {
  const repoBoard = f.board.listBoards()[0];
  f.board.setAutoReview(repoBoard.id, true);
  // Turned on before the run finished, without waiting on the clock.
  f.board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2020-01-01T00:00:00.000Z' WHERE id=?").run(repoBoard.id);
  const card = f.board.createCard({ title: "Hand-off", body: "b", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  const first = attempt(f, card.id, { kind: "person" });
  f.board.beginAutoReview(card.id, first.id);
  f.board.finishAutoReview(first.id, "needs_human", "Agent requested human review: Binary files need a person", "fp-1", undefined, handoff,
    { reviewedWork: JSON.stringify({ base: "base", tree: "tree", text: "Hand-off\n\nb" }) });
  assert.equal(f.board.autoReviewHandoff(first.id), handoff);
  return { cardId: card.id, first };
}
/** Another attempt, made without Pi or Git, that reaches Review. */
function attempt(f: Fixture, cardId: string, intent: StartIntent) {
  const run = f.board.claim(cardId, intent);
  f.board.attach(run.id, process.pid, join(f.dir, "none", cardId));
  f.board.finish(run.id, "review");
  return f.board.getRun(run.id)!;
}
/** Topiary's CI fix of the card's pull request, as GitHub sync starts it. */
function ciFix(f: Fixture, cardId: string) {
  f.board.recordCiFailure(cardId, "a".repeat(40), "lint failed");
  return attempt(f, cardId, { kind: "rework", why: "to fix failing CI on the pull request", feedback: f.board.lifecycle.facts(cardId)!.feedbackRef! });
}
const keep = (f: Fixture, cardId: string, runId: string, fromRunId: string) => f.board.keepAutoReview(cardId, runId, fromRunId, `fp-${runId}`, true);
const queued = (f: Fixture, cardId: string) => f.board.listAutoReviewCandidates().some(item => item.card.id === cardId);

test("m7, P13: an automatic repair attempt keeps a hand-off that still waits on a person, and the next one keeps it too", () => {
  const f = fixture();
  try {
    const { cardId, first } = handedOff(f);
    const fix = ciFix(f, cardId);
    assert.deepEqual({ ciFix: fix.ciFix, byPerson: fix.byPerson }, { ciFix: 1, byPerson: 0 });
    assert.ok(queued(f, cardId), "the CI fix waits for an agent review");

    assert.equal(keep(f, cardId, fix.id, first.id), true);
    const kept = f.board.getAutoReviewJob(fix.id)!;
    assert.deepEqual({ state: kept.state, handoff: kept.handoff, reusedFrom: kept.reusedFrom, fingerprint: kept.fingerprint, cost: kept.cost },
      { state: "needs_human", handoff, reusedFrom: first.id, fingerprint: `fp-${fix.id}`, cost: 0 });
    assert.equal(queued(f, cardId), false, "no paid review repeats the hand-off");
    assert.equal(f.board.getCard(cardId)!.reviewWait, null, "the card is the person's turn, not the agent's");
    assert.equal(f.board.autoReviewHandoff(fix.id), handoff, "with the same hand-off");
    assert.match(f.board.listCardEvents(cardId).at(-1)!.reason, /^Kept the agent reviewer's hand-off on attempt 1 without reviewing again: it still waits on a person, and attempt 2 is Topiary's automatic CI fix\.$/);
    assert.deepEqual(f.board.statsInput({ churn: true }).interventions!.filter(item => item.kind === "kept_handoff").map(item => item.runId), [fix.id]);

    // A conflict repair Topiary starts next keeps the copy, which still names the review that ran.
    f.board.recordConflictRepair(cardId, "key", "b".repeat(40), ["README.md"], "conflict in README.md");
    const repair = attempt(f, cardId, { kind: "conflict-repair", why: "to repair its conflict with main automatically" });
    assert.deepEqual({ ciFix: repair.ciFix, byPerson: repair.byPerson }, { ciFix: 2, byPerson: 0 });
    assert.equal(keep(f, cardId, repair.id, fix.id), true);
    assert.equal(f.board.getAutoReviewJob(repair.id)!.reusedFrom, first.id);
    assert.match(f.board.listCardEvents(cardId).at(-1)!.reason, /on attempt 1 without reviewing again: it still waits on a person, and attempt 3 is Topiary's automatic conflict repair\.$/);
  } finally { f.cleanup(); }
});

test("m7, P13: a person's start, a queued start, or a hand-off a person resolved ends the wait, so P13 keeps nothing", () => {
  const f = fixture();
  try {
    // A person's Fix conflict with Pi is a repair too, but a person started it.
    const { cardId, first } = handedOff(f);
    f.board.recordConflictRepair(cardId, "key", "b".repeat(40), ["README.md"], "conflict in README.md");
    const byPerson = attempt(f, cardId, { kind: "person" });
    assert.deepEqual({ ciFix: byPerson.ciFix, byPerson: byPerson.byPerson }, { ciFix: 2, byPerson: 1 });
    assert.equal(keep(f, cardId, byPerson.id, first.id), false);
    assert.equal(f.board.getAutoReviewJob(byPerson.id), undefined, "a refused keep writes nothing");
    assert.ok(queued(f, cardId), "P13 keeps nothing for the person's repair");

    // An automatic CI fix after the person's start is reviewed too: someone acted since the hand-off.
    const fix = ciFix(f, cardId);
    assert.equal(keep(f, cardId, fix.id, first.id), false);
    assert.ok(queued(f, cardId));
  } finally { f.cleanup(); }

  const g = fixture();
  try {
    // The person's Approve pushed the hand-off's pull request: it no longer waits (L55).
    const { cardId, first } = handedOff(g);
    g.board.resolveHandoff(first.id);
    assert.equal(g.board.getAutoReviewJob(first.id)!.state, "pull_request");
    const fix = ciFix(g, cardId);
    assert.equal(keep(g, cardId, fix.id, first.id), false);
    assert.ok(queued(g, cardId));
  } finally { g.cleanup(); }

  const h = fixture();
  try {
    // A queued start may replay a person's requested changes, so taking conflict feedback does not make it Topiary's own.
    const { cardId, first } = handedOff(h);
    h.board.recordConflictRepair(cardId, "key", "b".repeat(40), ["README.md"], "conflict in README.md");
    const drained = attempt(h, cardId, { kind: "queued", why: "to make the changes you requested" });
    assert.deepEqual({ ciFix: drained.ciFix, byPerson: drained.byPerson }, { ciFix: 2, byPerson: 1 });
    assert.equal(keep(h, cardId, drained.id, first.id), false);
    assert.ok(queued(h, cardId));
  } finally { h.cleanup(); }
});

test("m7: review job writes go through the lifecycle: a begin needs a candidate, and a restart requeues a review once (L20, L25, L26)", () => {
  const f = fixture();
  try {
    const { cardId, first } = handedOff(f);
    assert.throws(() => f.board.beginAutoReview(cardId, first.id), /Auto-review is not eligible for this card/, "a finished review is not begun again");
    const fix = ciFix(f, cardId);
    f.board.beginAutoReview(cardId, fix.id);
    assert.equal(f.board.getCard(cardId)!.reviewWait, "agent_review");
    f.board.recoverAutoReviews();
    assert.deepEqual((({ state, requeued }) => ({ state, requeued }))(f.board.getAutoReviewJob(fix.id)!), { state: "needs_human", requeued: 1 });
    f.board.beginAutoReview(cardId, fix.id);
    f.board.recoverAutoReviews();
    assert.deepEqual((({ state, requeued, details }) => ({ state, requeued, details }))(f.board.getAutoReviewJob(fix.id)!),
      { state: "needs_human", requeued: 0, details: "Server restarted during agent review twice; inspect manually" });
  } finally { f.cleanup(); }
});
