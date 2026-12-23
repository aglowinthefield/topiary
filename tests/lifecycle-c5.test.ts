// c5 in docs/lifecycle.md: pins "Review sub-stages today", the rule behind a Review card's `reviewWait` and
// `reviewAction`, which Board reads from `deriveStage` in server/lifecycle.ts. A row changes only with a planned change that names it.
// Each guard or precedence rule has a row where it alone decides the result, so another guard cannot hide a regression.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type CiFeedbackSource } from "../server/board.js";

type Facts = {
  /** The card's board. Default "pr", a github-pr board. */
  board?: "local" | "pr" | "archived";
  /** Agent review was turned on before the latest run finished, or after it. */
  autoReview?: "before" | "equal" | "after";
  /** An earlier attempt that finished in review with 3 changed files and an agent approval, and changes the person requested on it. */
  older?: "reviewed" | "requested";
  /** The latest attempt failed, which moves the card to Failed. */
  latestFailed?: boolean;
  /** Moves the card here last: "ready" through `setStatus`, "review" by hand, a state no writer makes after a failed attempt. */
  status?: "ready" | "review";
  /** `retry`: a person's Review again is queued on this review. */
  job?: { state: "running" | "needs_human" | "approved"; changes?: string; handoff?: string; requeued?: boolean; retry?: boolean; verdict?: "request_changes" | "needs_human"; noVerdict?: boolean };
  /** A person's PR Approve is between its checks and its push. */
  approvingPullRequest?: boolean;
  /** Approve holds the card in memory before it writes its approval (`Board.hold`). */
  held?: boolean;
  /** `threads`: unresolved review threads that alone block the merge. */
  pr?: { state: "OPEN" | "CLOSED" | "MERGED"; checks?: "passing" | "pending" | "failing" | null; ciPending?: boolean; threads?: number };
  /** Which run `prPushedRunId` names. */
  pushed?: "latest" | "older";
  /** The person set a PR link by hand. */
  override?: boolean;
  feedback?: CiFeedbackSource;
  /** A `queued_starts` row: "slot" waits for a run slot (`untilSlot=1`), "drain" replays after a restart. */
  queued?: "slot" | "drain";
  /** A draft review comment, or changes the person requested, on the latest run. */
  comments?: "draft" | "requested";
  approval?: boolean;
  mergeFailure?: boolean;
  /** The latest run's `changedFiles`. Default 1. */
  changedFiles?: number | null;
};
type Row = { name: string; facts: Facts; wait: string | null; action: string | null };

const url = "https://github.com/example/c5/pull/1";

/** Builds one row's card on its own board with Board's writers, and reads what the rule derives. */
async function derive(board: Board, index: number, facts: Facts): Promise<{ wait: string | null; action: string | null }> {
  const repo = `/c5/${index}`, repoBoard = board.addRepo(repo, false);
  if (facts.board !== "local") {
    board.setRemoteUrl(repoBoard.id, "https://github.com/example/c5");
    if (facts.board !== "archived") board.setIntegration(repoBoard.id, "github-pr");
  }
  if (facts.autoReview === "before") {
    board.setAutoReview(repoBoard.id, true);
    // Enabled before the run finished, without waiting on the clock.
    board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt='2000-01-01T00:00:00.000Z' WHERE id=?").run(repoBoard.id);
  }
  // Agent review jobs are written straight to the table: their writer, AutoReview, runs a real reviewer.
  const insertJob = (cardId: string, runId: string, job: NonNullable<Facts["job"]>) => board.sqlite
    .prepare("INSERT INTO auto_review_jobs(cardId, runId, state, startedAt, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost, changes, handoff, requeued, retry, verdict, noVerdict) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)")
    .run(cardId, runId, job.state, new Date().toISOString(), job.changes ?? "", job.handoff ?? "", job.requeued ? 1 : 0, job.retry ? "{}" : "", job.verdict ?? "", job.noVerdict ? 1 : 0);
  const card = board.createCard({ repo, title: "c5", body: "" });
  board.setStatus(card.id, "ready");
  // Person starts, so running reviews from earlier rows never hit the machine agent limit (runs/I3).
  const start = () => board.claim(card.id, { kind: "person" });
  if (facts.older || facts.pushed === "older") {
    const older = start();
    board.finish(older.id, "review");
    if (facts.pushed === "older") board.recordPullRequestPush(card.id, older.id, "pushed-commit");
    // In the older-run cases, falling back to this attempt would show a different action.
    if (facts.older) {
      board.recordChangedFiles(older.id, 3);
      insertJob(card.id, older.id, { state: "approved" });
    }
    if (facts.older === "requested") {
      board.addReviewComment(card.id, older.id, "fp", "README.md", 1, "add", "line", "Fix this");
      board.requestChanges(card.id, older.id, "fp");
    }
  }
  const run = start();
  board.finish(run.id, facts.latestFailed ? "failed" : "review");
  if (facts.autoReview === "after" || facts.autoReview === "equal") {
    board.setAutoReview(repoBoard.id, true);
    const cutoff = facts.autoReview === "equal" ? board.getRun(run.id)!.finishedAt : "2099-01-01T00:00:00.000Z";
    board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt=? WHERE id=?").run(cutoff, repoBoard.id);
  }
  if (facts.changedFiles !== null) board.recordChangedFiles(run.id, facts.changedFiles ?? 1);
  if (facts.comments) {
    board.addReviewComment(card.id, run.id, "fp", "README.md", 1, "add", "line", "Fix this");
    if (facts.comments === "requested") board.requestChanges(card.id, run.id, "fp");
  }
  // The rerun override still reads this overlap from older databases, although neither writer now creates it.
  if (facts.job) insertJob(card.id, run.id, facts.job);
  if (facts.override) board.setPullRequestOverride(card.id, url);
  if (facts.pr) {
    const before = board.getCard(card.id)!.status;
    board.recordPullRequest(card.id, { number: 1, url, ...facts.pr });
    // Since m5a a closed PR fails a Review card in the same write (L64); these rows read a closed PR on the card's stage as it was.
    if (facts.pr.state === "CLOSED") board.sqlite.prepare("UPDATE cards SET status=?, prError=? WHERE id=?").run(before, null, card.id);
  }
  if (facts.pushed === "latest") board.recordPullRequestPush(card.id, run.id, "pushed-commit");
  if (facts.feedback === "ci") board.recordCiFailure(card.id, "sha", "test failed");
  if (facts.feedback === "push" || facts.feedback === "commit") board.recordPushFailure(card.id, "sha", "hook refused", facts.feedback);
  if (facts.feedback === "conflict") board.recordConflictRepair(card.id, "key", "sha", ["README.md"], "conflict");
  if (facts.feedback === "comment") board.recordCommentRequests(card.id, "sha", "[]", "comment-1");
  if (facts.mergeFailure) board.recordMergeFailure(card.id, ["README.md"], "conflict");
  if (facts.approval) board.recordApproval(card.id, run.id, "candidate");
  if (facts.queued) board.queueStart(card.id, "person", facts.queued === "slot" ? { why: "for c5" } : undefined);
  if (facts.status === "ready") board.setStatus(card.id, "ready");
  if (facts.status === "review") board.sqlite.prepare("UPDATE cards SET status='review' WHERE id=?").run(card.id);
  if (facts.board === "archived") board.archiveBoard(repoBoard.id);
  const pushing = facts.approvingPullRequest ? board.lifecycle.begin(card.id, "push") : undefined;
  const release = facts.held ? board.hold(card.id) : undefined;
  const current = board.getCard(card.id)!;
  release?.();
  if (pushing) board.lifecycle.end(pushing);
  // Every card read lists the live boards, so retire this row's board to keep later rows from slowing down.
  if (facts.board !== "archived") board.archiveBoard(repoBoard.id);
  return { wait: current.reviewWait, action: current.reviewAction };
}

const open = { state: "OPEN" } as const, pushedOpen = { pr: open, pushed: "latest" } as const;
const changes = "[{\"path\":\"README.md\",\"comment\":\"Fix\"}]";
const handoff = { state: "needs_human", handoff: "Check the copy" } as const;
const sentBack = { state: "needs_human", changes } as const;

const rows: Row[] = [
  // Outside review.*: no wait and no action. Each row holds facts that would give both a wait or an action otherwise.
  { name: "a Ready card whose latest run is in review", facts: { autoReview: "before", status: "ready" }, wait: null, action: null },
  { name: "a Failed card whose failed latest attempt follows a reviewed one", facts: { older: "reviewed", latestFailed: true, pr: { state: "MERGED" } }, wait: null, action: null },
  { name: "a Review card whose latest attempt failed gets no wait", facts: { older: "reviewed", latestFailed: true, status: "review", pr: { state: "MERGED" } }, wait: null, action: null },
  { name: "a Review card whose latest attempt failed gets no action", facts: { older: "reviewed", latestFailed: true, status: "review" }, wait: null, action: null },
  // An archived board has no wait (a live local board would give agent_review here), so its card still gets an action.
  { name: "a Review card on an archived board", facts: { board: "archived", autoReview: "before" }, wait: null, action: "pr_ready" },

  // Pull-request board, step 1: no prState and the agent review is running or queued.
  { name: "pr step 1: agent review running", facts: { job: { state: "running" } }, wait: "agent_review", action: null },
  { name: "manual PR link without synced state or a queued review", facts: { override: true }, wait: null, action: "pr_ready" },
  { name: "manual PR link alone does not cancel a queued review", facts: { autoReview: "before", override: true }, wait: "agent_review", action: null },
  { name: "open pushed PR wins over eligible review on a PR board", facts: { autoReview: "before", ...pushedOpen }, wait: "github", action: null },
  { name: "eligible review wins on a local board", facts: { board: "local", autoReview: "before", ...pushedOpen }, wait: "agent_review", action: null },
  { name: "a run finishing exactly at the review cutoff is not queued", facts: { autoReview: "equal" }, wait: null, action: "pr_ready" },
  { name: "pr step 1: agent review queued", facts: { autoReview: "before" }, wait: "agent_review", action: null },
  { name: "pr step 1: agent review turned on after the run finished", facts: { autoReview: "after" }, wait: null, action: "pr_ready" },
  { name: "pr step 1: a requeued review is queued again", facts: { autoReview: "before", job: { state: "approved", requeued: true } }, wait: "agent_review", action: null },
  { name: "pr step 1: a finished review does not queue again", facts: { autoReview: "before", job: { state: "approved" } }, wait: null, action: "agent_approved" },
  { name: "pr step 1: a draft comment takes the card out of the review queue", facts: { autoReview: "before", comments: "draft" }, wait: null, action: "pr_ready" },
  { name: "pr step 1: requested changes take the card out of the review queue", facts: { autoReview: "before", comments: "requested" }, wait: null, action: "pr_ready" },
  { name: "pr step 1: an approval takes the card out of the review queue", facts: { autoReview: "before", approval: true }, wait: null, action: null },
  { name: "pr step 1: a merge failure takes the card out of the review queue", facts: { autoReview: "before", mergeFailure: true }, wait: null, action: null },
  { name: "pr step 1: Approve holding the card takes it out of the review queue", facts: { autoReview: "before", held: true }, wait: null, action: null },
  { name: "pr step 1: a PR approval in progress takes the card out of the review queue", facts: { autoReview: "before", approvingPullRequest: true }, wait: null, action: "pr_ready" },
  { name: "pr step 1: a Review again on the pushed hand-off PR is queued", facts: { autoReview: "before", ...pushedOpen, job: { ...handoff, requeued: true, retry: true } }, wait: "agent_review", action: null },
  { name: "pr step 1: a requeued hand-off without Review again stays the person's", facts: { autoReview: "before", ...pushedOpen, job: { ...handoff, requeued: true } }, wait: null, action: "needs_you" },
  { name: "pr step 1: Review again needs the latest run pushed", facts: { autoReview: "before", pr: open, pushed: "older", job: { ...handoff, requeued: true, retry: true } }, wait: null, action: "needs_you" },
  { name: "pr step 1: needs a missing prState, so a running review behind a pushed PR falls through", facts: { ...pushedOpen, job: { state: "running" } }, wait: "github", action: null },
  // Step 2.
  { name: "pr step 2: merged", facts: { pr: { state: "MERGED" } }, wait: "github", action: null },
  { name: "pr step 2: merged beats an unpushed run", facts: { pr: { state: "MERGED" }, pushed: "older" }, wait: "github", action: null },
  // Step 3: the handoff draft.
  { name: "pr step 3: handoff draft with pending checks", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "pending" }, job: handoff }, wait: null, action: "needs_you" },
  { name: "pr step 3: handoff draft with green checks", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "passing" }, job: handoff }, wait: null, action: "needs_you" },
  { name: "pr step 3: a needs_human verdict with no changes is a handoff", facts: { ...pushedOpen, job: { state: "needs_human" } }, wait: null, action: "needs_you" },
  { name: "pr step 3: a hand-off whose verdict asked for changes says so", facts: { ...pushedOpen, job: { ...handoff, verdict: "request_changes" } }, wait: null, action: "changes_requested" },
  { name: "pr step 3: a hand-off whose review stopped before a verdict says so, over an older verdict", facts: { ...pushedOpen, job: { ...handoff, verdict: "request_changes", noVerdict: true } }, wait: null, action: "review_stopped" },
  { name: "local: a review that stopped before a verdict says so", facts: { board: "local", job: { state: "needs_human", noVerdict: true } }, wait: null, action: "review_stopped" },
  { name: "local: a hand-off whose verdict asked for changes says so", facts: { board: "local", job: { ...handoff, verdict: "request_changes" } }, wait: null, action: "changes_requested" },
  { name: "pr step 3: a send-back handed off when its rerun could not start is a handoff", facts: { ...pushedOpen, job: { state: "needs_human", changes, handoff: "Check the copy" } }, wait: null, action: "needs_you" },
  { name: "pr step 3: a handoff beats comment feedback", facts: { ...pushedOpen, job: handoff, feedback: "comment" }, wait: null, action: "needs_you" },
  { name: "pr step 3: a handoff beats failing checks with CI pending", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing", ciPending: true }, job: handoff }, wait: null, action: "needs_you" },
  { name: "pr step 3: a send-back is not a handoff", facts: { ...pushedOpen, job: sentBack }, wait: "github", action: null },
  { name: "pr step 3: needs the latest run pushed, even behind a PR link override", facts: { override: true, pr: open, pushed: "older", job: handoff }, wait: "github", action: null },
  // Step 4: not open, or work not pushed.
  { name: "pr step 4: no PR yet", facts: {}, wait: null, action: "pr_ready" },
  { name: "pr step 4: closed PR", facts: { pr: { state: "CLOSED" }, pushed: "latest" }, wait: null, action: null },
  { name: "pr step 4: open PR, nothing pushed", facts: { pr: open }, wait: null, action: "pr_ready" },
  { name: "pr step 4: open PR, an older run pushed", facts: { pr: open, pushed: "older" }, wait: null, action: "pr_ready" },
  { name: "pr step 4: an older run pushed, even with conflict feedback", facts: { pr: open, pushed: "older", feedback: "conflict" }, wait: null, action: null },
  { name: "pr step 4: a PR link override skips the pushed-run check", facts: { override: true, pr: open, pushed: "older" }, wait: "github", action: null },
  // Step 5.
  { name: "pr step 5: conflict feedback", facts: { ...pushedOpen, feedback: "conflict" }, wait: "ci_fix", action: null },
  { name: "pr step 5: comment feedback", facts: { ...pushedOpen, feedback: "comment" }, wait: "ci_fix", action: null },
  { name: "pr step 5: comment feedback beats failing checks", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing" }, feedback: "comment" }, wait: "ci_fix", action: null },
  // Step 6.
  { name: "pr step 6: no checks reported", facts: pushedOpen, wait: "github", action: null },
  { name: "pr step 6: pending checks", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "pending" } }, wait: "github", action: null },
  { name: "pr step 6: passing checks", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "passing" } }, wait: "github", action: null },
  { name: "pr step 6: ci feedback with passing checks still waits on GitHub", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "passing" }, feedback: "ci" }, wait: "github", action: null },
  { name: "pr step 6: hook feedback does not stop the GitHub wait", facts: { ...pushedOpen, feedback: "push" }, wait: "github", action: null },
  { name: "pr step 6: passing checks blocked only by review threads are the person's", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "passing", threads: 2 } }, wait: null, action: "resolve_threads" },
  { name: "pr step 6: a PR link override with threads is the person's too", facts: { override: true, pr: { state: "OPEN", checks: "passing", threads: 1 }, pushed: "older" }, wait: null, action: "resolve_threads" },
  { name: "pr step 6: threads with pending checks still wait on GitHub", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "pending", threads: 2 } }, wait: "github", action: null },
  { name: "pr step 6: threads on a PR from an older run leave Approve", facts: { pr: { state: "OPEN", checks: "passing", threads: 2 }, pushed: "older" }, wait: null, action: "pr_ready" },
  { name: "pr step 6: a reviewer handoff beats threads", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "passing", threads: 2 }, job: handoff }, wait: null, action: "needs_you" },
  // Step 7.
  { name: "pr step 7: failing checks with CI still pending", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing", ciPending: true } }, wait: "ci_fix", action: null },
  { name: "pr step 7: failing checks with ci feedback", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing" }, feedback: "ci" }, wait: "ci_fix", action: null },
  { name: "pr step 7: failing checks alone", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing" } }, wait: null, action: null },
  { name: "pr step 7: failing checks with hook feedback", facts: { ...pushedOpen, pr: { state: "OPEN", checks: "failing" }, feedback: "commit" }, wait: null, action: null },

  // Local board: step 1 without the prState condition, otherwise no wait.
  { name: "local: agent review running", facts: { board: "local", job: { state: "running" } }, wait: "agent_review", action: null },
  { name: "local: agent review queued", facts: { board: "local", autoReview: "before" }, wait: "agent_review", action: null },
  { name: "local: prState does not matter", facts: { board: "local", job: { state: "running" }, pr: open, pushed: "latest" }, wait: "agent_review", action: null },
  { name: "local: nothing waiting", facts: { board: "local" }, wait: null, action: "pr_ready" },
  { name: "local: PR facts give no GitHub wait", facts: { board: "local", pr: { state: "MERGED" } }, wait: null, action: "pr_ready" },
  { name: "local: conflict feedback, not queued", facts: { board: "local", feedback: "conflict" }, wait: null, action: null },

  // The rerun override needs a `queued_starts` row with untilSlot=1 and one of three reasons.
  { name: "rerun: reviewer send-back queued for a slot", facts: { job: sentBack, queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: reviewer send-back on a local board", facts: { board: "local", job: sentBack, queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: reviewer send-back not queued", facts: { job: sentBack }, wait: null, action: "needs_you" },
  { name: "rerun: reviewer send-back queued for a restart replay", facts: { job: sentBack, queued: "drain" }, wait: null, action: "needs_you" },
  { name: "rerun: a send-back needs a missing prState", facts: { job: sentBack, pr: open, queued: "slot" }, wait: null, action: "needs_you" },
  { name: "rerun: a send-back needs a needs_human verdict", facts: { job: { state: "approved", changes }, queued: "slot" }, wait: null, action: "agent_approved" },
  { name: "rerun: a send-back needs reviewer changes", facts: { job: { state: "needs_human" }, queued: "slot" }, wait: null, action: "needs_you" },
  { name: "rerun: a send-back handed off when its rerun could not start does not rerun", facts: { job: { state: "needs_human", changes, handoff: "Check the copy" }, queued: "slot" }, wait: null, action: "needs_you" },
  { name: "rerun: a handoff is not a send-back", facts: { job: handoff, queued: "slot" }, wait: null, action: "needs_you" },
  { name: "rerun: requested changes queued", facts: { comments: "requested", queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: requested changes not queued", facts: { comments: "requested" }, wait: null, action: "pr_ready" },
  { name: "rerun: requested changes on an older attempt do not count", facts: { older: "requested", queued: "slot" }, wait: null, action: "pr_ready" },
  { name: "rerun: draft comments are not requested changes", facts: { comments: "draft", queued: "slot" }, wait: null, action: "pr_ready" },
  { name: "rerun: local conflict feedback queued", facts: { board: "local", feedback: "conflict", queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: pr conflict feedback queued stays ci_fix", facts: { ...pushedOpen, feedback: "conflict", queued: "slot" }, wait: "ci_fix", action: null },
  { name: "rerun: other feedback on a local board does not count", facts: { board: "local", feedback: "push", queued: "slot" }, wait: null, action: "pr_ready" },
  { name: "rerun: a queued start alone does not count", facts: { queued: "slot" }, wait: null, action: "pr_ready" },
  { name: "rerun: beats agent_review", facts: { job: { state: "running" }, comments: "requested", queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: beats ci_fix", facts: { ...pushedOpen, feedback: "comment", comments: "requested", queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: beats the handoff draft", facts: { ...pushedOpen, job: handoff, comments: "requested", queued: "slot" }, wait: "rerun_queued", action: null },
  { name: "rerun: never beats github", facts: { ...pushedOpen, comments: "requested", queued: "slot" }, wait: "github", action: null },
  { name: "rerun: never beats a merged PR", facts: { pr: { state: "MERGED" }, comments: "requested", queued: "slot" }, wait: "github", action: null },

  // reviewAction, with no wait.
  { name: "action: changed files not counted yet", facts: { changedFiles: null }, wait: null, action: null },
  { name: "action: approval pending", facts: { approval: true }, wait: null, action: null },
  { name: "action: Approve holding the card before it records an approval", facts: { held: true }, wait: null, action: null },
  { name: "action: merge failure", facts: { mergeFailure: true }, wait: null, action: null },
  { name: "action: zero changed files", facts: { changedFiles: 0 }, wait: null, action: "accept_findings" },
  { name: "action: zero changed files beats a closed PR", facts: { changedFiles: 0, pr: { state: "CLOSED" } }, wait: null, action: "accept_findings" },
  { name: "action: zero changed files with an open PR has nothing to accept or approve", facts: { changedFiles: 0, pr: open }, wait: null, action: null },
  { name: "action: zero changed files with an open PR keeps the reviewer's hand-off", facts: { changedFiles: 0, ...pushedOpen, job: handoff }, wait: null, action: "needs_you" },
  { name: "action: zero changed files still waits for an approval", facts: { changedFiles: 0, approval: true }, wait: null, action: null },
  { name: "action: zero changed files still waits for a merge failure", facts: { changedFiles: 0, mergeFailure: true }, wait: null, action: null },
  { name: "action: zero changed files gets no action while a wait holds", facts: { changedFiles: 0, job: { state: "running" } }, wait: "agent_review", action: null },
  { name: "action: zero changed files on the latest attempt, after an attempt that changed files", facts: { older: "reviewed", changedFiles: 0 }, wait: null, action: "accept_findings" },
  { name: "action: an agent approval of an older attempt does not count", facts: { older: "reviewed" }, wait: null, action: "pr_ready" },
  { name: "action: zero changed files beats an agent approval", facts: { changedFiles: 0, job: { state: "approved" } }, wait: null, action: "accept_findings" },
  { name: "action: zero changed files beats a needs_human verdict", facts: { changedFiles: 0, job: handoff }, wait: null, action: "accept_findings" },
  { name: "action: failing checks on an unpushed run", facts: { pr: { state: "OPEN", checks: "failing" } }, wait: null, action: null },
  { name: "action: a closed PR beats an agent approval", facts: { pr: { state: "CLOSED" }, job: { state: "approved" } }, wait: null, action: null },
  { name: "action: failing checks beat an agent approval", facts: { pr: { state: "OPEN", checks: "failing" }, job: { state: "approved" } }, wait: null, action: null },
  { name: "action: agent approved", facts: { job: { state: "approved" } }, wait: null, action: "agent_approved" },
  { name: "action: agent needs a person", facts: { job: handoff }, wait: null, action: "needs_you" },
  { name: "action: no agent verdict", facts: {}, wait: null, action: "pr_ready" },
];

// One test, so every mismatch is reported by row name in one assertion, even when the suite force-exits.
test("c5: every branch of the review sub-stage rule", async t => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "topiary-lifecycle-c5-")), board = new Board(join(dir, "board.sqlite"));
  try {
    // Each row makes a few dozen small commits; skipping fsync keeps the table near two seconds.
    board.sqlite.exec("PRAGMA synchronous=OFF");
    const mismatches: string[] = [];
    for (const [index, row] of rows.entries()) {
      let got: { wait: string | null; action: string | null } | string;
      try { got = await derive(board, index, row.facts); } catch (error) { got = `threw ${error instanceof Error ? error.message : String(error)}`; }
      const want = { wait: row.wait, action: row.action };
      if (JSON.stringify(got) !== JSON.stringify(want)) mismatches.push(`${row.name}: want ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
    assert.deepEqual(mismatches, []);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
