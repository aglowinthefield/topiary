// What the server sends over its HTTP API. The server, the UI (src/) and the CLI (scripts/) all read these, so each
// shape is declared once here, as a Zod schema with its type inferred from it. shared/api.ts builds each
// route's response from them, and docs/openapi.json is generated from those (npm run openapi).
// Code in shared/ runs in the browser too: lint refuses node:* imports here. The UI and the CLI import only the types,
// which the bundler drops, so Zod stays out of the browser bundle unless something there imports a schema.
import { z } from "zod";

export const cardStatus = z.enum([
  "triage",
  "ready",
  "running",
  "review",
  "failed",
  "interrupted",
  "done",
  "archived",
]);
export type CardStatus = z.infer<typeof cardStatus>;
/** A whole number from -100 to 100 (default 0); higher is picked up first. */
export type CardPriority = number;
/** Token and cost columns are null for attempts recorded before Topiary tracked usage; new attempts start at 0. */
export const usageFields = {
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  cost: z.number().nullable(),
};
/** See server/provider-failure.ts for what each kind means. */
const providerFailureKind = z.enum([
  "invalid-history",
  "output-blocked",
  "billing",
  "auth",
  "invalid-request",
  "rate-limit",
  "transient",
  "unknown",
]);
export type ProviderFailureKind = z.infer<typeof providerFailureKind>;
/** Why a run happened, so a card's cost can be split into its first attempt and the rework after it. */
const runKind = z.enum(["first", "send_back", "ci_fix", "retry", "rerun"]);
export type RunKind = z.infer<typeof runKind>;
/** What a running Pi is doing now: its latest tool, that tool's turn, and when the tool started (ISO time). */
const liveActivity = z.strictObject({
  tool: z.string(),
  /** The call's command or path, redacted and cut to 200 characters (see `describeToolCall`). */
  detail: z.string(),
  turn: z.number(),
  since: z.string(),
});
export type LiveActivity = z.infer<typeof liveActivity>;

/**
 * Why a Review card is not waiting for a person: an agent is reviewing it (or is about to), Topiary is about to send
 * its failing CI back to Pi, or its PR is waiting on GitHub (checks, merge queue, the merge reaching main). A rerun the
 * agent reviewer or a person asked for, or an automatic conflict repair on a local board, waiting for a free run slot
 * (`rerun_queued`) is the agent's turn too.
 */
const reviewWait = z.enum(["agent_review", "ci_fix", "github", "rerun_queued"]);
export type ReviewWait = z.infer<typeof reviewWait>;
/**
 * What a person does next with a Review card that is their turn: approve changed files (`pr_ready`) or close a run
 * that changed none and has no open PR (`accept_findings`). Null while it is not their turn, while the change count is
 * unknown, or while something else (an approval in progress, a merge failure, a closed PR or failing checks) has to be
 * dealt with first.
 * `agent_approved`: the agent reviewer approved the latest attempt and only your Approve is left. The agent reviewer
 * handed the attempt to you with `changes_requested` (it asked for changes the card can no longer be sent back for),
 * `review_stopped` (it stopped before a verdict, so Review again may be all it needs) or `needs_you` (anything else: a
 * check only a person can make, or work Topiary would not review). `resolve_threads`: the pushed PR's checks pass and only
 * its unresolved review threads (`prUnresolvedThreads`) stop it merging, so it waits on you to resolve them on GitHub.
 */
const reviewAction = z.enum([
  "pr_ready",
  "accept_findings",
  "agent_approved",
  "needs_you",
  "changes_requested",
  "review_stopped",
  "resolve_threads",
]);
export type ReviewAction = z.infer<typeof reviewAction>;
/**
 * The pull request linked to a card on a github-pr board. `prOverrideUrl` replaces the branch lookup.
 * `prPushedRunId` is the run whose work Approve last pushed to the PR; a newer run needs Approve again.
 * `prCiPending` is set while Topiary holds a CI failure to send back to Pi (waiting for the other checks to settle).
 * `prClosedNumber` is the closed PR the card ran again past; sync ignores it, so Approve opens a new one.
 * `prUnresolvedThreads` counts the open PR's unresolved review threads when they are all that stops it merging, else 0.
 * `prDraft` is whether the open PR was a draft at the last GitHub sync; null when there is none or it is not known yet.
 */
const cardPullRequest = {
  prOverrideUrl: z.string().nullable(),
  prNumber: z.number().nullable(),
  prUrl: z.string().nullable(),
  prState: z.enum(["OPEN", "CLOSED", "MERGED"]).nullable(),
  prChecks: z.string().nullable(),
  prError: z.string().nullable(),
  ciReworks: z.number(),
  ciReworkSha: z.string().nullable(),
  prPushedHead: z.string().nullable(),
  prPushedSha: z.string().nullable(),
  autoMergeRefusal: z.string().nullable(),
  prPushedRunId: z.string().nullable(),
  prCiPending: z.number(),
  prUnresolvedThreads: z.number(),
  prDraft: z.boolean().nullable(),
  conflictRepairs: z.number(),
  conflictRepairFailures: z.number(),
  conflictRepairRunId: z.string().nullable(),
  conflictRepairMain: z.string().nullable(),
  conflictRepairKey: z.string().nullable(),
  prCommentsSeen: z.string().nullable(),
  prClosedNumber: z.number().nullable(),
  /** Topiary's status comment on the card's PR, as `owner/repo#number:commentId`; see `updatePullRequestStatus`. */
  prStatusComment: z.string().nullable(),
};

/**
 * Where a card came from: `ui`, `cli`, `plan`, `follow-up`, `api` (an API caller that named
 * none) or the agent name an API caller supplied (Hermes sends `hermes`). `manual` marks older cards whose source is unknown.
 */
export type CardSource = string;

export const card = z
  .strictObject({
    id: z.string(),
    title: z.string(),
    body: z.string(),
    repo: z.string(),
    status: cardStatus,
    source: z.string(),
    /** A whole number from -100 to 100 (default 0); higher is picked up first. */
    priority: z.number(),
    idempotencyKey: z.string().nullable(),
    /** Cards made from this card's plan report; null until the plan is used. Stays set if those cards are deleted. */
    createdCardIds: z.array(z.string()).nullable(),
    /**
     * JSON list of findings: the card's first agent review's requested changes, part of its scope like its acceptance
     * criteria, which later reviews check instead of looking for new work. Empty until a review gives a verdict.
     */
    fixList: z.string(),
    /** JSON list of findings the agent reviewer recorded that the card does not fix; its pull request lists them under Known gaps. */
    knownGaps: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    turns: z.number(),
    turnsIncomplete: z.number(),
    attempts: z.number(),
    reviewRounds: z.number(),
    runAgent: z.string(),
    reviewAgent: z.string(),
    /** 1 when an older attempt or review of this card has no usage record, so its totals are a lower bound. */
    usageIncomplete: z.number(),
    /** Spend on every run after the first attempt; null when there were none or none recorded usage. */
    reworkCost: z.number().nullable(),
    /** Cards on the same board that must be Done or archived before this one starts. */
    dependsOn: z.array(z.string()),
    /** True while any card in dependsOn is not Done or archived. */
    blocked: z.boolean(),
    /** Topiary merged this card into local main (local integration), not through a PR. */
    locallyMerged: z.boolean(),
    /** The latest run ended with a `topiary-plan` block: this card produced a plan, not code. */
    planOnly: z.boolean(),
    /** Last time the latest run's agent reported anything; null before the first run. */
    lastActivityAt: z.string().nullable(),
    /** When a Review card last entered Review (see `isStaleReview`); null on cards in other lanes. */
    reviewSince: z.string().nullable(),
    /** Times the agent reviewer sent this card back to its implementer; null when its board has auto-review off. */
    reviewerSendBacks: z.number().nullable(),
    /** Send-backs its board allows before the reviewer's next request for changes goes to a person. */
    reviewerSendBackLimit: z.number(),
    /** Automatic retries spent after temporary provider failures since the card's last successful run. */
    autoRetries: z.number(),
    /** When auto-pickup may retry this Ready card after a temporary provider failure; null when no retry is waiting. */
    autoRetryAt: z.string().nullable(),
    /** Set only for Review cards that are not your turn; null means a person is needed (or the card is not in Review). */
    reviewWait: reviewWait.nullable(),
    /** Where the card waits for an agent review to start on its board (1 is next); null when it is not queued. */
    reviewQueue: z
      .strictObject({ position: z.number(), of: z.number() })
      .nullable(),
    /** See `ReviewAction`. */
    reviewAction: reviewAction.nullable(),
    /** A start is queued: asked for during a restart drain, or refused by the run limit (see `startQueuedForSlot`). */
    startQueued: z.boolean(),
    /** The queued start waits for a free run slot on the card's board, not for a restart. */
    startQueuedForSlot: z.boolean(),
    /** Files attached to the card, including those sent with discussion messages. */
    attachmentCount: z.number(),
    /** 1 when the card was created outside the board's UI and the operator has not opened the board since. */
    unseen: z.number(),
    /** A Failed card's reason in a few words (see `summarizeFailure`); null on other cards. */
    failureSummary: z.string().nullable(),
    /** On a Running card: why its run may be going in circles, such as repeating one tool call (see server/stuck.ts); null while it looks fine. */
    stuck: z.string().nullable(),
    /** Done cards on a local board with a GitHub remote: is the merge on origin/main (last fetch)? */
    originMain: z.enum(["pushed", "local"]).optional(),
    /** Only the card lists carry it; null when no run is in progress or it has not used a tool yet. */
    live: liveActivity.nullable().optional(),
    ...usageFields,
    ...cardPullRequest,
  })
  .meta({ id: "Card" });
export type Card = z.infer<typeof card>;

export const run = z
  .strictObject({
    id: z.string(),
    cardId: z.string(),
    attempt: z.number(),
    status: z.enum(["running", "review", "failed", "interrupted"]),
    /** The run's process: Topiary's run shim (server/pi-shim.mjs) that owns Pi, or the Worktrunk hooks before Pi starts. */
    pid: z.number().nullable(),
    /** When `pid` started, as the OS reports it, so a restarted server tells the run's shim from a process that reused its pid. */
    pidStart: z.string().nullable(),
    /** Bytes of the run's Pi event log the board has applied; a reattaching server replays up to here with effects off. */
    eventsOffset: z.number(),
    /** Characters of transcript the board holds back now, while they might start a secret. */
    heldOutput: z.number(),
    /** The worker's state for what it writes to the transcript next, as of `eventsOffset` (JSON; see server/worker.ts). */
    followState: z.string().nullable(),
    worktree: z.string().nullable(),
    sessionId: z.string(),
    output: z.string(),
    error: z.string().nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    turns: z.number(),
    turnsIncomplete: z.number(),
    startedBy: z.enum(["manual", "auto"]),
    agent: z.string(),
    lastActivityAt: z.string().nullable(),
    ciFix: z.number(),
    /** 0 when Topiary started this run on its own (pickup, a hook fix, a send-back, a CI fix or conflict repair, automatic recovery); 1 for a person's start and any start that may replay one (a queued start, a narration retry), and for runs from before it was recorded. */
    byPerson: z.number(),
    /** The agent's final message, in markdown. Null for runs that never replied. */
    report: z.string().nullable(),
    /** Why a failed run's provider call failed, when the error text names one; null for other failures and successes. */
    failureKind: providerFailureKind.nullable(),
    /** Id of the failed run whose rejected session this run replaced with a fresh one; null for ordinary runs. */
    recoveryOf: z.string().nullable(),
    /** Pi's session file for this run, as Pi itself reported it at startup; null when unknown (older runs, or Pi never got that far). */
    sessionFile: z.string().nullable(),
    /** 1 when this failed automatic run put its card back in Ready for an automatic retry, so it does not pause pickup. */
    retryScheduled: z.number(),
    /** Why Topiary thinks this run may be going in circles (see server/stuck.ts); null while it looks fine. */
    stuck: z.string().nullable(),
    /** Files the run's work changes against main, as of the last time Topiary looked; null until it has. */
    changedFiles: z.number().nullable(),
    /** Turbo cache use by the run's tasks: tasks run, cache hits, and the time the hits saved, in ms; 0 without turbo. */
    cacheTasks: z.number(),
    cacheHits: z.number(),
    cacheSavedMs: z.number(),
    /** Why the run happened; only a card's run list carries it (see src/run-kinds.ts). */
    kind: runKind.optional(),
    ...usageFields,
  })
  .meta({ id: "Run" });
export type Run = z.infer<typeof run>;

const dayPoint = z.strictObject({
  date: z.string(),
  succeeded: z.number(),
  failed: z.number(),
  interrupted: z.number(),
  cost: z.number(),
  created: z.number(),
  done: z.number(),
  reviewCost: z.number(),
});
export type DayPoint = z.infer<typeof dayPoint>;
const groupRow = z.strictObject({
  name: z.string(),
  runs: z.number(),
  failed: z.number(),
  cost: z.number(),
  tokens: z.number(),
  avgMinutes: z.number().nullable(),
});
export type GroupRow = z.infer<typeof groupRow>;
const sendBackReason = z.enum(["verification", "visual", "writeup", "code"]);
export type SendBackReason = z.infer<typeof sendBackReason>;
const churnCard = z.strictObject({
  id: z.string(),
  title: z.string(),
  runs: z.number(),
  attempts: z.number(),
  cost: z.number(),
});
/** One board's week (Monday, UTC). `cost` is run plus agent review spend; `reworkCost` is runs after the first attempt. */
const churnRow = z.strictObject({
  repo: z.string(),
  week: z.string(),
  runs: z.number(),
  cards: z.number(),
  runsPerCard: z.number().nullable(),
  cost: z.number(),
  reworkCost: z.number(),
  reworkShare: z.number().nullable(),
  reworkByKind: z.partialRecord(runKind, z.number()),
  sendBacks: z.number(),
  // Each reason by name, rather than a record, so the contract lists them as properties.
  sendBackReasons: z.strictObject({
    verification: z.number(),
    visual: z.number(),
    writeup: z.number(),
    code: z.number(),
  }) satisfies z.ZodType<Record<SendBackReason, number>>,
  /** Runs Topiary killed at the run timeout, and runs a person stopped, read from the line Topiary wrote when it stopped them. */
  timeouts: z.number(),
  stops: z.number(),
  topCards: z.array(churnCard),
});
export type ChurnRow = z.infer<typeof churnRow>;
/** Ways Topiary steps into a run or card on its own, in the order Statistics lists them. */
export const interventionKinds = [
  "stuck_steer",
  "wrap_up",
  "send_back",
  "hook_send_back",
  "ci_fix",
  "conflict_repair",
  "retry",
  "kept_handoff",
  "known_gaps",
] as const;
const interventionKind = z.enum(interventionKinds);
export type InterventionKind = z.infer<typeof interventionKind>;
/**
 * One kind of intervention in range. `cost` is the spend of the runs it started. `merged`, `closed` and `open` count
 * its distinct cards by how they ended. `reachedReview` and `timedOut` count the runs it steered, for the stuck steer
 * and the wrap-up message only, and are null for the other kinds.
 */
const interventionRow = z.strictObject({
  kind: interventionKind,
  count: z.number(),
  runsStarted: z.number(),
  cost: z.number(),
  merged: z.number(),
  closed: z.number(),
  open: z.number(),
  reachedReview: z.number().nullable(),
  timedOut: z.number().nullable(),
});
export type InterventionRow = z.infer<typeof interventionRow>;
export const stats = z
  .strictObject({
    days: z.number().nullable(),
    summary: z.strictObject({
      cardsCreated: z.number(),
      cardsDone: z.number(),
      runs: z.number(),
      successRate: z.number().nullable(),
      cost: z.number(),
      tokens: z.number(),
      avgRunMinutes: z.number().nullable(),
      avgLeadHours: z.number().nullable(),
      autoShare: z.number().nullable(),
      reviewRounds: z.number(),
      ciReworks: z.number(),
      agentReviews: z.number(),
      agentReviewsMerged: z.number(),
    }),
    /** Turbo cache across runs in range; hitRate is null when no run used turbo. */
    buildCache: z.strictObject({
      tasks: z.number(),
      hits: z.number(),
      hitRate: z.number().nullable(),
      savedMinutes: z.number(),
    }),
    daily: z.array(dayPoint),
    tokens: z.strictObject({
      input: z.number(),
      output: z.number(),
      cacheRead: z.number(),
      cacheWrite: z.number(),
    }),
    byAgent: z.array(groupRow),
    byRepo: z.array(groupRow),
    cardStatus: z.array(
      z.strictObject({ status: z.string(), count: z.number() }),
    ),
    /** Closes without merging in range, by reason ('' = not given), most common first, a skipped reason last among ties. A card closed twice counts twice. */
    closeReasons: z.array(
      z.strictObject({ reason: z.string(), count: z.number() }),
    ),
    /** Newest week first; within a week, the busiest board first. */
    churn: z.array(churnRow),
    /** Every intervention kind, in `interventionKinds` order, zeros included. */
    interventions: z.array(interventionRow),
  })
  .meta({ id: "Stats" });
export type Stats = z.infer<typeof stats>;

const logLevel = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof logLevel>;
export const logEntry = z.strictObject({
  seq: z.number(),
  at: z.string(),
  level: logLevel,
  message: z.string(),
});
export type LogEntry = z.infer<typeof logEntry>;

/** One `topiary doctor` check. `fix` says what to run or do when it does not pass; backticks mark commands. INFO rows never pass or fail. */
export const doctorCheck = z.strictObject({
  status: z.enum(["pass", "warn", "fail", "info"]),
  name: z.string(),
  detail: z.string(),
  fix: z.string().optional(),
});
export type DoctorCheck = z.infer<typeof doctorCheck>;
