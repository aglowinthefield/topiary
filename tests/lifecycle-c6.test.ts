// Lifecycle c6: pins queued starts and the after-Done moves (L70 to L74) in docs/lifecycle.md, sections "Queued starts"
// and "After Done". m8 (P10) updated the queued-start assertions: a row keeps the intent that queued it, and with it
// `byPerson`, until a claim takes it or something cancels it.
//
// Every queued row is written while its card could still be queued that way, and the card changes state afterwards,
// because the routes refuse to queue some states (Triage, a PR waiting on GitHub).
//
// Cells already pinned elsewhere, and not repeated here:
// - tests/drain-start.test.ts: the start route writes a drain row while draining, and it survives the restart.
// - tests/queued-start-replay.test.ts: the replay starts a drain row, notes a refusal, and re-queues a run-limit refusal as a slot row.
// - tests/lifecycle-m8.test.ts: the migration of rows from before P10, each intent's statuses, and a waited drain start claimed once.
// - tests/auto-pickup.test.ts: a slot row dropped when its board is removed, and a reviewer send-back started from a slot row.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { deriveStage, readFacts, type StartIntent } from "../server/lifecycle.js";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Board, RunLimitError } from "../server/board.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { Integration } from "../server/integration.js";
import { GitHub } from "../server/github.js";
import { Worker } from "../server/worker.js";
import { fixture, git, type Fixture } from "./github-pr-fixture.js";

function localBoard() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-c6-")), repo = join(dir, "repo");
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
  return { dir, repo, board, repoBoard, ready, ran, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const lastReason = (board: Board, cardId: string) => board.listCardEvents(cardId).at(-1)!.reason;

/**
 * Rejects once the test is aborted. Tests that wait on a child process's events race their waits against it, so a
 * missing event fails the test at its timeout and its `finally` still stops the process.
 */
const abortedBy = (signal: AbortSignal, what: string) => new Promise<never>((_, reject) => {
  const fail = () => reject(new Error(`Test aborted while waiting for ${what}`));
  if (signal.aborted) fail(); else signal.addEventListener("abort", fail, { once: true });
});
/** Tests that start a child process end at this deadline. It only bounds a failure: a passing test never waits on it. */
const processTest = { timeout: 60_000 };

/** Runs the fixture's fake Pi on the card and resolves on the run's finished event, in Review with an uncommitted feature.txt. */
async function runToReview(f: Fixture, cardId: string, signal: AbortSignal) {
  const finished = new Promise<void>(resolve => f.board.onRun((event, run) => { if (event === "finished" && run.cardId === cardId) resolve(); }));
  const worker = new Worker(f.board, f.data, f.fakePi);
  worker.start(f.board.getCard(cardId)!);
  try { await Promise.race([finished, abortedBy(signal, `a run of card ${cardId} to finish`)]); }
  catch (error) { await worker.shutdown("test aborted"); throw error; }
  const run = f.board.listRuns(cardId)[0];
  assert.equal(run.status, "review", run.error ?? "");
  return { card: f.board.getCard(cardId)!, run };
}
const reviewed = (f: Fixture, title: string, signal: AbortSignal) =>
  runToReview(f, f.board.setStatus(f.board.createCard({ title, body: "Card body text.", repo: f.repo }).id, "ready").id, signal);

/**
 * Starts `server/index.ts` on the fixture's data, from a scratch working directory so startup cannot promote a staged
 * UI or read anything else in this checkout. IPC turns hosted updates off, and the fixture's fake `gh` is named outright
 * so an inherited TOPIARY_GH_BIN cannot reach a real one. `logged` waits for the server to print a line: run starts and
 * finishes are logged as `[run <id>] started|finished card=<id> ...`.
 */
function startServer(f: Fixture, signal: AbortSignal) {
  const cwd = join(f.dir, "server-cwd");
  mkdirSync(cwd);
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "..", "server", "index.ts")], {
    cwd,
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: f.dir, USERPROFILE: f.dir, TOPIARY_DATA_DIR: f.data, TOPIARY_PORT: "0",
      TOPIARY_PI_BIN: f.fakePi, TOPIARY_GH_BIN: join(f.dir, "bin", "gh"), FAKE_GH_DIR: f.ghDir, TOPIARY_WT_BIN: "" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.on("data", chunk => { output += chunk; });
  // Set up before anything can happen, so a server that already ended is never waited for.
  const ended = new Promise<string>(resolve => {
    child.once("exit", (code, signal) => resolve(`exited with ${signal ?? code}`));
    child.once("error", error => resolve(`could not start: ${error.message}`));
  });
  const logged = (pattern: RegExp) => new Promise<void>((resolve, reject) => {
    const check = () => { if (pattern.test(output)) { child.stdout!.off("data", check); resolve(); } };
    child.stdout!.on("data", check);
    check();
    void ended.then(why => reject(new Error(`The server ${why} before logging ${pattern}:\n${output}`)));
    abortedBy(signal, `the server to log ${pattern}`).catch(error => reject(new Error(`${error.message}:\n${output}`)));
  });
  let stopping: Promise<string> | undefined;
  const stop = () => stopping ??= (async () => {
    if (child.exitCode !== null || child.signalCode !== null) return ended;
    // The server's normal IPC path waits for its Pi children before closing SQLite. Keep a failure-only fallback so a
    // broken server cannot hang fixture cleanup; its own process group also catches any detached descendants.
    let fallback: NodeJS.Timeout;
    const kill = () => {
      try { if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid!, "SIGKILL"); }
      catch { /* The server exited between the state check and the signal. */ }
    };
    const forced = new Promise<void>(resolve => {
      fallback = setTimeout(() => { kill(); resolve(); }, 5_000);
      fallback.unref();
    });
    if (child.connected) child.send({ type: "shutdown" }, error => { if (error) kill(); });
    else kill();
    await Promise.race([ended, forced]);
    clearTimeout(fallback!);
    return ended;
  })();
  return { logged, stop, output: () => output };
}

test("queued starts: one row per card of either kind, drain listing leaves rows in place, a claim consumes either kind", () => {
  const f = localBoard();
  try {
    const triage = f.board.createCard({ title: "Triage", body: "", repo: f.repo, triage: true });
    assert.throws(() => f.board.queueStart(triage.id, "person"), /Move this card to Ready/);

    // A second request is ignored whatever its kind: the first row, its intent and its `why` stay. (A drain row can meet
    // a slot request when a server dies mid-drain and the restart retry queues the same card at the next boot.)
    const drain = f.ready("Drain first");
    f.board.queueStart(drain.id, "person");
    f.board.queueStart(drain.id, "restart-retry", { why: "after a server restart cut off attempt 1" });
    assert.equal(f.board.getCard(drain.id)!.startQueuedForSlot, false, "still a drain row");
    assert.deepEqual(f.board.lifecycle.facts(drain.id)!.queued, { untilSlot: false, kind: "person" }, "still a person's start");
    const slot = f.ready("Slot first");
    f.board.queueStart(slot.id, "person", { why: "first" });
    f.board.queueStart(slot.id, "person");
    f.board.queueStart(slot.id, "person", { why: "second" });
    assert.deepEqual(f.board.listSlotQueuedStarts().map(item => [item.card.id, item.kind, item.why]), [[slot.id, "person", "first"]]);

    // During a drain the start route still queues an unblocked Done card, and the replay sorts it out later.
    const done = f.board.setStatus(f.ready("Done").id, "done");
    f.board.queueStart(done.id, "person");
    assert.equal(f.board.isStartQueued(done.id), true);

    // Listing drain rows does not consume them. A claim consumes its card’s row of either kind.
    assert.deepEqual(f.board.listDrainQueuedStarts(), [drain.id, done.id], "only drain rows, oldest first");
    f.board.claim(slot.id);
    assert.equal(f.board.isStartQueued(slot.id), false, "the claim used up the slot row");
    f.board.claim(drain.id);
    assert.equal(f.board.isStartQueued(drain.id), false, "the claim used up the drain row");

    const waiting = f.ready("Waits for a slot");
    f.board.queueStart(waiting.id, "restart-retry", { why: "after a server restart cut off attempt 1" });
    assert.deepEqual(f.board.listDrainQueuedStarts(), [done.id], "the unclaimed row survives for replay");
    assert.deepEqual(f.board.listSlotQueuedStarts().map(item => item.card.id), [waiting.id], "slot rows stay for AutoPickup");

    // Since m8 a row records the intent that queued it. `byPerson` follows from the intent, as it does for a claim.
    const columns = (f.board.sqlite.prepare("PRAGMA table_info(queued_starts)").all() as { name: string }[]).map(column => column.name);
    assert.deepEqual(columns, ["cardId", "queuedAt", "untilSlot", "why", "intent"]);
  } finally { f.close(); }
});

test("slot queue: AutoPickup starts each row with its intent, waits on GitHub and the board's limit, lets only a person's start past the machine limit (runs/I3), and drops a row on a wrong status or a start error", () => {
  const f = localBoard();
  try {
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/widgets");
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    // The stub claims for real, so each start consumes its slot row as `Worker.start` would. `refuse` makes one card's start throw.
    const started: [string, string, string][] = [], refuse = new Map<string, Error>();
    const worker = {
      start: (card: { id: string }, intent: StartIntent) => {
        started.push([card.id, intent.kind, intent.why ?? ""]);
        const error = refuse.get(card.id);
        if (error) throw error;
        return f.board.claim(card.id, intent);
      },
    } as unknown as Worker;
    const pickup = new AutoPickup(f.board, worker);
    const requested = "with your requested changes", replayed = "from a start queued during the last restart";
    /** What the request-changes route does at a run limit: the comments become requested and the start waits for a slot. */
    const requestChanges = (cardId: string, runId: string) => {
      f.board.addReviewComment(cardId, runId, "fingerprint", "", 0, "context", "", "Cover the empty case");
      f.board.requestChanges(cardId, runId, "fingerprint");
      f.board.queueStart(cardId, "requested-changes", { why: requested });
    };

    // The pushed PR failed its checks, so the person could request changes; then its checks re-ran and it waits on
    // GitHub again. The row waits with it (G4 holds here, unlike the drain replay).
    const github = f.ran("Waits on GitHub", "review"), pr = { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN" as const };
    f.board.recordPullRequest(github.card.id, { ...pr, checks: "failing" });
    f.board.recordPullRequestPush(github.card.id, github.run.id, null);
    assert.equal(f.board.getCard(github.card.id)!.reviewWait, null);
    requestChanges(github.card.id, github.run.id);
    f.board.recordPullRequest(github.card.id, { ...pr, checks: "pending" });
    assert.equal(f.board.getCard(github.card.id)!.reviewWait, "github");
    // A restart retry, then the person closed the card.
    const closed = f.ran("Closed meanwhile", "failed");
    f.board.queueStart(closed.card.id, "restart-retry", { why: "after a server restart cut off attempt 1" });
    f.board.closeReview(closed.card.id);
    // Drain starts the replay re-queued at a run limit, and a person's changes.
    const runs = f.ran("Runs", "failed"), broken = f.ran("Start throws", "failed"), limited = f.ran("At a run limit", "review");
    for (const item of [runs, broken]) f.board.queueStart(item.card.id, "person", { why: replayed });
    requestChanges(limited.card.id, limited.run.id);
    refuse.set(broken.card.id, new Error("worktree is gone"));
    refuse.set(limited.card.id, new RunLimitError("Repository is at its 1-run concurrency limit"));

    pickup.tick();
    assert.deepEqual(started.map(([id]) => id), [runs.card.id, broken.card.id, limited.card.id], "neither the GitHub wait nor the Done card is started");
    assert.deepEqual(started[0], [runs.card.id, "person", replayed], "started with the intent that queued it");
    assert.equal(f.board.getCard(runs.card.id)!.status, "running");
    const byPerson = (cardId: string) => (f.board.sqlite.prepare("SELECT byPerson FROM runs WHERE cardId=? ORDER BY attempt DESC LIMIT 1").get(cardId) as { byPerson: number }).byPerson;
    assert.equal(byPerson(runs.card.id), 1, "a person's start, so byPerson");
    assert.equal(f.board.isStartQueued(github.card.id), true, "the GitHub wait keeps its row");
    assert.equal(f.board.isStartQueued(closed.card.id), false, "a wrong status drops the row");
    assert.equal(f.board.isStartQueued(broken.card.id), false, "another start error drops the row");
    assert.match(lastReason(f.board, broken.card.id), /Topiary could not start the queued attempt: worktree is gone/);
    assert.equal(f.board.isStartQueued(limited.card.id), true, "a run-limit refusal keeps the row");

    // Capacity: the row waits without a start attempt. `runs` holds the only slot. A reviewer send-back the run limit
    // queued waits beside the person's requested changes.
    refuse.delete(limited.card.id);
    started.length = 0;
    const sentBack = f.ran("Sent back", "review");
    f.board.queueStart(sentBack.card.id, "send-back", { why: "to apply the agent reviewer's requested changes" });
    f.board.setAutoPickup(f.repoBoard.id, true, 1);
    pickup.tick();
    assert.deepEqual(started, [], "the board's run limit holds every row");
    f.board.setAutoPickup(f.repoBoard.id, false);
    f.board.updateSettings({ maxActiveAgents: 1 });
    pickup.tick();
    assert.deepEqual(started, [[limited.card.id, "requested-changes", requested]], "the machine limit never holds a person's requested changes (runs/I3)");
    assert.equal(byPerson(limited.card.id), 1);
    assert.equal(f.board.isStartQueued(sentBack.card.id), true, "the machine limit holds the send-back");

    for (const card of [runs.card, limited.card]) f.board.finish(f.board.listRuns(card.id)[0].id, "review");
    started.length = 0;
    pickup.tick();
    assert.deepEqual(started, [[sentBack.card.id, "send-back", "to apply the agent reviewer's requested changes"]], "it starts once the slot frees");
    assert.equal(f.board.isStartQueued(sentBack.card.id), false);
    assert.equal(byPerson(sentBack.card.id), 0, "Topiary's own send-back, so not byPerson");
  } finally { f.close(); }
});

test("drain replay: a person's start queued during the drain claims a run past the machine limit, waits with its intent while the card's PR waits on GitHub, and Running, Triage, Done and Archived cards are skipped silently", processTest, async t => {
  const f = fixture();
  let server: ReturnType<typeof startServer> | undefined;
  try {
    // The previous server's data. Each start was queued during its drain while the route still took it; the card changed after.
    // The board allows two runs but the machine one agent, so once startup pickup takes that agent only `byPerson` lets
    // the replay start (runs/I3): without it the start would wait for a slot instead. Pickup never restarts a Failed card.
    f.board.setAutoPickup(f.repoBoard.id, true, 2);
    f.board.updateSettings({ maxActiveAgents: 1 });
    const failed = f.board.setStatus(f.board.createCard({ title: "Failed, run again", body: "", repo: f.repo }).id, "ready");
    f.board.finish(f.board.claim(failed.id).id, "failed", "boom");
    f.board.queueStart(failed.id, "person");
    const waiting = f.board.setStatus(f.board.createCard({ title: "Waits on GitHub", body: "", repo: f.repo }).id, "ready");
    const first = f.board.claim(waiting.id);
    f.board.finish(first.id, "review");
    f.board.queueStart(waiting.id, "person");
    // Then its earlier push was observed: an open PR on this run, checks running.
    const url = "https://github.com/acme/widgets/pull/100";
    f.board.recordPullRequest(waiting.id, { number: 100, url, state: "OPEN" });
    f.board.recordPullRequestPush(waiting.id, first.id, null);
    f.setPrs([{ number: 100, url, state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: `topiary/${waiting.id}`, headRefOid: "",
      statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }], title: "Waits on GitHub", body: "", base: "main", isDraft: false }]);
    assert.equal(f.board.getCard(waiting.id)!.reviewWait, "github");
    // A Ready card: startup pickup claims it before the replay, consuming its queued start (runs/I1).
    const picked = f.board.setStatus(f.board.createCard({ title: "Picked up first", body: "", repo: f.repo }).id, "ready");
    f.board.queueStart(picked.id, "person");
    const skipped = ["Back to Triage", "Closed", "Archived"].map(title => {
      const card = f.board.setStatus(f.board.createCard({ title, body: "", repo: f.repo }).id, "ready");
      f.board.queueStart(card.id, "person");
      return card.id;
    });
    f.board.setStatus(skipped[0], "triage");
    f.board.setStatus(skipped[1], "done");
    f.board.setStatus(skipped[2], "done");
    f.board.setArchived(f.repo, [skipped[2]], true);
    assert.deepEqual(skipped.map(id => f.board.getCard(id)!.status), ["triage", "done", "archived"]);
    mkdirSync(f.data, { recursive: true });
    const snapshot = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { snapshot.exec(`VACUUM INTO '${join(f.data, "topiary.sqlite").replace(/'/g, "''")}'`); } finally { snapshot.close(); }

    server = startServer(f, t.signal);
    const run = (cardId: string, event: "started" | "finished", attempt: number) =>
      server!.logged(new RegExp(`\\] ${event} card=${cardId.slice(0, 8)} .* attempt=${attempt}\\b`));
    // The replay logs its starts in the same tick as the listen line, so they are in the output before any Pi exits.
    await run(picked.id, "finished", 1);
    const pickupStarted = new RegExp(`\\] started card=${picked.id.slice(0, 8)} .* attempt=1 by=auto`);
    const replayStarted = new RegExp(`\\] started card=${failed.id.slice(0, 8)} .* attempt=2 by=manual`);
    assert.match(server.output(), pickupStarted, "pickup took the machine's only agent first");
    assert.match(server.output(), replayStarted, "the replay started the Failed card past the machine limit");
    await run(failed.id, "finished", 2);
    const output = server.output();
    const pickupStart = output.search(pickupStarted), replayStart = output.search(replayStarted);
    const pickupFinish = output.search(new RegExp(`\\] finished card=${picked.id.slice(0, 8)} .* attempt=1\\b`));
    assert.ok(pickupStart < replayStart && replayStart < pickupFinish, `the replay bypassed pickup's occupied machine slot (runs/I3):\n${output}`);
    await server.stop();

    const db = new DatabaseSync(join(f.data, "topiary.sqlite"));
    try {
      const runs = (cardId: string) => (db.prepare("SELECT startedBy FROM runs WHERE cardId=? ORDER BY attempt").all(cardId) as { startedBy: string }[]).map(row => row.startedBy);
      const reasons = (cardId: string) => (db.prepare("SELECT reason FROM card_events WHERE cardId=? ORDER BY id").all(cardId) as { reason: string }[]).map(row => row.reason);
      assert.deepEqual(runs(failed.id), ["manual", "manual"], output);
      assert.ok(reasons(failed.id).includes("Attempt 2 started from a start queued during the last restart"), output);
      assert.deepEqual({ ...db.prepare("SELECT byPerson FROM runs WHERE cardId=? AND attempt=2").get(failed.id) }, { byPerson: 1 });
      // P10 with G4: the replay waits while the pushed PR waits on GitHub, and the start moves to the slot queue as a
      // person's, so AutoPickup claims it once the checks finish (lifecycle-m8).
      assert.deepEqual(runs(waiting.id), ["manual"], output);
      assert.deepEqual({ ...db.prepare("SELECT prNumber, prState FROM cards WHERE id=?").get(waiting.id) }, { prNumber: 100, prState: "OPEN" }, "the PR is left as it was");
      assert.deepEqual(runs(picked.id), ["auto"], "pickup's run is the only one: the replay started no second attempt");
      for (const id of [picked.id, ...skipped]) {
        assert.equal(reasons(id).some(reason => /queued during the last restart/.test(reason)), false, "a skipped status says nothing");
      }
      for (const id of skipped) assert.deepEqual(runs(id), [], "a skipped status starts nothing");
      assert.deepEqual(db.prepare("SELECT cardId, untilSlot, intent, why FROM queued_starts").all().map(row => ({ ...row })),
        [{ cardId: waiting.id, untilSlot: 1, intent: "person", why: "from a start queued during the last restart" }], "claimed and skipped drain rows were removed");
    } finally { db.close(); } // An open handle keeps the database locked on Windows.
  } finally {
    await server?.stop();
    f.cleanup();
  }
});

test("after Done: reopen goes back to Review only for never-merged work in review (L70, L71), and archive and restore keep the Done stage (L73, L74)", () => {
  const f = localBoard();
  try {
    // L70: closed with its latest run in review and never merged.
    const closed = f.ran("Closed in review", "review");
    f.board.closeReview(closed.card.id);
    assert.equal(f.board.setStatus(closed.card.id, "ready").status, "review");
    assert.match(lastReason(f.board, closed.card.id), /Reopened; its work was never merged, so it is back for review/);
    assert.equal(f.board.listRuns(closed.card.id).length, 1, "no run starts");

    // L71: never run, latest run failed, merged locally, merged outside Topiary. A merge record stays after reopening.
    const unrun = f.board.setStatus(f.ready("Marked done").id, "done");
    const failed = f.ran("Closed after failing", "failed");
    f.board.closeReview(failed.card.id);
    const local = f.ran("Merged locally", "review");
    f.board.recordApproval(local.card.id, local.run.id, "candidate");
    f.board.completeApproval(local.card.id, local.run.id, "candidate");
    const external = f.ran("Merged elsewhere", "review");
    f.board.recordExternalIntegration(external.card.id, external.run.id, "candidate", "merge");
    for (const id of [unrun.id, failed.card.id, local.card.id, external.card.id]) {
      assert.equal(f.board.getCard(id)!.status, "done");
      assert.equal(f.board.setStatus(id, "ready").status, "ready");
      assert.equal(lastReason(f.board, id), "Reopened");
    }
    assert.equal(f.board.getCard(local.card.id)!.locallyMerged, true, "a reopened local merge keeps its merged approval");
    assert.equal(f.board.wasIntegrated(external.card.id), true);
    // L4 re-derives the Done stage: closing a reopened merged card keeps its merge record, so it is not done.closed.
    const stage = (id: string) => deriveStage(readFacts(f.board.sqlite, id)!).stage;
    for (const [id, merged] of [[local.card.id, "done.merged_local"], [external.card.id, "done.merged_external"], [unrun.id, "done.closed"]]) {
      f.board.closeReview(id);
      assert.equal(stage(id), merged);
      f.board.setStatus(id, "ready");
    }

    // L73 and L74: only Done cards archive, only archived cards restore, a batch moves all or nothing, and restore keeps the merge record.
    const merged = f.ran("Archived after merging", "review");
    f.board.recordExternalIntegration(merged.card.id, merged.run.id, "candidate", "merge");
    // The Done card comes first, so the batch archives it before the Ready card refuses: its log and history roll back with it.
    const history = f.board.listCardEvents(merged.card.id), logged = mock.method(console, "log", () => {});
    try {
      assert.throws(() => f.board.setArchived(f.repo, [merged.card.id, failed.card.id], true), /Only Done cards can be archived/);
    } finally { logged.mock.restore(); }
    assert.equal(f.board.getCard(merged.card.id)!.status, "done", "the refused batch archived nothing");
    assert.deepEqual(f.board.listCardEvents(merged.card.id), history);
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [], "nothing is logged for the rolled-back archive");
    // A batch that commits logs each move once, after the commit.
    const shipped = f.ran("Shipped", "review").card;
    f.board.closeReview(shipped.id);
    const committed = mock.method(console, "log", () => {});
    try { f.board.setArchived(f.repo, [shipped.id], true); } finally { committed.mock.restore(); }
    assert.deepEqual(committed.mock.calls.map(call => call.arguments), [[`[card ${shipped.id.slice(0, 8)}] done -> archived: Archived`]]);
    assert.throws(() => f.board.setArchived(f.repo, [merged.card.id], false), /Only archived cards can be restored/);
    assert.equal(f.board.setArchived(f.repo, [merged.card.id], true)[0].status, "archived");
    assert.throws(() => f.board.setStatus(merged.card.id, "ready"), /Restore this archived card to Done first/);
    assert.throws(() => f.board.claim(merged.card.id), /Restore this archived card/);
    assert.equal(f.board.setArchived(f.repo, [merged.card.id], false)[0].status, "done");
    assert.equal(lastReason(f.board, merged.card.id), "Restored from the archive");
    assert.equal(f.board.wasIntegrated(merged.card.id), true, "back to done.merged_external");
  } finally { f.close(); }
});

test("after Done: the publish writer moves the same approved candidate to Review waiting on GitHub, and refuses anything else (L72)", async () => {
  const f = localBoard();
  try {
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/widgets");
    const { card, run } = f.ran("Merged locally", "review");
    f.board.recordPullRequestPush(card.id, run.id, "candidate");
    f.board.recordApproval(card.id, run.id, "candidate");
    f.board.completeApproval(card.id, run.id, "candidate");
    const integration = new Integration(f.board, join(f.dir, "data")), github = new GitHub("gh");
    const pr = { number: 9, url: "https://github.com/acme/widgets/pull/9" };
    const publish = (candidate: string) => {
      const op = f.board.lifecycle.begin(card.id, "publish");
      f.board.lifecycle.end(op, { publish: { candidate, head: candidate, remoteUrl: "https://github.com/acme/widgets", pr } });
      return f.board.getCard(card.id)!;
    };

    // Refused before any Git or GitHub call: a local board, a card that is not Done.
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, github), /Switch this board to GitHub pull requests/);
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    f.board.setArchived(f.repo, [card.id], true);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, github), /Only a Done card/);
    assert.throws(() => publish("candidate"), /Only a Done card/, "the start itself refuses");
    f.board.setArchived(f.repo, [card.id], false);
    // The writer's own guard: the same approved candidate is still merged.
    assert.throws(() => publish("another"), /Card changed while publishing/);
    assert.equal(f.board.getCard(card.id)!.locallyMerged, true, "a refused publish keeps the local merge");

    const published = publish("candidate");
    assert.equal(published.status, "review");
    assert.equal(published.reviewWait, "github", "review.github: the PR holds the approved run");
    assert.equal(published.prPushedRunId, run.id);
    assert.equal(published.prPushedSha, "candidate", "publication preserves proof for the same run and head");
    assert.equal(published.locallyMerged, false);
    assert.equal(f.board.wasIntegrated(card.id), false);
    assert.match(lastReason(f.board, card.id), /Local merge published as pull request #9/);
    assert.throws(() => publish("candidate"), /Only a Done card/, "once only");
  } finally { f.close(); }
});

test("after Done: a published run that keeps the reviewer's handoff is the person's turn, and a linked PR refuses publication before any push (L72)", processTest, async t => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const integration = new Integration(f.board, f.data);
    const approve = async (cardId: string) => {
      const card = f.board.getCard(cardId)!;
      assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    };
    // The agent reviewer was out of send-backs and handed its findings to a person, who approved the run anyway.
    f.board.setAutoReview(f.repoBoard.id, true);
    const { card: handed, run } = await reviewed(f, "Handed off", t.signal);
    f.board.beginAutoReview(handed.id, run.id);
    f.board.finishAutoReview(run.id, "needs_human", "Out of send-backs", "", [{ severity: "major", category: "testing", title: "Empty case untested", why: "Nothing covers it.", fix: "Cover the empty case", path: "feature.txt" }],
      "The agent reviewer asked for changes, and the card is out of send-backs.");
    f.board.setAutoReview(f.repoBoard.id, false);
    await approve(handed.id);
    // Linked to a pull request someone else owns while in Review, then approved locally. Its work builds on the first merge.
    const { card: linked } = await reviewed(f, "Linked", t.signal);
    f.board.setPullRequestOverride(linked.id, "https://github.com/acme/widgets/pull/55");
    await approve(linked.id);
    f.board.setIntegration(f.repoBoard.id, "github-pr");

    const calls = f.calls().length;
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(linked.id)!, f.github), /linked to https:\/\/github\.com\/acme\/widgets\/pull\/55.*clear the link first/);
    assert.equal(f.calls().length, calls, "no GitHub call");
    assert.equal(git(f.origin, "branch", "--list", `topiary/${linked.id}`), "", "nothing pushed");
    assert.equal(f.board.getCard(linked.id)!.locallyMerged, true, "the card stays merged locally");

    const published = (await integration.publishLocalMerge(f.board.getCard(handed.id)!, f.github)).card;
    assert.equal(published.status, "review");
    assert.equal(published.prState, "OPEN");
    assert.equal(published.prPushedRunId, run.id);
    assert.notEqual(f.board.autoReviewHandoff(run.id), null, "the handoff is kept");
    assert.equal(published.reviewWait, null, "review.person, not review.github: the handoff draft beats the GitHub wait");
  } finally { f.cleanup(); }
});

test("after Done: a local merge reopened, run again to Review and closed publishes the older approved run, and waits on nobody (L71, L72)", processTest, async t => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const integration = new Integration(f.board, f.data);
    const { card, run: approved } = await reviewed(f, "Reopened after merging", t.signal);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    const candidate = git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD");

    // L71: integrated, so Ready. The merged approval stays, and a newer attempt reaches Review before the card is closed.
    assert.equal(f.board.setStatus(card.id, "ready").status, "ready");
    const { run: newer } = await runToReview(f, card.id, t.signal);
    const worktree = join(f.data, "worktrees", card.id);
    appendFileSync(join(worktree, "feature.txt"), "\nunapproved second attempt\n");
    git(worktree, "add", "feature.txt");
    git(worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "unapproved attempt 2");
    assert.notEqual(git(worktree, "rev-parse", "HEAD"), candidate, "attempt 2 changes the work beyond the approved commit");
    assert.equal(newer.attempt, 2);
    assert.equal(f.board.closeReview(card.id).status, "done");
    assert.equal(f.board.getCard(card.id)!.locallyMerged, true);

    f.board.setIntegration(f.repoBoard.id, "github-pr");
    const published = (await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github)).card;
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), candidate, "the approved commit is pushed, not attempt 2");
    assert.equal(published.status, "review");
    assert.equal(published.prState, "OPEN");
    assert.equal(published.prPushedRunId, approved.id, "the PR holds the older approved run");
    assert.equal(published.prPushedHead, candidate, "the recorded head belongs to that older approval");
    assert.equal(f.board.listRuns(card.id)[0].id, newer.id, "while attempt 2 stays the latest run");
    assert.equal(f.board.autoReviewHandoff(newer.id), null, "with no reviewer handoff");
    assert.equal(published.reviewWait, null, "review.person: the pushed run is not the latest, so nothing waits on GitHub");
  } finally { f.cleanup(); }
});
