import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { Board } from "../server/board.js";
import { buildStats, classifySendBack, weekKey } from "../server/stats.js";
import { Worker } from "../server/worker.js";
import { historicTimeout, providerQuotingTimeout, providerThenTimeout, stopQuotingTimeout, timeoutWithProviderStderr } from "./fixtures/run-errors.js";

/** The fixture's timed-out and stopped runs, labelled by hand for the hand query. */
const handTimeouts = ["a1-1", "b1-2", "b2-1"], handStops = ["a1-3"];

// Two boards over two weeks (Mondays 2026-03-02 and 2026-03-09).
function fixture(board: Board) {
  const db = board.sqlite;
  const card = (id: string, repo: string, title: string) =>
    db.prepare("INSERT INTO cards(id, title, body, repo, status, source, createdAt, updatedAt) VALUES (?, ?, '', ?, 'review', 'manual', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')").run(id, title, repo);
  const run = (id: string, cardId: string, attempt: number, startedAt: string, cost: number, status = "review", error: string | null = null) =>
    db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, finishedAt, cost, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, cardId, attempt, status, `s-${cardId}`, startedAt, startedAt, cost, error);
  const started = (cardId: string, reason: string) => db.prepare("INSERT INTO card_events(cardId, at, fromStatus, toStatus, reason) VALUES (?, '2026-03-01T00:00:00.000Z', 'ready', 'running', ?)").run(cardId, reason);
  const review = (cardId: string, runId: string, startedAt: string, cost: number, state: string, details: string, changes = "") =>
    db.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, details, changes, startedAt, finishedAt, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(cardId, runId, state, details, changes, startedAt, startedAt, cost);

  card("a1", "/code/alpha", "Flaky login");
  run("a1-1", "a1", 1, "2026-03-03T10:00:00.000Z", 1, "failed", timeoutWithProviderStderr);
  run("a1-2", "a1", 2, "2026-03-04T10:00:00.000Z", 2, "failed", providerQuotingTimeout);
  run("a1-3", "a1", 3, "2026-03-10T10:00:00.000Z", 0.5, "failed", stopQuotingTimeout);
  started("a1", "Attempt 2 started to apply the agent reviewer's requested changes");
  started("a1", "Attempt 3 started to fix failing CI");
  review("a1", "a1-1", "2026-03-03T12:00:00.000Z", 0.5, "needs_human", "Sent back to the implementer: Tests were not run and no screenshot is attached.",
    JSON.stringify([{ path: "src/login.ts", comment: "Fix the null check in the handler." }]));

  card("a2", "/code/alpha", "Tidy header");
  run("a2-1", "a2", 1, "2026-03-03T11:00:00.000Z", 1);
  run("a2-2", "a2", 2, "2026-03-05T11:00:00.000Z", 1);
  db.prepare("INSERT INTO review_comments(id, cardId, runId, fingerprint, path, line, kind, code, body, state, createdAt) VALUES ('rc', 'a2', 'a2-1', 'f', 'a.ts', 1, 'add', '', 'Rename this', 'requested', '2026-03-04T00:00:00.000Z')").run();
  // An approval's free-text reason can start like a send-back; without requested changes it is not one.
  review("a2", "a2-2", "2026-03-05T12:00:00.000Z", 0.25, "approved", "Sent back to the implementer: nothing; the tests and the screenshot look right.");

  card("b1", "/code/beta", "Docs pass");
  run("b1-1", "b1", 1, "2026-03-09T10:00:00.000Z", 3);
  run("b1-2", "b1", 2, "2026-03-11T10:00:00.000Z", 1, "failed", historicTimeout);
  review("b1", "b1-1", "2026-03-11T12:00:00.000Z", 0.75, "needs_human", "Sent back to the implementer: The PR description is missing the follow-ups.",
    JSON.stringify([{ path: "README.md", comment: "List the follow-ups in the PR description." }]));

  card("b2", "/code/beta", "Retry upload");
  run("b2-1", "b2", 1, "2026-03-10T09:00:00.000Z", 0.25, "failed", providerThenTimeout);
}

test("the churn panel's numbers match hand queries over a fixture database", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-churn-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    fixture(board);
    const churn = buildStats(board.statsInput({ churn: true }), { days: null, repo: null, now: Date.parse("2026-03-12T00:00:00.000Z") }).churn;
    const db = board.sqlite;
    // Week = the Monday on or before the start date. Rework = runs after the first attempt, as on the card's cost marker.
    db.exec("CREATE TEMP TABLE hand_ends(runId TEXT PRIMARY KEY, ending TEXT NOT NULL)");
    for (const id of handTimeouts) db.prepare("INSERT INTO hand_ends VALUES (?, 'timeout')").run(id);
    for (const id of handStops) db.prepare("INSERT INTO hand_ends VALUES (?, 'stop')").run(id);
    const runs = db.prepare(`SELECT cards.repo, date(runs.startedAt, '-6 days', 'weekday 1') AS week, COUNT(*) AS runs, COUNT(DISTINCT runs.cardId) AS cards,
        SUM(runs.cost) AS cost, SUM(CASE WHEN runs.attempt > 1 THEN runs.cost ELSE 0 END) AS rework,
        COUNT(CASE WHEN hand_ends.ending = 'timeout' THEN 1 END) AS timeouts, COUNT(CASE WHEN hand_ends.ending = 'stop' THEN 1 END) AS stops
      FROM runs JOIN cards ON cards.id = runs.cardId LEFT JOIN hand_ends ON hand_ends.runId = runs.id GROUP BY 1, 2`).all() as { repo: string; week: string; runs: number; cards: number; cost: number; rework: number; timeouts: number; stops: number }[];
    const reviews = db.prepare(`SELECT cards.repo, date(job.startedAt, '-6 days', 'weekday 1') AS week, SUM(job.cost) AS cost,
        SUM(job.changes NOT IN ('', '[]')) AS sendBacks
      FROM auto_review_jobs job JOIN cards ON cards.id = job.cardId GROUP BY 1, 2`).all() as { repo: string; week: string; cost: number; sendBacks: number }[];
    const top = db.prepare(`SELECT cards.repo, date(runs.startedAt, '-6 days', 'weekday 1') AS week, runs.cardId, COUNT(*) AS runs
      FROM runs JOIN cards ON cards.id = runs.cardId GROUP BY 1, 2, 3 ORDER BY 1, 2, COUNT(*) DESC, SUM(runs.cost) DESC`).all() as { repo: string; week: string; cardId: string; runs: number }[];

    assert.deepEqual(churn.map(row => [row.week, row.repo]), [["2026-03-09", "/code/beta"], ["2026-03-09", "/code/alpha"], ["2026-03-02", "/code/alpha"]]);
    assert.equal(runs.length, churn.length);
    for (const hand of runs) {
      const row = churn.find(item => item.repo === hand.repo && item.week === hand.week)!;
      const reviewed = reviews.find(item => item.repo === hand.repo && item.week === hand.week) ?? { cost: 0, sendBacks: 0 };
      const label = `${hand.repo} ${hand.week}`;
      assert.equal(row.runs, hand.runs, label);
      assert.equal(row.cards, hand.cards, label);
      assert.equal(row.runsPerCard, hand.runs / hand.cards, label);
      assert.deepEqual([row.timeouts, row.stops], [hand.timeouts, hand.stops], label);
      assert.equal(row.cost, hand.cost + reviewed.cost, label);
      assert.equal(row.reworkCost, hand.rework, label);
      assert.equal(row.reworkShare, hand.rework / (hand.cost + reviewed.cost), label);
      assert.equal(row.sendBacks, reviewed.sendBacks, label);
      assert.deepEqual(row.topCards.map(card => card.id), top.filter(item => item.repo === hand.repo && item.week === hand.week).slice(0, 3).map(item => item.cardId), label);
    }

    const [beta, alphaLate, alphaEarly] = churn;
    // The historic Bakery-era timeout counts; quoted timeouts in provider text or stderr do not.
    assert.deepEqual(churn.map(row => [row.timeouts, row.stops, row.sendBacks]), [[2, 0, 1], [0, 1, 0], [1, 0, 1]]);
    // /metrics reads the same input without the churn fields.
    const plain = board.statsInput();
    assert.ok(plain.runs.every(run => run.kind === undefined && run.timedOut === undefined && run.stopped === undefined) && plain.reviews.every(review => review.sendBack === undefined));
    // The rework classification splits the rework spend by why each run happened.
    assert.deepEqual(alphaEarly.reworkByKind, { send_back: 3 });
    assert.deepEqual(alphaLate.reworkByKind, { ci_fix: 0.5 });
    assert.deepEqual(beta.reworkByKind, { rerun: 1 });
    // Reason keywords come from the reviewer's reason and its requested changes.
    assert.deepEqual(alphaEarly.sendBackReasons, { verification: 1, visual: 1, writeup: 0, code: 1 });
    assert.deepEqual(beta.sendBackReasons, { verification: 0, visual: 0, writeup: 1, code: 0 });
    assert.deepEqual(alphaEarly.topCards.map(card => [card.title, card.runs, card.attempts]), [["Flaky login", 2, 3], ["Tidy header", 2, 2]]);

    const betaOnly = buildStats(board.statsInput({ churn: true }), { days: null, repo: "/code/beta", now: Date.parse("2026-03-12T00:00:00.000Z") }).churn;
    assert.deepEqual(betaOnly.map(row => row.repo), ["/code/beta"]);

    // When the rerun cannot start, handOffSendBack rewrites the details prefix; the send-back and its reasons still count.
    board.handOffSendBack("b1-1", "no rerun could be started");
    assert.match((db.prepare("SELECT details FROM auto_review_jobs WHERE runId='b1-1'").get() as { details: string }).details, /^Agent requested changes, but the rerun could not start: /);
    assert.deepEqual(buildStats(board.statsInput({ churn: true }), { days: null, repo: null, now: Date.parse("2026-03-12T00:00:00.000Z") }).churn, churn);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("send-back reasons are matched by keyword, and anything unmatched counts as code", () => {
  assert.deepEqual(classifySendBack("Run the tests and attach evidence"), ["verification"]);
  assert.deepEqual(classifySendBack("The layout breaks on an iOS device"), ["visual"]);
  assert.deepEqual(classifySendBack("Rewrite the PR body"), ["writeup"]);
  assert.deepEqual(classifySendBack("Rename the variable"), ["code"]);
  assert.deepEqual(classifySendBack("The handler throws; add a test"), ["verification", "code"]);
});

test("weeks start on Monday in UTC", () => {
  assert.equal(weekKey(Date.parse("2026-03-09T00:00:00.000Z")), "2026-03-09");
  assert.equal(weekKey(Date.parse("2026-03-15T23:59:00.000Z")), "2026-03-09");
  assert.equal(weekKey(Date.parse("2026-03-08T23:59:00.000Z")), "2026-03-02");
});

// Real time, even while a test mocks the worker's timers.
const realSetTimeout = setTimeout;
const waitFor = async (check: () => boolean) => {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await new Promise(resolve => realSetTimeout(resolve, 20));
  }
};
/** A board and worker whose fake Pi writes `stderr`, marks that it did, then hangs until killed. */
function workerFixture(stderr: string) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-churn-worker-"));
  const repo = join(dir, "repo"), fakePi = join(dir, "pi-fake"), marker = join(dir, "wrote-stderr");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' 'fixture diagnostic' '${stderr}' >&2\ntouch '${marker}'\nexec sleep 30\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), fakePi);
  const card = board.createCard({ title: "Hangs", body: "", repo });
  board.setStatus(card.id, "ready");
  const churn = () => buildStats(board.statsInput({ churn: true }), { days: null, repo: null }).churn[0];
  // The shim can add diagnostics before Pi's stderr. Both lines must still be in stderr, outside the worker's reason.
  const assertStderr = (error: string | null) => assert.deepEqual(error?.split("; stderr: ")[1]?.split("\n").slice(-2), ["fixture diagnostic", stderr]);
  return { board, worker, card, marker, churn, assertStderr, cleanup: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a run killed at the run timeout counts as a timeout, though its stderr names a provider error", async () => {
  const f = workerFixture("overloaded [rate-limit: The provider is rate limiting requests]; Pi exited (0); settled");
  // The worker's deadline timer is mocked and reaches the deadline only once Pi has written its stderr, so a slow start
  // (seconds on a Windows runner) cannot beat it. The shim's own deadline, an hour of real time away, never fires.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const runTimeoutMs = 60 * 60_000;
    f.worker.timing = { runTimeoutMs, wrapUpLeadMs: 5 * 60_000 };
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => existsSync(f.marker));
    mock.timers.tick(runTimeoutMs);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    const finished = f.board.getRun(run.id)!;
    assert.match(finished.error ?? "", /Topiary sent SIGTERM: 60-minute run timeout/);
    f.assertStderr(finished.error);
    assert.deepEqual([f.churn().timeouts, f.churn().stops], [1, 0]);
  } finally { mock.timers.reset(); f.cleanup(); }
});

test("a run the operator stopped counts as stopped, though its stderr names a run timeout", async () => {
  const f = workerFixture("Pi exited (null); Topiary sent SIGTERM: 60-minute run timeout");
  try {
    const run = f.worker.start(f.board.getCard(f.card.id)!);
    await waitFor(() => existsSync(f.marker));
    f.worker.stop(run.id);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    const finished = f.board.getRun(run.id)!;
    f.assertStderr(finished.error);
    assert.deepEqual([f.churn().timeouts, f.churn().stops], [0, 1]);
  } finally { f.cleanup(); }
});
