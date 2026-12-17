// The lifecycle owner, server/lifecycle.ts: its stage derivation, its operation slot, and the model check of
// docs/lifecycle.md ("Rules" and "Model check"). c5 checks `deriveStage` against Board through every review row.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { decide, deriveStage, Lifecycle, LifecycleRefusal, logAfterCommit, readFacts, releaseSlot, slotDecision, slotPolicy, transaction, transitions, type Facts, type LifecycleEvent, type Operation, type OperationKind, type Slot } from "../server/lifecycle.js";
import type { CardStatus } from "../shared/wire.js";

const kinds = Object.keys(slotPolicy) as OperationKind[];

// ---- Stage derivation ----

const review: Facts = {
  now: "2026-01-01T00:00:00.000Z", status: "review", autoRetryAt: null,
  pr: { state: null, checks: null, ciPending: false, pushedRunId: null, overrideUrl: null, threads: 0, number: null, closedNumber: null, pushedHead: null, generation: 0, mergeUnproven: false },
  board: { integration: "local", autoReviewEnabled: false, autoReviewEnabledAt: null, remoteUrl: null },
  run: { id: "run-1", status: "review", finishedAt: "2025-12-31T00:00:00.000Z", changedFiles: 1, attempt: 1, startedBy: "manual" },
  approval: null, externalIntegration: false, mergeFailure: false, feedback: null, requestedChanges: false, draftComments: false, hotspotCard: false, personChecksOpen: false, queued: null, hold: null,
  autoRetries: 0, previousRun: null, waitingOn: [], mergeUnsettled: false, merging: false,
};
/** A person's start with every limit free, for tests of the slot and the table rather than the claim's checks. */
const claim = { type: "claim", kind: "person", runId: "claimed-run", limits: { board: null, machine: null, pickupBlocked: false } } as const;

test("deriveStage: the top-level stage comes from the card status alone", () => {
  const rows: [Partial<Facts>, string][] = [
    [{ status: "triage" }, "triage"],
    [{ status: "ready" }, "ready"],
    [{ status: "ready", autoRetryAt: "2025-12-31T23:00:00.000Z" }, "ready"],
    [{ status: "ready", autoRetryAt: "2026-01-01T01:00:00.000Z" }, "ready.backoff"],
    [{ status: "running" }, "running"],
    [{ status: "interrupted" }, "interrupted"],
    // The latest run still in review does not override a Failed card.
    [{ status: "failed" }, "failed"],
    [{ status: "done", approval: "merged" }, "done.merged_local"],
    [{ status: "done", approval: "merged", externalIntegration: true }, "done.merged_external"],
    [{ status: "done", externalIntegration: true }, "done.merged_external"],
    [{ status: "done" }, "done.closed"],
    [{ status: "archived", approval: "merged" }, "archived"],
  ];
  assert.deepEqual(rows.map(([facts]) => deriveStage({ ...review, ...facts }).stage), rows.map(([, stage]) => stage));
});

test("deriveStage: review sub-stages and the refinements of no wait", () => {
  const enabled = { integration: "local" as const, autoReviewEnabled: true, autoReviewEnabledAt: "2025-01-01T00:00:00.000Z", remoteUrl: null };
  const rows: [Partial<Facts>, string][] = [
    [{ job: { state: "running", changes: "", handoff: "", requeued: 0, retry: "" } }, "review.agent_reviewing"],
    [{ board: enabled }, "review.agent_review_queued"],
    // A person's PR Approve in progress takes the card out of the review queue.
    [{ board: enabled, hold: "push" }, "review.pushing"],
    // A person's Review again on the pushed hand-off PR queues the agent review again.
    [{ board: { ...enabled, integration: "github-pr" }, pr: { ...review.pr, state: "OPEN", pushedRunId: "run-1" }, job: { state: "needs_human", changes: "", handoff: "Check", requeued: 1, retry: "{}" } }, "review.agent_review_queued"],
    [{ board: { ...enabled, integration: "github-pr" }, pr: { ...review.pr, state: "OPEN", pushedRunId: "run-1" }, job: { state: "needs_human", changes: "", handoff: "Check", requeued: 1, retry: "" } }, "review.person"],
    [{ board: { ...enabled, integration: "github-pr" }, pr: { ...review.pr, state: "MERGED" } }, "review.github"],
    [{ board: { ...enabled, integration: "github-pr", autoReviewEnabled: false }, pr: { ...review.pr, state: "OPEN", pushedRunId: "run-1" }, feedback: "conflict" }, "review.ci_fix"],
    [{ requestedChanges: true, queued: { untilSlot: true, kind: "requested-changes" } }, "review.rerun_queued"],
    [{ approval: "pending", mergeFailure: true }, "review.approving"],
    // Approve holds the card before it records its approval.
    [{ hold: "approve", mergeFailure: true }, "review.approving"],
    [{ board: enabled, hold: "approve" }, "review.approving"],
    [{ hold: "push", feedback: "push" }, "review.pushing"],
    [{ feedback: "commit", mergeFailure: true }, "review.hook_fix_queued"],
    [{ mergeFailure: true }, "review.merge_conflict"],
    // P6: a merge GitHub sync could not tie to a run is the person's, not GitHub's.
    [{ board: { ...enabled, integration: "github-pr" }, pr: { ...review.pr, state: "MERGED", mergeUnproven: true } }, "review.merged_unproven"],
    [{}, "review.person"],
    // A Review card whose latest run is not in review gets no wait, so it is the person's turn.
    [{ run: { ...review.run!, status: "failed" }, board: enabled }, "review.person"],
  ];
  assert.deepEqual(rows.map(([facts]) => deriveStage({ ...review, ...facts }).stage), rows.map(([, stage]) => stage));
});

test("decide: P1 refuses a person's move while the latest run's agent review runs, even where an open PR keeps the stage review.github", () => {
  const job = { state: "running" as const, changes: "", handoff: "", requeued: 0, retry: "" };
  const pushed: Facts = { ...review, board: { ...review.board!, integration: "github-pr" }, pr: { ...review.pr, state: "OPEN", checks: "passing", pushedRunId: "run-1" }, job };
  for (const facts of [{ ...review, job }, pushed]) for (const event of [{ type: "close" }, { type: "move-to-ready" }] as const)
    assert.deepEqual(decide(facts, event).refusal, "Agent review is in progress; wait for its result", `${event.type} from ${decide(facts, event).stage}`);
  assert.equal(deriveStage(pushed).stage, "review.github");
  // The verdict frees the card.
  assert.equal(decide({ ...pushed, job: { ...job, state: "needs_human" } }, { type: "close" }).row?.id, "L4");
});

/** A board with one card, closed when `use` returns. */
async function withCard(use: (board: Board, cardId: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "topiary-lifecycle-")), board = new Board(join(dir, "board.sqlite"));
  try {
    board.addRepo("/lifecycle", false);
    await use(board, board.createCard({ repo: "/lifecycle", title: "lifecycle", body: "" }).id);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readFacts: tells the Done stages apart from stored merges", () => withCard((board, cardId) => {
  const stage = () => deriveStage(readFacts(board.sqlite, cardId)!).stage;
  assert.equal(stage(), "triage");
  board.setStatus(cardId, "ready");
  const run = board.claim(cardId, { kind: "person" });
  board.finish(run.id, "review");
  assert.equal(stage(), "review.person");
  board.sqlite.prepare("UPDATE cards SET status='done' WHERE id=?").run(cardId);
  assert.equal(stage(), "done.closed");
  board.sqlite.prepare("INSERT INTO approvals(cardId, runId, candidate, merged) VALUES (?, ?, 'sha', 1)").run(cardId, run.id);
  assert.equal(stage(), "done.merged_local");
  board.sqlite.prepare("INSERT INTO external_integrations(cardId, runId, candidate, mergeCommit, integratedAt) VALUES (?, ?, 'sha', 'merge', 'now')").run(cardId, run.id);
  assert.equal(stage(), "done.merged_external");
  assert.equal(readFacts(board.sqlite, "no-such-card"), undefined);
}));

// ---- The operation slot ----

type Row = NonNullable<ConstructorParameters<typeof Lifecycle>[1]>[number];
/** A transition from the test card's stage that records each write. */
const recording = (event: Row["event"], written: string[], extra: Partial<Row> = {}): Row => ({ id: event, from: ["triage"], event, write: () => { written.push(event); }, ...extra });

test("slot: a held card refuses a second operation and the actions its policy row names", () => withCard((board, cardId) => {
  board.setStatus(cardId, "ready");
  const lifecycle = new Lifecycle(board.sqlite), op = lifecycle.begin(cardId, "push");
  assert.equal(lifecycle.facts(cardId)!.hold, "push");
  assert.equal(op.facts.hold, "push");
  // A start the policy row leaves out is still refused: a card has one slot (N3).
  assert.throws(() => lifecycle.begin(cardId, "cleanup"), LifecycleRefusal);
  assert.throws(() => lifecycle.apply(cardId, claim), /push is in progress on this card, so claim is refused/);
  assert.throws(() => lifecycle.apply(cardId, { type: "request-changes", runId: "run-1", fingerprint: "fp" }), /push is in progress/);
  assert.equal(lifecycle.end(op), true);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
}));

test("slot: every operation's start and outcome go through the transition table, and its end frees the slot", () => withCard((board, cardId) => {
  for (const kind of kinds) {
    // No row: the start and outcome write nothing, and the slot still turns over.
    const plain = new Lifecycle(board.sqlite, []);
    assert.equal(plain.end(plain.begin(cardId, kind)), true);
    assert.equal(plain.facts(cardId)!.hold, null, kind);
    const written: string[] = [];
    const rows = new Lifecycle(board.sqlite, [recording(kind, written), recording(`${kind}.end`, written)]);
    rows.end(rows.begin(cardId, kind));
    assert.deepEqual(written, [kind, `${kind}.end`]);
    // A refused start leaves the slot free.
    const refusedStart = new Lifecycle(board.sqlite, [recording(kind, written, { guard: () => "Refused start" })]);
    assert.throws(() => refusedStart.begin(cardId, kind), /Refused start/);
    assert.equal(refusedStart.facts(cardId)!.hold, null, kind);
    // A refused outcome writes nothing, still frees the slot, and the refusal reaches the caller.
    const refusedOutcome = new Lifecycle(board.sqlite, [recording(`${kind}.end`, written, { guard: () => "Refused outcome" })]);
    const op = refusedOutcome.begin(cardId, kind);
    assert.throws(() => refusedOutcome.end(op), /Refused outcome/);
    assert.equal(refusedOutcome.facts(cardId)!.hold, null, kind);
    // The freed slot takes the next operation.
    assert.throws(() => refusedOutcome.end(refusedOutcome.begin(cardId, kind)), /Refused outcome/);
    assert.equal(refusedOutcome.facts(cardId)!.hold, null, kind);
    assert.deepEqual(written, [kind, `${kind}.end`]);
  }
}));

/** Lets every settled promise run its callbacks, without waiting on the clock. */
const settle = () => new Promise(resolve => setImmediate(resolve));

test("slot: a claim aborts a readiness check and waits for its release; a push waits without aborting it", () => withCard(async (board, cardId) => {
  const written: string[] = [];
  const lifecycle = new Lifecycle(board.sqlite, [recording("claim", written)]);
  const readiness = lifecycle.begin(cardId, "readiness");
  const claimed = lifecycle.applyWhenFree(cardId, claim);
  assert.equal(readiness.signal.aborted, true);
  await settle();
  assert.deepEqual(written, []);
  lifecycle.end(readiness);
  assert.equal(await claimed, "triage");
  assert.deepEqual(written, ["claim"]);
  const check = lifecycle.begin(cardId, "readiness");
  let push: Operation | undefined;
  void lifecycle.beginWhenFree(cardId, "push").then(op => { push = op; });
  await settle();
  assert.deepEqual([check.signal.aborted, push], [false, undefined]);
  lifecycle.end(check);
  await settle();
  assert.equal(push?.kind, "push");
  // An action the holder refuses does not wait.
  await assert.rejects(lifecycle.applyWhenFree(cardId, claim), /push is in progress on this card, so claim is refused/);
  assert.equal(push!.signal.aborted, false);
}));

test("slot: a waiting start checks the slot and begins in one step", () => withCard(async (board, cardId) => {
  const lifecycle = new Lifecycle(board.sqlite);
  // On a free card the push begins at once, so a readiness check right after it is refused.
  const push = lifecycle.beginWhenFree(cardId, "push");
  assert.throws(() => lifecycle.begin(cardId, "readiness"), /push is in progress on this card, so readiness is refused/);
  lifecycle.end(await push);
  // A readiness check ends and a new one takes the slot before the waiting push resumes: the push waits again.
  const first = lifecycle.begin(cardId, "readiness");
  let pushed: Operation | undefined, failed: unknown;
  const waiting = lifecycle.beginWhenFree(cardId, "push").then(op => { pushed = op; }, error => { failed = error; });
  lifecycle.end(first);
  const second = lifecycle.begin(cardId, "readiness");
  await settle();
  assert.deepEqual([pushed, failed], [undefined, undefined]);
  lifecycle.end(second);
  await waiting;
  assert.deepEqual([pushed?.kind, failed], ["push", undefined]);
}));

test("slot: only the operation holding the slot ends it, so a stale outcome writes nothing (N7)", () => withCard((board, cardId) => {
  const written: string[] = [];
  const lifecycle = new Lifecycle(board.sqlite, [recording("readiness.end", written)]);
  const first = lifecycle.begin(cardId, "readiness");
  assert.equal(lifecycle.end(first), true);
  assert.deepEqual(written, ["readiness.end"]);
  // Ended already, with the slot free.
  assert.equal(lifecycle.end(first), false);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
  // Ended already, with a newer holder.
  const second = lifecycle.begin(cardId, "readiness");
  assert.equal(lifecycle.end(first), false);
  // A copy carrying the holder's token is not the holder.
  assert.equal(lifecycle.end({ ...second }), false);
  assert.equal(lifecycle.facts(cardId)!.hold, "readiness");
  assert.deepEqual(written, ["readiness.end"]);
  assert.equal(lifecycle.end(second), true);
  assert.deepEqual(written, ["readiness.end", "readiness.end"]);
}));

test("slot: starts and outcomes never pass through the action paths, and an operation cannot be retargeted (N7)", () => withCard(async (board, cardId) => {
  const written: string[] = [];
  const lifecycle = new Lifecycle(board.sqlite, [recording("readiness", written), recording("readiness.end", written)]);
  for (const type of ["readiness", "readiness.end"]) {
    // A cast stands in for an untyped caller.
    assert.throws(() => lifecycle.apply(cardId, { type } as never), /is not an action/, type);
    await assert.rejects(lifecycle.applyWhenFree(cardId, { type } as never), /is not an action/, type);
  }
  // An action or outcome sent as an operation is refused the same way, before it can wait on or abort a holder.
  for (const kind of ["claim", "readiness.end"]) {
    assert.throws(() => lifecycle.begin(cardId, kind as never), /is not an operation/, kind);
    await assert.rejects(lifecycle.beginWhenFree(cardId, kind as never), /is not an operation/, kind);
  }
  assert.equal(lifecycle.facts(cardId)!.hold, null);
  // A start sent as an action is refused at once, not after waiting out a holder its policy row would make it wait for.
  const update = lifecycle.begin(cardId, "dependent-update");
  let refused: unknown;
  void lifecycle.applyWhenFree(cardId, { type: "push" } as never).catch(error => { refused = error; });
  await settle();
  assert.match(String(refused), /push is not an action/);
  lifecycle.end(update);
  assert.deepEqual(written, []);
  const first = lifecycle.begin(cardId, "readiness");
  lifecycle.end(first);
  const second = lifecycle.begin(cardId, "readiness");
  assert.throws(() => Object.assign(first, { token: second.token }), TypeError);
  assert.throws(() => Object.assign(second, { token: 99 }), TypeError);
  assert.equal(lifecycle.end(first), false);
  assert.equal(lifecycle.end(second), true);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
  assert.deepEqual(written, ["readiness", "readiness.end", "readiness", "readiness.end"]);
}));

test("slot: a start's write cannot begin another operation on the card, so the slot never holds two tokens (N3)", () => withCard((board, cardId) => {
  const refused: string[] = [];
  const reenter = (catching: boolean): Row => ({ id: "readiness", from: ["triage"], event: "readiness", write: () => {
    try { lifecycle.begin(cardId, "push"); } catch (error) { if (!catching) throw error; refused.push(String(error)); }
  } });
  let lifecycle = new Lifecycle(board.sqlite, [reenter(false)]);
  // The inner refusal rolls the start back, and the refused start leaves the slot free.
  assert.throws(() => lifecycle.begin(cardId, "readiness"), /already changing this card/);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
  // A write that swallows the refusal still leaves one holder, the outer start.
  lifecycle = new Lifecycle(board.sqlite, [reenter(true)]);
  const op = lifecycle.begin(cardId, "readiness");
  assert.match(refused[0], /already changing this card/);
  assert.equal(lifecycle.facts(cardId)!.hold, "readiness");
  assert.equal(lifecycle.end(op), true);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
}));

test("slot: an outcome's write cannot end its operation again or take the slot it is about to free (N7)", () => withCard((board, cardId) => {
  const written: string[] = [], refused: string[] = [], holds: (string | null)[] = [];
  let op: Operation | undefined;
  const lifecycle = new Lifecycle(board.sqlite, [{ id: "readiness.end", from: ["triage"], event: "readiness.end", write: () => {
    written.push("readiness.end");
    for (const reenter of [() => lifecycle.end(op!), () => lifecycle.begin(cardId, "readiness")]) {
      try { reenter(); } catch (error) { refused.push(String(error)); }
      // The refused call leaves the slot with the operation still ending.
      holds.push(lifecycle.facts(cardId)!.hold);
    }
  } }]);
  op = lifecycle.begin(cardId, "readiness");
  assert.equal(lifecycle.end(op), true);
  assert.deepEqual(written, ["readiness.end"]);
  assert.equal(refused.length, 2);
  for (const message of refused) assert.match(message, /already changing this card/);
  assert.deepEqual(holds, ["readiness", "readiness"]);
  assert.equal(lifecycle.facts(cardId)!.hold, null);
  // An action applied from inside a write is refused the same way.
  const nested = new Lifecycle(board.sqlite, [{ id: "claim", from: ["triage"], event: "claim", write: () => { nested.apply(cardId, claim); } }]);
  assert.throws(() => nested.apply(cardId, claim), /already changing this card/);
  // An action the hold lets through cannot end the holder from its write: the slot stays held and its own end still frees it.
  let approve: Operation | undefined;
  const ending = new Lifecycle(board.sqlite, [{ id: "override", from: ["triage"], event: "override", write: () => { ending.end(approve!); } }]);
  approve = ending.begin(cardId, "approve");
  assert.throws(() => ending.apply(cardId, { type: "override", number: null, url: null }), /already changing this card/);
  assert.equal(ending.facts(cardId)!.hold, "approve");
  assert.equal(ending.end(approve), true);
  assert.equal(ending.facts(cardId)!.hold, null);
}));

test("apply: a writer must finish inside its transaction, so a promise-returning one is refused (N6)", () => withCard((board, cardId) => {
  const move = (db: typeof board.sqlite) => { db.prepare("UPDATE cards SET status='ready' WHERE id=?").run(cardId); };
  // @ts-expect-error An async writer would resume after the transaction commits.
  const typed: Row = { id: "T1", from: ["triage"], event: "move-to-ready", write: async (db: typeof board.sqlite) => move(db), reason: () => "Moved" };
  // A cast stands in for an untyped caller: the write's synchronous part rolls back.
  assert.throws(() => new Lifecycle(board.sqlite, [typed]).apply(cardId, { type: "move-to-ready" }), /T1 returned a promise/);
  assert.equal(board.getCard(cardId)!.status, "triage");
}));

test("apply: an action needs a row, and a guard refuses before anything is written", () => withCard((board, cardId) => {
  const written: string[] = [];
  assert.throws(() => new Lifecycle(board.sqlite, []).apply(cardId, { type: "override", number: null, url: null }), /No override from triage/);
  assert.throws(() => new Lifecycle(board.sqlite).apply(cardId, claim), /Move this card to Ready before starting a run/, "a refused claim names what to do");
  assert.throws(() => new Lifecycle(board.sqlite, [recording("claim", written, { guard: () => "Not now" })]).apply(cardId, claim), /Not now/);
  assert.deepEqual(written, []);
}));

test("apply: every status change a transition writes needs a reason, or the transaction rolls back (N6)", () => withCard((board, cardId) => {
  const dependency = board.createCard({ repo: "/lifecycle", title: "dependency", body: "" }).id;
  const statuses = () => [board.getCard(cardId)!.status, board.getCard(dependency)!.status];
  const moves = () => [cardId, dependency].map(id => board.listCardEvents(id).filter(event => event.toStatus).length);
  const before = moves();
  const move = (ids: string[], status: string) => (db: typeof board.sqlite): undefined => { for (const id of ids) db.prepare("UPDATE cards SET status=? WHERE id=?").run(status, id); };
  const lifecycle = (write: Row["write"], reason?: Row["reason"]) => new Lifecycle(board.sqlite, [{ id: "T1", from: ["triage"], event: "move-to-ready", write, reason }]);
  const moveToReady = { type: "move-to-ready" } as const;
  // A dependency moved in the same transaction, while the card itself stays put.
  assert.throws(() => lifecycle(move([dependency], "ready")).apply(cardId, moveToReady), /T1 changes a card's status without a reason/);
  // The card leaves its status and comes back, so its final status is unchanged.
  assert.throws(() => lifecycle(db => { move([cardId], "ready")(db); move([cardId], "triage")(db); }).apply(cardId, moveToReady), /without a reason/);
  // A blank reason, by JavaScript's whitespace rule: SQLite's trim keeps tabs and newlines.
  assert.throws(() => lifecycle(move([cardId, dependency], "ready"), () => " \t\n ").apply(cardId, moveToReady), /without a reason/);
  // A blank reason the write set itself, with no transition reason to fall back on.
  const explain = (id: string, status: string, reason: string) => (db: typeof board.sqlite): undefined => {
    move([id], status)(db);
    db.prepare("UPDATE card_events SET reason=? WHERE id=(SELECT MAX(id) FROM card_events WHERE cardId=?)").run(reason, id);
  };
  assert.throws(() => lifecycle(explain(cardId, "ready", "\t\n")).apply(cardId, moveToReady), /without a reason/);
  assert.deepEqual(statuses(), ["triage", "triage"]);
  assert.deepEqual(moves(), before);
  // A reason the write set stays; a blank one, set or not, takes the transition's.
  const write = (db: typeof board.sqlite): undefined => { explain(cardId, "ready", "The writer's own reason")(db); explain(dependency, "ready", "\t\n")(db); };
  assert.equal(lifecycle(write, () => "Moved with its dependency").apply(cardId, moveToReady), "ready");
  assert.deepEqual(statuses(), ["ready", "ready"]);
  assert.deepEqual([cardId, dependency].map(id => board.listCardEvents(id).at(-1)!.reason), ["The writer's own reason", "Moved with its dependency"]);
}));

test("transaction: log lines wait for the outermost commit, and a rollback drops only the lines its part wrote", () => withCard(board => {
  const db = board.sqlite, logged = mock.method(console, "log", () => {});
  try {
    transaction(db, () => {
      logAfterCommit(db, "outer");
      assert.throws(() => transaction(db, () => { logAfterCommit(db, "inner"); throw new Error("refused"); }), /refused/);
      transaction(db, () => logAfterCommit(db, "kept"));
      assert.deepEqual(logged.mock.calls, [], "nothing prints before the outermost commit");
    });
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [["outer"], ["kept"]]);
    assert.throws(() => transaction(db, () => { logAfterCommit(db, "rolled back"); throw new Error("refused"); }), /refused/);
    logAfterCommit(db, "outside");
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [["outer"], ["kept"], ["outside"]]);
  } finally { logged.mock.restore(); }
}));

// ---- Model check ----

type Step<S> = { label: string; fair: boolean; to: S };
type Model<S> = { initial: S; key: (state: S) => string; steps: (state: S) => Step<S>[] };
type Graph<S> = { states: S[]; keys: string[]; edges: { label: string; fair: boolean; to: number }[][] };

function explore<S>(model: Model<S>, stop?: (state: S) => boolean): Graph<S> {
  const graph: Graph<S> = { states: [], keys: [], edges: [] }, index = new Map<string, number>();
  const visit = (state: S) => {
    const key = model.key(state);
    let at = index.get(key);
    if (at === undefined) {
      at = graph.states.length;
      index.set(key, at);
      graph.states.push(state);
      graph.keys.push(key);
      graph.edges.push([]);
    }
    return at;
  };
  visit(model.initial);
  for (let at = 0; at < graph.states.length; at++) {
    assert.ok(at < 50_000, "the model's state space is unbounded");
    if (stop?.(graph.states[at])) break;
    graph.edges[at] = model.steps(graph.states[at]).map(step => ({ label: step.label, fair: step.fair, to: visit(step.to) }));
  }
  return graph;
}

/** Strongly connected components of the graph restricted to `inside`, by Tarjan's algorithm. */
function components<S>(graph: Graph<S>, inside: Set<number>): number[][] {
  const order = new Map<number, number>(), low = new Map<number, number>(), stack: number[] = [], onStack = new Set<number>(), found: number[][] = [];
  const strongConnect = (node: number) => {
    order.set(node, order.size);
    low.set(node, order.get(node)!);
    stack.push(node);
    onStack.add(node);
    for (const { to } of graph.edges[node]) {
      if (!inside.has(to)) continue;
      if (!order.has(to)) {
        strongConnect(to);
        low.set(node, Math.min(low.get(node)!, low.get(to)!));
      } else if (onStack.has(to)) low.set(node, Math.min(low.get(node)!, order.get(to)!));
    }
    if (low.get(node) !== order.get(node)) return;
    const component: number[] = [];
    for (let top = stack.pop()!; ; top = stack.pop()!) {
      onStack.delete(top);
      component.push(top);
      if (top === node) break;
    }
    found.push(component);
  };
  for (const node of inside) if (!order.has(node)) strongConnect(node);
  return found;
}

/** An obligation that must eventually hold on fair executions, with the outside action a state may name as its blocker. */
type Goal<S> = { name: string; holds: (state: S) => boolean; blocker?: (state: S) => string | null };
type Failure = { goal: string; kind: "deadlock" | "stall" | "cycle"; state: string };

/**
 * Where a goal can fail forever. Weak fairness covers the fair steps: one enabled in every state of a loop must be
 * taken. A state with no step is a deadlock; a state whose only steps are unfair (a person, GitHub, a restart) may
 * stall there forever. A component passes only when every state in it names an outside blocker.
 */
function liveness<S>(graph: Graph<S>, goals: Goal<S>[]): Failure[] {
  const failures: Failure[] = [];
  for (const goal of goals) {
    const failing = new Set(graph.states.flatMap((state, at) => goal.holds(state) ? [] : [at]));
    for (const component of components(graph, failing)) {
      if (goal.blocker && component.every(at => goal.blocker!(graph.states[at]) !== null)) continue;
      const members = new Set(component), fairAt = (at: number) => new Set(graph.edges[at].filter(edge => edge.fair).map(edge => edge.label));
      const report = (kind: Failure["kind"], at: number) => failures.push({ goal: goal.name, kind, state: graph.keys[at] });
      const dead = component.find(at => graph.edges[at].length === 0), stalled = component.find(at => fairAt(at).size === 0);
      if (dead !== undefined) { report("deadlock", dead); continue; }
      if (stalled !== undefined) { report("stall", stalled); continue; }
      const internal = component.flatMap(at => graph.edges[at].filter(edge => members.has(edge.to)));
      if (internal.length === 0) continue; // every state has a fair step and no step stays: the execution moves on
      const taken = new Set(internal.filter(edge => edge.fair).map(edge => edge.label));
      const alwaysEnabled = component.map(fairAt).reduce((all, labels) => new Set([...all].filter(label => labels.has(label))));
      if (![...alwaysEnabled].some(label => !taken.has(label))) report("cycle", component[0]);
    }
  }
  return failures;
}

// The model: one card, every operation of the policy table, and every action a policy row or transition names. Every
// start, outcome and action goes through `decide` on the real table, and the model applies the effect it has learned
// for the row taken (`effects`). A row it has not learned fails the search, so each m card teaches it the rows it adds.
type CardModel = { status: CardStatus; run: NonNullable<Facts["run"]>["status"] | null; reviewing: boolean; merged: "local" | "external" | null; hotspot: boolean; pending: boolean; draft: boolean; requested: boolean };
const effects: Record<string, (card: CardModel, event: LifecycleEvent) => CardModel> = {
  L1: card => ({ ...card, status: "ready" }),
  L2: card => ({ ...card, status: "triage" }),
  L3: card => ({ ...card, status: "done" }),
  L4: card => ({ ...card, status: "done" }),
  L5: card => ({ ...card, status: "ready" }),
  L6: card => ({ ...card, status: "failed" }),
  // Unmerged work still in Review comes back to Review; anything else goes to Ready.
  "L70, L71": card => ({ ...card, status: card.run === "review" && !card.merged ? "review" : "ready" }),
  L73: card => ({ ...card, status: "archived" }),
  L74: card => ({ ...card, status: "done" }),
  L10: card => ({ ...card, status: "running", run: "running", draft: false, requested: false }),
  // The model's runs fail with no provider error, so none waits out a backoff (L12).
  "L11 to L13": (card, event) => event.type === "finish" ? { ...card, status: event.status, run: event.status } : card,
  // A run cut off while its card is Running: Interrupted when its process may be alive (L17), else Failed (L15, L16).
  "L15 to L17": (card, event) => event.type === "cut-off" ? { ...card, status: event.alive ? "interrupted" : "failed", run: "interrupted" } : card,
  "L28 add": card => ({ ...card, draft: true }),
  "L28 delete": card => ({ ...card, draft: false }),
  L29: card => ({ ...card, draft: false, requested: true }),
  L30: card => ({ ...card, status: "done" }),
  "L31 check": card => card,
  "L31 record": card => ({ ...card, pending: true, merged: null }),
  L33: card => card, // Preparation does not change eligibility for the actions modeled here.
  L34: card => ({ ...card, status: "done", pending: false, merged: "local" }),
  "L35, L36, L38": card => ({ ...card, pending: false }),
  L66: card => card, // This model does not track the PR link.
  // GitHub closing the PR fails a Review card, even one an agent reviews: it is not a person's move.
  "L63, L64": (card, event) => event.type === "observe-pr" && event.pr.state === "CLOSED" && card.status === "review" ? { ...card, status: "failed" } : card,
  "L50 to L53": card => card,
  L52: card => card, // A drafting reservation does not change the card.
  L54: card => card, // The pushed run changes, not the status.
  "L55 to L57": card => card, // No push result or hook refusal supplied in this model.
  L56: card => card,
  "L56 readiness": card => card,
  "L56 readiness outcome": card => card,
  "L27 write": card => card, // The dependent update's hold protects the worktree; its writes follow its release.
  "L72 start": card => card,
  L72: (card, event) => event.type === "publish.end" && event.result && "publish" in event.result
    ? { ...card, status: "review", merged: null } : card,
  P9: card => card, // Recovery records a Review push here; a recovered publish uses L72 under its hold.
  // A proved merge settles the card as its cleanup starts; FinishedWorktrees' cleanup changes nothing.
  L65: (card, event) => event.type === "cleanup" && event.merge ? { ...card, status: "done", merged: "external" } : card,
  "L65 unproven": card => card, // The model does not track the PR link, so the flag is all that changes.
  L43: card => ({ ...card, status: "done", merged: "external" }),
  // PR feedback and its cursors wait for a run or stop one repeating; none moves the card (m6).
  "L58 to L60": card => card,
  "L60, L62": card => card,
  L61: card => card,
  // Agent review jobs (m7): a review starts and ends with its verdict or a restart. The rest change only what the stored
  // job says (a kept or resolved hand-off, a requeue, a local repair merge), never the card.
  L20: card => ({ ...card, reviewing: true }),
  L21: card => card,
  "L22 to L24": card => ({ ...card, reviewing: false }),
  "L22 hand-off": card => card,
  "L25, L26": card => ({ ...card, reviewing: false }),
  L27: card => card,
  "L27 again": card => card,
  "L27 again cancelled": card => card,
  "L55 hand-off": card => card,
  L40: card => card,
  // Queued starts (m8) keep or drop a start, and move no card. Which statuses each intent starts from (P10, G5) is
  // tested on `decide` in lifecycle-m8: modelling the queued intent here multiplies the state space past its bound.
  L7: card => card,
  "L7 defer": card => card,
  L8: card => card,
};
const card = (status: CardStatus, run: CardModel["run"], extra: Partial<CardModel> = {}): CardModel => ({ status, run, reviewing: false, merged: null, hotspot: false, pending: false, draft: false, requested: false, ...extra });
/** A card in each status the moved rows read, as the writers not moved yet (review, merge) leave it. */
const cards: Record<string, CardModel> = {
  triage: card("triage", null), ready: card("ready", null), hotspot: card("ready", null, { hotspot: true }), retried: card("ready", "failed"),
  running: card("running", "running"), interrupted: card("interrupted", "interrupted"), failed: card("failed", "failed"),
  review: card("review", "review"), reviewing: card("review", "review", { reviewing: true }),
  closed: card("done", "review"), merged: card("done", "review", { merged: "local" }), external: card("done", "review", { merged: "external" }),
};
/**
 * Where each operation begins, from the "Taken" column of the plan's Holds table. Until its start has a row (m3 to m9)
 * the model begins it only there, and a waiting start whose card moved on is refused, as the real start will be.
 */
const beginsOn: Record<OperationKind, CardStatus> = { approve: "review", push: "review", readiness: "review", "dependent-update": "review", publish: "done", cleanup: "done" };

const isOperation = (type: string): type is OperationKind => (kinds as string[]).includes(type);
const actionTypes = [...new Set([...kinds.flatMap(kind => Object.keys(slotPolicy[kind])), ...transitions.map(row => row.event)])].filter(type => !isOperation(type) && !type.endsWith(".end"));
/**
 * Every action, with each payload a row tells apart: an interrupted run's process alive or gone, a run ending in Review
 * or Failed, and a cut-off run's process alive or gone. A claim is a person's start with free run slots.
 */
const run = { id: "run-1", attempt: 1, startedBy: "manual" } as const;
const approval = { runId: run.id, candidate: "candidate" };
const payloads: Record<string, LifecycleEvent[]> = {
  comment: [{ type: "comment", draft: { id: "draft", runId: run.id, path: "", line: 0, kind: "context", code: "", body: "review note", fingerprint: "fp", fileLine: null } }],
  "delete-comment": [{ type: "delete-comment", id: "draft" }],
  "request-changes": [{ type: "request-changes", runId: run.id, fingerprint: "fp" }],
  "accept-findings": [{ type: "accept-findings", runId: run.id, changedFiles: 0 }],
  "check-local-approval": [{ type: "check-local-approval", runId: run.id }],
  "record-approval": [{ type: "record-approval", ...approval }],
  "prepare-merge": [{ type: "prepare-merge", ...approval, preparedHead: "merge" }],
  "cancel-approval": [{ type: "cancel-approval", runId: run.id, includePrepared: true }],
  "complete-approval": [{ type: "complete-approval", ...approval }],
  override: [{ type: "override", url: null, number: null }],
  "claim-auto-pr": [{ type: "claim-auto-pr", runId: run.id }],
  "record-pr-push": [{ type: "record-pr-push", runId: run.id, sha: null, head: null, failed: null }],
  "recover-push": [{ type: "recover-push", intentId: "pending-push",
    observation: { kind: "linked", pr: { number: 1, url: "https://github.com/acme/test/pull/1" } } }],
  "hook-refused": [{ type: "hook-refused", source: "push", sha: "", output: "refused" }],
  "merge-unproven": [{ type: "merge-unproven", pr: { number: 1, url: "https://github.com/acme/test/pull/1" }, mergeCommit: "merge", why: "unproven",
    read: { generation: 0, overrideUrl: null, number: null, closedNumber: null, runId: run.id, pushedRunId: null, pushedHead: null } }],
  "external-merge": [{ type: "external-merge", runId: run.id, candidate: "candidate", mergeCommit: "merge" }],
  // Without a sync's read, as Integration's local conflict repair writes them (P5 for these is tested in lifecycle-m6).
  "pr-feedback": [{ type: "pr-feedback", feedback: { source: "ci", head: "head", failures: "lint failed" } }],
  "feedback-cursor": [{ type: "feedback-cursor", cursor: "ciReworkSha", value: "head" }],
  "drop-feedback": [{ type: "drop-feedback", ref: { source: "ci", headSha: "head", runId: run.id, prNumber: null } }],
  "begin-review": [{ type: "begin-review", runId: run.id }],
  "keep-handoff": [{ type: "keep-handoff", runId: run.id, fromRunId: "run-0", fingerprint: "fp", repair: true }],
  // A read that matches the model's card, so the row applies whenever the slot lets it (P5 is tested in lifecycle-m5a).
  "observe-pr": (["OPEN", "CLOSED"] as const).map(state => ({ type: "observe-pr", pr: { number: 1, url: "https://github.com/acme/test/pull/1", state },
    read: { generation: 0, overrideUrl: null, number: null, closedNumber: null, runId: run.id, pushedRunId: null, pushedHead: null } })),
  resolve: [{ type: "resolve", livePid: null }, { type: "resolve", livePid: 1 }],
  claim: [claim],
  "queue-start": [{ type: "queue-start", kind: "send-back", why: "to apply the agent reviewer's requested changes", untilSlot: true }],
  "defer-start": [{ type: "defer-start", why: "from a start queued during the last restart" }],
  finish: (["review", "failed"] as const).map(status => ({ type: "finish", run, status, error: null, failureKind: null, retryable: true, transferRepair: false })),
  "cut-off": [{ type: "cut-off", run, alive: false }, { type: "cut-off", run, alive: true }],
};
const events = actionTypes.flatMap(type => payloads[type] ?? [{ type }]) as LifecycleEvent[];
const labelOf = (event: LifecycleEvent) => event.type === "resolve" && event.livePid !== null ? "resolve-alive"
  : event.type === "finish" ? `finish-${event.status}` : event.type === "observe-pr" ? `observe-${event.pr.state.toLowerCase()}` : event.type === "cut-off" ? `cut-off-${event.alive ? "alive" : "gone"}` : event.type;
/** Run ends follow live runs; Integration sends merge checkpoints only from a local Approve. */
const sent = (state: SlotState, event: LifecycleEvent) => {
  switch (event.type) {
    case "finish": case "cut-off": return state.card.run === "running";
    case "check-local-approval": case "record-approval": case "prepare-merge": case "complete-approval": return state.slot?.kind === "approve";
    case "recover-push": return !state.slot; // A remote observation only settles a leftover intent.
    default: return true;
  }
};

type SlotState = {
  card: CardModel;
  slot?: Slot;
  ops: Record<string, { phase: "idle" | "waiting" | "holding"; token?: number }>;
  /** Actions waiting for the slot (claim and close wait out a readiness check they abort), by label. */
  waiting: string[];
  /** The token of the operation that ended last, whose outcome may still arrive late. */
  stale?: number;
};
type Mutation = { dropRelease?: OperationKind; ignoreToken?: boolean; fairRestart?: boolean };
const idle = { ops: Object.fromEntries(kinds.map(kind => [kind, { phase: "idle" as const }])), waiting: [] };

function slotModel(initial: CardModel, mutation: Mutation = {}, taken = new Set<string>()): Model<SlotState> {
  const facts = (state: SlotState): Facts => ({
    // Agent review is on, so a Review card's review can begin (L20) and its verdict end it.
    ...review, status: state.card.status, board: { ...review.board!, integration: "github-pr", autoReviewEnabled: true, autoReviewEnabledAt: "2025-01-01T00:00:00.000Z" },
    run: state.card.run ? { ...review.run!, status: state.card.run } : undefined,
    job: state.card.reviewing ? { state: "running", changes: "", handoff: "", requeued: 0, retry: "" } : undefined,
    approval: state.card.pending ? "pending" : state.card.merged === "local" ? "merged" : null,
    pendingApproval: state.card.pending ? approval : undefined,
    externalIntegration: state.card.merged === "external", hotspotCard: state.card.hotspot,
    draftComments: state.card.draft, requestedChanges: state.card.requested,
    hold: state.slot?.kind ?? null,
  });
  // A refused event, or a start or outcome with no row, changes no fact. A row taken applies its learned effect.
  const consult = (state: SlotState, event: LifecycleEvent): SlotState => {
    const { row } = decide(facts(state), event);
    if (!row) return state;
    const effect = effects[row.id];
    if (!effect) throw new Error(`teach the model the effect of ${row.id} (${row.event} from ${row.from.join(", ")}) before adding it`);
    taken.add(row.id);
    return { ...state, card: effect(state.card, event) };
  };
  // Lifecycle.end's release, with the mutations a test asks for.
  const release = (slot: Slot | undefined, token: number) =>
    mutation.ignoreToken ? undefined : slot && slot.kind === mutation.dropRelease ? slot : releaseSlot(slot, token);
  const withOp = (state: SlotState, kind: string, op: SlotState["ops"][string]) => ({ ...state, ops: { ...state.ops, [kind]: op } });
  const tokens = (state: SlotState) => [state.slot?.token, ...kinds.map(kind => state.ops[kind].token), state.stale].filter((token): token is number => token !== undefined);
  const take = (state: SlotState, kind: OperationKind): SlotState => {
    // The dependent update names the run it brings up to date, as Integration does.
    const start = { type: kind, ...(kind === "dependent-update" ? { runId: run.id } : {}) };
    if (decide(facts(state), start).refusal) return withOp(state, kind, { phase: "idle" });
    const token = Math.max(0, ...tokens(state)) + 1;
    return withOp({ ...consult(state, start), slot: { kind, token, aborted: false } }, kind, { phase: "holding", token });
  };
  const preempt = (state: SlotState) => ({ ...state, slot: { ...state.slot!, aborted: true } });
  return {
    initial: { ...idle, card: initial },
    // Tokens only matter for equality, so they are renumbered in order of appearance to keep the state space finite.
    key: state => {
      const names = new Map(tokens(state).map(token => [token, 0]));
      [...names.keys()].forEach((token, at) => names.set(token, at + 1));
      return JSON.stringify(state, (name, value) => (name === "token" || name === "stale") && typeof value === "number" ? names.get(value) : value);
    },
    steps: state => {
      const steps: Step<SlotState>[] = [];
      for (const kind of kinds) {
        const op = state.ops[kind], decision = slotDecision(state.slot, kind), here = state.card.status === beginsOn[kind];
        // Starting is a decision (a person, a timer), so it is never forced; finishing and taking a freed slot are Topiary's.
        if (op.phase === "idle" && here) {
          const to = decision === "free" ? take(state, kind) : decision === "refuse" ? state : withOp(decision === "preempt" ? preempt(state) : state, kind, { phase: "waiting" });
          steps.push({ label: `${kind}.begin`, fair: false, to });
        }
        if (op.phase === "waiting" && (decision === "free" || decision === "refuse"))
          steps.push({ label: `${kind}.take`, fair: true, to: decision === "free" && here ? take(state, kind) : withOp(state, kind, { phase: "idle" }) });
        if (op.phase === "holding") {
          const result = kind === "publish" ? { publish: { candidate: "candidate", head: "candidate", remoteUrl: "https://github.com/acme/test", pr: { number: 1, url: "https://github.com/acme/test/pull/1" } } } : undefined;
          steps.push({ label: `${kind}.end`, fair: true, to: { ...withOp({ ...consult(state, { type: `${kind}.end`, result }), slot: release(state.slot, op.token!) }, kind, { phase: "idle" }), stale: op.token } });
        }
      }
      for (const event of events.filter(item => sent(state, item))) {
        const label = labelOf(event), decision = slotDecision(state.slot, event.type), waiting = state.waiting.includes(label);
        if (!waiting) {
          const to = decision === "free" ? consult(state, event) : decision === "refuse" ? state : { ...(decision === "preempt" ? preempt(state) : state), waiting: [...state.waiting, label].sort() };
          steps.push({ label: `${label}.event`, fair: false, to });
        } else if (decision === "free" || decision === "refuse") {
          // `applyWhenFree` applies once the slot lets it, and `apply` checks the slot again: a new holder that refuses it wins.
          const rest = { ...state, waiting: state.waiting.filter(item => item !== label) };
          steps.push({ label: `${label}.retry`, fair: true, to: decision === "free" ? consult(rest, event) : rest });
        }
      }
      if (state.stale !== undefined) steps.push({ label: "late-outcome", fair: false, to: { ...state, slot: release(state.slot, state.stale), stale: undefined } });
      // A restart drops every hold and live operation, and keeps the card. It is not fair: counting it would hide a hold never released.
      steps.push({ label: "restart", fair: !!mutation.fairRestart, to: { ...idle, card: state.card } });
      return steps;
    },
  };
}

/** N3: two holds on one card never overlap, and every operation that thinks it holds the slot does. */
const n3 = (state: SlotState) => {
  const holders = kinds.filter(kind => state.ops[kind].phase === "holding");
  return holders.length <= 1 && holders.every(kind => state.slot?.token === state.ops[kind].token);
};
/** E4, per operation: the hold each operation takes is released. */
const e4: Goal<SlotState>[] = kinds.map(kind => ({ name: `E4 ${kind}`, holds: state => state.slot?.kind !== kind }));
/**
 * N5, per step: only Approve's own checkpoint moves a held card to Done. After that, archive and restore can hide or
 * show the merged card during the optional push, as they can during cleanup, without reopening it.
 */
const n5 = (from: SlotState, to: SlotState, label: string) => {
  // A readiness check and a dependent update protect the worktree, not the card's stage, so N5 leaves them out.
  if (!/\.(event|retry)$/.test(label) || !from.slot || from.slot.kind === "readiness" || from.slot.kind === "dependent-update") return true;
  const approved = from.slot.kind === "approve" && ["done", "archived"].includes(from.card.status);
  if (from.slot.kind === "approve" && label === "complete-approval.event" && to.card.status === "done") return true;
  return from.slot.kind === "cleanup" || approved ? ["done", "archived"].includes(to.card.status) : to.card.status === from.card.status;
};

test("model check: on the current table, holds never overlap (N3), held cards stay put (N5) and every hold is released (E4)", () => {
  // Every row is learned, so the search below can take it.
  assert.deepEqual(transitions.map(row => row.id).filter(id => !(id in effects)), [], "teach the model each row's effect before adding it");
  const taken = new Set<string>();
  for (const [name, initial] of Object.entries(cards)) {
    const graph = explore(slotModel(initial, {}, taken));
    assert.deepEqual(graph.keys.filter((_, at) => !n3(graph.states[at])), [], name);
    assert.deepEqual(graph.edges.flatMap((edges, at) => edges.filter(edge => !n5(graph.states[at], graph.states[edge.to], edge.label)).map(edge => `${graph.keys[at]} ${edge.label}`)), [], name);
    assert.deepEqual(liveness(graph, e4), [], name);
    const statuses = new Set(graph.states.map(state => state.card.status));
    // While an agent review runs, the card waits for the verdict (P1): no person's move takes it. Only GitHub closing its
    // PR fails it (L64), and only a merge found outside Topiary (L43) finishes it, which archive can then hide. Once the
    // verdict or a restart ends the review (L22 to L26), a person's moves take it on. Every card reaches Done, a running
    // one once its run ends or a restart cuts it off.
    const reviewing = new Set(graph.states.filter(state => state.card.reviewing).map(state => state.card.status));
    assert.deepEqual([...reviewing].filter(status => !["archived", "done", "failed", "review"].includes(status)), [], name);
    assert.ok(statuses.has("done"), `${name} reaches Done through a person's moves`);
    if (name === "review") {
      // The policy table drove the search: a claim aborted a readiness check, a push waited on one, and a late outcome arrived beside a newer hold.
      assert.ok(graph.states.some(state => state.slot?.kind === "readiness" && state.slot.aborted && state.waiting.includes("claim")));
      assert.ok(graph.states.some(state => state.slot?.kind === "readiness" && state.ops.push.phase === "waiting"));
      // P12: a claim and Approve wait out a dependent update's write section.
      assert.ok(graph.states.some(state => state.slot?.kind === "dependent-update" && state.waiting.includes("claim") && state.ops.approve.phase === "waiting"));
      assert.ok(graph.states.some(state => state.slot && state.stale !== undefined));
    }
  }
  assert.deepEqual([...taken].sort(), transitions.map(row => row.id).sort(), "the search takes every row");
});

test("model check: a mutation that drops a release fails E4 for that operation", () => {
  for (const kind of kinds) {
    const failures = liveness(explore(slotModel(cards.review, { dropRelease: kind })), e4);
    assert.deepEqual([...new Set(failures.map(failure => failure.goal))], [`E4 ${kind}`], kind);
  }
});

test("model check: a restart counted as fair would hide a dropped release", () => {
  assert.deepEqual(liveness(explore(slotModel(cards.review, { dropRelease: "push", fairRestart: true })), e4), []);
});

test("model check: a stale token's outcome is dropped, so a late outcome never frees a newer hold", () => {
  const invalidSlot = (state: SlotState) => !n3(state);
  const graph = explore(slotModel(cards.review, { ignoreToken: true }), invalidSlot);
  assert.ok(graph.states.some(invalidSlot));
});

// The open m0 question: progress is tracked per operation, terminal deadlocks are reported as well as unfair cycles,
// and a loop only passes when every state in it names an outside blocker.
test("model check: deadlocks, stalls and blocker-less retry loops fail; a loop parked on a named blocker passes", () => {
  type Toy = { at: string };
  const toy = (steps: Record<string, Step<Toy>[]>): Graph<Toy> => explore({ initial: { at: "start" }, key: state => state.at, steps: state => steps[state.at] ?? [] });
  const goal = (blocker?: Goal<Toy>["blocker"]): Goal<Toy>[] => [{ name: "released", holds: state => state.at === "released", blocker }];
  // A hold with no step left at all.
  assert.deepEqual(liveness(toy({ start: [] }), goal()), [{ goal: "released", kind: "deadlock", state: "start" }]);
  // A hold only a person can release: a person may never act.
  assert.deepEqual(liveness(toy({ start: [{ label: "person", fair: false, to: { at: "released" } }] }), goal()), [{ goal: "released", kind: "stall", state: "start" }]);
  // Recovery retrying a failed lookup forever, until GitHub answers.
  const retry = toy({ start: [{ label: "lookup-fails", fair: true, to: { at: "start" } }, { label: "github-answers", fair: false, to: { at: "released" } }] });
  assert.deepEqual(liveness(retry, goal()), [{ goal: "released", kind: "cycle", state: "start" }]);
  assert.deepEqual(liveness(retry, goal(state => state.at === "start" ? "github" : null)), []);
  // A loop that leaves through a fair step passes: weak fairness takes the release eventually.
  const loop = toy({ start: [{ label: "other", fair: true, to: { at: "start" } }, { label: "release", fair: true, to: { at: "released" } }], released: [] });
  assert.deepEqual(liveness(loop, goal()), []);
});
