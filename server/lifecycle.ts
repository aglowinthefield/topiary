// The one owner of the card, run and pull request lifecycle; see docs/lifecycle.md. It derives a card's stage from
// stored facts, holds each card's one operation slot, and applies events through the transition table. The table holds
// card creation, a person's moves, run starts and ends, review comments and local approvals (m1 to m3), PR pushes and
// observations (m4, m5a), merge settlement and cleanup (m5b), automatic PR feedback with its cursors (m6), and agent
// review jobs (m7).
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AutoReviewJob, CardRef, ReviewComment } from "../shared/api.js";
import type { CardStatus, ProviderFailureKind, ReviewAction, ReviewWait, Run } from "../shared/wire.js";
import type { Board, CiFeedbackSource, CloseReason, IntegrationMode, StoppedReview } from "./board.js";
import { redact } from "./secrets.js";
import { handoffAction, messageLimit } from "../shared/card-state.js";
import { isProviderFailureKind } from "./provider-failure.js";
import { loopGuards } from "./repo-limits.js";
import { githubRepo, parsePullRequestUrl } from "./github-url.js";

const stages = [
  "triage", "ready", "ready.backoff", "running", "interrupted", "failed",
  "review.agent_reviewing", "review.agent_review_queued", "review.github", "review.ci_fix", "review.rerun_queued",
  "review.approving", "review.pushing", "review.hook_fix_queued", "review.merge_conflict", "review.merged_unproven", "review.person",
  "done.merged_local", "done.merged_external", "done.closed", "archived",
] as const;
/** See "Stage derivation". Review sub-stages after `review.rerun_queued` refine "no wait" and leave the wire values alone. */
export type Stage = typeof stages[number];
const readyStages: Stage[] = ["ready", "ready.backoff"];
const reviewStages = stages.filter(stage => stage.startsWith("review."));
const doneStages = stages.filter(stage => stage.startsWith("done."));

/** Everything `deriveStage` and the guards read about one card. */
export type Facts = {
  /** When the facts were read, so an automatic-retry backoff can pass without a write. */
  now: string;
  status: CardStatus;
  autoRetryAt: string | null;
  /** Automatic retries since the card's last run reached Review (L12). */
  autoRetries: number;
  /**
   * `threads`: unresolved review threads that alone block the open PR's merge (`prUnresolvedThreads`). `closedNumber`
   * is the closed or unproven merged PR the card ran again past, and `generation` moves on with every change to the
   * link (P5). `mergeUnproven`: the PR merged, and GitHub sync could not tie that merge to a run (P6).
   */
  pr: {
    state: "OPEN" | "CLOSED" | "MERGED" | null; checks: string | null; ciPending: boolean; pushedRunId: string | null; overrideUrl: string | null; threads: number;
    number: number | null; closedNumber: number | null; pushedHead: string | null; generation: number; mergeUnproven: boolean;
  };
  /** The card's live board; undefined once the board is archived. */
  board?: { integration: IntegrationMode; autoReviewEnabled: boolean; autoReviewEnabledAt: string | null; remoteUrl: string | null };
  /** The latest run, the one with the highest attempt. */
  run?: Pick<Run, "id" | "status" | "finishedAt" | "changedFiles" | "attempt" | "startedBy">;
  /** The status of the attempt before the latest, or null: a second restart cut-off in a row is not retried (L16). */
  previousRun: Run["status"] | null;
  /** The cards this one depends on that are not Done or archived, oldest first. No run starts while one is left (runs/I1). */
  waitingOn: CardRef[];
  /**
   * The linked PR merged and GitHub sync has not settled that very merge yet. A merge sync
   * found unproven is decided: it waits for a person, who may run the card again.
   */
  mergeUnsettled: boolean;
  /** The agent review of the latest run. */
  job?: Pick<AutoReviewJob, "state" | "changes" | "handoff" | "requeued" | "retry"> & Partial<Pick<AutoReviewJob, "verdict" | "noVerdict">>;
  /** The card's `approvals` row: in progress (`merged=0`) or merged. */
  approval: "pending" | "merged" | null;
  /** The run and candidate an in-progress approval authorized, for matching later checkpoints. */
  pendingApproval?: { runId: string; candidate: string };
  externalIntegration: boolean;
  mergeFailure: boolean;
  feedback: CiFeedbackSource | null;
  /** The stored feedback row itself, which a rework claim must still find (P11). */
  feedbackRef?: FeedbackRef;
  /** Review comments on the latest run. */
  requestedChanges: boolean;
  draftComments: boolean;
  /** Topiary listed conflict hotspot files on the card, so it never goes back to Triage. */
  hotspotCard: boolean;
  /** The latest run's agent review left checks for a person that are not all ticked, so automatic merging waits for them. */
  personChecksOpen: boolean;
  /** The card's `queued_starts` row: `untilSlot` when it waits for a run slot rather than a restart replay, and the intent that queued it (P10). */
  queued: { untilSlot: boolean; kind: QueuedKind } | null;
  /** The operation holding the card's slot, the merge `cleanup` included. Holds live in memory, so `readFacts` leaves this null and `Lifecycle` fills it in. */
  hold: OperationKind | null;
  /** GitHub sync is merging the card's PR (`Board.beginAutoMerge`). Board keeps this in memory, so `readFacts` leaves it false. */
  merging: boolean;
};
/** What the agent review queue reads about a card's latest run. */
export type ReviewFacts = Pick<Facts, "board" | "run" | "job" | "approval" | "mergeFailure" | "requestedChanges" | "draftComments" | "hold"> & { pr: Pick<Facts["pr"], "mergeUnproven"> };

/** Approve holds the card or has recorded its approval (`Board.approvalPending`). */
const approvalPending = (facts: Pick<Facts, "approval" | "hold">) => facts.approval === "pending" || facts.hold === "approve";

type FactsRow = {
  status: CardStatus; autoRetryAt: string | null; autoRetries: number; attempt: number | null; startedBy: Run["startedBy"] | null; previousRun: Run["status"] | null; waitingOn: string; mergeUnsettled: number; prState: Facts["pr"]["state"]; prChecks: string | null; prCiPending: number; prPushedRunId: string | null; prOverrideUrl: string | null; prUnresolvedThreads: number;
  prNumber: number | null; prClosedNumber: number | null; prPushedHead: string | null; linkGeneration: number; prMergeUnproven: number;
  integration: IntegrationMode | null; autoReviewEnabled: number | null; autoReviewEnabledAt: string | null; remoteUrl: string | null;
  runId: string | null; runStatus: Run["status"] | null; finishedAt: string | null; changedFiles: number | null;
  jobState: AutoReviewJob["state"] | null; changes: string | null; handoff: string | null; requeued: number | null; retry: string | null; verdict: AutoReviewJob["verdict"] | null; noVerdict: number | null;
  approval: number | null; approvalRunId: string | null; approvalCandidate: string | null; externalIntegration: number; mergeFailure: number; feedbackRef: string | null; requestedChanges: number; draftComments: number; hotspotCard: number; personChecksOpen: number; untilSlot: number | null; queuedKind: QueuedKind | null;
};

/** Loads one card's facts in a single query, so a caller inside a transaction reads them consistently. */
export function readFacts(db: DatabaseSync, cardId: string, now = new Date().toISOString()): Facts | undefined {
  const row = db.prepare(`SELECT c.status, c.autoRetryAt, c.autoRetries, c.prState, c.prChecks, c.prCiPending, c.prPushedRunId, c.prOverrideUrl, c.prUnresolvedThreads,
      c.prNumber, c.prClosedNumber, c.prPushedHead, c.linkGeneration, c.prMergeUnproven,
      b.integration, b.autoReviewEnabled, b.autoReviewEnabledAt, b.remoteUrl,
      r.id AS runId, r.status AS runStatus, r.finishedAt, r.changedFiles, r.attempt, r.startedBy,
      (SELECT status FROM runs WHERE cardId=c.id ORDER BY attempt DESC LIMIT 1 OFFSET 1) AS previousRun,
      (SELECT json_group_array(json_object('id', p.id, 'title', p.title, 'status', p.status)) FROM (SELECT parent.id, parent.title, parent.status FROM card_dependencies d
        JOIN cards parent ON parent.id=d.dependsOn WHERE d.cardId=c.id AND parent.status NOT IN ('done', 'archived') ORDER BY parent.createdAt, parent.rowid) p) AS waitingOn,
      c.prState='MERGED' AND c.prMergeUnproven=0 AND NOT EXISTS (SELECT 1 FROM approvals WHERE cardId=c.id AND merged=1)
        AND NOT EXISTS (SELECT 1 FROM external_integrations WHERE cardId=c.id AND prNumber=c.prNumber) AS mergeUnsettled,
      j.state AS jobState, j.changes, j.handoff, j.requeued, j.retry, j.verdict, j.noVerdict,
      a.merged AS approval, a.runId AS approvalRunId, a.candidate AS approvalCandidate,
      EXISTS (SELECT 1 FROM external_integrations WHERE cardId=c.id) AS externalIntegration,
      EXISTS (SELECT 1 FROM merge_failures WHERE cardId=c.id) AS mergeFailure,
      (SELECT json_object('source', source, 'headSha', headSha, 'runId', runId, 'prNumber', prNumber) FROM ci_feedback WHERE cardId=c.id) AS feedbackRef,
      EXISTS (SELECT 1 FROM review_comments WHERE cardId=c.id AND runId=r.id AND state='requested') AS requestedChanges,
      EXISTS (SELECT 1 FROM review_comments WHERE cardId=c.id AND runId=r.id AND state='draft') AS draftComments,
      EXISTS (SELECT 1 FROM conflict_hotspot_card_files WHERE cardId=c.id) AS hotspotCard,
      COALESCE(json_array_length(NULLIF(j.humanChecks, '')), 0) > COALESCE(json_array_length(NULLIF(j.humanChecksTicked, '')), 0) AS personChecksOpen,
      q.untilSlot, q.intent AS queuedKind
    FROM cards c
    LEFT JOIN queued_starts q ON q.cardId=c.id
    LEFT JOIN boards b ON b.repo=c.repo AND b.archived=0
    LEFT JOIN runs r ON r.id=(SELECT id FROM runs WHERE cardId=c.id ORDER BY attempt DESC LIMIT 1)
    LEFT JOIN auto_review_jobs j ON j.runId=r.id
    LEFT JOIN approvals a ON a.cardId=c.id
    WHERE c.id=?`).get(cardId) as FactsRow | undefined;
  if (!row) return undefined;
  const feedbackRef = row.feedbackRef === null ? undefined : JSON.parse(row.feedbackRef) as FeedbackRef;
  return {
    now, status: row.status, autoRetryAt: row.autoRetryAt, autoRetries: row.autoRetries,
    pr: {
      state: row.prState, checks: row.prChecks, ciPending: !!row.prCiPending, pushedRunId: row.prPushedRunId, overrideUrl: row.prOverrideUrl, threads: row.prUnresolvedThreads,
      number: row.prNumber, closedNumber: row.prClosedNumber, pushedHead: row.prPushedHead, generation: row.linkGeneration, mergeUnproven: !!row.prMergeUnproven,
    },
    board: row.integration === null ? undefined : { integration: row.integration, autoReviewEnabled: !!row.autoReviewEnabled, autoReviewEnabledAt: row.autoReviewEnabledAt, remoteUrl: row.remoteUrl },
    run: row.runId === null ? undefined : { id: row.runId, status: row.runStatus!, finishedAt: row.finishedAt, changedFiles: row.changedFiles, attempt: row.attempt!, startedBy: row.startedBy! },
    previousRun: row.previousRun, waitingOn: JSON.parse(row.waitingOn) as CardRef[], mergeUnsettled: !!row.mergeUnsettled,
    job: row.jobState === null ? undefined : { state: row.jobState, changes: row.changes!, handoff: row.handoff!, requeued: row.requeued!, retry: row.retry!, verdict: row.verdict!, noVerdict: row.noVerdict! },
    approval: row.approval === null ? null : row.approval ? "merged" : "pending",
    pendingApproval: row.approval === 0 ? { runId: row.approvalRunId!, candidate: row.approvalCandidate! } : undefined,
    externalIntegration: !!row.externalIntegration, mergeFailure: !!row.mergeFailure, feedback: feedbackRef?.source ?? null, feedbackRef,
    requestedChanges: !!row.requestedChanges, draftComments: !!row.draftComments, hotspotCard: !!row.hotspotCard, personChecksOpen: !!row.personChecksOpen,
    queued: row.untilSlot === null ? null : { untilSlot: row.untilSlot === 1, kind: row.queuedKind! },
    hold: null, merging: false,
  };
}

/** Whether an agent review of the latest run may be queued at all: `awaitsAutoReview` before its job is counted. */
export function reviewable(facts: ReviewFacts): boolean {
  const { board, run } = facts;
  return !!board?.autoReviewEnabled && run?.status === "review" && !!run.finishedAt && !!board.autoReviewEnabledAt && run.finishedAt > board.autoReviewEnabledAt &&
    facts.hold !== "push" && facts.hold !== "readiness" && facts.hold !== "dependent-update" && !approvalPending(facts) && !facts.mergeFailure && !facts.requestedChanges && !facts.draftComments &&
    // An unproven merge waits for a person (P6): no paid review, and so no automatic send-back.
    !facts.pr.mergeUnproven;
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
  if (facts.hold === "push") return "review.pushing";
  if (wait === "agent_review") return facts.job?.state === "running" ? "review.agent_reviewing" : "review.agent_review_queued";
  if (wait) return `review.${wait}`;
  if (approvalPending(facts)) return "review.approving";
  if (facts.feedback === "push" || facts.feedback === "commit") return "review.hook_fix_queued";
  if (facts.mergeFailure) return "review.merge_conflict";
  if (facts.pr.mergeUnproven) return "review.merged_unproven";
  return "review.person";
}

/** "Review sub-stages today": the base wait, then the rerun override. Anything this does not recognize as someone else's turn is the person's. */
function reviewWait(facts: Facts): ReviewWait | null {
  const { board, run, job } = facts;
  // A merge sync could not tie to a run is the person's to close or run again, not GitHub's (P6).
  if (facts.status !== "review" || !board || run?.status !== "review" || facts.pr.mergeUnproven) return null;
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
  // So do unticked checks for a person: automatic merging waits for them, and nothing on GitHub moves meanwhile.
  if (facts.personChecksOpen && pr.checks === "passing") return null;
  if (pr.checks !== "failing") return "github";
  return pr.ciPending || feedback === "ci" ? "ci_fix" : null;
}

/** Mirrors when card details offer Approve or Accept report. */
function reviewAction(facts: Facts, wait: ReviewWait | null): ReviewAction | null {
  const { run, pr, job } = facts;
  if (facts.status !== "review" || wait || run?.status !== "review" || run.changedFiles === null) return null;
  if (approvalPending(facts) || facts.mergeFailure || pr.mergeUnproven) return null;
  if (run.changedFiles === 0 && pr.state !== "OPEN") return "accept_findings";
  if (job && pr.state === "OPEN" && pr.pushedRunId === run.id && handoffText(job) !== null) return handoffAction(job);
  if (pr.state === "OPEN" && (pr.overrideUrl || pr.pushedRunId === run.id) && pr.threads && pr.checks === "passing") return "resolve_threads";
  if (pr.state === "OPEN" && (pr.overrideUrl || pr.pushedRunId === run.id) && facts.personChecksOpen && pr.checks === "passing") return "needs_you";
  // No changed files leaves nothing to approve, and the open PR rules out accepting findings.
  if (pr.state === "CLOSED" || pr.checks === "failing" || run.changedFiles === 0) return null;
  if (job?.state === "approved") return "agent_approved";
  if (job?.state === "needs_human") return handoffAction(job);
  return "pr_ready";
}

/** The operations that hold a card's one slot while they await, or write Git state outside a transaction. See "Holds". */
export type OperationKind = "approve" | "push" | "publish" | "cleanup" | "readiness" | "dependent-update";
/** Actions handled by `apply`, including the names used by the slot policy before their writers move here. */
const actions = new Set([
  "claim", "close", "move-to-ready", "move-to-triage", "mark-done", "override", "archive", "restore", "reopen", "resolve", "finish", "cut-off",
  "comment", "delete-comment", "request-changes", "accept-findings", "check-local-approval", "record-approval", "prepare-merge", "cancel-approval", "complete-approval",
  "record-pr-push", "hook-refused", "claim-auto-pr", "recover-push", "observe-pr", "merge-unproven", "external-merge",
  "pr-feedback", "feedback-cursor", "drop-feedback",
  "begin-review", "keep-handoff", "finish-review", "send-back-handoff", "recover-review", "requeue-review", "review-again", "cancel-review-again", "resolve-handoff", "review-merged",
  "queue-start", "defer-start", "cancel-start",
] as const);
type Action = typeof actions extends Set<infer T> ? T : never;
/** An operation's release event, applied only by `end`. */
type Outcome = `${OperationKind}.end`;
type EventType = Action | OperationKind | Outcome;
/** A person's move; `reason` replaces the default text of the status row it writes. */
type Move = { reason?: string };
/**
 * Who asked for a run, one per row of "Start intents". Only pickup starts `auto`. A person's start, requested changes or
 * recovery is by a person: the machine's agent limit never refuses it (runs/I3), and it voids a waiting automatic
 * repair merge. `queued` is a claim that names no intent, as tests make.
 */
type StartKind = "person" | "requested-changes" | "person-recovery" | "pickup" | "hook-fix" | "send-back" | "rework" | "conflict-repair" | "recovery" | "narration-retry" | "restart-retry" | "queued";
/**
 * The intents a `queued_starts` row keeps (P10): a person's start or requested changes during a restart drain or at the
 * run limit, a reviewer send-back or a local conflict repair at the run limit, and a restart's retry of a cut-off run.
 */
export type QueuedKind = Extract<StartKind, "person" | "requested-changes" | "send-back" | "conflict-repair" | "restart-retry">;
/**
 * A start: its kind, and `why`, which finishes its history line "Attempt N started …". `freshSession` and `recoveryOf`
 * give the run its own Pi session instead of resuming the card's. `feedback` is the stored feedback a rework is for (P11).
 * `fromQueue`: the start replays the card's queued row of this kind, which `queuedRefusal` checks again in the claim.
 */
export type StartIntent = { kind: StartKind; why?: string; freshSession?: boolean; recoveryOf?: string | null; feedback?: FeedbackRef; fromQueue?: boolean };
export const byPerson = (kind: StartKind) => kind === "person" || kind === "requested-changes" || kind === "person-recovery";
/**
 * Starts Topiary makes on its own, whatever run came before: what `runs.byPerson=0` records, and so what P13 may treat as
 * Topiary's own CI fix or conflict repair. A narration retry or a restart retry may replay a person's start, and an
 * intent-less claim says nothing, so they count as a person's here; the capacity rules above still read `byPerson`.
 */
const provenAutomatic = (kind: StartKind) => kind === "pickup" || kind === "hook-fix" || kind === "send-back" || kind === "rework" || kind === "conflict-repair" || kind === "recovery";
/**
 * G5 for queued starts: the statuses each queued intent may still start from. A person's start keeps the claim's own
 * statuses; a send-back or conflict repair answers a review, so it ends when the card leaves Review; a restart retry is
 * for its cut-off attempt, so it ends when the card leaves Failed (runs/I4).
 */
const queuedFrom: Record<QueuedKind, readonly CardStatus[]> = {
  person: ["ready", "failed", "review"], "requested-changes": ["ready", "failed", "review"],
  "send-back": ["review"], "conflict-repair": ["review"], "restart-retry": ["failed"],
};
/**
 * P10: why the card's queued start of `kind` may not be claimed now. A wait (`LifecycleRefusal.wait`) keeps the row:
 * unfinished dependencies, or a pushed PR waiting on GitHub (G4), whatever the intent. Anything else means the reason
 * it was queued no longer holds, so the consumer drops it: the row is gone or holds another intent, or the card left
 * the statuses its intent starts from. Every claim deletes the card's row, so a row never outlives the run it was
 * queued after. The queue's consumers check this before any Git work, and the claim checks it again in its transaction.
 */
export function queuedRefusal(facts: Facts, kind: StartKind): string | LifecycleRefusal | null {
  if (facts.queued?.kind !== kind) return "The queued start was cancelled before it could run";
  if (!queuedFrom[facts.queued.kind].includes(facts.status)) return `The card is ${facts.status} now, so the queued start no longer applies`;
  if (facts.waitingOn.length) return new LifecycleRefusal(waitingOnText(facts.waitingOn), true);
  if (deriveStage(facts).stage === "review.github") return new LifecycleRefusal("The pushed pull request is waiting on GitHub; the queued start runs once its checks finish", true);
  return null;
}
/**
 * What the caller found about capacity in the claim's transaction: the board's and the machine's run limits, each as
 * its refusal or null, and whether the board refuses pickup now (pickup off, its daily starts, budget, an integration
 * error or a provider block). The machine's and the board's agent counts are not one card's facts.
 */
type Limits = { board: string | null; machine: string | null; pickupBlocked: boolean };
/** The run a run event ends, as the caller read it: still running. */
type RunRef = Pick<Run, "id" | "attempt" | "startedBy">;
export type PushSource = "operator" | "ci-fix" | "agent-review" | "auto-pull-request";
type PrLink = { number: number; url: string; state?: "OPEN" | "CLOSED" | "MERGED" };
type PushResult = { runId: string; sha: string | null; head: string | null; failed: boolean | null; pr?: PrLink };
type PublishResult = { candidate: string; head: string; remoteUrl: string; intentId?: string; pr: PrLink };
type PushAuthorization = {
  runId: string; remoteUrl: string; candidate: string; approvalCandidate?: string; pushedBy: PushSource;
  expectedHead: string; failedRepair?: boolean | null; previousClosedPr?: number;
};
export type PushIntent = Omit<PushAuthorization, "approvalCandidate" | "failedRepair" | "previousClosedPr"> & {
  id: string; cardId: string; operation: "review-push" | "publish"; approvalCandidate: string | null;
  remoteHead: string | null; moved: number; failedRepair: number | null; previousClosedPr: number | null; note: string | null;
};
type PushObservation = { kind: "linked"; pr: PrLink } | { kind: "park"; note: string } | { kind: "discard"; note: string };
/**
 * What a GitHub sync read about the card's link before it awaited GitHub (P5). An observation applies only while all of
 * it is unchanged: the same PR number gets new heads, so the run and push generation count as much as the link.
 */
export type LinkRead = { generation: number; overrideUrl: string | null; number: number | null; closedNumber: number | null; runId: string | null; pushedRunId: string | null; pushedHead: string | null };
/** What GitHub said about the PR: its URL names the repository. `error` is already redacted or is redacted on write. */
export type PrObservation = PrLink & { state: "OPEN" | "CLOSED" | "MERGED"; headRefOid?: string; isDraft?: boolean; checks?: string | null; error?: string | null; ciPending?: boolean; threads?: number };
export type HookRefusal = { source: "push" | "commit"; sha: string; output: string; pushedBy?: PushSource };
/**
 * A stored `ci_feedback` row as P11 names it: its source and head, the card's latest run when it was stored, and the
 * PR it was judged on. A rework claim takes the row only while the card still stores exactly this one. The PR number,
 * not P5's link generation: a sync records its observation after its send-back, so linking the same PR in that pass
 * would otherwise make the row stale at once.
 */
export type FeedbackRef = { source: CiFeedbackSource; headSha: string; runId: string | null; prNumber: number | null };
/**
 * What GitHub sync sends back for the card's next run: failing CI (L58), a conflict with main (L59), or `/topiary`
 * requests (L60), whose `seen` moves the comment cursor past them. `key` is the conflict's `conflictRepairKey`.
 */
type SendBack = { source: "ci"; head: string; failures: string }
  | { source: "conflict"; head: string; key: string; files: string[]; details: string }
  | { source: "comment"; head: string; requests: string; seen: string };
/** What a GitHub sync read about the card before it awaited GitHub, and the PR it judged (P5). */
export type Observed = { read: LinkRead; pr: PrLink & { headRefOid?: string } };
/** The cursors that keep automatic feedback from repeating: the CI head and conflict key handled (L62), and the comments read (L60). */
type FeedbackCursor = "ciReworkSha" | "conflictRepairKey" | "prCommentsSeen";
type HookResult = HookRefusal & { claim?: EventOf<"claim"> };
/** `merged`: the push found the card's branch PR merged and unsettled, so it pushed nothing and links the card to it. */
type OperationResult = { push: PushResult } | { publish: PublishResult } | { hook: HookResult } | { merged: PrLink };
/**
 * P6, "Merge settlement": what tied a merged PR verified on origin/main to a run. `push`: the PR head is or contains
 * `prPushedHead`. `content`: there is no pushed head, and the card's clean worktree has its `HEAD` inside the PR head.
 */
export type MergeProof = "push" | "content";
/** L65: the merge GitHub sync proved, with what it read about the card before it awaited GitHub and Git (P5). */
type MergeSettlement = { read: LinkRead; pr: PrLink; mergeCommit: string; head: string; proof: MergeProof };
/** `merge`: the cleanup that follows a proved PR merge (L65) settles it as it starts; without one it is `FinishedWorktrees`'. */
type OperationInput = { runId?: string; source?: PushSource; merge?: MergeSettlement };
/** P6: the run a proved merge integrates. A proof by push names the pushed run; a proof by content, the latest run. */
export const integratedRun = (read: Pick<LinkRead, "runId" | "pushedRunId">, proof: MergeProof) => proof === "push" ? read.pushedRunId : read.runId;
/** What each event carries beyond its type. */
type Payloads = {
  "move-to-ready": Move & { fingerprint?: string }; "move-to-triage": Move; "mark-done": Move; reopen: Move;
  close: { closeReason?: CloseReason; note?: string };
  /** The interrupted run's process the caller found still alive, or null once it is gone. */
  resolve: { livePid: number | null };
  /** L10. `runId` names the new run. */
  claim: StartIntent & { runId: string; limits: Limits };
  /**
   * L11 to L13. `error` is already redacted. `retryable` is false for a run Topiary or the operator ended (stop,
   * timeout, protocol failure), whatever provider error came before. `transferRepair` keeps a conflict repair for the
   * retry that takes it over.
   */
  finish: { run: RunRef; status: "review" | "failed"; error: string | null; failureKind: ProviderFailureKind | null; retryable: boolean; transferRepair: boolean };
  /** L15 to L17: a restart cut the run off. `alive`: its Pi process may still be running. */
  "cut-off": { run: RunRef; alive: boolean; note?: string };
  comment: { draft: Omit<ReviewComment, "cardId" | "createdAt" | "state"> };
  "delete-comment": { id: string };
  "request-changes": { runId: string; fingerprint: string };
  "accept-findings": { runId: string; changedFiles: number };
  "check-local-approval": { runId: string };
  "record-approval": { runId: string; candidate: string };
  "prepare-merge": { runId: string; candidate: string; preparedHead: string };
  "cancel-approval": { runId: string; includePrepared: boolean };
  "complete-approval": { runId: string; candidate: string };
  override: { url: string | null; number: number | null };
  "record-pr-push": PushResult;
  "hook-refused": Pick<HookRefusal, "source" | "sha" | "output">;
  "claim-auto-pr": { runId: string };
  "recover-push": { intentId: string; observation: PushObservation };
  /** L63 and L64: a sync result, with what the sync read about the card before it awaited GitHub. */
  "observe-pr": { read: LinkRead; pr: PrObservation };
  /** L65, not proved: the merge on origin/main that no run could be tied to, and why. */
  "merge-unproven": { read: LinkRead; pr: PrLink; mergeCommit: string; why: string };
  /** L43: a local board's card whose latest run `runId` reached main outside Topiary, at `mergeCommit`. */
  "external-merge": { runId: string; candidate: string; mergeCommit: string };
  /**
   * L58 to L60: feedback for the card's next run. A sync passes what it `observed` (P5); Integration's local conflict
   * repair, which holds the card itself, does not.
   */
  "pr-feedback": { observed?: Observed; feedback: SendBack };
  /** L60's first look and L62: a cursor moves without sending anything back. */
  "feedback-cursor": { observed?: Observed; cursor: FeedbackCursor; value: string };
  /** L61 and P11: drops exactly the stored row `ref`, gives back the round it reserved, and notes why when `note` says. */
  /**
   * L61 and P11: drops exactly the row `ref` names, giving back its round. A sync passes what it `observed`, so a drop
   * decided from a read the card has since moved past, or while approve, push or publish holds it, writes nothing (P5).
   */
  "drop-feedback": { observed?: Observed; ref: FeedbackRef; note?: string };
  /** L20: the agent review of run `runId` starts. */
  "begin-review": { runId: string };
  /**
   * L21: run `runId` keeps the hand-off on `fromRunId` at `fingerprint` instead of a review. `repair` is P13's keep: this
   * run is Topiary's own CI fix or conflict repair and the hand-off still waits on a person; otherwise only main moved.
   */
  "keep-handoff": { runId: string; fromRunId: string; fingerprint: string; repair: boolean };
  /** L22 to L24: the review of `runId` ended, with its columns already redacted. */
  "finish-review": { runId: string; outcome: ReviewOutcome };
  /** L22: the reviewer's requested rerun could not start, so the review becomes a hand-off with this text. */
  "send-back-handoff": { runId: string; handoff: string; details: string };
  /** L25, L26: a restart cut off the review of `runId`. */
  "recover-review": { runId: string };
  /** L27: Topiary changed the work of `runId`, so its finished review no longer counts. */
  "requeue-review": { runId: string };
  /** L27 again: a person's Review again of `runId`, repeating `stopped`, its latest review that stopped without a verdict. */
  "review-again": { runId: string; stopped: StoppedReview | null };
  /** L27 again cancelled: the work of `runId` changed before its Review again ran, so the job goes back to the stopped review. */
  "cancel-review-again": { runId: string };
  /** L55: a person's Approve pushed the pull request for the hand-off on `runId`, so it no longer waits. */
  "resolve-handoff": { runId: string };
  /** L40: the agent approval of `runId` merged into local main without Approve. */
  "review-merged": { runId: string };
  /**
   * L7: keep a start for later, with the intent that asked for it (P10): for the next server process to replay
   * (`untilSlot` false), or until a run slot frees. `why` finishes its "Attempt N started …" history line.
   */
  "queue-start": { kind: QueuedKind; why?: string; untilSlot: boolean };
  /** L7: a replayed restart-drain start waits for a slot, keeping its intent; `why` is its history line from now on. */
  "defer-start": { why: string };
  /** L8: drop the card's queued start. */
  "cancel-start": unknown;
} & { [K in OperationKind]: OperationInput } & { [K in Outcome]: { result?: OperationResult } };
type EventOf<T extends EventType> = { type: T } & (T extends keyof Payloads ? Payloads[T] : unknown);
/** Every input reaches the owner as one of these: an action, an operation's start (its kind), or its outcome. */
export type LifecycleEvent = ActionEvent | ({ type: OperationKind } & OperationInput) | { type: Outcome; result?: OperationResult };
type ActionEvent = { [T in Action]: EventOf<T> }[Action];
/** What an event does while another operation holds the card: refused, waits for the release, or aborts the holder and waits. */
type Policy = "refuse" | "wait" | "preempt";

// A sync observation during a push or publish is dropped: the next sync reads the card the operation left (P5).
const pushRefuses = { push: "refuse", publish: "refuse", claim: "refuse", close: "refuse", "move-to-ready": "refuse", "move-to-triage": "refuse", "mark-done": "refuse", override: "refuse", comment: "refuse", "delete-comment": "refuse", "accept-findings": "refuse", "request-changes": "refuse", "record-pr-push": "refuse", "hook-refused": "refuse", "claim-auto-pr": "refuse", "observe-pr": "refuse", archive: "refuse", reopen: "refuse", readiness: "refuse", "dependent-update": "refuse" } as const;
/**
 * The policy table of "Holds", as data so the model check reads the same rules. An event the row leaves out goes
 * ahead, except another operation: a card has one slot, so a start the row leaves out is refused (N3).
 */
export const slotPolicy: Record<OperationKind, Partial<Record<EventType, Policy>>> = {
  approve: { claim: "refuse", close: "refuse", "move-to-ready": "refuse", "move-to-triage": "refuse", "mark-done": "refuse", comment: "refuse", "delete-comment": "refuse", "request-changes": "refuse", "accept-findings": "refuse", "observe-pr": "refuse", readiness: "refuse", "dependent-update": "refuse", approve: "refuse" },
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
type Row<T extends EventType> = {
  id: string;
  from: readonly Stage[];
  event: T;
  /** Why the event is refused, or null; a refusal of its own class (`RunLimitError`) is thrown as it is. */
  guard?(facts: Facts, event: EventOf<T>): string | LifecycleRefusal | null;
  /** `board` holds the writers later subtasks move here; rows call them until then. */
  write(db: DatabaseSync, cardId: string, facts: Facts, event: EventOf<T>, board: Writers): NotAPromise;
  /** The `card_events` reason for every status change the write makes, on any card (N6). */
  reason?(facts: Facts, event: EventOf<T>): string;
};
/** Each row typed by its own event, so a write reads that event's payload. */
type Transition = { [T in EventType]: Row<T> }[EventType];
/** Any table `Lifecycle` runs. Row functions are methods, which compare their parameters both ways, so every typed row widens to this. */
type Table = readonly Row<EventType>[];

/** Refusals every person move shares: the cleanup and approve holds, and a recorded approval. */
function personRefusal(facts: Facts): string | null {
  if (facts.hold === "cleanup") return "Topiary is removing this finished card's worktree; reopen it once that finishes";
  return approvalPending(facts) ? "Approval is in progress; retry Merge into local main, or withdraw the approval" : null;
}
/** P1: a person's move or Close also waits for the latest run's agent review (G1), as a claim does. */
const liveReviewRefusal = (facts: Facts) => facts.job?.state === "running" ? "Agent review is in progress; wait for its result" : null;
const moveGuard = (facts: Facts) => personRefusal(facts) ?? liveReviewRefusal(facts);
/** Draft comments reach Pi only on the diff a person wrote them on (delivery/I2). Without a fingerprint, none can match. */
function refuseOlderDrafts(db: DatabaseSync, cardId: string, runId: string, fingerprint = "", before: string): void {
  if (db.prepare("SELECT 1 FROM review_comments WHERE cardId=? AND runId=? AND fingerprint<>? AND state='draft'").get(cardId, runId, fingerprint))
    throw new LifecycleRefusal(`Remove draft comments on older diffs before ${before}`);
}
const hotspotToTriage = "A conflict hotspot card can't go back to Triage: its file list is fixed once it leaves, and new hotspots go on the next card";
const unstartedToTriage = "Only unstarted Ready cards can move to Triage";
const ranWork = "This card has run work, so Done needs Approve (to merge it) or Close without merging (`topiary close CARD_ID`), which keeps the work and can be reopened";
const moveTo = (status: CardStatus) => (db: DatabaseSync, cardId: string, facts: Facts): undefined => {
  db.prepare("UPDATE cards SET status=?, updatedAt=? WHERE id=?").run(status, facts.now, cardId);
};
/** A Done card whose latest run is still in Review and was never merged: the old status-only Close made these. */
const unmergedReview = (facts: Facts) => facts.run?.status === "review" && facts.approval !== "merged" && !facts.externalIntegration;
const latestReview = (facts: Facts, runId: string) => facts.status === "review" && facts.run?.id === runId && facts.run.status === "review";
const sameApproval = (facts: Facts, event: { runId: string; candidate: string }) =>
  facts.pendingApproval?.runId === event.runId && facts.pendingApproval?.candidate === event.candidate;
const commentRefusal = "Only the latest unapproved review accepts comments";
const requestRefusal = "Only the latest unapproved review can request changes";
const findingsRefusal = "Card changed since review; refresh and try again";
const approvalRefusal = "Only the latest reviewed run can be approved";
const approvalChanged = "Approval state changed";
const changesRequested = "Changes requested; review a new attempt before approving";
const inspectRefusal = "Only a reviewed run can be inspected or approved";

/** General comments have no path and use line 0. A file comment starts at line 1. */
export const reviewCommentInput = (path: string, line: number, body: string) =>
  !!body.trim() && body.length <= messageLimit && path.length <= 1000 && Number.isSafeInteger(line) && (path ? line >= 1 : line === 0);

function validDraft({ path, line, body, code, fileLine }: EventOf<"comment">["draft"]): boolean {
  return reviewCommentInput(path, line, body) && code.length <= 10000 && (path !== "" || !code && fileLine === null) &&
    (fileLine === null || Number.isSafeInteger(fileLine) && fileLine >= 1);
}

/** Why a start is refused while dependencies are unfinished, naming each one (runs/I1). */
function waitingOnText(waiting: readonly CardRef[]): string {
  return `Waiting on ${waiting.length} unfinished card${waiting.length === 1 ? "" : "s"}: ${waiting.map(item => `${item.title} (${item.id}, ${item.status})`).join("; ")}. Start this card after they are Done.`;
}
/**
 * The L10 checks after the stage, in the order the old `Board.claim` made them. Every start claims here, so no run
 * (pickup, Start, a retry, a send-back, a CI fix or a repair) skips the dependency gate (runs/I1), whatever the card's
 * lane or earlier attempts. Unfinished dependencies and a full run limit are refusals that `wait`; the rest drop the start.
 */
function claimRefusal(facts: Facts, event: EventOf<"claim">): string | LifecycleRefusal | null {
  const queued = event.fromQueue ? queuedRefusal(facts, event.kind) : null;
  if (queued) return queued;
  if (facts.waitingOn.length) return new LifecycleRefusal(waitingOnText(facts.waitingOn), true);
  if (approvalPending(facts)) return "Approval is in progress; retry Merge into local main, or withdraw the approval";
  if (facts.mergeUnsettled) return "This pull request has merged; wait for GitHub sync to finish";
  if (facts.merging) return "Topiary is merging this card's pull request; wait for the merge to finish";
  // P6: only a person runs a card again past a merge Topiary could not tie to a run, so a reviewer send-back or CI,
  // hook or conflict rework is refused here, before it could queue. Starts queued earlier were dropped with the flag,
  // and only a person's start queues after it. An intent-less claim is let through, as before m8.
  if (facts.pr.mergeUnproven && !byPerson(event.kind) && event.kind !== "queued") return `Pull request #${facts.pr.number} merged without work Topiary could tie to a run, so only a person may start another attempt`;
  if (event.feedback && !currentFeedback(facts, event.feedback)) return "The feedback this run was for changed before it could start; GitHub sync decides again on its next pass";
  if (facts.job?.state === "running") return "Agent review is in progress; wait for its result before running Pi again";
  if (event.limits.board) return new RunLimitError(event.limits.board);
  if (!byPerson(event.kind) && event.limits.machine) return new RunLimitError(event.limits.machine);
  // ready.backoff is not eligible: pickup waits out an automatic retry's delay.
  if (event.kind === "pickup" && (deriveStage(facts).stage !== "ready" || event.limits.pickupBlocked)) return "Automatic pickup is not eligible for this card";
  return null;
}
/** L10: inserts the next attempt and moves the card to Running. */
function claimRun(db: DatabaseSync, cardId: string, facts: Facts, event: EventOf<"claim">): undefined {
  const attempt = (facts.run?.attempt ?? 0) + 1, runId = event.runId;
  // Later runs resume the session the card's latest run used, which is a fresh one after a recovery or a narration-free retry.
  const latest = db.prepare("SELECT sessionId FROM runs WHERE id=?").get(facts.run?.id ?? "") as { sessionId: string } | undefined;
  const sessionId = event.freshSession || event.recoveryOf ? `topiary-${cardId}-${attempt}` : latest?.sessionId ?? `topiary-${cardId}`;
  db.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, startedBy, recoveryOf, byPerson, turnsIncomplete, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0)")
    .run(runId, cardId, attempt, sessionId, facts.now, event.kind === "pickup" ? "auto" : "manual", event.recoveryOf ?? null, provenAutomatic(event.kind) ? 0 : 1);
  if (facts.feedback === "conflict") {
    if (facts.mergeFailure) {
      handOffFeedback(db, cardId, runId, "conflict");
      db.prepare("UPDATE cards SET conflictRepairRunId=? WHERE id=?").run(runId, cardId);
    } else clearFeedback(db, cardId); // Old dismissal left feedback without diagnostics.
  }
  // P11: a rework takes the very row it was started for here, so no later start takes it again.
  else if (event.feedback) handOffFeedback(db, cardId, runId, event.feedback.source);
  if (event.kind === "hook-fix") db.prepare("INSERT INTO hook_fix_runs(runId) VALUES (?)").run(runId);
  // Any start, manual or automatic, uses up a waiting retry; the retry count stays until a run succeeds.
  db.prepare("UPDATE cards SET status='running', autoRetryAt=NULL, updatedAt=? WHERE id=?").run(facts.now, cardId);
  // Running again after the branch's PR closed unmerged makes work for a new PR, which Approve opens, so the card sets
  // the closed one aside; a closed PR linked by override stays linked. A merge Topiary could not tie to a run (P6) is
  // set aside even when an override links it, since nothing can be pushed to it: the new work needs a new PR.
  const setAside = "prClosedNumber=prNumber, prNumber=NULL, prUrl=NULL, prState=NULL, prChecks=NULL, prError=NULL, prCiPending=0, prUnresolvedThreads=0, prDraft=NULL, prHead=NULL";
  if (facts.pr.mergeUnproven) db.prepare(`UPDATE cards SET ${setAside}, prOverrideUrl=NULL, prMergeUnproven=0 WHERE id=?`).run(cardId);
  else if (facts.pr.state === "CLOSED" && !facts.pr.overrideUrl) db.prepare(`UPDATE cards SET ${setAside} WHERE id=?`).run(cardId);
  // Any run, however started, is the attempt a queued start asked for; it must not start another later.
  db.prepare("DELETE FROM queued_starts WHERE cardId=?").run(cardId);
  // A waiting automatic conflict repair is this run when Topiary started it, and void when a person did.
  if (byPerson(event.kind)) db.prepare("DELETE FROM repair_merges WHERE cardId=? AND runId IS NULL").run(cardId);
  else db.prepare("UPDATE repair_merges SET runId=? WHERE cardId=? AND runId IS NULL").run(runId, cardId);
}

/** Minutes an automatic run that failed on a `transient` or `rate-limit` provider error waits before pickup retries its card. */
const autoRetryDelaysMinutes = loopGuards.autoRetryDelaysMinutes;
/** An automatic run's temporary provider failure (L12 when retries are left). */
function temporaryFailure(facts: Facts, event: EventOf<"finish">): ProviderFailureKind | null {
  const kind = event.status === "failed" && isProviderFailureKind(event.failureKind) ? event.failureKind : null;
  return event.run.startedBy === "auto" && (kind === "transient" || kind === "rate-limit") ? kind : null;
}
/** L12: when the card retries the run, and at which attempt of the retry delays. Null for L11 and L13. */
function autoRetry(facts: Facts, event: EventOf<"finish">): { at: string; retries: number } | null {
  if (!event.retryable || !temporaryFailure(facts, event) || facts.autoRetries >= autoRetryDelaysMinutes.length) return null;
  return { at: new Date(Date.parse(facts.now) + autoRetryDelaysMinutes[facts.autoRetries] * 60_000).toISOString(), retries: facts.autoRetries + 1 };
}
/** The card event a server restart writes when it queues the cut-off run's card to start again: an automatic retry (L15). */
export const restartRetryNote = "The server restarted while Pi was running; its process is gone, so the card was released and will start again";

function writePush(db: DatabaseSync, cardId: string, facts: Facts, result: PushResult): undefined {
  if (facts.run?.id !== result.runId) throw new LifecycleRefusal("The run changed while pushing; refresh the card");
  if (result.pr) {
    const sameMerge = result.pr.state === "MERGED" && db.prepare("SELECT 1 FROM cards WHERE id=? AND prNumber=?").get(cardId, result.pr.number);
    if (facts.mergeUnsettled && !sameMerge) throw new LifecycleRefusal("This pull request has merged; wait for GitHub sync to finish");
    db.prepare("UPDATE cards SET prNumber=?, prUrl=?, prState=?, prChecks=NULL, prError=NULL, prCiPending=0, prUnresolvedThreads=0, prDraft=NULL, prHead=NULL WHERE id=?")
      .run(result.pr.number, result.pr.url, result.pr.state ?? "OPEN", cardId);
    db.prepare("DELETE FROM ci_feedback WHERE cardId=? AND source IN ('push', 'commit')").run(cardId);
    db.prepare("DELETE FROM push_intents WHERE cardId=?").run(cardId);
  }
  db.prepare("UPDATE cards SET prPushedRunId=?, prPushedSha=?, prPushedHead=? WHERE id=?").run(result.runId, result.sha, result.head, cardId);
  if (result.failed !== null) settleRepair(db, cardId, result.runId, result.failed);
}

/**
 * L54: a later run that changed nothing (a CI fix or conflict repair, whoever started it) counts as pushed at the PR head. It keeps the proof of Topiary's earlier push
 * only when that push moved the branch to this exact head (delivery/I5); any other head stays unproven. Card 45e20de0
 * waited on GitHub with an agent-approved PR because the unchanged run dropped that proof.
 */
function writeUnchangedPush(db: DatabaseSync, cardId: string, facts: Facts, result: PushResult): undefined {
  const proved = result.head !== null && !!db.prepare("SELECT 1 FROM cards WHERE id=? AND prPushedSha=?").get(cardId, result.head);
  return writePush(db, cardId, facts, { ...result, sha: result.sha ?? (proved ? result.head : null) });
}

/** What `observe-pr` compares, read from the card's facts. */
function linkRead(facts: Facts): LinkRead {
  const { pr } = facts;
  return { generation: pr.generation, overrideUrl: pr.overrideUrl, number: pr.number, closedNumber: pr.closedNumber, runId: facts.run?.id ?? null, pushedRunId: pr.pushedRunId, pushedHead: pr.pushedHead };
}
const staleObservation = "The card's pull request link, run or push changed since GitHub sync read it; the next sync reads it again";
/**
 * P5: an observation applies only to the card as the sync read it, and to a PR in the repository the card links to now.
 * A push recorded since at exactly the head GitHub reported (an unchanged CI fix the same sync counted as pushed) agrees
 * with what was observed, so it does not make the observation stale.
 */
function observationRefusal(facts: Facts, { read, pr }: { read: LinkRead; pr: PrLink & { headRefOid?: string } }): string | null {
  const now = linkRead(facts), pushedAtObserved = !!pr.headRefOid && now.pushedHead === pr.headRefOid;
  const changed = (Object.keys(now) as (keyof LinkRead)[]).filter(key => now[key] !== read[key]);
  if (changed.some(key => !(pushedAtObserved && (key === "pushedRunId" || key === "pushedHead")))) return staleObservation;
  const expected = (facts.pr.overrideUrl && parsePullRequestUrl(facts.pr.overrideUrl)?.repo) || githubRepo(facts.board?.remoteUrl);
  const observed = parsePullRequestUrl(pr.url)?.repo;
  return expected && observed && expected.toLowerCase() !== observed.toLowerCase() ? staleObservation : null;
}
const closedText = (number: number) => `Pull request #${number} was closed without merging. Reopen it on GitHub, or move the card to Ready for a new attempt, then open a new pull request from it.`;
/** L63, and L64 for a closed PR: records what GitHub said, and fails a Review card whose PR closed. */
function writeObservation(db: DatabaseSync, cardId: string, facts: Facts, pr: PrObservation): undefined {
  // GitHub has confirmed this merge. Neither a stale OPEN poll nor a push in flight can replace it before settlement.
  // An unproven merge (P6) gives way to a new link, which clears it.
  const { changes } = db.prepare(`UPDATE cards SET prMergeUnproven=prMergeUnproven AND prNumber IS ?, prNumber=?, prUrl=?, prState=?, prChecks=?, prError=?, prCiPending=?, prUnresolvedThreads=?, prDraft=?, prHead=? WHERE id=?
    AND (prState IS NOT 'MERGED' OR (?='MERGED' AND prNumber=?) OR (prMergeUnproven=1 AND prNumber IS NOT ?)
      OR EXISTS (SELECT 1 FROM external_integrations WHERE cardId=cards.id AND prNumber=cards.prNumber))`)
    .run(pr.number, pr.number, pr.url, pr.state, pr.checks ?? null, pr.error ? redact(pr.error) : null, pr.ciPending ? 1 : 0, pr.state === "OPEN" ? pr.threads ?? 0 : 0,
      pr.state === "OPEN" && pr.isDraft !== undefined ? Number(pr.isDraft) : null, pr.state === "OPEN" ? pr.headRefOid ?? null : null, cardId, pr.state, pr.number, pr.number);
  // A Failed card's closed PR is recorded and the card keeps its stage.
  if (changes && pr.state === "CLOSED" && facts.status === "review")
    db.prepare("UPDATE cards SET status='failed', prError=?, updatedAt=? WHERE id=?").run(closedText(pr.number), facts.now, cardId);
}

const changedDuringMerge = "Card changed during pull request reconciliation";
/** L65: the merge settles only the card the sync read, while it still waits on that very merge, and names a run (P6). */
function settlementRefusal(facts: Facts, merge: MergeSettlement): string | null {
  if ((facts.status !== "review" && facts.status !== "failed") || !facts.run || approvalPending(facts) || !facts.mergeUnsettled ||
    facts.pr.number !== merge.pr.number || !integratedRun(merge.read, merge.proof) || observationRefusal(facts, merge)) return changedDuringMerge;
  return null;
}
/**
 * L65: records the proved merge and marks the card Done, in the transaction that takes the `cleanup` hold. A latest run
 * newer than the integrated one is named, and the caller skips cleanup.
 */
function writeSettlement(db: DatabaseSync, cardId: string, facts: Facts, merge: MergeSettlement, board: Writers): undefined {
  const runId = integratedRun(merge.read, merge.proof)!;
  db.prepare(`INSERT INTO external_integrations(cardId, runId, candidate, mergeCommit, integratedAt, prNumber) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(cardId) DO UPDATE SET runId=excluded.runId, candidate=excluded.candidate, mergeCommit=excluded.mergeCommit, integratedAt=excluded.integratedAt, prNumber=excluded.prNumber`)
    .run(cardId, runId, merge.head, merge.mergeCommit, facts.now, merge.pr.number);
  db.prepare("UPDATE cards SET status='done', prError=NULL, updatedAt=? WHERE id=?").run(facts.now, cardId);
  clearMergeFailure(db, cardId);
  if (runId === facts.run!.id) return;
  const pushed = (db.prepare("SELECT attempt FROM runs WHERE id=?").get(runId) as { attempt: number } | undefined)?.attempt;
  board.noteCard(cardId, `Pull request #${merge.pr.number} merged without attempt ${facts.run!.attempt}, which is newer than the attempt Topiary pushed${pushed ? ` (attempt ${pushed})` : ""}. ` +
    `Topiary kept the worktree and branch topiary/${cardId}; recover that work from there, then remove them by hand.`);
}
/** L65, not proved: flags the merge the card still waits on, once, and deletes nothing (P6). */
function writeUnproven(db: DatabaseSync, cardId: string, _facts: Facts, { pr, mergeCommit, why }: EventOf<"merge-unproven">, board: Writers): undefined {
  const { changes } = db.prepare(`UPDATE cards SET prMergeUnproven=1, prError=NULL WHERE id=? AND prNumber=? AND prState='MERGED' AND prMergeUnproven=0
    AND NOT EXISTS (SELECT 1 FROM approvals WHERE cardId=cards.id AND merged=1)
    AND NOT EXISTS (SELECT 1 FROM external_integrations WHERE cardId=cards.id AND prNumber=cards.prNumber)`).run(cardId, pr.number);
  if (!changes) return;
  // A start queued before now (a reviewer send-back, rework at the run limit) was decided without this merge.
  const dropped = db.prepare("DELETE FROM queued_starts WHERE cardId=?").run(cardId).changes;
  board.noteCard(cardId, `Pull request #${pr.number} merged as ${mergeCommit.slice(0, 7)} on origin/main, but Topiary could not tie that merge to a run: ${why}. ` +
    `Topiary deleted nothing${dropped ? " and cancelled the queued attempt" : ""}. Close the card to keep the work, or move it to Ready for a new attempt and pull request.`);
}
/** Why a card refuses runs, comments and review changes while Approve holds it or has recorded its approval. */
export const approvalInProgress = "Approval is in progress; wait for Approve to finish, or retry or withdraw it";
/** L7's guard. A card in Triage was never decided on; one waiting on its dependencies is queued only to wait for a slot. */
function queueRefusal(facts: Facts, { untilSlot }: EventOf<"queue-start">): string | null {
  if (facts.status === "triage") return "Move this card to Ready before starting a run";
  // `claim` would refuse the start later; a queued one must not wait to replay over the approval.
  if (approvalPending(facts)) return approvalInProgress;
  return !untilSlot && facts.waitingOn.length ? waitingOnText(facts.waitingOn) : null;
}
/** L7: an existing row is never overwritten, whatever its intent, so the first request keeps its place and its `why`. */
function queueRow(db: DatabaseSync, cardId: string, facts: Facts, { kind, why, untilSlot }: Omit<EventOf<"queue-start">, "type">): undefined {
  db.prepare("INSERT OR IGNORE INTO queued_starts(cardId, queuedAt, untilSlot, why, intent) VALUES (?, ?, ?, ?, ?)").run(cardId, facts.now, untilSlot ? 1 : 0, why ?? "", kind);
}
/**
 * L8: drops the card's queued start, and a repair merge no run has taken. A cancelled automatic conflict repair loses its
 * merge without Approve, and its round counts as failed.
 */
function cancelQueued(db: DatabaseSync, cardId: string): undefined {
  db.prepare("DELETE FROM repair_merges WHERE cardId=? AND runId IS NULL").run(cardId);
  const removed = db.prepare("DELETE FROM queued_starts WHERE cardId=?").run(cardId).changes > 0;
  const repair = db.prepare("SELECT c.conflictRepairRunId FROM cards c JOIN ci_feedback f ON f.cardId=c.id AND f.source='conflict' WHERE c.id=?").get(cardId) as { conflictRepairRunId: string | null } | undefined;
  if (removed && repair?.conflictRepairRunId) settleRepair(db, cardId, repair.conflictRepairRunId, true);
}
/** L43: a local board's latest run reached main outside Topiary. */
function externalMergeRefusal(facts: Facts, { runId }: EventOf<"external-merge">): string | null {
  return (facts.status !== "review" && facts.status !== "failed") || facts.run?.id !== runId || facts.hold || approvalPending(facts) ||
    facts.externalIntegration || facts.approval === "merged" ? "Card changed during external merge reconciliation" : null;
}
function writeExternalMerge(db: DatabaseSync, cardId: string, facts: Facts, { runId, candidate, mergeCommit }: EventOf<"external-merge">): undefined {
  db.prepare("INSERT INTO external_integrations(cardId, runId, candidate, mergeCommit, integratedAt) VALUES (?, ?, ?, ?, ?)").run(cardId, runId, candidate, mergeCommit, facts.now);
  moveTo("done")(db, cardId, facts);
  clearMergeFailure(db, cardId);
}

function mergedApproval(db: DatabaseSync, cardId: string): { candidate: string; runId: string } | undefined {
  return db.prepare("SELECT candidate, runId FROM approvals WHERE cardId=? AND merged=1").get(cardId) as { candidate: string; runId: string } | undefined;
}

function currentPublishIntent(db: DatabaseSync, cardId: string, intentId: string): PushIntent | undefined {
  return db.prepare(`SELECT p.* FROM push_intents p JOIN cards c ON c.id=p.cardId
    JOIN approvals a ON a.cardId=c.id AND a.merged=1 AND a.runId=p.runId AND a.candidate=p.approvalCandidate
    JOIN boards b ON b.repo=c.repo AND b.archived=0 AND b.integration='github-pr' AND b.remoteUrl=p.remoteUrl
    WHERE p.cardId=? AND p.id=? AND p.operation='publish' AND c.status='done' AND c.prOverrideUrl IS NULL`)
    .get(cardId, intentId) as PushIntent | undefined;
}

function writePublish(db: DatabaseSync, cardId: string, facts: Facts, { candidate, head, remoteUrl, intentId, pr }: PublishResult): undefined {
  const remote = db.prepare("SELECT b.remoteUrl FROM boards b JOIN cards c ON c.repo=b.repo WHERE c.id=? AND b.archived=0").get(cardId);
  if (remote?.remoteUrl !== remoteUrl) throw new LifecycleRefusal("The board's remote changed while publishing; reload it and retry");
  const approval = mergedApproval(db, cardId);
  if (facts.hold === "cleanup") throw new LifecycleRefusal("Topiary is removing this finished card's worktree; publish it once that finishes");
  if (facts.status !== "done" || facts.pr.overrideUrl || approval?.candidate !== candidate) throw new LifecycleRefusal("Card changed while publishing; reload it and retry");
  if (intentId) {
    const intent = currentPublishIntent(db, cardId, intentId);
    if (!intent || (intent.remoteHead ?? intent.expectedHead) !== head) throw new LifecycleRefusal("The publish intent changed during recovery");
  }
  db.prepare("DELETE FROM approvals WHERE cardId=?").run(cardId);
  db.prepare(`UPDATE cards SET status='review', prNumber=?, prUrl=?, prState=?, prChecks=NULL, prError=NULL, prCiPending=0, prUnresolvedThreads=0, prDraft=NULL, prHead=NULL,
    prPushedSha=CASE WHEN prPushedRunId=? AND prPushedSha=? THEN prPushedSha END, prPushedRunId=?, prPushedHead=?, updatedAt=? WHERE id=?`)
    .run(pr.number, pr.url, pr.state ?? "OPEN", approval.runId, head, approval.runId, head, facts.now, cardId);
  db.prepare("DELETE FROM push_intents WHERE cardId=?").run(cardId);
  clearMergeFailure(db, cardId);
}

function recoverPush(db: DatabaseSync, cardId: string, facts: Facts, { intentId, observation }: EventOf<"recover-push">, board: Writers): undefined {
  if (facts.hold || facts.merging) return;
  const intent = db.prepare("SELECT * FROM push_intents WHERE cardId=? AND id=?").get(cardId, intentId) as PushIntent | undefined;
  if (!intent) return;
  const approval = intent.operation === "publish" ? mergedApproval(db, cardId) : undefined;
  const current = !facts.pr.overrideUrl && facts.board?.integration === "github-pr" && (intent.operation === "publish"
    ? facts.status === "done" && approval?.candidate === intent.approvalCandidate && approval?.runId === intent.runId
    : facts.status === "review" && facts.run?.id === intent.runId && !approvalPending(facts));
  const note = !current ? "Topiary did not restore the interrupted push because the card changed."
    : observation.kind === "linked" ? null : observation.note;
  if (note && note !== intent.note) board.noteCard(cardId, note);
  if (!current || observation.kind === "discard") {
    db.prepare("DELETE FROM push_intents WHERE cardId=?").run(cardId);
  } else if (observation.kind === "park") {
    if (note !== intent.note) db.prepare("UPDATE push_intents SET note=? WHERE cardId=?").run(note, cardId);
  } else if (intent.operation === "review-push") {
    const head = intent.remoteHead ?? intent.expectedHead;
    // An observed head is not proof Git moved the branch (delivery/I5). Keep proof from a prior push of this exact run.
    const earlier = head === intent.candidate && db.prepare("SELECT 1 FROM cards WHERE id=? AND prPushedRunId=? AND prPushedSha=?").get(cardId, intent.runId, head);
    writePush(db, cardId, facts, { runId: intent.runId, head, sha: intent.moved || earlier ? head : null,
      failed: intent.failedRepair === null ? null : !!intent.failedRepair, pr: observation.pr });
  }
}

export function hookSendBacksCapped(db: DatabaseSync, cardId: string): boolean {
  const runs = db.prepare("SELECT h.runId IS NOT NULL AS hookFix FROM runs r LEFT JOIN hook_fix_runs h ON h.runId=r.id WHERE r.cardId=? ORDER BY r.attempt DESC LIMIT ?")
    .all(cardId, loopGuards.hookSendBacks);
  return runs.length === loopGuards.hookSendBacks && runs.every(run => run.hookFix === 1);
}

function storeHookFeedback(db: DatabaseSync, cardId: string, facts: Facts, hook: Pick<HookRefusal, "source" | "sha" | "output">): undefined {
  storeFeedback(db, cardId, hook.source, hook.sha, redact(hook.output).slice(-20_000), facts.now);
}

// "Automatic PR feedback" (m6): what a card's next run is handed, and the cursors that keep each item from repeating.

/**
 * Keeps `text`, already redacted, for the card's next run, with the latest run and the PR it was judged on (`pr`, else
 * the card's link) (P11). `keep` leaves newer feedback in place, for feedback a run hands back unused.
 */
function storeFeedback(db: DatabaseSync, cardId: string, source: CiFeedbackSource, head: string, text: string, at: string, keep = false, pr?: number): void {
  db.prepare(`INSERT INTO ci_feedback(cardId, headSha, failures, createdAt, source, runId, prNumber)
    VALUES (?, ?, ?, ?, ?, (SELECT id FROM runs WHERE cardId=? ORDER BY attempt DESC LIMIT 1), COALESCE(?, (SELECT prNumber FROM cards WHERE id=?)))
    ON CONFLICT(cardId) DO ${keep ? "NOTHING" : `UPDATE SET headSha=excluded.headSha, failures=excluded.failures, createdAt=excluded.createdAt,
      source=excluded.source, runId=excluded.runId, prNumber=excluded.prNumber`}`)
    .run(cardId, head, text, at, source, cardId, pr ?? null, cardId);
}
function clearFeedback(db: DatabaseSync, cardId: string): void { db.prepare("DELETE FROM ci_feedback WHERE cardId=?").run(cardId); }
/** Hands a run the waiting feedback. CI fixes and conflict repairs are pushed without another Approve. */
function handOffFeedback(db: DatabaseSync, cardId: string, runId: string, source: CiFeedbackSource): void {
  if (source === "ci" || source === "conflict") db.prepare("UPDATE runs SET ciFix=? WHERE id=?").run(source === "conflict" ? 2 : 1, runId);
  // A conflict is bound in claim's transaction. Keep its feedback durable until its outcome or dismissal.
  if (source !== "conflict") clearFeedback(db, cardId);
}
/** The card's current conflict with main. Board logs it for the hotspot count. */
function storeMergeFailure(db: DatabaseSync, cardId: string, files: string[], details: string): void {
  db.prepare("INSERT INTO merge_failures(cardId, files, details) VALUES (?, ?, ?) ON CONFLICT(cardId) DO UPDATE SET files=excluded.files, details=excluded.details")
    .run(cardId, JSON.stringify(files), redact(details));
}
/**
 * Records the outcome of the conflict repair `runId` holds, once: `failed` counts it toward
 * `loopGuards.failedConflictRepairs`. Does nothing when `runId` holds no repair, so a run never settles a repair
 * queued after it, and a second call changes nothing.
 */
function settleRepair(db: DatabaseSync, cardId: string, runId: string, failed: boolean): void {
  const settled = db.prepare(`UPDATE cards SET conflictRepairFailures=conflictRepairFailures+?, conflictRepairRunId=NULL,
    conflictRepairMain=NULL, conflictRepairKey=CASE WHEN ? THEN conflictRepairKey ELSE NULL END WHERE id=? AND conflictRepairRunId=?`)
    .run(failed ? 1 : 0, failed ? 1 : 0, cardId, runId);
  if (settled.changes) db.prepare("DELETE FROM ci_feedback WHERE cardId=? AND source='conflict'").run(cardId);
}
/** The conflict is gone or settled: its diagnostics go, and so does a repair still waiting to be handed to a run. */
function clearMergeFailure(db: DatabaseSync, cardId: string): void {
  if ((db.prepare("SELECT source FROM ci_feedback WHERE cardId=?").get(cardId) as { source: string } | undefined)?.source === "conflict") {
    if (db.prepare("SELECT 1 FROM queued_starts WHERE cardId=?").get(cardId)) cancelQueued(db, cardId);
    clearFeedback(db, cardId);
  }
  db.prepare("DELETE FROM merge_failures WHERE cardId=?").run(cardId);
}
/**
 * L58 to L60. Failing CI counts a CI fix round and marks its head handled (`ciReworkSha`); a conflict counts a repair
 * round, stores the conflict, and remembers `key` so it is sent back once, dropping an earlier repair still unjudged; a
 * request moves the comment cursor past it. Each is kept for the card's next run.
 */
function writeSendBack(db: DatabaseSync, cardId: string, now: string, feedback: SendBack, pr?: number): undefined {
  if (feedback.source === "ci") db.prepare("UPDATE cards SET ciReworks=ciReworks+1, ciReworkSha=? WHERE id=?").run(feedback.head, cardId);
  if (feedback.source === "conflict") {
    db.prepare("UPDATE cards SET conflictRepairs=conflictRepairs+1, conflictRepairKey=?, conflictRepairRunId=NULL, conflictRepairMain=NULL WHERE id=?").run(feedback.key, cardId);
    storeMergeFailure(db, cardId, feedback.files, feedback.details);
  }
  if (feedback.source === "comment") db.prepare("UPDATE cards SET prCommentsSeen=? WHERE id=?").run(feedback.seen, cardId);
  const text = feedback.source === "ci" ? feedback.failures : feedback.source === "conflict" ? feedback.details : feedback.requests;
  storeFeedback(db, cardId, feedback.source, feedback.head, redact(text).slice(0, 20_000), now, false, pr);
}
/** The cursor columns `feedback-cursor` may move; the event names one, never a column of its caller's choosing. */
const cursors: Record<FeedbackCursor, string> = { ciReworkSha: "ciReworkSha", conflictRepairKey: "conflictRepairKey", prCommentsSeen: "prCommentsSeen" };
function writeCursor(db: DatabaseSync, cardId: string, cursor: FeedbackCursor, value: string): undefined {
  db.prepare(`UPDATE cards SET ${cursors[cursor]}=? WHERE id=?`).run(value, cardId);
}
const sameFeedback = (a: FeedbackRef | undefined, b: FeedbackRef) =>
  a?.source === b.source && a.headSha === b.headSha && a.runId === b.runId && a.prNumber === b.prNumber;
/** P11: the card still stores exactly `ref`, in Review on the run and link it was stored for, with no override. */
function currentFeedback(facts: Facts, ref: FeedbackRef): boolean {
  return facts.status === "review" && facts.run?.status === "review" && facts.run.id === ref.runId && facts.pr.number === ref.prNumber &&
    !facts.pr.overrideUrl && sameFeedback(facts.feedbackRef, ref);
}
/**
 * L61 and P11: drops the stored row `ref` and nothing newer. A CI or conflict round that never ran is given back, and
 * its cursor cleared, so the same head can be sent back once more and no round is charged twice.
 */
function dropFeedback(db: DatabaseSync, cardId: string, _facts: Facts, { ref, note }: EventOf<"drop-feedback">, board: Writers): undefined {
  const { changes } = db.prepare("DELETE FROM ci_feedback WHERE cardId=? AND source=? AND headSha=? AND runId IS ? AND prNumber IS ?")
    .run(cardId, ref.source, ref.headSha, ref.runId, ref.prNumber);
  if (!changes) return;
  if (ref.source === "ci") db.prepare("UPDATE cards SET ciReworks=MAX(ciReworks-1, 0), ciReworkSha=NULL WHERE id=?").run(cardId);
  if (ref.source === "conflict") {
    db.prepare("UPDATE cards SET conflictRepairs=MAX(conflictRepairs-1, 0), conflictRepairKey=NULL, conflictRepairRunId=NULL, conflictRepairMain=NULL WHERE id=?").run(cardId);
    db.prepare("DELETE FROM merge_failures WHERE cardId=?").run(cardId);
  }
  if (note) board.noteCard(cardId, note);
}
/** P5 for a sync's feedback write: the card is as the sync read it, and no approve, push or publish holds it. */
const feedbackRefusal = (facts: Facts, { observed }: { observed?: Observed }) => !observed ? null
  : facts.hold === "approve" || facts.hold === "push" || facts.hold === "publish" ? staleObservation : observationRefusal(facts, observed);

function writeHookRefusal(db: DatabaseSync, cardId: string, facts: Facts, hook: HookResult, board: Writers): undefined {
  const name = hook.source === "push" ? "The pre-push hook" : "A commit hook";
  const capped = hook.pushedBy !== "operator" && hookSendBacksCapped(db, cardId);
  if (hook.pushedBy === "agent-review" && facts.job?.state === "running") {
    const details = capped
      ? `${name} refused the push; the hook send-back limit was reached.\n\n${redact(hook.output).slice(-20_000)}`
      : `${name} refused the push; sent back`;
    db.prepare("UPDATE auto_review_jobs SET state='needs_human', finishedAt=?, details=?, retry='' WHERE runId=? AND state='running'")
      .run(facts.now, details, facts.run!.id);
  }
  if (capped) {
    board.noteCard(cardId, `${name} refused again; the hook send-back limit was reached. Review the output and Approve to retry.`);
    return;
  }
  storeHookFeedback(db, cardId, facts, hook);
  if (!hook.claim) return;
  // Only this operation's hold stops counting. The claim checks fresh facts, including the just-settled review job.
  const current = { ...readFacts(db, cardId)!, hold: null, merging: facts.merging };
  const { refusal } = decide(current, hook.claim);
  if (!refusal) claimRun(db, cardId, current, hook.claim);
  else if (!(refusal instanceof LifecycleRefusal && refusal.wait) && current.job?.state !== "running") clearFeedback(db, cardId);
}

// "Agent review jobs" (m7): the stored job of a run's agent review. Board keeps the readers, redaction and checklist
// ticks; AutoReview keeps L21's Git check that only main moved.

/** The card event a kept hand-off writes; Statistics counts each one as a `kept_handoff` intervention. */
export const keptHandoffNote = "Kept the agent reviewer's hand-off";
/** What an ended review stores (L22 to L24), already redacted and serialized. `verdict` replaces the last verdict's context. */
type ReviewOutcome = {
  state: "needs_human" | "approved" | "merged" | "pull_request"; details: string; fingerprint: string; work: string; changes: string | null; handoff: string;
  humanChecks: string; reviewedWork: string; approvedTree: string; noVerdict: boolean;
  verdict?: { verdict: string; reason: string; base: string; tree: string; requests: string; criteria: string };
};
/** L20 and L21: `runId` is the card's latest run and an agent review of it may begin now (`awaitsAutoReview`). */
const reviewRefusal = (facts: Facts, { runId }: { runId: string }) =>
  facts.run?.id === runId && awaitsAutoReview(facts) ? null : "Auto-review is not eligible for this card";
function beginReview(db: DatabaseSync, cardId: string, facts: Facts, { runId }: EventOf<"begin-review">): undefined {
  // A requeued job keeps its row, so the interrupted attempt's spend and agent still count. A real review of a reused
  // hand-off counts as a review again.
  db.prepare(`INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,cost) VALUES (?,?,'running',?,0,0,0,0,0)
    ON CONFLICT(runId) DO UPDATE SET state='running', details='', fingerprint='', work='', reviewedWork='', reusedFrom='', approvedTree='', noVerdict=0, humanChecks='', humanChecksTicked='', humanChecksRevision=humanChecksRevision+1, humanChecksGeneration=humanChecksGeneration+1, startedAt=excluded.startedAt, finishedAt=NULL, requeued=0 WHERE requeued=1`).run(cardId, runId, facts.now);
}
/**
 * P13: the hand-off on `fromRunId` still waits on a person, and every attempt since the review that wrote it, `runId`
 * included, is a proven automatic CI fix or conflict repair. The scan starts at that review's run (`reusedFrom` on a
 * copy), so a person's attempt a copy was kept for still counts. A person's start of any kind, a start that may replay
 * one, a send-back, or a resolved hand-off ends the wait.
 */
function handoffWaits(db: DatabaseSync, cardId: string, runId: string, fromRunId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM auto_review_jobs j JOIN runs f ON f.id=CASE WHEN j.reusedFrom<>'' THEN j.reusedFrom ELSE j.runId END JOIN runs r ON r.id=? AND r.cardId=j.cardId AND r.attempt>f.attempt
    WHERE j.runId=? AND j.cardId=? AND j.state='needs_human' AND (j.changes='' OR j.handoff<>'')
      AND NOT EXISTS (SELECT 1 FROM runs later WHERE later.cardId=j.cardId AND later.attempt>f.attempt AND (later.ciFix=0 OR later.byPerson=1))`).get(runId, fromRunId, cardId);
}
/** L21: `runId` keeps the hand-off on `fromRunId` (its own, or an earlier run's) and says why in the card's history. */
function keepHandoff(db: DatabaseSync, cardId: string, facts: Facts, { runId, fromRunId, fingerprint, repair }: EventOf<"keep-handoff">, board: Writers): undefined {
  if (repair && !handoffWaits(db, cardId, runId, fromRunId)) throw new LifecycleRefusal("The hand-off no longer waits on a person, or a person ran the card since");
  const kept = runId === fromRunId
    // The same run keeps its row, so its spend and ticked checks stay.
    ? db.prepare("UPDATE auto_review_jobs SET fingerprint=?, requeued=0, retry='' WHERE runId=? AND requeued=1 AND state='needs_human'").run(fingerprint, runId).changes === 1
    // A new run gets a copy marked reused: it cost nothing, names no agent, asks for no rerun, and is not a review.
    : db.prepare(`INSERT OR IGNORE INTO auto_review_jobs(cardId,runId,state,details,fingerprint,startedAt,finishedAt,handoff,humanChecks,requests,criteria,verdict,verdictReason,reviewedBase,reviewedTree,reviewedWork,reusedFrom,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,cost)
      SELECT cardId, ?, 'needs_human', details, ?, ?, ?, handoff, humanChecks, requests, criteria, verdict, verdictReason, reviewedBase, reviewedTree, reviewedWork, CASE WHEN reusedFrom<>'' THEN reusedFrom ELSE runId END, 0, 0, 0, 0, 0
      FROM auto_review_jobs WHERE runId=? AND cardId=? AND state='needs_human'`).run(runId, fingerprint, facts.now, facts.now, fromRunId, cardId).changes === 1;
  if (!kept) throw new LifecycleRefusal("The hand-off changed before it could be kept");
  // In the same transaction: this event is how Statistics counts the keep.
  const source = db.prepare("SELECT id, attempt FROM runs WHERE id=(SELECT CASE WHEN reusedFrom<>'' THEN reusedFrom ELSE runId END FROM auto_review_jobs WHERE runId=?)").get(runId) as { id: string; attempt: number } | undefined;
  const on = source && source.id !== runId ? ` on attempt ${source.attempt}` : "";
  const repairKind = (db.prepare("SELECT ciFix FROM runs WHERE id=?").get(runId) as { ciFix: number }).ciFix === 2 ? "conflict repair" : "CI fix";
  board.noteCard(cardId, repair
    ? `${keptHandoffNote}${on} without reviewing again: it still waits on a person, and attempt ${facts.run!.attempt} is Topiary's automatic ${repairKind}.`
    : `${keptHandoffNote}${on} without reviewing again: the card is out of reviewer send-backs, and only main moved under its changes since that review.`);
}
/** L22 to L24: a review without a verdict (it failed, or the work changed under it) leaves the last verdict's context in place. */
function finishReview(db: DatabaseSync, _cardId: string, facts: Facts, { runId, outcome: o }: EventOf<"finish-review">): undefined {
  const context = o.verdict ? ", verdict=?, verdictReason=?, reviewedBase=?, reviewedTree=?, requests=?, criteria=?" : "";
  db.prepare(`UPDATE auto_review_jobs SET state=?, details=?, fingerprint=?, work=?, finishedAt=?, changes=COALESCE(?, changes), handoff=?, humanChecks=?, humanChecksTicked='', humanChecksRevision=humanChecksRevision+1, humanChecksGeneration=humanChecksGeneration+1, reviewedWork=?, approvedTree=?, noVerdict=?, retry=''${context} WHERE runId=? AND state='running'`)
    .run(o.state, o.details, o.fingerprint, o.work, facts.now, o.changes, o.handoff, o.humanChecks, o.reviewedWork, o.state === "approved" || o.state === "pull_request" ? o.approvedTree : "", o.noVerdict ? 1 : 0,
      ...(o.verdict ? [o.verdict.verdict, o.verdict.reason, o.verdict.base, o.verdict.tree, o.verdict.requests, o.verdict.criteria] : []), runId);
}
/**
 * L25 and L26: a review cut off by a restart goes back in the queue once. A second interruption is left for a person,
 * so a review that keeps taking the server down cannot loop (runs/I4).
 */
function recoverReview(db: DatabaseSync, _cardId: string, facts: Facts, { runId }: EventOf<"recover-review">): undefined {
  db.prepare(`UPDATE auto_review_jobs SET state='needs_human', finishedAt=?, interruptions=interruptions+1,
    requeued=CASE WHEN interruptions=0 THEN 1 ELSE 0 END, retry=CASE WHEN interruptions=0 THEN retry ELSE '' END,
    details=CASE WHEN interruptions=0 THEN 'Server restarted during agent review; it will be reviewed again'
      ELSE 'Server restarted during agent review twice; inspect manually' END WHERE runId=? AND state='running'`).run(facts.now, runId);
}

/**
 * L27 again: one write sets the queue flag and keeps the stopped review in `retry`, so no crash can leave a retry that is
 * not bound to that work (see `AutoReview.process`). The checklist belongs to the stopped review, so a save made on it
 * before now is refused, as on any requeue.
 */
function queueReviewAgain(db: DatabaseSync, cardId: string, facts: Facts, { runId, stopped }: EventOf<"review-again">, board: Writers): undefined {
  const queued = !!stopped && db.prepare(`UPDATE auto_review_jobs SET requeued=1, retry=?, humanChecksRevision=humanChecksRevision+1, humanChecksGeneration=humanChecksGeneration+1
    WHERE runId=? AND cardId=? AND state='needs_human' AND requeued=0 AND noVerdict=1 AND fingerprint=?`).run(JSON.stringify(stopped), runId, cardId, stopped.fingerprint).changes === 1;
  if (!queued) throw new LifecycleRefusal("Only a Review card whose latest agent review stopped without a verdict, on work unchanged since, can be reviewed again");
  board.noteCard(cardId, `Queued another agent review of attempt ${facts.run?.id === runId ? facts.run.attempt : "?"}, since the last one stopped without a verdict.`);
}
/** L27 again cancelled: the job, waiting or just claimed, goes back to the stopped review its retry repeats. */
function cancelReviewAgain(db: DatabaseSync, cardId: string, _facts: Facts, { runId }: EventOf<"cancel-review-again">, board: Writers): undefined {
  const job = db.prepare("SELECT state, requeued, retry FROM auto_review_jobs WHERE runId=? AND cardId=?").get(runId, cardId) as Pick<AutoReviewJob, "state" | "requeued" | "retry"> | undefined;
  if (!job?.retry || (job.state !== "running" && !(job.state === "needs_human" && job.requeued === 1))) return;
  const stopped = JSON.parse(job.retry) as StoppedReview;
  const { changes } = db.prepare(`UPDATE auto_review_jobs SET state='needs_human', requeued=0, retry='', noVerdict=1, fingerprint=?, details=?, startedAt=?, finishedAt=?,
    humanChecks='', humanChecksTicked='', humanChecksRevision=humanChecksRevision+1, humanChecksGeneration=humanChecksGeneration+1 WHERE runId=? AND retry=?`)
    .run(stopped.fingerprint, stopped.details, stopped.startedAt, stopped.finishedAt, runId, job.retry);
  if (changes) board.noteCard(cardId, "Cancelled Review again: the work changed after it was queued, so the agent reviewer did not run. Review the changes yourself, or move the card to Ready for a new attempt.");
}

const publishReason = (pr: PublishResult["pr"]) => `Local merge published as pull request #${pr.number}; Done again once it merges`;
const hookReason = (_facts: Facts, event: { result?: OperationResult }) => event.result && "hook" in event.result
  ? `Attempt ${(_facts.run?.attempt ?? 0) + 1} started ${event.result.hook.claim?.why ?? "to fix the failing hook"}` : "";

/**
 * The moved rows in docs/lifecycle.md. Creation (L0) has no card yet, so it is `Lifecycle.create`.
 */
export const transitions: readonly Transition[] = [
  { id: "L66", from: stages, event: "override",
    guard: facts => facts.status === "done" || facts.status === "archived" ? "This card is already Done" : facts.merging || facts.mergeUnsettled ? "Wait for the pull request merge to finish" : null,
    write: (db, id, facts, { url, number }) => {
      db.prepare("UPDATE cards SET prOverrideUrl=?, prNumber=?, prUrl=?, prState=NULL, prChecks=NULL, prError=NULL, prUnresolvedThreads=0, prDraft=NULL, prHead=NULL, prMergeUnproven=0, updatedAt=? WHERE id=?")
        .run(url, number, url, facts.now, id);
    } },
  { id: "L50 to L53", from: stages, event: "push",
    guard: (facts, { runId, source }) => {
      if (approvalPending(facts)) return "Approve is in progress; wait for the merge to finish";
      if (!source) return null;
      if (facts.mergeUnsettled || facts.merging) return "This pull request is merging or has merged; wait for GitHub sync to finish";
      if (facts.pr.mergeUnproven) return `Pull request #${facts.pr.number} merged without work Topiary could tie to a run. Close the card, or move it to Ready for a new attempt and pull request`;
      if (facts.pr.overrideUrl) return `This card is linked to ${facts.pr.overrideUrl}. Clear the link before pushing`;
      if (facts.board?.integration !== "github-pr") return "This board merges locally; use Merge into local main";
      if (facts.status !== "review" || facts.run?.status !== "review" || facts.run.id !== runId) return "Only the latest reviewed run can be pushed; refresh the card";
      if (source !== "agent-review" && facts.job?.state === "running") return "Agent review is in progress; wait for its result";
      if (source === "ci-fix" && facts.pr.pushedRunId === runId) return "This run was already pushed";
      return null;
    }, write: (db, id, _, { source }) => {
      if (source && source !== "operator" && db.prepare("SELECT 1 FROM push_intents WHERE cardId=?").get(id))
        throw new LifecycleRefusal("An earlier push is still being checked; review the card and Approve to retry");
    } },
  { id: "L52", from: stages, event: "claim-auto-pr",
    guard: (facts, { runId }) => facts.status !== "review" || facts.run?.id !== runId ? "The run changed before the automatic pull request" : null,
    write: (db, id, facts, { runId }) => { db.prepare("INSERT INTO auto_pull_requests(runId, cardId, at) VALUES (?, ?, ?)").run(runId, id, facts.now); } },
  { id: "L54", from: stages, event: "record-pr-push", write: writeUnchangedPush },
  { id: "L55 to L57", from: stages, event: "push.end",
    write: (db, id, facts, { result }, board) => {
      if (result && "push" in result) writePush(db, id, facts, result.push);
      if (result && "merged" in result && (facts.status === "review" || facts.status === "failed")) writeObservation(db, id, facts, { ...result.merged, state: "MERGED" });
      if (result && "hook" in result && facts.status === "review") {
        db.prepare("DELETE FROM push_intents WHERE cardId=?").run(id);
        writeHookRefusal(db, id, facts, result.hook, board);
      }
    }, reason: hookReason },
  { id: "L56", from: stages, event: "hook-refused", write: storeHookFeedback },
  { id: "L56 readiness", from: stages, event: "readiness",
    guard: (facts, { runId }) => !runId ? null : facts.status !== "review" || facts.run?.id !== runId || approvalPending(facts) ||
      facts.merging || facts.mergeUnsettled || facts.job?.state === "running" || facts.pr.overrideUrl ||
      facts.board?.integration !== "github-pr" ? "The card changed before readiness could check it" : null,
    write: () => undefined },
  { id: "L56 readiness outcome", from: stages, event: "readiness.end", write: (db, id, facts, { result }, board) => {
    if (result && "hook" in result && facts.status === "review") writeHookRefusal(db, id, facts, result.hook, board);
  }, reason: hookReason },
  // P12: the dependent update's Git write holds the worktree slot, so a claim, Approve or push waits for it. A card that
  // moved on skips the update; an approval or agent review defers it until that finishes (a `wait` refusal).
  { id: "L27 write", from: stages, event: "dependent-update",
    guard: (facts, { runId }) => facts.status !== "review" || !runId || facts.run?.id !== runId ? "the card changed while Topiary was checking it"
      : approvalPending(facts) ? new LifecycleRefusal("an approval is in progress", true)
      : facts.job?.state === "running" ? new LifecycleRefusal("an agent review is in progress", true) : null,
    write: () => undefined },
  { id: "L72 start", from: stages, event: "publish",
    guard: facts => facts.board?.integration !== "github-pr" ? "Switch this board to GitHub pull requests before publishing a card as a pull request"
      : facts.status !== "done" ? "Only a Done card that was merged into local main can be published as a pull request"
        : facts.pr.overrideUrl ? `This card is linked to ${facts.pr.overrideUrl}. Topiary only pushes the card's own topiary/<card id> branch; clear the link first` : null,
    write: () => undefined },
  { id: "L72", from: stages, event: "publish.end", write: (db, id, facts, { result }) => {
    if (result && "publish" in result) writePublish(db, id, facts, result.publish);
  }, reason: (_, { result }) => result && "publish" in result ? publishReason(result.publish.pr) : "" },
  { id: "P9", from: stages, event: "recover-push", write: recoverPush },
  { id: "L63, L64", from: stages, event: "observe-pr", guard: observationRefusal, write: (db, id, facts, { pr }) => writeObservation(db, id, facts, pr),
    reason: (_, { pr }) => `Pull request closed without merging: ${closedText(pr.number)}` },
  // P6: a proved merge settles in the transaction that takes the cleanup hold. Without a merge the hold is
  // `FinishedWorktrees`' on a finished card.
  { id: "L65", from: stages, event: "cleanup",
    guard: (facts, { merge }) => merge ? settlementRefusal(facts, merge) : approvalPending(facts) || (facts.status !== "done" && facts.status !== "archived")
      ? "Only a finished card's worktree is removed without a merge" : null,
    write: (db, id, facts, { merge }, board) => merge && writeSettlement(db, id, facts, merge, board),
    reason: (_, { merge }) => merge ? `Pull request #${merge.pr.number} merged; ${merge.mergeCommit.slice(0, 7)} is on origin/main` : "" },
  { id: "L65 unproven", from: stages, event: "merge-unproven", write: writeUnproven,
    guard: (facts, event) => facts.hold || (facts.status !== "review" && facts.status !== "failed") ? changedDuringMerge : observationRefusal(facts, event) },
  { id: "L43", from: stages, event: "external-merge", guard: externalMergeRefusal, write: writeExternalMerge,
    reason: (_, { mergeCommit }) => `Merged outside Topiary; ${mergeCommit.slice(0, 7)} contains this card's work` },
  // "Automatic PR feedback" (m6). The sync's admission checks run before these; each write checks its read (P5).
  { id: "L58 to L60", from: stages, event: "pr-feedback", guard: feedbackRefusal, write: (db, id, facts, { observed, feedback }) => writeSendBack(db, id, facts.now, feedback, observed?.pr.number) },
  { id: "L60, L62", from: stages, event: "feedback-cursor", guard: feedbackRefusal, write: (db, id, _, { cursor, value }) => writeCursor(db, id, cursor, value) },
  { id: "L61", from: stages, event: "drop-feedback", guard: feedbackRefusal, write: dropFeedback },
  // "Agent review jobs" (m7). None moves a card's status; each changes only the stored job the stage is derived from.
  { id: "L20", from: reviewStages, event: "begin-review", guard: reviewRefusal, write: beginReview },
  { id: "L21", from: reviewStages, event: "keep-handoff", guard: reviewRefusal, write: keepHandoff },
  { id: "L22 to L24", from: stages, event: "finish-review", write: finishReview },
  { id: "L22 hand-off", from: stages, event: "send-back-handoff",
    write: (db, _id, _facts, { runId, handoff, details }) => { db.prepare("UPDATE auto_review_jobs SET handoff=?, details=? WHERE runId=?").run(handoff, details, runId); } },
  { id: "L25, L26", from: stages, event: "recover-review", write: recoverReview },
  // The checklist belongs to the review that no longer counts, so a save made on it before now is refused.
  { id: "L27", from: stages, event: "requeue-review",
    write: (db, _id, _facts, { runId }) => { db.prepare("UPDATE auto_review_jobs SET requeued=1, retry='', humanChecksRevision=humanChecksRevision+1, humanChecksGeneration=humanChecksGeneration+1 WHERE runId=? AND state!='running'").run(runId); } },
  { id: "L27 again", from: stages, event: "review-again", write: queueReviewAgain },
  { id: "L27 again cancelled", from: stages, event: "cancel-review-again", write: cancelReviewAgain },
  // The person's Approve decides instead of a Review again still waiting, so that retry never runs.
  { id: "L55 hand-off", from: stages, event: "resolve-handoff",
    write: (db, _id, _facts, { runId }) => { db.prepare("UPDATE auto_review_jobs SET state='pull_request', approvedTree='', noVerdict=0, handoffPending=0, requeued=0, retry='' WHERE runId=? AND state='needs_human'").run(runId); } },
  { id: "L40", from: stages, event: "review-merged",
    write: (db, _id, _facts, { runId }) => { db.prepare("UPDATE auto_review_jobs SET state='merged' WHERE runId=? AND state='approved'").run(runId); } },
  // "Queued starts" (m8, P10). A row keeps the intent that queued it until a claim takes it (L10) or one of these drops it.
  { id: "L7", from: stages, event: "queue-start", guard: queueRefusal, write: queueRow },
  { id: "L7 defer", from: stages, event: "defer-start",
    write: (db, id, _facts, { why }) => { db.prepare("UPDATE queued_starts SET untilSlot=1, why=? WHERE cardId=? AND untilSlot=0").run(why, id); } },
  { id: "L8", from: stages, event: "cancel-start", write: (db, id, _facts, _event) => cancelQueued(db, id) },
  { id: "L1", from: ["triage", ...readyStages], event: "move-to-ready", guard: moveGuard, write: moveTo("ready"), reason: (_, event) => event.reason ?? "Moved to Ready" },
  {
    id: "L2", from: readyStages, event: "move-to-triage", write: moveTo("triage"), reason: (_, event) => event.reason ?? "Moved back to Triage",
    // New hotspots join only a hotspot card still in Triage, so one that left would take files back and change its fixed list.
    guard: facts => moveGuard(facts) ?? (facts.hotspotCard ? hotspotToTriage : facts.run ? unstartedToTriage : null),
  },
  {
    id: "L3", from: ["triage", ...readyStages, "done.closed"], event: "mark-done", write: moveTo("done"), reason: (_, event) => event.reason ?? "Marked done without a run",
    guard: facts => moveGuard(facts) ?? (facts.run ? ranWork : null),
  },
  {
    // Runs, worktree and branch stay, so Reopen can bring the card back.
    id: "L4", from: ["triage", ...readyStages, "failed", ...reviewStages], event: "close", guard: moveGuard,
    write: (db, cardId, facts, event) => {
      moveTo("done")(db, cardId, facts);
      // The picked reason lands on the status row with the move, or not at all.
      db.prepare("UPDATE card_events SET closeReason=?, closeNote=? WHERE id=(SELECT MAX(id) FROM card_events WHERE cardId=? AND toStatus='done')")
        .run(event.closeReason ?? "", event.closeReason ? redact(event.note ?? "").trim().slice(0, 500) : "", cardId);
    },
    reason: facts => facts.status === "review" ? "Closed without merging; the worktree and branch stay, and Reopen brings it back to Review" : `Closed from ${facts.status} without merging`,
  },
  {
    id: "L5", from: ["failed", ...reviewStages], event: "move-to-ready", guard: moveGuard,
    write: (db, cardId, facts, event, board) => {
      // A Failed card's drafts can't be removed in the dialog, so there they go along as they are.
      if (facts.status === "review" && facts.run) refuseOlderDrafts(db, cardId, facts.run.id, event.fingerprint, "moving the card to Ready");
      // No run starts beside a draft comment, so the drafts are sent with the move and reach Pi in the next attempt.
      const { changes } = db.prepare("UPDATE review_comments SET state='requested' WHERE cardId=? AND runId=? AND state='draft'").run(cardId, facts.run?.id ?? "");
      if (changes) board.noteCard(cardId, `${changes} draft comment${changes === 1 ? "" : "s"} on attempt ${facts.run!.attempt} ${changes === 1 ? "goes" : "go"} to Pi in the next attempt`);
      moveTo("ready")(db, cardId, facts);
    },
    reason: (facts, event) => event.reason ?? (facts.status === "failed" ? "Moved back to Ready after a failed run" : "Moved to Ready"),
  },
  {
    id: "L6", from: ["interrupted"], event: "resolve", write: moveTo("failed"), reason: () => "Released after the interrupted run's process was confirmed gone",
    guard: (_, event) => event.livePid === null ? null : `Process ${event.livePid} may still be running; stop and inspect it first`,
  },
  {
    // L70 brings unmerged work back to Review without starting Pi; anything else (L71) goes to Ready.
    id: "L70, L71", from: doneStages, event: "reopen", guard: moveGuard,
    write: (db, cardId, facts) => moveTo(unmergedReview(facts) ? "review" : "ready")(db, cardId, facts),
    reason: (facts, event) => unmergedReview(facts) ? "Reopened; its work was never merged, so it is back for review" : event.reason ?? "Reopened",
  },
  // Archiving only hides Done cards in a separate lane. It never touches runs, worktrees, or Git.
  { id: "L73", from: doneStages, event: "archive", write: moveTo("archived"), reason: () => "Archived" },
  { id: "L74", from: ["archived"], event: "restore", write: moveTo("done"), reason: () => "Restored from the archive" },
  {
    // The intent's own eligibility before the claim: see "Start intents".
    id: "L10", from: [...readyStages, "failed", ...reviewStages], event: "claim", guard: claimRefusal, write: claimRun,
    reason: (facts, event) => `Attempt ${(facts.run?.attempt ?? 0) + 1} started${event.why ? ` ${event.why}` : event.kind === "pickup" ? " by auto-pickup" : ""}`,
  },
  {
    // A running run's card is Running in every state a writer leaves (they all refuse a running card), but the run moves
    // its card from any stage, as it always has.
    id: "L11 to L13", from: stages, event: "finish",
    write: (db, cardId, facts, event) => {
      // A temporary provider failure of an automatic run goes back to Ready and waits out a backoff instead of pausing
      // pickup. Past the last delay, or for any other failure, the card fails and waits in Failed.
      const retry = autoRetry(facts, event), kind = event.status === "failed" && isProviderFailureKind(event.failureKind) ? event.failureKind : null;
      db.prepare("UPDATE runs SET status=?, error=?, failureKind=?, retryScheduled=?, finishedAt=? WHERE id=? AND status='running'").run(event.status, event.error, kind, retry ? 1 : 0, facts.now, event.run.id);
      if (retry) db.prepare("UPDATE cards SET status='ready', autoRetries=?, autoRetryAt=?, updatedAt=? WHERE id=?").run(retry.retries, retry.at, facts.now, cardId);
      else db.prepare(`UPDATE cards SET status=?, ${event.status === "review" ? "autoRetries=0, autoRetryAt=NULL, " : ""}updatedAt=? WHERE id=?`).run(event.status, facts.now, cardId);
      if (event.status === "review") clearMergeFailure(db, cardId);
      // A conflict repair whose run failed (a fetch error, a stop, the time or cost limit) did not resolve its conflict.
      // One that reached Review is judged once its result is on the pull request (`recordPullRequestPush`).
      if (event.status === "failed" && !event.transferRepair && !retry) settleRepair(db, cardId, event.run.id, true);
    },
    reason: (facts, event) => {
      const attempt = event.run.attempt, retry = autoRetry(facts, event), error = event.error ?? "unknown error";
      if (retry) return `Attempt ${attempt} failed with a ${temporaryFailure(facts, event) === "rate-limit" ? "rate limit" : "temporary provider or network error"}; automatic retry ${retry.retries} of ${autoRetryDelaysMinutes.length} at ${retry.at}: ${error}`;
      if (event.status === "review") return `Attempt ${attempt} finished; waiting for review`;
      const capped = temporaryFailure(facts, event) && facts.autoRetries >= autoRetryDelaysMinutes.length;
      return `Attempt ${attempt} failed${capped ? ` after ${facts.autoRetries} automatic retries` : ""}: ${error}`;
    },
  },
  {
    // A run whose Pi process is gone (L15) is released to Failed and started again once, like an agent review cut off by
    // a restart; a second cut-off in a row (L16) stays in Failed for a person (runs/I4). One whose process may still be
    // running (L17) waits in Interrupted for someone to inspect it. The retry waits for a free run slot like a refused
    // send-back, so a restart never starts more runs than the board and machine allow. A running run whose card left
    // Running (only a database edit does that) is closed, and its card left alone.
    id: "L15 to L17", from: stages, event: "cut-off",
    write: (db, cardId, facts, event) => {
      db.prepare("UPDATE runs SET status='interrupted', error=?, finishedAt=datetime('now') WHERE id=?").run(`Server restarted while this run was active${event.note ? `. ${event.note}` : ""}`, event.run.id);
      if (facts.status !== "running") return;
      if (event.alive || facts.previousRun === "interrupted") settleRepair(db, cardId, event.run.id, true);
      db.prepare("UPDATE cards SET status=?, updatedAt=? WHERE id=?").run(event.alive ? "interrupted" : "failed", facts.now, cardId);
      if (!event.alive && facts.previousRun !== "interrupted") queueRow(db, cardId, facts, { kind: "restart-retry", why: `after a server restart cut off attempt ${event.run.attempt}`, untilSlot: true });
    },
    reason: (facts, event) => event.alive ? `The server restarted while Pi was running${event.note ? `. ${event.note}` : ""}`
      : facts.previousRun === "interrupted" ? "The server restarted while Pi was running, for the second attempt in a row; its process is gone, so the card waits in Failed"
        : restartRetryNote,
  },
  {
    id: "L28 add", from: stages, event: "comment",
    guard: (facts, { draft }) => !validDraft(draft) ? "Invalid review comment"
      : !latestReview(facts, draft.runId) || approvalPending(facts) ? commentRefusal
        : liveReviewRefusal(facts) ?? (facts.requestedChanges ? "Changes already requested for this review; move the card to Ready to send them to Pi" : null),
    write: (db, cardId, facts, { draft }) => {
      const { id, runId, fingerprint, path, line, fileLine, kind, code, body } = draft;
      db.prepare("INSERT INTO review_comments(id,cardId,runId,fingerprint,path,line,fileLine,kind,code,body,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, cardId, runId, fingerprint, path, line, fileLine, kind, code, redact(body.trim()), facts.now);
    },
  },
  {
    id: "L28 delete", from: stages, event: "delete-comment",
    guard: facts => approvalPending(facts) ? "Approval is in progress; its review can no longer change" : liveReviewRefusal(facts),
    write: (db, cardId, _facts, { id }) => {
      if (!db.prepare("DELETE FROM review_comments WHERE id=? AND cardId=? AND state='draft'").run(id, cardId).changes)
        throw new LifecycleRefusal("Only draft comments can be removed");
    },
  },
  {
    id: "L29", from: reviewStages, event: "request-changes",
    guard: (facts, { runId }) => !latestReview(facts, runId) || approvalPending(facts) ? requestRefusal
      : liveReviewRefusal(facts) ?? (facts.requestedChanges ? "Changes already requested for this review"
        : !facts.draftComments ? "Add comments on the current diff before requesting changes" : null),
    write: (db, cardId, facts, { runId, fingerprint }, board) => {
      refuseOlderDrafts(db, cardId, runId, fingerprint, "requesting changes");
      const { changes } = db.prepare("UPDATE review_comments SET state='requested' WHERE cardId=? AND runId=? AND fingerprint=? AND state='draft'").run(cardId, runId, fingerprint);
      if (!changes) throw new LifecycleRefusal("Add comments on the current diff before requesting changes");
      board.noteCard(cardId, `Changes requested on attempt ${facts.run!.attempt} (${changes} comment${changes === 1 ? "" : "s"}); they go to Pi in the next attempt`);
    },
  },
  {
    id: "L30", from: reviewStages, event: "accept-findings",
    guard: (facts, { runId, changedFiles }) => !latestReview(facts, runId) ? findingsRefusal
      : approvalPending(facts) ? "Approval is in progress; retry or withdraw it first"
        : liveReviewRefusal(facts) ?? (facts.pr.state === "OPEN" ? "The card's pull request is still open; merge it, or use Close without merging to end the card"
          : changedFiles ? "This run changed files; approve them, or use Close without merging to end the card" : null),
    write: moveTo("done"),
    reason: () => "Findings accepted; the run changed no files, so nothing was merged",
  },
  {
    // The approve slot is already held. Integration checks the repository, worktree and fingerprint around this check.
    id: "L31 check", from: reviewStages, event: "check-local-approval",
    guard: (facts, { runId }) => !latestReview(facts, runId) ? inspectRefusal
      : liveReviewRefusal(facts) ?? (facts.requestedChanges ? changesRequested : facts.draftComments ? "Submit or remove draft review comments before approving" : null),
    write: () => undefined,
  },
  {
    id: "L31 record", from: reviewStages, event: "record-approval",
    guard: (facts, { runId }) => !latestReview(facts, runId) ? approvalRefusal
      : facts.approval === "pending" ? "Approval already in progress"
        : liveReviewRefusal(facts) ?? (facts.requestedChanges ? changesRequested : null),
    write: (db, cardId, _facts, { runId, candidate }) => {
      db.prepare("INSERT INTO approvals(cardId, runId, candidate, merged) VALUES (?, ?, ?, 0) ON CONFLICT(cardId) DO UPDATE SET runId=excluded.runId, candidate=excluded.candidate, preparedHead=NULL, merged=0")
        .run(cardId, runId, candidate);
      clearMergeFailure(db, cardId);
    },
  },
  {
    id: "L33", from: reviewStages, event: "prepare-merge",
    guard: (facts, event) => sameApproval(facts, event) ? null : approvalChanged,
    write: (db, cardId, _facts, { preparedHead }) => {
      db.prepare("UPDATE approvals SET preparedHead=? WHERE cardId=? AND merged=0").run(preparedHead, cardId);
    },
  },
  {
    id: "L34", from: reviewStages, event: "complete-approval",
    guard: (facts, event) => latestReview(facts, event.runId) && sameApproval(facts, event) ? null : approvalChanged,
    write: (db, cardId, facts, { runId }) => {
      moveTo("done")(db, cardId, facts);
      db.prepare("UPDATE auto_review_jobs SET retry='', requeued=0 WHERE runId=? AND retry<>''").run(runId);
      db.prepare("UPDATE approvals SET merged=1 WHERE cardId=?").run(cardId);
      clearMergeFailure(db, cardId);
      db.prepare("DELETE FROM repair_merges WHERE cardId=?").run(cardId);
    },
    reason: facts => `Attempt ${facts.run!.attempt} approved and merged into local main`,
  },
  {
    id: "L35, L36, L38", from: stages, event: "cancel-approval",
    write: (db, cardId, _facts, { runId, includePrepared }) => {
      db.prepare("DELETE FROM approvals WHERE cardId=? AND runId=? AND merged=0 AND (? OR preparedHead IS NULL)").run(cardId, runId, +includePrepared);
    },
  },
];

/** Why a person's move has no row: a run to resolve, an archived card, or a hold or approval every move refuses. */
function unmovable(facts: Facts): string | null {
  if (facts.status === "running" || facts.status === "interrupted") return "Resolve the active or interrupted run first";
  return facts.status === "archived" ? "Restore this archived card to Done first" : personRefusal(facts);
}
/** Why an action has no row from the card's stage, in words a person can act on. Without one, the refusal names the action and the stage. */
const noRow: Partial<Record<Action, (facts: Facts) => string | null>> = {
  "move-to-ready": unmovable,
  reopen: unmovable,
  "move-to-triage": facts => unmovable(facts) ?? (facts.hotspotCard ? hotspotToTriage : unstartedToTriage),
  "mark-done": facts => unmovable(facts) ?? ranWork,
  close: () => "Only Triage, Ready, Failed and Review cards can be closed without merging",
  claim: facts => ({
    running: "Card already has an active run", interrupted: "Resolve the interrupted process before retrying", done: "Reopen this card before starting a run",
    archived: "Restore this archived card before starting a run", triage: "Move this card to Ready before starting a run",
  } as Partial<Record<CardStatus, string>>)[facts.status] ?? null,
  archive: () => "Only Done cards can be archived",
  restore: () => "Only archived cards can be restored",
  resolve: () => "Card is not interrupted",
  "request-changes": () => requestRefusal,
  "accept-findings": () => findingsRefusal,
  "check-local-approval": () => inspectRefusal,
  "record-approval": () => approvalRefusal,
  "prepare-merge": () => approvalChanged,
  "complete-approval": () => approvalChanged,
};

/**
 * The row `event` takes from the card's stage, or why it is refused. An action with no row is refused; a start or
 * outcome with no row is not, and writes nothing. Pure, so the model check decides exactly as `apply` does.
 */
export function decide(facts: Facts, event: LifecycleEvent, table: Table = transitions): { stage: Stage; row?: Row<EventType>; refusal?: string | LifecycleRefusal } {
  const { stage } = deriveStage(facts);
  const row = table.find(item => item.event === event.type && item.from.includes(stage));
  if (!row) {
    const action = actions.has(event.type as Action) ? event.type as Action : undefined;
    return { stage, refusal: action && (noRow[action]?.(facts) ?? `No ${action} from ${stage}`) };
  }
  const refusal = row.guard?.(facts, event);
  return refusal ? { stage, refusal } : { stage, row };
}

/** A refusal a person or caller can act on: a guard, a held slot, or an action with no transition from the card's stage. */
export class LifecycleRefusal extends Error {
  /** The refusal ends on its own (a dependency finishes, a run slot frees), so a queued start keeps its intent; any other drops it. */
  constructor(message: string, readonly wait = false) { super(message); }
}
/** A run could not start because the board's or the machine's run limit is full; it waits for a free slot. */
export class RunLimitError extends LifecycleRefusal {
  constructor(message: string) { super(message, true); }
}

/**
 * Sources whose cards start in Triage: a follow-up is an agent's suggestion nobody has decided on, `api` is a caller that
 * did not say who it is, PR comments and sentinels came from outside, and a conflict hotspot card is Topiary's own
 * question about the repo. Cards from the board (`ui`), the CLI, an accepted plan or a named agent such as Hermes were
 * already decided, so they start in Ready; auto pickup's limits still decide when they run.
 */
const undecidedSources = new Set(["api", "follow-up", "pr-comment", "sentinel", "conflict-hotspot"]);
/** L0: a new card, its text already redacted. */
type NewCard = { id: string; title: string; body: string; repo: string; source: string; idempotencyKey: string | null; createdAt: string; priority: number; unseen: boolean;
  /** Starts the card in Triage whatever its source, for a card its author is unsure of. */ triage?: boolean };
/** What a Lifecycle reads from GitHub sync's merge of the card's PR, which Board keeps. */
type Memory = (cardId: string) => Pick<Facts, "merging">;
/** Board's writer the moved rows still call: card notes. */
type Writers = Pick<Board, "noteCard">;

/** The token for a card's slot, holding what the operation read when it began. Only this object ends the operation. */
export type Operation = { readonly cardId: string; readonly kind: OperationKind; readonly token: number; readonly signal: AbortSignal; readonly facts: Facts };

type Held = { slot: Slot; op: Operation; abort: AbortController; released: Promise<void>; release: () => void };

export class Lifecycle {
  private readonly held = new Map<string, Held>();
  /** Cards whose transition is writing now. A write that reaches the lifecycle for the same card is refused (N3, N7). */
  private readonly writing = new Set<string>();
  private nextToken = 1;
  constructor(private readonly db: DatabaseSync, private readonly table: Table = transitions, private readonly memory?: Memory, private readonly writers?: Writers) {}

  holdKind(cardId: string): OperationKind | null { return this.held.get(cardId)?.slot.kind ?? null; }

  /** What a GitHub sync reads about the card's link before it awaits GitHub, for `observe-pr` (P5). */
  linkRead(cardId: string): LinkRead | undefined {
    const facts = this.facts(cardId);
    return facts && linkRead(facts);
  }

  hasPushIntent(cardId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM push_intents WHERE cardId=?").get(cardId);
  }

  pendingPushes(repo: string): PushIntent[] {
    return this.db.prepare("SELECT p.* FROM push_intents p JOIN cards c ON c.id=p.cardId WHERE c.repo=?").all(repo) as PushIntent[];
  }

  pushIntent(cardId: string): PushIntent | undefined {
    return this.db.prepare("SELECT * FROM push_intents WHERE cardId=?").get(cardId) as PushIntent | undefined;
  }

  /** Take the publish slot only for an intent that still holds the current approval and remote. */
  beginPublishRecovery(cardId: string, intentId: string): Operation | undefined {
    if (currentPublishIntent(this.db, cardId, intentId)) return this.begin(cardId, "publish");
    this.apply(cardId, { type: "recover-push", intentId, observation: { kind: "discard", note: "Topiary did not restore the interrupted publish because the card or its remote changed." } });
  }

  /** Persist the authorization before the holder makes its first remote write. */
  preparePush(op: Operation, input: PushAuthorization): void {
    this.requirePushHolder(op);
    transaction(this.db, () => {
      this.db.prepare(`INSERT OR REPLACE INTO push_intents(cardId, id, operation, runId, remoteUrl, candidate, approvalCandidate, pushedBy, expectedHead, failedRepair, previousClosedPr)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(op.cardId, randomUUID(), op.kind === "publish" ? "publish" : "review-push", input.runId, input.remoteUrl,
          input.candidate, input.approvalCandidate ?? null, input.pushedBy, input.expectedHead, input.failedRepair == null ? null : +input.failedRepair, input.previousClosedPr ?? null);
    });
  }

  /** Keep Git's successful receipt before opening or updating a pull request. */
  recordPushReceipt(op: Operation, moved: boolean): void {
    this.requirePushHolder(op);
    this.db.prepare("UPDATE push_intents SET remoteHead=expectedHead, moved=? WHERE cardId=?").run(+moved, op.cardId);
  }

  /** A push to the old repository proves nothing about a head in the new one. Runs in Board's remote-change transaction. */
  clearPushEvidence(repo: string): void {
    this.db.prepare("DELETE FROM push_intents WHERE cardId IN (SELECT id FROM cards WHERE repo=?)").run(repo);
    this.db.prepare("UPDATE cards SET prPushedSha=NULL, prPushedHead=NULL WHERE repo=? AND (prPushedSha IS NOT NULL OR prPushedHead IS NOT NULL)").run(repo);
  }

  // "Automatic PR feedback" writers that move no stage (m6). Board keeps the readers and the conflict hotspot log.

  /** Hands run `runId` the card's waiting feedback, for a start whose claim did not take it already. */
  handOffFeedback(cardId: string, runId: string, source: CiFeedbackSource): void {
    transaction(this.db, () => handOffFeedback(this.db, cardId, runId, source));
  }
  /** Puts back feedback a run took but could not act on (its session was rejected), unless newer feedback arrived. */
  restoreFeedback(cardId: string, feedback: { headSha: string; failures: string; source: CiFeedbackSource }): void {
    transaction(this.db, () => storeFeedback(this.db, cardId, feedback.source, feedback.headSha, feedback.failures, new Date().toISOString(), true));
  }
  clearFeedback(cardId: string): void { clearFeedback(this.db, cardId); }
  /** Records the outcome of the conflict repair `runId` holds, once; see `settleRepair`. */
  settleConflictRepair(cardId: string, runId: string, failed: boolean): void { transaction(this.db, () => settleRepair(this.db, cardId, runId, failed)); }
  /** Stores the card's current conflict; Board logs its files for the hotspot count in the same transaction. */
  recordMergeFailure(cardId: string, files: string[], details: string): void { storeMergeFailure(this.db, cardId, files, details); }
  clearMergeFailure(cardId: string): void { transaction(this.db, () => clearMergeFailure(this.db, cardId)); }
  /**
   * A local card's conflict is going to an automatic repair run: `candidate` is the card's work as it stood and `files`
   * the paths that conflicted. The claim binds it to the run Topiary starts next (L10); a person's start, or cancelling
   * the queued start, drops it. Only that run may merge without Approve; see `Integration.mergeRepairedConflict`.
   */
  recordRepairMerge(cardId: string, candidate: string, files: string[]): void {
    this.db.prepare("INSERT INTO repair_merges(cardId, candidate, files, runId) VALUES (?, ?, ?, NULL) ON CONFLICT(cardId) DO UPDATE SET candidate=excluded.candidate, files=excluded.files, runId=NULL")
      .run(cardId, candidate, JSON.stringify(files));
  }
  /** Removes and returns the card's waiting repair merge: each repair gets one chance to merge without Approve. */
  takeRepairMerge(cardId: string): { candidate: string; files: string[]; runId: string | null } | undefined {
    const row = this.db.prepare("DELETE FROM repair_merges WHERE cardId=? RETURNING candidate, files, runId").get(cardId) as { candidate: string; files: string; runId: string | null } | undefined;
    return row && { candidate: row.candidate, files: JSON.parse(row.files) as string[], runId: row.runId };
  }

  private requirePushHolder(op: Operation): void {
    this.refuseInsideWrite(op.cardId, op.kind);
    if ((op.kind !== "push" && op.kind !== "publish") || this.held.get(op.cardId)?.op !== op || op.signal.aborted)
      throw new LifecycleRefusal("The push no longer holds the card");
  }

  *holding(kind: OperationKind): Iterable<string> {
    for (const [cardId, { slot }] of this.held) if (slot.kind === kind) yield cardId;
  }

  /** The card's facts, with the operation holding its slot; undefined for an unknown card. */
  facts(cardId: string): Facts | undefined {
    const facts = readFacts(this.db, cardId), memory = facts && this.memory?.(cardId);
    return facts && { ...facts, hold: this.holdKind(cardId), merging: memory?.merging ?? false };
  }

  /**
   * L0: inserts a new card, in Ready unless its author asked for Triage or its source is undecided, and returns that
   * status. An insert is not a status change, so no status row is written; the caller notes why a card skipped Triage.
   */
  create(card: NewCard): "ready" | "triage" {
    const status = card.triage || undecidedSources.has(card.source) ? "triage" : "ready";
    transaction(this.db, () => this.db.prepare("INSERT INTO cards(id, title, body, repo, status, source, idempotencyKey, createdAt, updatedAt, priority, unseen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(card.id, card.title, card.body, card.repo, status, card.source, card.idempotencyKey, card.createdAt, card.createdAt, card.priority, card.unseen ? 1 : 0));
    return status;
  }

  /**
   * Applies a person's or agent's action in one transaction, with no await, and returns the stage it leaves. A held
   * slot refuses it as the policy table says. Starts and outcomes go through `begin` and `end` only.
   */
  apply(cardId: string, event: ActionEvent): Stage {
    // Types stop a start or an outcome here at compile time; this stops one that a cast or untyped caller lets through.
    if (!actions.has(event.type)) throw new LifecycleRefusal(`${event.type} is not an action; operations start with begin and end with end`);
    return transaction(this.db, () => this.applyNow(cardId, event, "action"));
  }

  /** `apply`, once the slot lets the action go ahead: it waits out, or aborts, a holder the policy table says to. */
  async applyWhenFree(cardId: string, event: ActionEvent): Promise<Stage> {
    if (!actions.has(event.type)) throw new LifecycleRefusal(`${event.type} is not an action; operations start with begin and end with end`);
    return this.whenFree(cardId, event.type, () => this.apply(cardId, event));
  }

  /**
   * Takes the card's slot for an operation, applying the start's transition when the table has one. Throws a refusal
   * when the slot is taken or the start is refused, and the slot stays as it was.
   */
  begin(cardId: string, kind: OperationKind, input?: OperationInput): Operation {
    if (!operations.has(kind)) throw new LifecycleRefusal(`${kind} is not an operation; actions go through apply`);
    this.refuseInsideWrite(cardId, kind);
    const holder = this.held.get(cardId)?.slot;
    const decision = slotDecision(holder, kind);
    if (decision !== "free") throw new LifecycleRefusal(holder?.kind === "approve" && kind === "approve" ? "Approval is already in progress" : busy(holder!, kind, decision));
    const facts = transaction(this.db, () => {
      this.applyNow(cardId, { type: kind, ...input }, "operation");
      return readFacts(this.db, cardId);
    });
    if (!facts) throw new LifecycleRefusal("Card not found");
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
  async beginWhenFree(cardId: string, kind: OperationKind, input?: OperationInput): Promise<Operation> {
    if (!operations.has(kind)) throw new LifecycleRefusal(`${kind} is not an operation; actions go through apply`);
    return this.whenFree(cardId, kind, () => this.begin(cardId, kind, input));
  }

  /**
   * Applies the operation's outcome and frees its slot. Only the operation that holds the slot ends it: any other,
   * including one that already ended, is dropped and returns false (N7). The slot is freed even when the outcome is
   * refused, and the refusal is thrown.
   */
  end(op: Operation, result?: OperationResult): boolean {
    const held = this.held.get(op.cardId);
    if (held?.op !== op || held.slot.token !== op.token) return false;
    // Refused before the try, so a write that calls `end` cannot free the slot its own operation still holds.
    this.refuseInsideWrite(op.cardId, `${op.kind}.end`);
    try {
      if (!op.signal.aborted && result && this.facts(op.cardId)?.run?.id !== op.facts.run?.id) throw new LifecycleRefusal("The run changed during this operation; refresh the card");
      transaction(this.db, () => this.applyNow(op.cardId, { type: `${op.kind}.end`, result: op.signal.aborted ? undefined : result }, "operation"));
    } finally {
      if (!releaseSlot(held.slot, op.token)) {
        this.held.delete(op.cardId);
        held.release();
      }
    }
    return true;
  }

  /** Runs `act` once `event` no longer waits on the slot. The last check and `act` run in one synchronous step. */
  async whenFree<T>(cardId: string, event: EventType, act: () => T): Promise<T> {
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
    if (!facts) throw new LifecycleRefusal("Card not found");
    const holder = this.held.get(cardId)?.slot;
    if (source === "action" && holder) {
      const decision = slotDecision(holder, event.type);
      if (decision !== "free") {
        // Keep the approval and cleanup refusals from the guards, including any earlier refusal such as a dependency.
        const refusal = holder.kind === "approve" || holder.kind === "cleanup" ? decide(facts, event, this.table).refusal : undefined;
        throw refusal instanceof LifecycleRefusal ? refusal : new LifecycleRefusal(refusal ?? busy(holder, event.type, decision));
      }
    }
    const { stage, row, refusal } = decide(facts, event, this.table);
    if (refusal) throw typeof refusal === "string" ? new LifecycleRefusal(refusal) : refusal;
    if (!row) return stage;
    const { last } = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS last FROM card_events").get() as { last: number };
    // Types refuse an async writer; this catches a cast. Its synchronous part rolls back with the transaction. A Lifecycle
    // made without Board's writers (a unit test's) has no row that calls them.
    const result: unknown = row.write(this.db, cardId, facts, event, this.writers!);
    if (typeof (result as { then?: unknown } | null)?.then === "function") throw new Error(`${row.id} returned a promise; a write must finish inside its transaction`);
    // N6: the card_status_events trigger records every status change the write made, on any card. Each needs a reason
    // that is not blank by JavaScript's rule (SQLite's trim keeps tabs and newlines), whether the write set it or not.
    const written = this.db.prepare("SELECT id, cardId, fromStatus, toStatus, reason FROM card_events WHERE id>? AND toStatus IS NOT NULL").all(last) as { id: number; cardId: string; fromStatus: string; toStatus: string; reason: string }[];
    const unexplained = written.filter(item => item.reason.trim() === "");
    if (unexplained.length) {
      const reason = redact(row.reason?.(facts, event) ?? "").trim().slice(0, 2000);
      if (!reason) throw new Error(`${row.id} changes a card's status without a reason`);
      for (const item of unexplained) {
        this.db.prepare("UPDATE card_events SET reason=? WHERE id=?").run(reason, item.id);
        logAfterCommit(this.db, `[card ${item.cardId.slice(0, 8)}] ${item.fromStatus} -> ${item.toStatus}: ${reason}`);
      }
    }
    return deriveStage(this.facts(cardId)!).stage;
  }
}

function busy(holder: Slot, event: EventType, decision: Policy): string {
  return decision === "refuse" ? `A ${holder.kind} is in progress on this card, so ${event} is refused` : `A ${holder.kind} is in progress on this card; ${event} waits for it to finish`;
}

/** Log lines written inside `transaction`, per database, waiting for the outermost one to commit. */
const pendingLogs = new WeakMap<DatabaseSync, string[]>();

/**
 * Logs `line` once the write it describes is committed. Inside `transaction` it waits for the outermost one to commit
 * and is dropped if its part rolls back; outside, it is logged now.
 */
export function logAfterCommit(db: DatabaseSync, line: string): void {
  const pending = pendingLogs.get(db);
  if (pending) pending.push(line);
  else console.log(line);
}

/**
 * Runs `work` in one BEGIN IMMEDIATE transaction, or in a savepoint inside the caller's. `logAfterCommit` lines wait for
 * the outermost `transaction` to commit, and a rollback drops those its part wrote. Callers' own transactions go through
 * here too (`Board.transaction`); one opened with a bare BEGIN gets its lines when the savepoint is released.
 */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  const nested = db.isTransaction, outermost = !pendingLogs.has(db);
  if (outermost) pendingLogs.set(db, []);
  const pending = pendingLogs.get(db)!, mark = pending.length;
  try {
    db.exec(nested ? "SAVEPOINT lifecycle" : "BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec(nested ? "RELEASE lifecycle" : "COMMIT");
      if (outermost) for (const line of pending) console.log(line);
      return result;
    } catch (error) {
      db.exec(nested ? "ROLLBACK TO lifecycle; RELEASE lifecycle" : "ROLLBACK");
      pending.length = mark;
      throw error;
    }
  } finally {
    if (outermost) pendingLogs.delete(db);
  }
}
