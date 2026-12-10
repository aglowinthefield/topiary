import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { atMachineCapacity, autoStartRefusal, machineAgentLimit, budgetReached, loopGuards, nextStartAt, reviewDiffRefusal, runCostExceeded, runLimits, spendLimits, type LimitSettings } from "../server/repo-limits.js";
import { validateRunCostLimit, validateRunTimeoutMinutes } from "../shared/run-limits.js";

const stored: LimitSettings = { limitsEnabled: true, pickupConcurrency: 2, autoReviewConcurrency: 1, pickupDailyLimit: 2, pickupCostBudget: 5, runCostLimit: 1.5, runTimeoutMinutes: 45, autoReviewMaxFiles: 10, autoReviewMaxPatchChars: 1000 };
const off: LimitSettings = { ...stored, limitsEnabled: false };

test("spend limits apply only while the board's limits are on; the stored values are kept", () => {
  assert.deepEqual(spendLimits(stored), { dailyStarts: 2, costBudget: 5, runCost: 1.5, reviewMaxFiles: 10, reviewMaxPatchChars: 1000 });
  assert.deepEqual(spendLimits(off), { dailyStarts: 0, costBudget: null, runCost: null, reviewMaxFiles: 0, reviewMaxPatchChars: 0 });
  const starts = ["2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z"];
  assert.equal(nextStartAt(stored, starts), "2026-01-02T00:00:00.000Z");
  assert.equal(nextStartAt(off, starts), null);
  assert.equal(budgetReached(stored, 6), true);
  assert.equal(budgetReached(off, 6), false);
  assert.match(reviewDiffRefusal(stored, { files: 11 }) ?? "", /11 changed files, over this board's auto-review limit of 10/);
  assert.match(reviewDiffRefusal(stored, { files: 1, patchChars: 2000 }) ?? "", /2000 characters/);
  assert.equal(reviewDiffRefusal(off, { files: 500, patchChars: 10_000_000 }), null);
});

test("capacity applies whether limits are on or off, and is checked first", () => {
  assert.equal(autoStartRefusal(off, { running: 2, starts: 0, cost24h: 0 })?.kind, "capacity");
  assert.equal(autoStartRefusal(off, { running: 1, starts: 99, cost24h: 99 }), null);
  assert.equal(autoStartRefusal(stored, { running: 1, starts: 2, cost24h: 0 })?.kind, "daily");
  assert.equal(autoStartRefusal(stored, { running: 1, starts: 0, cost24h: 5 })?.kind, "budget");
});

test("a run's time limit always applies, and its cost limit only while limits are on", () => {
  assert.deepEqual(runLimits(stored), { timeoutMinutes: 45, costLimit: 1.5 });
  assert.deepEqual(runLimits(off), { timeoutMinutes: 45, costLimit: null });
  assert.deepEqual(runLimits(undefined), { timeoutMinutes: 60, costLimit: null }, "a repository without a board gets the defaults");
  assert.equal(runCostExceeded(1.5, 1.5), false, "spend at the limit is not over it");
  assert.equal(runCostExceeded(1.5, 1.51), true);
  // The worker sums Pi's per-message costs as floats, so test the running totals, not literals.
  const total = (costs: number[]) => costs.reduce((sum, cost) => sum + cost, 0);
  assert.notEqual(total([0.1, 0.2]), 0.3, "the float sum really is off");
  assert.equal(runCostExceeded(0.3, total([0.1, 0.2])), false, "$0.10 + $0.20 does not trip a $0.30 limit");
  assert.equal(runCostExceeded(0.3, total(Array(30).fill(0.01))), false, "thirty $0.01 messages do not trip a $0.30 limit");
  assert.equal(runCostExceeded(0.3, total([0.1, 0.2, 0.0001])), true, "a hundredth of a cent over trips it");
  assert.equal(runCostExceeded(0.3, total([0.1, 0.2, 0.000001])), true, "a ten-thousandth of a cent over trips it");
  assert.equal(runCostExceeded(null, 1000), false);
});

test("run limit settings are checked before they are stored", () => {
  assert.equal(validateRunTimeoutMinutes(15), 15);
  assert.equal(validateRunTimeoutMinutes(1440), 1440);
  for (const bad of [14, 1441, 30.5, "30", null]) assert.throws(() => validateRunTimeoutMinutes(bad), /Run time limit must be a whole number of minutes from 15 to 1440/);
  assert.equal(validateRunCostLimit(null), null);
  assert.equal(validateRunCostLimit(2.345), 2.35, "rounded to cents");
  for (const bad of [0, 0.001, 10_001, Number.NaN, "5"]) assert.throws(() => validateRunCostLimit(bad), /Per-run cost limit must be off or between \$0.01 and \$10,000/);
});

test("a board stores its run limits: 60 minutes and no cost limit to start, bad values refused, and each set alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-run-limits-")), repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const repoBoard = board.addRepo(repo);
    assert.equal(repoBoard.runTimeoutMinutes, 60);
    assert.equal(repoBoard.runCostLimit, null);
    assert.deepEqual(board.runLimitsFor(repo), { timeoutMinutes: 60, costLimit: null });
    assert.equal(board.setRunLimits(repoBoard.id, { timeoutMinutes: 90 }).runTimeoutMinutes, 90);
    assert.equal(board.setRunLimits(repoBoard.id, { costLimit: 2.5 }).runTimeoutMinutes, 90, "setting one leaves the other");
    assert.deepEqual(board.runLimitsFor(repo), { timeoutMinutes: 90, costLimit: null }, "the cost limit waits for limits to be on");
    board.setLimitsEnabled(repoBoard.id, true);
    assert.deepEqual(board.runLimitsFor(repo), { timeoutMinutes: 90, costLimit: 2.5 });
    assert.throws(() => board.setRunLimits(repoBoard.id, { timeoutMinutes: 10 }), /from 15 to 1440/);
    assert.throws(() => board.setRunLimits(repoBoard.id, { costLimit: -1 }), /Per-run cost limit/);
    assert.throws(() => board.setRunLimits(repoBoard.id, { timeoutMinutes: 120, costLimit: -1 }), /Per-run cost limit/);
    assert.deepEqual(board.runLimitsFor(repo), { timeoutMinutes: 90, costLimit: 2.5 }, "a refused pair stores neither value");
    assert.equal(board.setRunLimits(repoBoard.id, { costLimit: null }).runCostLimit, null);
    assert.deepEqual(board.runLimitsFor(join(dir, "elsewhere")), { timeoutMinutes: 60, costLimit: null });
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("loop guards are fixed numbers, not board settings", () => {
  assert.equal(loopGuards.ciFixRuns, 3);
  assert.deepEqual([...loopGuards.autoRetryDelaysMinutes], [1, 5, 15]);
});

test("the machine limit defaults to a quarter of the cores, at least 2, and is checked before any board limit", () => {
  assert.equal(machineAgentLimit(0, 16), 4);
  assert.equal(machineAgentLimit(0, 4), 2);
  assert.equal(machineAgentLimit(3, 16), 3);
  assert.equal(atMachineCapacity(3, 3), true);
  assert.equal(atMachineCapacity(3, 2), false);
  assert.equal(autoStartRefusal(off, { running: 0, starts: 0, cost24h: 0, machine: { setting: 2, active: 2 } })?.kind, "machine");
  assert.equal(autoStartRefusal(off, { running: 0, starts: 0, cost24h: 0, machine: { setting: 2, active: 1 } }), null);
  assert.match(autoStartRefusal(off, { running: 0, starts: 0, cost24h: 0, machine: { setting: 2, active: 1, waiting: 1 } })?.reason ?? "", /1 finished card waits for an agent slot/,
    "a review or draft waiting for a slot holds it against pickup");
  assert.equal(autoStartRefusal(off, { running: 0, starts: 0, cost24h: 0, machine: { setting: 3, active: 1, waiting: 1 } }), null, "a slot beyond the waiting work is free");
});
