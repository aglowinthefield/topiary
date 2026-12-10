import { availableParallelism } from "node:os";
import { runTimeoutMinutes } from "../shared/run-limits.js";

/**
 * Every limit on what a board may start, decided here. Call sites ask; they do not compare numbers themselves.
 *
 * - Loop guards stop automatic repair loops (send-backs, CI fixes, retries). They always apply: without them a
 *   failure can repeat forever. The reviewer send-back limit is one too, but each board sets it
 *   (`reviewerSendBackLimit` in shared/card-state.ts).
 * - Capacity is how many runs and agent reviews a board runs at once. It always applies.
 * - The run time limit stops one run after the board's set minutes. It always applies.
 * - Spend limits (daily automatic starts, daily cost budget, per-run cost limit, the largest diff the agent reviewer takes) apply only
 *   when the board's Limits switch is on. It is off by default, so a development board runs unthrottled; the stored
 *   values are kept for when it is turned on.
 */

/** Loop guards. Each stops one kind of automatic repeat; a person takes over after it. */
export const loopGuards = {
  /** Refused commit or pre-push hooks sent back to the agent in a row. */
  hookSendBacks: 2,
  /** Runs Topiary starts to fix a card's failing CI. */
  ciFixRuns: 3,
  /**
   * Conflict repairs that did not resolve their conflict: the run failed, or the head it left, changed or not, still
   * conflicts with the main tip the run was told to merge. A repair that resolved it does not count, since while
   * approved pull requests merge one at a time, main moves under the rest and conflicts again within minutes.
   */
  failedConflictRepairs: 3,
  /** Conflict repairs of a card's pull request in all, so a file every merge touches can't be repaired forever. */
  conflictRepairs: 10,
  /**
   * Conflict repairs of a card on a local board in all, counted with its pull-request repairs. Nothing judges a local
   * repair's outcome, so every one counts.
   */
  localConflictRepairs: 3,
  /** Runs of one card Topiary pushes to open its pull request without Approve. */
  autoPullRequestPushes: 3,
  /** Minutes before each automatic retry of a temporary provider failure; one entry per retry. */
  autoRetryDelaysMinutes: [1, 5, 15],
} as const;

/** Why Topiary stops repairing a card's pull request conflicts, or null while it may try again. */
export function conflictRepairRefusal(repairs: { failed: number; total: number }): string | null {
  if (repairs.failed >= loopGuards.failedConflictRepairs) return `${loopGuards.failedConflictRepairs} automatic repairs did not resolve its conflicts`;
  if (repairs.total >= loopGuards.conflictRepairs) return `it has already been repaired automatically ${loopGuards.conflictRepairs} times`;
  return null;
}

/** A board's stored limit settings. Spend limits use 0 or null for "none". */
export type LimitSettings = {
  limitsEnabled: boolean;
  pickupConcurrency: number;
  autoReviewConcurrency: number;
  pickupDailyLimit: number;
  pickupCostBudget: number | null;
  runCostLimit: number | null;
  runTimeoutMinutes: number;
  autoReviewMaxFiles: number;
  autoReviewMaxPatchChars: number;
};

/** The spend limits in force: the stored ones when Limits is on, none when it is off. */
export function spendLimits(board: LimitSettings): { dailyStarts: number; costBudget: number | null; runCost: number | null; reviewMaxFiles: number; reviewMaxPatchChars: number } {
  if (!board.limitsEnabled) return { dailyStarts: 0, costBudget: null, runCost: null, reviewMaxFiles: 0, reviewMaxPatchChars: 0 };
  return { dailyStarts: board.pickupDailyLimit, costBudget: board.pickupCostBudget, runCost: board.runCostLimit, reviewMaxFiles: board.autoReviewMaxFiles, reviewMaxPatchChars: board.autoReviewMaxPatchChars };
}

/** The limits one run starts with: its time limit always, its cost limit only when Limits is on. A board-less repo gets the defaults. */
export function runLimits(board: LimitSettings | undefined): { timeoutMinutes: number; costLimit: number | null } {
  return { timeoutMinutes: board?.runTimeoutMinutes ?? runTimeoutMinutes.default, costLimit: board ? spendLimits(board).runCost : null };
}

/**
 * Whether a run's spend so far is over its cost limit. `spent` is a running float sum of Pi's per-message costs, so
 * $0.10 + $0.20 comes to 0.30000000000000004; a millionth of a cent of slack absorbs that and still catches any real
 * overage, which Pi reports in at least that much.
 */
export function runCostExceeded(costLimit: number | null, spent: number): boolean {
  return costLimit !== null && spent - costLimit > 1e-8;
}

/** Whether the daily start limit is used up, given the automatic starts in the last 24 hours. */
export function dailyStartsReached(board: LimitSettings, starts: number): boolean {
  const { dailyStarts } = spendLimits(board);
  return dailyStarts > 0 && starts >= dailyStarts;
}

/** When the next automatic start is allowed, if the daily limit is used up; `starts` are ISO times, oldest first. */
export function nextStartAt(board: LimitSettings, starts: string[]): string | null {
  const { dailyStarts } = spendLimits(board);
  if (dailyStarts === 0 || starts.length < dailyStarts) return null;
  return new Date(Date.parse(starts[starts.length - dailyStarts]) + 86_400_000).toISOString();
}

/** Whether the last 24 hours' spend has reached the daily cost budget. */
export function budgetReached(board: LimitSettings, cost24h: number): boolean {
  const { costBudget } = spendLimits(board);
  return costBudget !== null && cost24h >= costBudget;
}

/**
 * Machine capacity: agents (card runs plus agent reviews) at once across every board. Each one ends with the
 * repository's tests, often headless browsers, so boards that are each within their own concurrency can still
 * swamp the machine together. `setting` is the stored value; 0 means automatic, a quarter of the CPU cores.
 */
export function machineAgentLimit(setting: number, cores = availableParallelism()): number {
  return setting > 0 ? setting : Math.max(2, Math.floor(cores / 4));
}
/** The most agents a person may allow at once. */
export const maxMachineAgents = 32;
/** How many more agents may start now across every board. */
export function freeAgentSlots(setting: number, active: number): number {
  return Math.max(0, machineAgentLimit(setting) - active);
}
/** Whether automatic work must wait for an agent slot. A run a person starts counts but is never refused. */
export function atMachineCapacity(setting: number, active: number): boolean {
  return freeAgentSlots(setting, active) === 0;
}

/** Whether the board already runs as many cards as it may. */
export function atRunCapacity(board: LimitSettings, running: number): boolean {
  return running >= board.pickupConcurrency;
}

/** How many more agent reviews the board may run now. */
export function freeReviewSlots(board: LimitSettings, reviewing: number): number {
  return Math.max(0, board.autoReviewConcurrency - reviewing);
}
/** Whether the board already runs as many agent reviews as it may. */
export function atReviewCapacity(board: LimitSettings, reviewing: number): boolean {
  return freeReviewSlots(board, reviewing) === 0;
}

/**
 * Why automatic pickup may not start another card on this board right now, or null when it may. `wait` means a slot
 * frees by itself (a run finishes, the 24-hour window moves); `budget` means spend has to age out or the budget rise.
 * `machine.waiting` counts finishing work (agent reviews, automatic pull request drafts) that waits only for an agent
 * slot. Each holds a free slot, so finishing work beats starting it: the 2-second pickup tick would otherwise take every
 * slot a run frees before the 5-second review and pull request ticks see it.
 */
export function autoStartRefusal(board: LimitSettings, usage: { running: number; starts: number; cost24h: number; machine?: { setting: number; active: number; waiting?: number } }): { kind: "machine" | "capacity" | "daily" | "budget"; reason: string } | null {
  if (usage.machine) {
    const { setting, active, waiting = 0 } = usage.machine;
    if (atMachineCapacity(setting, active)) return { kind: "machine", reason: `Topiary is running ${active} agents, its limit across all boards` };
    if (atMachineCapacity(setting, active + waiting))
      return { kind: "machine", reason: `${waiting} finished card${waiting === 1 ? " waits" : "s wait"} for an agent slot to review it or draft its pull request, and finishing work goes first` };
  }
  if (atRunCapacity(board, usage.running)) return { kind: "capacity", reason: `at its ${board.pickupConcurrency}-run concurrency limit` };
  if (dailyStartsReached(board, usage.starts)) return { kind: "daily", reason: `used its ${board.pickupDailyLimit} automatic starts for the last 24 hours` };
  if (budgetReached(board, usage.cost24h)) return { kind: "budget", reason: "reached its daily cost budget" };
  return null;
}

/** Why the agent reviewer may not take this diff, or null. A larger diff goes to a person. */
export function reviewDiffRefusal(board: LimitSettings, diff: { files: number; patchChars?: number | null }): string | null {
  const { reviewMaxFiles, reviewMaxPatchChars } = spendLimits(board);
  if (reviewMaxFiles > 0 && diff.files > reviewMaxFiles)
    return `Diff has ${diff.files} changed files, over this board's auto-review limit of ${reviewMaxFiles}; review it yourself, or raise the limit in the board settings`;
  if (reviewMaxPatchChars > 0 && diff.patchChars != null && diff.patchChars > reviewMaxPatchChars)
    return `Diff is ${Number.isFinite(diff.patchChars) ? `${diff.patchChars} characters` : "very large"}, over this board's auto-review limit of ${reviewMaxPatchChars}; review it yourself, or raise the limit in the board settings`;
  return null;
}

/** Whether the reviewer needs the patch size at all, which costs a full diff. */
export const needsPatchSize = (board: LimitSettings) => spendLimits(board).reviewMaxPatchChars > 0;
