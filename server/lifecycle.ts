// The one owner of the card, run and pull request lifecycle; see docs/lifecycle.md. It derives a card's stage from
// stored facts, holds each card's one operation slot, and applies events through the transition table. The table is
// empty until m1 moves the first writers here, so today only the stage derivation runs in production.
import type { DatabaseSync } from "node:sqlite";
import type { AutoReviewJob } from "../shared/api.js";
import type { CardStatus, ReviewAction, ReviewWait, Run } from "../shared/wire.js";
import type { CiFeedbackSource, IntegrationMode } from "./board.js";
import { redact } from "./secrets.js";
import { handoffAction } from "../shared/card-state.js";

/** See "Stage derivation". Review sub-stages after `review.rerun_queued` refine "no wait" and leave the wire values alone. */
export type Stage =
  | "triage" | "ready" | "ready.backoff" | "running" | "interrupted" | "failed"
  | "review.agent_reviewing" | "review.agent_review_queued" | "review.github" | "review.ci_fix" | "review.rerun_queued"
  | "review.approving" | "review.pushing" | "review.hook_fix_queued" | "review.merge_conflict" | "review.person"
  | "done.merged_local" | "done.merged_external" | "done.closed" | "archived";

/** Everything `deriveStage` and the guards read about one card. */
export type Facts = {
  /** When the facts were read, so an automatic-retry backoff can pass without a write. */
  now: string;
  status: CardStatus;
  autoRetryAt: string | null;
  /** `threads`: unresolved review threads that alone block the open PR's merge (`prUnresolvedThreads`). */
  pr: { state: "OPEN" | "CLOSED" | "MERGED" | null; checks: string | null; ciPending: boolean; pushedRunId: string | null; overrideUrl: string | null; threads: number };
  /** The card's live board; undefined once the board is archived. */
  board?: { integration: IntegrationMode; autoReviewEnabled: boolean; autoReviewEnabledAt: string | null };
  /** The latest run, the one with the highest attempt. */
  run?: Pick<Run, "id" | "status" | "finishedAt" | "changedFiles">;
  /** The agent review of the latest run. */
  job?: Pick<AutoReviewJob, "state" | "changes" | "handoff" | "requeued" | "retry"> & Partial<Pick<AutoReviewJob, "verdict" | "noVerdict">>;
  /** The card's `approvals` row: in progress (`merged=0`) or merged. */
  approval: "pending" | "merged" | null;
  externalIntegration: boolean;
  mergeFailure: boolean;
  feedback: CiFeedbackSource | null;
  /** Review comments on the latest run. */
  requestedChanges: boolean;
  draftComments: boolean;
  /** The card's `queued_starts` row; `untilSlot` when it waits for a run slot rather than a restart replay. */
  queued: { untilSlot: boolean } | null;
  /** The operation holding the card's slot. Holds live in memory, so `readFacts` leaves this null and `Lifecycle` fills it in. */
  hold: OperationKind | null;
  /**
   * A person's PR Approve is between its checks and its push (`Board.withPullRequestApproval`). Board keeps this in
   * memory until m4a makes it the `push` hold, so `readFacts` leaves it false and Board fills it in.
   */
  approvingPullRequest: boolean;
};
/** What the agent review queue reads about a card's latest run. */
export type ReviewFacts = Pick<Facts, "board" | "run" | "job" | "approval" | "mergeFailure" | "requestedChanges" | "draftComments" | "approvingPullRequest" | "hold">;

/** Approve holds the card or has recorded its approval (`Board.approvalPending`). Board fills the hold from `Board.hold` until m3 moves Approve here. */
const approvalPending = (facts: Pick<Facts, "approval" | "hold">) => facts.approval === "pending" || facts.hold === "approve";

type FactsRow = {
  status: CardStatus; autoRetryAt: string | null; prState: Facts["pr"]["state"]; prChecks: string | null; prCiPending: number; prPushedRunId: string | null; prOverrideUrl: string | null; prUnresolvedThreads: number;
  integration: IntegrationMode | null; autoReviewEnabled: number | null; autoReviewEnabledAt: string | null;
  runId: string | null; runStatus: Run["status"] | null; finishedAt: string | null; changedFiles: number | null;
  jobState: AutoReviewJob["state"] | null; changes: string | null; handoff: string | null; requeued: number | null; retry: string | null; verdict: AutoReviewJob["verdict"] | null; noVerdict: number | null;
  approval: number | null; externalIntegration: number; mergeFailure: number; feedback: CiFeedbackSource | null; requestedChanges: number; draftComments: number; untilSlot: number | null;
};

/** Loads one card's facts in a single query, so a caller inside a transaction reads them consistently. */
export function readFacts(db: DatabaseSync, cardId: string, now = new Date().toISOString()): Facts | undefined {
  const row = db.prepare(`SELECT c.status, c.autoRetryAt, c.prState, c.prChecks, c.prCiPending, c.prPushedRunId, c.prOverrideUrl, c.prUnresolvedThreads,
      b.integration, b.autoReviewEnabled, b.autoReviewEnabledAt,
      r.id AS runId, r.status AS runStatus, r.finishedAt, r.changedFiles,
      j.state AS jobState, j.changes, j.handoff, j.requeued, j.retry, j.verdict, j.noVerdict,
      (SELECT merged FROM approvals WHERE cardId=c.id) AS approval,
      EXISTS (SELECT 1 FROM external_integrations WHERE cardId=c.id) AS externalIntegration,
      EXISTS (SELECT 1 FROM merge_failures WHERE cardId=c.id) AS mergeFailure,
      (SELECT source FROM ci_feedback WHERE cardId=c.id) AS feedback,
      EXISTS (SELECT 1 FROM review_comments WHERE cardId=c.id AND runId=r.id AND state='requested') AS requestedChanges,
      EXISTS (SELECT 1 FROM review_comments WHERE cardId=c.id AND runId=r.id AND state='draft') AS draftComments,
      (SELECT untilSlot FROM queued_starts WHERE cardId=c.id) AS untilSlot
    FROM cards c
    LEFT JOIN boards b ON b.repo=c.repo AND b.archived=0
    LEFT JOIN runs r ON r.id=(SELECT id FROM runs WHERE cardId=c.id ORDER BY attempt DESC LIMIT 1)
    LEFT JOIN auto_review_jobs j ON j.runId=r.id
    WHERE c.id=?`).get(cardId) as FactsRow | undefined;
  if (!row) return undefined;
  return {
    now, status: row.status, autoRetryAt: row.autoRetryAt,
    pr: { state: row.prState, checks: row.prChecks, ciPending: !!row.prCiPending, pushedRunId: row.prPushedRunId, overrideUrl: row.prOverrideUrl, threads: row.prUnresolvedThreads },
    board: row.integration === null ? undefined : { integration: row.integration, autoReviewEnabled: !!row.autoReviewEnabled, autoReviewEnabledAt: row.autoReviewEnabledAt },
    run: row.runId === null ? undefined : { id: row.runId, status: row.runStatus!, finishedAt: row.finishedAt, changedFiles: row.changedFiles },
    job: row.jobState === null ? undefined : { state: row.jobState, changes: row.changes!, handoff: row.handoff!, requeued: row.requeued!, retry: row.retry!, verdict: row.verdict!, noVerdict: row.noVerdict! },
    approval: row.approval === null ? null : row.approval ? "merged" : "pending",
    externalIntegration: !!row.externalIntegration, mergeFailure: !!row.mergeFailure, feedback: row.feedback,
    requestedChanges: !!row.requestedChanges, draftComments: !!row.draftComments,
    queued: row.untilSlot === null ? null : { untilSlot: row.untilSlot === 1 },
    hold: null, approvingPullRequest: false,
  };
}

/** Whether an agent review of the latest run may be queued at all: `awaitsAutoReview` before its job is counted. */
export function reviewable(facts: ReviewFacts): boolean {
  const { board, run } = facts;
  return !!board?.autoReviewEnabled && run?.status === "review" && !!run.finishedAt && !!board.autoReviewEnabledAt && run.finishedAt > board.autoReviewEnabledAt &&
    !facts.approvingPullRequest && !approvalPending(facts) && !facts.mergeFailure && !facts.requestedChanges && !facts.draftComments;
}

/** The latest run finished after agent review was turned on, and nothing (a person, an earlier job) has handled it yet. */
export function awaitsAutoReview(facts: ReviewFacts): boolean {
  return reviewable(facts) && facts.job?.requeued !== 0;
}

/**
 * What the agent reviewer left for a person on a run, or null when it is no handoff. Requested changes stay on the job
 * for a manual retry; handoff text marks them as findings for a person instead of a rerun.
 */
export function handoffText(job: Pick<AutoReviewJob, "state" | "changes" | "handoff"> | undefined): string | null {
  return job?.state === "needs_human" && (job.changes === "" || job.handoff !== "") ? job.handoff || "The agent review did not reach a verdict." : null;
}

/** A card's stage, and the wire values `reviewWait` and `reviewAction` it implies. See "Stage derivation". */
export function deriveStage(facts: Facts): { stage: Stage; wait: ReviewWait | null; action: ReviewAction | null } {
  const wait = reviewWait(facts), action = reviewAction(facts, wait);
  return { stage: topStage(facts, wait), wait, action };
}

function topStage(facts: Facts, wait: ReviewWait | null): Stage {
  switch (facts.status) {
    case "ready": return facts.autoRetryAt !== null && facts.autoRetryAt > facts.now ? "ready.backoff" : "ready";
    case "done": return facts.externalIntegration ? "done.merged_external" : facts.approval === "merged" ? "done.merged_local" : "done.closed";
    case "review": break;
    default: return facts.status;
  }
  if (wait === "agent_review") return facts.job?.state === "running" ? "review.agent_reviewing" : "review.agent_review_queued";
  if (wait) return `review.${wait}`;
  if (approvalPending(facts)) return "review.approving";
  if (facts.hold === "push") return "review.pushing";
  if (facts.feedback === "push" || facts.feedback === "commit") return "review.hook_fix_queued";
  if (facts.mergeFailure) return "review.merge_conflict";
  return "review.person";
}

/** "Review sub-stages today": the base wait, then the rerun override. Anything this does not recognize as someone else's turn is the person's. */
function reviewWait(facts: Facts): ReviewWait | null {
  const { board, run, job } = facts;
  if (facts.status !== "review" || !board || run?.status !== "review") return null;
  const wait = baseWait(facts, board, run);
  // A reviewer send-back, a person's requested changes, or a local conflict repair the run limit refused waits in
  // `queued_starts` for a slot. While the pushed PR waits on GitHub, AutoPickup holds it.
  if (wait === "github") return wait;
  const sentBack = !facts.pr.state && job?.state === "needs_human" && job.changes !== "" && job.handoff === "";
  const localRepair = board.integration !== "github-pr" && facts.feedback === "conflict";
  return (sentBack || localRepair || facts.requestedChanges) && facts.queued?.untilSlot ? "rerun_queued" : wait;
}

function baseWait(facts: Facts, board: NonNullable<Facts["board"]>, run: NonNullable<Facts["run"]>): ReviewWait | null {
  const { pr, feedback } = facts, reviewing = facts.job?.state === "running" || awaitsAutoReview(facts);
  if (board.integration !== "github-pr") return reviewing ? "agent_review" : null;
  // Before a pull request exists, an agent review in progress or queued is the agent's turn, and so is a person's
  // Review again on the hand-off PR opened for this run.
  const retry = pr.state === "OPEN" && pr.pushedRunId === run.id && !!facts.job?.retry;
  if ((!pr.state || retry) && reviewing) return "agent_review";
  if (pr.state === "MERGED") return "github";
  // A PR opened for a reviewer handoff stays the person's turn until they act on it (a newer run replaces it).
  if (pr.state === "OPEN" && pr.pushedRunId === run.id && handoffText(facts.job) !== null) return null;
  // A run newer than the pushed one (a CI fix, a rerun) waits for Approve to push it.
  if (pr.state !== "OPEN" || (!pr.overrideUrl && pr.pushedRunId !== run.id)) return null;
  if (feedback === "conflict" || feedback === "comment") return "ci_fix";
  // Checks pass and only unresolved review threads stop the merge: resolving them is the person's turn.
  if (pr.threads && pr.checks === "passing") return null;
  if (pr.checks !== "failing") return "github";
  return pr.ciPending || feedback === "ci" ? "ci_fix" : null;
}

/** Mirrors when card details offer Approve or Accept findings. */
function reviewAction(facts: Facts, wait: ReviewWait | null): ReviewAction | null {
  const { run, pr, job } = facts;
  if (facts.status !== "review" || wait || run?.status !== "review" || run.changedFiles === null) return null;
  if (approvalPending(facts) || facts.mergeFailure) return null;
  if (run.changedFiles === 0) return "accept_findings";
  if (job && pr.state === "OPEN" && pr.pushedRunId === run.id && handoffText(job) !== null) return handoffAction(job);
  if (pr.state === "OPEN" && (pr.overrideUrl || pr.pushedRunId === run.id) && pr.threads && pr.checks === "passing") return "resolve_threads";
  if (pr.state === "CLOSED" || pr.checks === "failing") return null;
  if (job?.state === "approved") return "agent_approved";
  if (job?.state === "needs_human") return handoffAction(job);
  return "pr_ready";
}

/** The operations that hold a card's one slot while they await, or write Git state outside a transaction. See "Holds". */
export type OperationKind = "approve" | "push" | "publish" | "cleanup" | "readiness" | "dependent-update";
/** The person and agent actions the policy table names. m1 to m9 add each moved writer's events, with their payloads. */
const actions = new Set(["claim", "close", "set-status", "comment", "request-changes", "override", "archive", "reopen"] as const);
type Action = typeof actions extends Set<infer T> ? T : never;
/** An operation's outcome, applied only by `end`. m3 to m9 split it into each kind's outcomes, with their payloads. */
type Outcome = `${OperationKind}.end`;
/** Every input reaches the owner as one of these: an action, an operation's start (its kind), or its outcome. */
export type LifecycleEvent = { type: Action | OperationKind | Outcome };
type EventType = LifecycleEvent["type"];
/** What an event does while another operation holds the card: refused, waits for the release, or aborts the holder and waits. */
type Policy = "refuse" | "wait" | "preempt";

const pushRefuses = { push: "refuse", publish: "refuse", claim: "refuse", close: "refuse", "set-status": "refuse", override: "refuse", comment: "refuse", archive: "refuse", reopen: "refuse", readiness: "refuse", "dependent-update": "refuse" } as const;
/**
 * The policy table of "Holds", as data so the model check reads the same rules. An event the row leaves out goes
 * ahead, except another operation: a card has one slot, so a start the row leaves out is refused (N3).
 */
export const slotPolicy: Record<OperationKind, Partial<Record<EventType, Policy>>> = {
  approve: { claim: "refuse", close: "refuse", "set-status": "refuse", comment: "refuse", "request-changes": "refuse", readiness: "refuse", "dependent-update": "refuse", approve: "refuse" },
  push: pushRefuses,
  publish: pushRefuses,
  cleanup: { reopen: "refuse", claim: "refuse", publish: "refuse", readiness: "refuse", "dependent-update": "refuse", approve: "refuse" },
  readiness: { claim: "preempt", close: "preempt", push: "wait", approve: "wait" },
  "dependent-update": { claim: "wait", approve: "wait", push: "wait" },
};
const operations = new Set(Object.keys(slotPolicy));

/** Who holds a card's slot. `token` tells a current outcome from a stale one (N7). */
export type Slot = { kind: OperationKind; token: number; aborted: boolean };

/** Whether `event` may go ahead while `slot` holds the card, or what the policy table says it does instead. */
export function slotDecision(slot: Slot | undefined, event: EventType): "free" | Policy {
  if (!slot) return "free";
  return slotPolicy[slot.kind][event] ?? (operations.has(event) ? "refuse" : "free");
}

/** The slot after the operation holding `token` ends: free, or unchanged when `token` no longer holds it (N7). */
export function releaseSlot(slot: Slot | undefined, token: number): Slot | undefined {
  return slot?.token === token ? undefined : slot;
}

/** Any value but a promise. A write must finish inside its transaction, and TypeScript lets an async function pass as `() => void`. */
type NotAPromise = null | undefined | string | number | boolean | bigint | symbol | { then?: never };

/** One row of the transition table: `event` on any stage in `from`. See "Transition table". */
type Transition = {
  id: string;
  from: readonly Stage[];
  event: EventType;
  /** Why the event is refused, or null. */
  guard?: (facts: Facts, event: LifecycleEvent) => string | null;
  write: (db: DatabaseSync, cardId: string, facts: Facts, event: LifecycleEvent) => NotAPromise;
  /** The `card_events` reason for every status change the write makes, on any card (N6). */
  reason?: (facts: Facts, event: LifecycleEvent) => string;
};
/** Empty until m1 moves the first writer group here. */
export const transitions: readonly Transition[] = [];

/** A refusal a person or caller can act on: a guard, a held slot, or an action with no transition from the card's stage. */
export class LifecycleRefusal extends Error {}

/** The token for a card's slot, holding what the operation read when it began. Only this object ends the operation. */
export type Operation = { readonly cardId: string; readonly kind: OperationKind; readonly token: number; readonly signal: AbortSignal; readonly facts: Facts };

type Held = { slot: Slot; op: Operation; abort: AbortController; released: Promise<void>; release: () => void };

export class Lifecycle {
  private readonly held = new Map<string, Held>();
  /** Cards whose transition is writing now. A write that reaches the lifecycle for the same card is refused (N3, N7). */
  private readonly writing = new Set<string>();
  private nextToken = 1;
  constructor(private readonly db: DatabaseSync, private readonly table: readonly Transition[] = transitions) {}

  /** The card's facts, with the operation holding its slot; undefined for an unknown card. */
  facts(cardId: string): Facts | undefined {
    const facts = readFacts(this.db, cardId);
    return facts && { ...facts, hold: this.held.get(cardId)?.slot.kind ?? null };
  }

  /**
   * Applies a person's or agent's action in one transaction, with no await, and returns the stage it leaves. A held
   * slot refuses it as the policy table says. Starts and outcomes go through `begin` and `end` only.
   */
  apply(cardId: string, event: { type: Action }): Stage {
    // Types stop a start or an outcome here at compile time; this stops one that a cast or untyped caller lets through.
    if (!actions.has(event.type)) throw new LifecycleRefusal(`${event.type} is not an action; operations start with begin and end with end`);
    return transaction(this.db, () => this.applyNow(cardId, event, "action"));
  }

  /** `apply`, once the slot lets the action go ahead: it waits out, or aborts, a holder the policy table says to. */
  async applyWhenFree(cardId: string, event: { type: Action }): Promise<Stage> {
    if (!actions.has(event.type)) throw new LifecycleRefusal(`${event.type} is not an action; operations start with begin and end with end`);
    return this.whenFree(cardId, event.type, () => this.apply(cardId, event));
  }

  /**
   * Takes the card's slot for an operation, applying the start's transition when the table has one. Throws a refusal
   * when the slot is taken or the start is refused, and the slot stays as it was.
   */
  begin(cardId: string, kind: OperationKind): Operation {
    if (!operations.has(kind)) throw new LifecycleRefusal(`${kind} is not an operation; actions go through apply`);
    this.refuseInsideWrite(cardId, kind);
    const holder = this.held.get(cardId)?.slot, decision = slotDecision(holder, kind);
    if (decision !== "free") throw new LifecycleRefusal(busy(holder!, kind, decision));
    const facts = transaction(this.db, () => {
      this.applyNow(cardId, { type: kind }, "operation");
      return readFacts(this.db, cardId);
    });
    if (!facts) throw new LifecycleRefusal("No such card");
    // Nothing awaits between the check above and this, so no other operation takes the slot in between.
    const slot = { kind, token: this.nextToken++, aborted: false }, abort = new AbortController();
    // Frozen, so no caller can retarget the token at another holder's slot.
    const op: Operation = Object.freeze({ cardId, kind, token: slot.token, signal: abort.signal, facts: Object.freeze({ ...facts, hold: kind }) });
    let release = () => {};
    const released = new Promise<void>(resolve => { release = resolve; });
    this.held.set(cardId, { slot, op, abort, released, release });
    return op;
  }

  /** `begin`, once the slot lets the operation start: it waits out, or aborts, a holder the policy table says to. */
  async beginWhenFree(cardId: string, kind: OperationKind): Promise<Operation> {
    if (!operations.has(kind)) throw new LifecycleRefusal(`${kind} is not an operation; actions go through apply`);
    return this.whenFree(cardId, kind, () => this.begin(cardId, kind));
  }

  /**
   * Applies the operation's outcome and frees its slot. Only the operation that holds the slot ends it: any other,
   * including one that already ended, is dropped and returns false (N7). The slot is freed even when the outcome is
   * refused, and the refusal is thrown.
   */
  end(op: Operation): boolean {
    const held = this.held.get(op.cardId);
    if (held?.op !== op || held.slot.token !== op.token) return false;
    // Refused before the try, so a write that calls `end` cannot free the slot its own operation still holds.
    this.refuseInsideWrite(op.cardId, `${op.kind}.end`);
    try {
      transaction(this.db, () => this.applyNow(op.cardId, { type: `${op.kind}.end` }, "operation"));
    } finally {
      if (!releaseSlot(held.slot, op.token)) {
        this.held.delete(op.cardId);
        held.release();
      }
    }
    return true;
  }

  /** Runs `act` once `event` no longer waits on the slot. The last check and `act` run in one synchronous step. */
  private async whenFree<T>(cardId: string, event: EventType, act: () => T): Promise<T> {
    for (;;) {
      const held = this.held.get(cardId), decision = slotDecision(held?.slot, event);
      if (!held || decision === "free" || decision === "refuse") return act();
      if (decision === "preempt") {
        held.slot.aborted = true;
        held.abort.abort();
      }
      await held.released;
    }
  }

  /** An action without a row is refused; an operation's start or outcome without one writes nothing. */
  private applyNow(cardId: string, event: LifecycleEvent, source: "action" | "operation"): Stage {
    // A start's write that began another operation would take the slot before the outer start sets its holder, and an
    // outcome's write that ended its own operation would write twice. Refuse both, and any action, from inside a write.
    this.refuseInsideWrite(cardId, event.type);
    this.writing.add(cardId);
    try { return this.applyRow(cardId, event, source); }
    finally { this.writing.delete(cardId); }
  }

  private refuseInsideWrite(cardId: string, type: EventType): void {
    if (this.writing.has(cardId)) throw new LifecycleRefusal(`A transition is already changing this card, so ${type} cannot start from inside its write`);
  }

  private applyRow(cardId: string, event: LifecycleEvent, source: "action" | "operation"): Stage {
    const facts = this.facts(cardId);
    if (!facts) throw new LifecycleRefusal("No such card");
    const holder = this.held.get(cardId)?.slot;
    if (source === "action" && holder) {
      const decision = slotDecision(holder, event.type);
      if (decision !== "free") throw new LifecycleRefusal(busy(holder, event.type, decision));
    }
    const { stage } = deriveStage(facts);
    const row = this.table.find(item => item.event === event.type && item.from.includes(stage));
    if (!row) {
      if (source === "action") throw new LifecycleRefusal(`No ${event.type} from ${stage}`);
      return stage;
    }
    const refusal = row.guard?.(facts, event);
    if (refusal) throw new LifecycleRefusal(refusal);
    const { last } = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS last FROM card_events").get() as { last: number };
    // Types refuse an async writer; this catches a cast. Its synchronous part rolls back with the transaction.
    const result: unknown = row.write(this.db, cardId, facts, event);
    if (typeof (result as { then?: unknown } | null)?.then === "function") throw new Error(`${row.id} returned a promise; a write must finish inside its transaction`);
    // N6: the card_status_events trigger records every status change the write made, on any card. Each needs a reason
    // that is not blank by JavaScript's rule (SQLite's trim keeps tabs and newlines), whether the write set it or not.
    const written = this.db.prepare("SELECT id, reason FROM card_events WHERE id>? AND toStatus IS NOT NULL").all(last) as { id: number; reason: string }[];
    const unexplained = written.filter(item => item.reason.trim() === "");
    if (unexplained.length) {
      const reason = redact(row.reason?.(facts, event) ?? "").trim().slice(0, 2000);
      if (!reason) throw new Error(`${row.id} changes a card's status without a reason`);
      for (const { id } of unexplained) this.db.prepare("UPDATE card_events SET reason=? WHERE id=?").run(reason, id);
    }
    return deriveStage(this.facts(cardId)!).stage;
  }
}

function busy(holder: Slot, event: EventType, decision: Policy): string {
  return decision === "refuse" ? `A ${holder.kind} is in progress on this card, so ${event} is refused` : `A ${holder.kind} is in progress on this card; ${event} waits for it to finish`;
}

/** Runs `work` in one BEGIN IMMEDIATE transaction, or in a savepoint inside the caller's. */
function transaction<T>(db: DatabaseSync, work: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT lifecycle" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec(nested ? "RELEASE lifecycle" : "COMMIT");
    return result;
  } catch (error) {
    db.exec(nested ? "ROLLBACK TO lifecycle; RELEASE lifecycle" : "ROLLBACK");
    throw error;
  }
}
