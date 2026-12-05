import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, CardChangedError, RunLimitError, type Card } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { Integration, IntegrationConflictError } from "../server/integration.js";
import { GitHubSync } from "../server/github.js";
import { loopGuards } from "../server/repo-limits.js";
import { approve, fixture as githubFixture, git, reviewedCard, waitForRun } from "./github-pr-fixture.js";

// Lifecycle plan subtask c1 (docs/lifecycle.md, "Subtasks, in order"): pins today's guards for rows L0 to L17 and the
// "Start intents" section, so the m cards that move these writers into server/lifecycle.ts can tell a planned change
// from a regression. Each test names its rows. An m card that flips a planned change (P1 to P13) updates the assertion
// it invalidates in the same pull request. The plan's "Start intents" table names the test that pins each intent's
// guards, here or in the file that already exercised it.

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-lifecycle-c1-")), repo = join(dir, "repo");
  const board = new Board(join(dir, "board.sqlite"));
  // Auto-review off, so a finished run stays in Review for a person and holds no agent slot.
  const repoBoard = board.addRepo(repo, false);
  // The automatic machine limit depends on the core count; a fixed one keeps the limit tests the same on every machine.
  board.updateSettings({ maxActiveAgents: 32 });
  /** A Ready card, as the board's own UI makes it. */
  const ready = (title = "Card", dependsOn?: string[]) => board.createCard({ title, body: "", repo, origin: "ui", dependsOn });
  const ran = (status: "review" | "failed", title = "Ran") => {
    const card = ready(title), run = board.claim(card.id);
    board.finish(run.id, status, status === "failed" ? "boom" : null);
    return { card: board.getCard(card.id)!, run: board.getRun(run.id)! };
  };
  const statusOf = (id: string) => board.getCard(id)!.status;
  const lastEvent = (id: string) => board.listCardEvents(id).at(-1)!;
  const queued = (id: string) => board.sqlite.prepare("SELECT untilSlot, why FROM queued_starts WHERE cardId=?").get(id) as { untilSlot: number; why: string } | undefined;
  /** Seeds a running agent review; no public writer starts one without a full reviewer candidate. */
  const reviewing = (cardId: string, runId: string) => board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, startedAt) VALUES (?, ?, 'running', ?)").run(cardId, runId, new Date().toISOString());
  return { dir, repo, board, repoBoard, ready, ran, statusOf, lastEvent, queued, reviewing, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}
type Fixture = ReturnType<typeof fixture>;
function withFixture(body: (f: Fixture) => void | Promise<void>) {
  return async () => { const f = fixture(); try { await body(f); } finally { f.close(); } };
}
/** A run whose Pi may still be alive: this test process, sitting in the worktree the run names, on every platform. */
const alive = (f: Fixture, runId: string) => f.board.attach(runId, process.pid, process.cwd());
/** Makes the fixture's repository a Git repository on `main` with one commit, as `Worker.start` and Approve need. */
function gitRepo(f: Fixture) {
  mkdirSync(f.repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", f.repo]);
  writeFileSync(join(f.repo, "README.md"), "original\n");
  execFileSync("git", ["-C", f.repo, "add", "."]);
  execFileSync("git", ["-C", f.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
}
/** A fake Pi with this shell body. */
function fakePi(f: Fixture, name: string, body: string) {
  const path = join(f.dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755);
  return path;
}
/** A Pi that runs until `Worker.shutdown` ends it, so a test needs no wait of its own. */
const lingeringPi = (f: Fixture) => fakePi(f, "lingering-pi", "while :; do sleep 1; done");
/** A Pi whose last request the provider refused with `message` (a JSON string), as tests/worker.test.ts reports it. */
const failingPi = (f: Fixture, name: string, message: string) =>
  fakePi(f, name, `printf '%s\\n' '${`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":${message}}}`.replace(/'/g, "'\\''")}' '{"type":"agent_settled","aborted":false}'`);
const rejectedHistory = JSON.stringify(`400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.105: role 'system' must precede an 'assistant' message or end the array"},"request_id":"req_x"}`);
const outputBlocked = JSON.stringify("This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs.");

test("L0: a card is created in Ready or Triage by source, once per idempotency key, and only with valid dependencies", withFixture(f => {
  const { board, repo } = f;
  const fromUi = board.createCard({ title: "UI", body: "", repo, origin: "ui" });
  assert.equal(fromUi.status, "ready");
  assert.deepEqual(board.listCardEvents(fromUi.id).map(event => [event.fromStatus, event.toStatus, event.reason]), [[null, null, "Created in Ready: cards from ui skip Triage"]], "creation records a note, not a status change");
  assert.equal(board.createCard({ title: "API", body: "", repo }).status, "triage", "an API card with no source is undecided");
  assert.equal(board.createCard({ title: "Follow-up", body: "", repo, source: "follow-up" }).status, "triage");
  assert.equal(board.createCard({ title: "Hermes", body: "", repo, idempotencyKey: "hermes:1" }).status, "ready", "a key's prefix names a decided source");
  assert.equal(board.createCard({ title: "Unsure", body: "", repo, origin: "ui", triage: true }).status, "triage", "`triage: true` wins over the source");
  assert.deepEqual(board.listCardEvents(board.createCard({ title: "Quiet", body: "", repo }).id), [], "a Triage card is created with no event");

  const keyed = board.createCard({ title: "Keyed", body: "", repo, idempotencyKey: "script:1" });
  assert.equal(board.createCard({ title: "Again", body: "", repo, idempotencyKey: "script:1" }).id, keyed.id, "a used key returns its card");
  assert.equal(board.resolveIdempotencyKey(repo, "script:2"), null);
  assert.throws(() => board.createCard({ title: "Late", body: "", repo, idempotencyKey: "script:2" }), CardChangedError, "a key closed unused makes no card");
  assert.throws(() => board.createCard({ title: "Blank key", body: "", repo, idempotencyKey: "  " }), /Idempotency key/);

  const before = board.listCards(repo).length;
  assert.throws(() => board.createCard({ title: "Orphan", body: "", repo, origin: "ui", dependsOn: ["missing"] }), /Dependency not found/);
  assert.equal(board.listCards(repo).length, before, "a refused dependency rolls the card back");
  const elsewhere = board.createCard({ title: "Other board", body: "", repo: join(f.dir, "other"), origin: "ui" });
  assert.throws(() => board.createCard({ title: "Cross", body: "", repo, origin: "ui", dependsOn: [elsewhere.id] }), /same board/);
  assert.throws(() => board.createCard({ title: "Hook", body: "", repo, origin: "ui", inTransaction: () => { throw new Error("caller refused"); } }), /caller refused/);
  assert.equal(board.listCards(repo).length, before, "a refused `inTransaction` makes no card");
}));

test("L1: moving a Triage card to Ready brings the Triage cards it waits on, and leaves the rest", withFixture(f => {
  const { board, repo } = f;
  const grandparent = board.createCard({ title: "Grandparent", body: "", repo });
  const parent = board.createCard({ title: "Parent", body: "", repo, dependsOn: [grandparent.id] });
  const readyParent = f.ready("Ready parent");
  const child = board.createCard({ title: "Child", body: "", repo, dependsOn: [parent.id, readyParent.id] });
  const moved = board.moveToReadyWithDependencies(child.id);
  assert.deepEqual(moved.map(card => [card.title, card.status]), [["Child", "ready"], ["Grandparent", "ready"], ["Parent", "ready"]], "the card first, then its Triage dependencies oldest first");
  assert.equal(f.lastEvent(child.id).reason, "Moved to Ready");
  assert.equal(f.lastEvent(parent.id).reason, 'Moved to Ready because "Child" waits on it');
  assert.equal(board.listCardEvents(readyParent.id).filter(event => event.toStatus).length, 0, "a Ready dependency is not moved");

  // Dependencies are followed through Triage cards only: a Triage card behind a Ready one stays.
  const hidden = board.createCard({ title: "Behind Ready", body: "", repo });
  const middle = f.ready("Ready middle", [hidden.id]);
  const top = board.createCard({ title: "Top", body: "", repo, dependsOn: [middle.id] });
  assert.deepEqual(board.moveToReadyWithDependencies(top.id).map(card => card.title), ["Top"]);
  assert.equal(f.statusOf(hidden.id), "triage");

  const lone = board.createCard({ title: "Plain move", body: "", repo, dependsOn: [hidden.id] });
  assert.equal(board.setStatus(lone.id, "ready").status, "ready");
  assert.equal(f.statusOf(hidden.id), "triage");
  assert.equal(f.lastEvent(lone.id).reason, "Moved to Ready");
}));

test("L2, L3: only an unstarted Ready card goes back to Triage, and only a card with no runs is marked Done", withFixture(f => {
  const { board } = f;
  const card = f.ready();
  assert.equal(board.setStatus(card.id, "triage").status, "triage");
  assert.equal(f.lastEvent(card.id).reason, "Moved back to Triage");
  assert.throws(() => board.setStatus(card.id, "triage"), /Only unstarted Ready cards/, "Triage to Triage is refused");
  assert.equal(board.setStatus(card.id, "done").status, "done", "L3 from Triage");
  assert.equal(f.lastEvent(card.id).reason, "Marked done without a run");
  assert.equal(board.setStatus(f.ready().id, "done").status, "done", "L3 from Ready");

  const failed = f.ran("failed").card;
  assert.throws(() => board.setStatus(failed.id, "triage"), /Only unstarted Ready cards/);
  board.setStatus(failed.id, "ready");
  assert.throws(() => board.setStatus(failed.id, "triage"), /Only unstarted Ready cards/, "a Ready card with runs stays out of Triage");
  assert.throws(() => board.setStatus(failed.id, "done"), /has run work/);
  const { card: reviewed, run } = f.ran("review");
  assert.throws(() => board.setStatus(reviewed.id, "done"), /has run work/);
  board.recordApproval(reviewed.id, run.id, "candidate");
  assert.throws(() => board.setStatus(reviewed.id, "done"), /Approval is in progress/, "the approval guard is checked before the runs guard");
}));

test("L1 to L5: a person's move refuses a card that changed since they saw it, and never moves a running or archived card", withFixture(f => {
  const { board, repo } = f;
  const card = f.ready();
  assert.throws(() => board.setStatus(card.id, "done", undefined, { from: "triage" }), CardChangedError);
  assert.throws(() => board.closeReview(card.id, { from: "review" }), CardChangedError);
  const followUp = board.createCard({ title: "Follow-up", body: "", repo, idempotencyKey: "follow-up:run:0" });
  assert.throws(() => board.setStatus(followUp.id, "ready", undefined, { followUp: { key: "follow-up:run:0", title: "Renamed" } }), CardChangedError);
  assert.equal(f.statusOf(card.id), "ready");
  assert.equal(f.statusOf(followUp.id), "triage");

  board.claim(card.id);
  for (const status of ["triage", "ready", "done"] as const) assert.throws(() => board.setStatus(card.id, status), /Resolve the active or interrupted run first/);
  const archived = board.setStatus(f.ready("Archived").id, "done");
  board.setArchived(repo, [archived.id], true);
  assert.throws(() => board.setStatus(archived.id, "ready"), /Restore this archived card to Done first/);
}));

test("L4: Close moves Triage, Ready, Failed and Review cards to Done with its reason, unless an approval is pending or an agent review runs (P1)", withFixture(f => {
  const { board, repo } = f;
  const triage = board.createCard({ title: "Triage", body: "", repo });
  const sources = [triage, f.ready(), f.ran("failed").card, f.ran("review").card];
  for (const card of sources) assert.equal(board.closeReview(card.id, { reason: "duplicate", note: "dup" }).status, "done");
  assert.equal(f.lastEvent(sources[0].id).reason, "Closed from triage without merging");
  assert.equal(f.lastEvent(sources[2].id).reason, "Closed from failed without merging");
  assert.equal(f.lastEvent(sources[3].id).reason, "Closed without merging; the worktree and branch stay, and Reopen brings it back to Review");
  assert.deepEqual([f.lastEvent(sources[3].id).closeReason, f.lastEvent(sources[3].id).closeNote], ["duplicate", "dup"]);
  assert.equal(board.listRuns(sources[3].id)[0].status, "review", "closing keeps the run in Review");

  assert.throws(() => board.closeReview(sources[0].id), /Only Triage, Ready, Failed and Review/, "a Done card");
  const running = f.ready("Running");
  board.claim(running.id);
  assert.throws(() => board.closeReview(running.id), /Only Triage, Ready, Failed and Review/);
  const { card: approved, run } = f.ran("review", "Approved");
  board.recordApproval(approved.id, run.id, "candidate");
  assert.throws(() => board.closeReview(approved.id), /Approval is in progress/);
  // P1 (m1): Close waits for the agent review of the latest run, as a claim does (G1).
  const busy = f.ran("review", "Being reviewed");
  f.reviewing(busy.card.id, busy.run.id);
  assert.throws(() => board.closeReview(busy.card.id), /Agent review is in progress/);
  assert.equal(f.statusOf(busy.card.id), "review");
}));

test("L5: a Failed or Review card moves back to Ready and keeps its runs, unless an approval is pending or an agent review runs (P1)", withFixture(f => {
  const { board } = f;
  const failed = f.ran("failed").card;
  assert.equal(board.setStatus(failed.id, "ready").status, "ready");
  assert.equal(f.lastEvent(failed.id).reason, "Moved back to Ready after a failed run");
  const reviewed = f.ran("review").card;
  assert.equal(board.setStatus(reviewed.id, "ready").status, "ready");
  assert.equal(board.listRuns(reviewed.id)[0].status, "review", "Ready with its latest run still in review");

  const pending = f.ran("review", "Pending");
  board.recordApproval(pending.card.id, pending.run.id, "candidate");
  assert.throws(() => board.setStatus(pending.card.id, "ready"), /Approval is in progress/);
  // P1 (m1): moving the card waits for the agent review of the latest run, as a claim does (G1).
  const busy = f.ran("review", "Being reviewed");
  f.reviewing(busy.card.id, busy.run.id);
  assert.throws(() => board.setStatus(busy.card.id, "ready"), /Agent review is in progress/);
  assert.equal(f.statusOf(busy.card.id), "review");
  // The review's verdict frees the card.
  board.sqlite.prepare("UPDATE auto_review_jobs SET state='needs_human' WHERE runId=?").run(busy.run.id);
  assert.equal(board.setStatus(busy.card.id, "ready").status, "ready");
}));

test("L6, L17: a run whose Pi may still be alive is Interrupted at restart, and resolves to Failed only once the process is gone", withFixture(f => {
  const { board } = f;
  const card = f.ready(), run = board.claim(card.id);
  alive(f, run.id);
  board.recoverInterruptedRuns();
  assert.equal(f.statusOf(card.id), "interrupted");
  assert.equal(board.getRun(run.id)!.status, "interrupted");
  assert.equal(board.getRun(run.id)!.error, "Server restarted while this run was active");
  assert.equal(f.lastEvent(card.id).reason, "The server restarted while Pi was running");
  assert.equal(f.queued(card.id), undefined, "an Interrupted card is never retried on its own");

  for (const move of [() => board.setStatus(card.id, "ready"), () => board.setStatus(card.id, "done")]) assert.throws(move, /Resolve the active or interrupted run first/);
  assert.throws(() => board.closeReview(card.id), /Only Triage, Ready, Failed and Review/);
  assert.throws(() => board.claim(card.id), /Resolve the interrupted process/);
  assert.throws(() => board.resolveInterrupted(card.id), /may still be running/);
  assert.equal(f.statusOf(card.id), "interrupted");

  board.sqlite.prepare("UPDATE runs SET pid=NULL WHERE id=?").run(run.id); // the process is gone
  assert.equal(board.resolveInterrupted(card.id).status, "failed");
  assert.equal(f.lastEvent(card.id).reason, "Released after the interrupted run's process was confirmed gone");
  assert.throws(() => board.resolveInterrupted(card.id), /Card is not interrupted/);
}));

test("L7, L8: an unblocked non-Triage card can queue a start, once, and cancelling drops only an unbound repair merge", withFixture(f => {
  const { board, repo } = f;
  assert.throws(() => board.queueStart(board.createCard({ title: "Triage", body: "", repo }).id), /Move this card to Ready/);
  const card = f.ready();
  board.queueStart(card.id);
  board.queueStart(card.id, { why: "later" });
  assert.deepEqual({ ...f.queued(card.id) }, { untilSlot: 0, why: "" }, "a second request is ignored, so the first row's kind stays");
  assert.equal(f.statusOf(card.id), "ready", "queueing changes no status");
  assert.equal(board.getCard(card.id)!.startQueued, true);
  // Done and Running cards without blockers can still queue.
  const done = board.setStatus(f.ready("Done").id, "done");
  board.queueStart(done.id);
  const running = f.ready("Running");
  board.claim(running.id);
  board.queueStart(running.id, { why: "beside its own run" });
  assert.ok(f.queued(done.id) && f.queued(running.id));

  assert.equal(board.cancelQueuedStart(card.id), true);
  assert.equal(board.cancelQueuedStart(card.id), false, "nothing left to cancel");
  const repair = f.ran("review", "Repair");
  board.recordRepairMerge(repair.card.id, "candidate", ["a.txt"]);
  assert.equal(board.cancelQueuedStart(repair.card.id), false);
  assert.equal(board.takeRepairMerge(repair.card.id), undefined, "an unbound repair merge goes even when no start was queued");
  board.recordRepairMerge(repair.card.id, "candidate", ["a.txt"]);
  const bound = board.claim(repair.card.id);
  board.queueStart(repair.card.id, { why: "next" });
  assert.equal(board.cancelQueuedStart(repair.card.id), true);
  assert.equal(board.repairMergeRun(repair.card.id), bound.id, "a repair merge bound to a run stays");
}));

test("L10: claim refuses a card that is running, interrupted, Done, archived, in Triage, blocked, mid-approval or under agent review", withFixture(f => {
  const { board, repo } = f;
  const running = f.ready("Running");
  board.claim(running.id);
  assert.throws(() => board.claim(running.id), /already has an active run/);
  const done = board.setStatus(f.ready("Done").id, "done");
  assert.throws(() => board.claim(done.id), /Reopen this card/);
  board.setArchived(repo, [done.id], true);
  assert.throws(() => board.claim(done.id), /Restore this archived card/);
  assert.throws(() => board.claim(board.createCard({ title: "Triage", body: "", repo }).id), /Move this card to Ready/);
  const parent = f.ready("Parent"), child = f.ready("Child", [parent.id]);
  assert.throws(() => board.claim(child.id), /Waiting on 1 unfinished card: Parent/);
  assert.throws(() => board.claim(child.id, "manual", "", false, null, true), /Waiting on 1 unfinished card/, "a person's start too");
  const approving = f.ran("review", "Approving");
  board.recordApproval(approving.card.id, approving.run.id, "candidate");
  assert.throws(() => board.claim(approving.card.id), /Approval is in progress/);
  const reviewed = f.ran("review", "Reviewed");
  f.reviewing(reviewed.card.id, reviewed.run.id);
  assert.throws(() => board.claim(reviewed.card.id), /Agent review is in progress/);
  for (const id of [running.id, approving.card.id, reviewed.card.id]) assert.equal(board.listRuns(id).length, 1, "a refused claim adds no run");
  for (const id of [done.id, child.id]) assert.equal(board.listRuns(id).length, 0);

  // Ready, Failed and Review cards may claim, each as the next attempt.
  const failed = f.ran("failed", "Failed again").card, inReview = f.ran("review", "Again").card;
  for (const card of [failed, inReview]) assert.equal(board.claim(card.id).attempt, 2);
  assert.equal(f.lastEvent(failed.id).reason, "Attempt 2 started");
}));

test("L10: the dependency gate holds back retries too, and an archived dependency counts as finished (runs/I1)", withFixture(f => {
  const { board, repo } = f;
  const archivedParent = f.ready("Archived parent"), unstarted = f.ready("Unstarted", [archivedParent.id]);
  board.setStatus(archivedParent.id, "done");
  board.setArchived(repo, [archivedParent.id], true);
  assert.equal(board.claim(unstarted.id).attempt, 1);

  const reopened = f.ready("Reopened parent"), started = f.ready("Started", [reopened.id]);
  board.setStatus(reopened.id, "done");
  board.finish(board.claim(started.id).id, "failed", "boom");
  assert.equal(board.setStatus(reopened.id, "ready").status, "ready", "the dependency is unfinished again");
  assert.equal(board.getCard(started.id)!.blocked, true);
  assert.throws(() => board.claim(started.id), /Waiting on 1 unfinished card: Reopened parent/);
  assert.equal(board.listRuns(started.id).length, 1);
}));

test("L10: the board's run limit holds when pickup is on, and the machine limit holds unless a person asked", withFixture(f => {
  const { board, repoBoard } = f;
  board.claim(f.ready("First").id);
  board.claim(f.ready("Second").id);
  board.updateSettings({ maxActiveAgents: 2 });
  const third = f.ready("Third");
  assert.throws(() => board.claim(third.id), RunLimitError, "automatic work waits for a machine slot");
  assert.equal(board.claim(third.id, "manual", "", false, null, true).attempt, 1, "a person's start is never refused for machine capacity (runs/I3)");

  board.updateSettings({ maxActiveAgents: 32 });
  board.setAutoPickup(repoBoard.id, false, 1);
  assert.equal(board.claim(f.ready("Pickup off").id).attempt, 1, "with pickup off the board's run limit binds nobody");
  board.setAutoPickup(repoBoard.id, true, 1);
  assert.throws(() => board.claim(f.ready("Fourth").id, "manual", "", false, null, true), (error: unknown) => error instanceof RunLimitError && /1-run concurrency limit/.test(error.message), "the board's limit binds a person too while pickup is on");
}));

test("L10 pickup intent: an automatic claim needs a Ready card on a pickup board whose backoff has passed", withFixture(f => {
  const { board, repoBoard } = f;
  const card = f.ready();
  assert.throws(() => board.claim(card.id, "auto"), /Automatic pickup is not eligible/, "pickup off");
  board.setAutoPickup(repoBoard.id, true, 4);
  const failed = f.ran("failed").card;
  assert.throws(() => board.claim(failed.id, "auto"), /Automatic pickup is not eligible/, "not Ready");

  const auto = board.claim(card.id, "auto");
  assert.equal(auto.startedBy, "auto");
  assert.equal(f.lastEvent(card.id).reason, "Attempt 1 started by auto-pickup");
  board.finish(auto.id, "failed", "overloaded", "transient");
  assert.equal(board.getCard(card.id)!.autoRetries, 1);
  assert.throws(() => board.claim(card.id, "auto"), /Automatic pickup is not eligible/, "ready.backoff refuses pickup");
  board.sqlite.prepare("UPDATE cards SET autoRetryAt=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), card.id);
  assert.equal(board.claim(card.id, "auto").attempt, 2, "an elapsed backoff is plain Ready");
  // The board's other pickup refusals bind the claim too: an integration error, and its daily automatic starts once Limits is on.
  const eligible = f.ready("Eligible");
  board.setIntegrationError(repoBoard.id, "origin is unreachable");
  assert.throws(() => board.claim(eligible.id, "auto"), /Automatic pickup is not eligible/);
  board.setIntegrationError(repoBoard.id, "");
  board.setAutoPickup(repoBoard.id, true, 4, 2);
  board.setLimitsEnabled(repoBoard.id, true);
  assert.throws(() => board.claim(eligible.id, "auto"), /Automatic pickup is not eligible/);
  assert.equal(board.listRuns(eligible.id).length, 0);
}));

test("L10 person start: a manual claim during ready.backoff uses up the waiting retry but keeps the count", withFixture(f => {
  const { board, repoBoard } = f;
  board.setAutoPickup(repoBoard.id, true, 4);
  const card = f.ready();
  board.finish(board.claim(card.id, "auto").id, "failed", "rate limited", "rate-limit");
  assert.ok(board.getCard(card.id)!.autoRetryAt! > new Date().toISOString());
  board.claim(card.id, "manual", "", false, null, true);
  const after = board.getCard(card.id)!;
  assert.deepEqual([after.status, after.autoRetryAt, after.autoRetries], ["running", null, 1]);
}));

test("L10: a claim consumes either kind of queued start, binds a waiting repair merge unless a person started it, and sets a closed PR aside", withFixture(f => {
  const { board } = f;
  const slot = f.ran("review", "Slot").card;
  board.queueStart(slot.id, { why: "with your requested changes" });
  board.claim(slot.id);
  assert.equal(f.queued(slot.id), undefined);
  const drain = f.ran("review", "Drain").card;
  board.queueStart(drain.id);
  board.claim(drain.id);
  assert.equal(f.queued(drain.id), undefined);

  const automatic = f.ran("review", "Automatic repair").card;
  board.recordRepairMerge(automatic.id, "candidate", ["a.txt"]);
  const repairRun = board.claim(automatic.id, "manual", "to repair the conflict");
  assert.equal(board.repairMergeRun(automatic.id), repairRun.id);
  const person = f.ran("review", "Person").card;
  board.recordRepairMerge(person.id, "candidate", ["a.txt"]);
  board.claim(person.id, "manual", "", false, null, true);
  assert.equal(board.takeRepairMerge(person.id), undefined, "a person's run voids the repair merge");

  const closed = f.ran("review", "Closed PR").card;
  board.sqlite.prepare("UPDATE cards SET prNumber=7, prUrl='https://github.com/o/r/pull/7', prState='CLOSED', prChecks='FAILURE', prCiPending=1 WHERE id=?").run(closed.id);
  board.claim(closed.id);
  const after = board.getCard(closed.id)!;
  assert.deepEqual([after.prClosedNumber, after.prNumber, after.prUrl, after.prState, after.prChecks, after.prCiPending], [7, null, null, null, null, 0]);
  const linked = f.ran("review", "Linked closed PR").card;
  board.sqlite.prepare("UPDATE cards SET prNumber=8, prState='CLOSED', prOverrideUrl='https://github.com/o/r/pull/8' WHERE id=?").run(linked.id);
  board.claim(linked.id);
  assert.deepEqual([board.getCard(linked.id)!.prClosedNumber, board.getCard(linked.id)!.prNumber], [null, 8], "a PR a person linked stays linked");
}));

test("L11: a run that succeeds moves the card to Review, clears its retry backoff and any merge failure", withFixture(f => {
  const { board, repoBoard } = f;
  board.setAutoPickup(repoBoard.id, true, 4);
  const card = f.ready();
  board.finish(board.claim(card.id, "auto").id, "failed", "overloaded", "transient");
  board.sqlite.prepare("UPDATE cards SET autoRetryAt=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), card.id);
  const run = board.claim(card.id, "auto");
  board.recordMergeFailure(card.id, ["a.txt"], "conflict");
  board.finish(run.id, "review");
  const after = board.getCard(card.id)!;
  assert.deepEqual([after.status, after.autoRetries, after.autoRetryAt], ["review", 0, null]);
  assert.equal(board.getMergeFailure(card.id), undefined);
  assert.equal(f.lastEvent(card.id).reason, "Attempt 2 finished; waiting for review");
  const events = board.listCardEvents(card.id);
  board.finish(run.id, "failed", "late");
  assert.equal(f.statusOf(card.id), "review");
  assert.deepEqual(board.listCardEvents(card.id), events);
  assert.equal(board.getRun(run.id)!.status, "review", "finishing a run that is no longer running changes nothing");
}));

test("L12, L13: an automatic run's temporary provider failure backs off in Ready, up to the cap; every other failure is Failed", withFixture(f => {
  const { board, repoBoard } = f;
  board.setAutoPickup(repoBoard.id, true, 4);
  const card = f.ready(), delays = loopGuards.autoRetryDelaysMinutes;
  for (let retry = 1; retry <= delays.length; retry++) {
    const run = board.claim(card.id, "auto");
    board.finish(run.id, "failed", "overloaded", retry % 2 ? "transient" : "rate-limit");
    const after = board.getCard(card.id)!;
    assert.deepEqual([after.status, after.autoRetries, board.getRun(run.id)!.retryScheduled], ["ready", retry, 1]);
    assert.ok(after.autoRetryAt! > new Date().toISOString(), "the retry waits in ready.backoff");
    board.sqlite.prepare("UPDATE cards SET autoRetryAt=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), card.id);
  }
  const last = board.claim(card.id, "auto");
  board.finish(last.id, "failed", "overloaded", "transient");
  assert.equal(f.statusOf(card.id), "failed", "past the last delay the card fails");
  assert.match(f.lastEvent(card.id).reason, new RegExp(`failed after ${delays.length} automatic retries`));

  const notRetried = (label: string, startedBy: "manual" | "auto", kind: "transient" | "auth" | null, retryable: boolean) => {
    const item = f.ready(label), run = board.claim(item.id, startedBy);
    board.finish(run.id, "failed", "error", kind, retryable);
    assert.deepEqual([f.statusOf(item.id), board.getRun(run.id)!.retryScheduled], ["failed", 0], label);
  };
  notRetried("manual start", "manual", "transient", true);
  notRetried("stopped or timed out", "auto", "transient", false);
  notRetried("no provider failure", "auto", null, true);
  notRetried("other provider failure", "auto", "auth", true);
  const conflicted = f.ready("Conflicted"), run = board.claim(conflicted.id);
  board.recordMergeFailure(conflicted.id, ["a.txt"], "conflict");
  board.finish(run.id, "failed", "boom");
  assert.deepEqual(board.getMergeFailure(conflicted.id)?.files, ["a.txt"], "only a run that reaches Review clears a merge failure");
  assert.throws(() => board.claim(f.ready("After auth").id, "auto"), /Automatic pickup is not eligible/, "an automatic run's auth or billing failure blocks pickup's claims");
}));

test("L15, L16: a run whose process is gone fails at restart and is retried once from the slot queue; a second cut-off in a row is not", withFixture(f => {
  const { board } = f;
  const card = f.ready(), first = board.claim(card.id); // never attached, so no process
  board.recoverInterruptedRuns();
  assert.equal(f.statusOf(card.id), "failed");
  assert.equal(board.getRun(first.id)!.status, "interrupted");
  assert.equal(f.lastEvent(card.id).reason, "The server restarted while Pi was running; its process is gone, so the card was released and will start again");
  assert.deepEqual({ ...f.queued(card.id) }, { untilSlot: 1, why: "after a server restart cut off attempt 1" });

  const second = board.claim(card.id);
  assert.equal(f.queued(card.id), undefined, "the retry's claim consumed the slot row");
  board.recoverInterruptedRuns();
  assert.equal(f.statusOf(card.id), "failed");
  assert.equal(board.getRun(second.id)!.status, "interrupted");
  assert.equal(f.lastEvent(card.id).reason, "The server restarted while Pi was running, for the second attempt in a row; its process is gone, so the card waits in Failed");
  assert.equal(f.queued(card.id), undefined, "runs/I4: retried at most once");

  // A failed attempt in between resets the streak: only an interrupted previous attempt stops the retry.
  board.finish(board.claim(card.id).id, "failed", "boom");
  board.claim(card.id);
  board.recoverInterruptedRuns();
  assert.equal(f.queued(card.id)?.why, "after a server restart cut off attempt 4");

  // A running run whose card is no longer Running is closed, and its card is left alone.
  const drifted = f.ran("review", "Drifted").card, orphan = board.claim(drifted.id);
  board.sqlite.prepare("UPDATE cards SET status='review' WHERE id=?").run(drifted.id);
  board.recoverInterruptedRuns();
  assert.deepEqual([board.getRun(orphan.id)!.status, f.statusOf(drifted.id), f.queued(drifted.id)], ["interrupted", "review", undefined]);
}));

test("Start intents: Worker.start refuses Triage and every start while draining, before it claims", withFixture(f => {
  const { board, repo } = f;
  const worker = new Worker(board, join(f.dir, "data"), join(f.dir, "missing-pi"));
  assert.throws(() => worker.start(board.createCard({ title: "Triage", body: "", repo })), /Move this card to Ready/);
  worker.stopStarts();
  const card = f.ready();
  assert.throws(() => worker.start(card, "manual", "", undefined, true), /waiting for active runs to finish/);
  assert.equal(board.listRuns(card.id).length, 0);
  assert.throws(() => worker.stop("missing"), /not owned by the current server process/, "L14: Stop acts only on this process's runs");
}));

test("Start intents: a person's recovery needs the card Failed with its latest run rejected, refuses while draining, and claims past the machine limit", async () => {
  const f = fixture();
  gitRepo(f);
  const worker = new Worker(f.board, join(f.dir, "data"), lingeringPi(f));
  try {
    const { board } = f;
    const rejected = (title: string) => {
      const card = f.ready(title);
      board.finish(board.claim(card.id).id, "failed", "invalid history", "invalid-history");
      return card;
    };
    assert.throws(() => worker.recover(f.ran("failed", "Plain failure").card.id), /Only a failed card whose latest run was rejected/);
    const moved = rejected("Moved to Ready");
    board.setStatus(moved.id, "ready");
    assert.throws(() => worker.recover(moved.id), /Only a failed card whose latest run was rejected/, "the card must still be Failed");

    const card = rejected("Rejected"), late = rejected("During a drain");
    board.updateSettings({ maxActiveAgents: 1 });
    board.claim(f.ready("Busy").id, "manual", "", false, null, true);
    assert.throws(() => board.claim(f.ready("Automatic").id), RunLimitError);
    const run = worker.recover(card.id);
    assert.deepEqual([run.status, run.attempt, run.recoveryOf], ["running", 2, board.listRuns(card.id)[1].id]);
    assert.match(f.lastEvent(card.id).reason, /in a fresh session to recover from attempt 1's rejected session history$/);

    worker.stopStarts();
    assert.throws(() => worker.recover(late.id), /waiting for active runs to finish/);
    assert.equal(board.listRuns(late.id).length, 1);
  } finally { await worker.shutdown(); f.close(); }
});

test("Start intents: AutoPickup's hook fixes are Review cards with push or commit feedback; startHookFix itself starts any card Worker.start accepts, keeps the feedback at a dependency hold, run limit or drain, and drops it on any other refusal", async () => {
  const f = fixture();
  gitRepo(f);
  const worker = new Worker(f.board, join(f.dir, "data"), lingeringPi(f));
  try {
    const { board } = f;
    const push = f.ran("review", "Push").card, commit = f.ran("review", "Commit").card, ci = f.ran("review", "CI").card, failed = f.ran("failed", "Failed").card;
    board.recordPushFailure(push.id, "abc", "hook output");
    board.recordPushFailure(commit.id, "", "hook output", "commit");
    board.recordPushFailure(failed.id, "abc", "hook output");
    board.sqlite.prepare("INSERT INTO ci_feedback(cardId, headSha, failures, createdAt, source) VALUES (?, 'abc', 'failing', ?, 'ci')").run(ci.id, new Date().toISOString());
    assert.deepEqual(board.listWaitingHookFixes().map(card => card.title).sort(), ["Commit", "Push"]);

    // Hook fixes claim as automatic work: the machine limit holds, and the feedback waits for AutoPickup.
    board.updateSettings({ maxActiveAgents: 1 });
    board.claim(f.ready("Busy").id, "manual", "", false, null, true);
    assert.equal(worker.startHookFix(board.getCard(push.id)!), false);
    assert.equal(board.getCiFeedback(push.id)?.source, "push");
    assert.equal(board.listRuns(push.id).length, 1);

    board.updateSettings({ maxActiveAgents: 32 });
    const pending = board.listRuns(commit.id)[0];
    board.recordApproval(commit.id, pending.id, "candidate");
    assert.throws(() => worker.startHookFix(board.getCard(commit.id)!), /Approval is in progress/);
    assert.equal(board.getCiFeedback(commit.id), undefined, "a refusal nothing will retry drops the hook output");

    // The Review and feedback filter is AutoPickup's: startHookFix starts a Failed card, and a Ready card with no hook output at all.
    assert.equal(worker.startHookFix(board.getCard(failed.id)!), true);
    assert.deepEqual([f.statusOf(failed.id), board.listRuns(failed.id)[0].attempt], ["running", 2]);
    assert.match(f.lastEvent(failed.id).reason, /to fix the failing pre-push hook$/);
    const plain = f.ready("No feedback");
    assert.equal(worker.startHookFix(plain), true);
    assert.deepEqual([f.statusOf(plain.id), board.getCiFeedback(plain.id)], ["running", undefined]);
    // It still goes through Worker.start, whose guards apply.
    const triage = board.createCard({ title: "Triage", body: "", repo: f.repo });
    board.recordPushFailure(triage.id, "abc", "hook output");
    assert.throws(() => worker.startHookFix(triage), /Move this card to Ready/);
    assert.equal(board.getCiFeedback(triage.id), undefined);

    worker.stopStarts();
    assert.equal(worker.startHookFix(board.getCard(push.id)!), false);
    assert.equal(board.getCiFeedback(push.id)?.source, "push", "a drain keeps it for after the restart");
  } finally { await worker.shutdown(); f.close(); }
});

test("Start intents: a rejected session or an output block that ends while Topiary drains starts no automatic retry", async () => {
  const f = fixture();
  gitRepo(f);
  const rejecting = new Worker(f.board, join(f.dir, "data"), failingPi(f, "rejecting-pi", rejectedHistory));
  const blocking = new Worker(f.board, join(f.dir, "data"), failingPi(f, "blocking-pi", outputBlocked));
  try {
    const { board } = f;
    const rejected = f.ready("Rejected"), blocked = f.ready("Blocked");
    const rejectedRun = rejecting.start(rejected), blockedRun = blocking.start(blocked);
    // Both Pi processes close only after this synchronous code, so each run ends with its worker draining.
    await Promise.all([rejecting.drain(), blocking.drain()]);
    // Detached runs can finish after drain returns.
    await Promise.all([waitForRun(board, rejectedRun.id), waitForRun(board, blockedRun.id)]);
    assert.deepEqual(board.listRuns(rejected.id).map(run => [run.status, run.failureKind]), [["failed", "invalid-history"]]);
    assert.match(f.lastEvent(rejected.id).reason, /restarting, so it did not start a fresh-session recovery/);
    assert.deepEqual(board.listRuns(blocked.id).map(run => [run.status, run.failureKind]), [["failed", "output-blocked"]]);
    assert.match(f.lastEvent(blocked.id).reason, /restarting, so it did not retry without narration/);
  } finally { await rejecting.shutdown(); await blocking.shutdown(); f.close(); }
});

test("Start intents: a PR rework starts only while the card is still in Review when its callback runs (runs/I4)", async () => {
  const f = githubFixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), done = new Date(Date.now() - 1000).toISOString();
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "" }] }]);
    const started: string[] = [];
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, item => { started.push(item.id); });
    // `settle` records the PR between deciding on the rework and calling it back: a person moves the card meanwhile.
    const record = f.board.recordPullRequest.bind(f.board);
    f.board.recordPullRequest = ((id: string, observed: Parameters<Board["recordPullRequest"]>[1]) => {
      record(id, observed);
      if (f.board.getCiFeedback(id) && f.board.getCard(id)!.status === "review") f.board.setStatus(id, "ready");
    }) as Board["recordPullRequest"];
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "no fix run for a card that left Review");
    assert.equal(f.board.getCard(card.id)!.status, "ready");
    assert.equal(f.board.getCiFeedback(card.id)?.source, "ci", "the failures wait for the run a person starts");
  } finally { f.cleanup(); }
});

test("Start intents: a local conflict repair is not started twice for the same work, though repairs are left", async () => {
  const f = fixture();
  gitRepo(f);
  const { board, repo } = f, data = join(f.dir, "data"), integration = new Integration(board, data);
  try {
    const card = f.ready("Edit README"), worktree = join(data, "worktrees", card.id);
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", `topiary/${card.id}`, worktree, "main"]);
    const attempt = () => { const run = board.claim(card.id); board.attach(run.id, process.pid, worktree); return run; };
    const first = attempt();
    writeFileSync(join(worktree, "README.md"), "card change\n");
    board.finish(first.id, "review");
    writeFileSync(join(repo, "README.md"), "main change\n");
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "main change"]);
    // A repair that leaves the card's work as it was.
    let repairs = 0;
    integration.startConflictRepair = current => {
      repairs++;
      const run = attempt();
      board.startCiFix(current.id, run.id, "conflict");
      board.finish(run.id, "review");
    };
    const approveNow = () => { const fresh = board.getCard(card.id)! as Card; return integration.approve(fresh, integration.review(fresh).fingerprint); };
    await assert.rejects(approveNow, IntegrationConflictError);
    assert.equal(repairs, 1);
    const key = board.getCard(card.id)!.conflictRepairKey;
    await assert.rejects(approveNow, IntegrationConflictError);
    assert.equal(repairs, 1, "the same work's conflict is not sent to a second repair");
    assert.deepEqual([board.getCard(card.id)!.conflictRepairs, board.getCard(card.id)!.conflictRepairKey], [1, key]);
    assert.ok(1 < loopGuards.conflictRepairs, "repairs were left");
    assert.deepEqual(board.getMergeFailure(card.id)?.files, ["README.md"], "the conflict waits on the card for a person");
  } finally { f.close(); }
});
