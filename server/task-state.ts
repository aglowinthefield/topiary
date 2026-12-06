import type { TaskState } from "../shared/api.js";
import type { Board } from "./board.js";
import { readCriteria } from "../shared/findings.js";

// A card as unconscious-development's contract TaskState (docs/contract/task-state.schema.json), found by the key UD
// created it with. docs/contract/README.md says how each field is filled.

type Verdict = NonNullable<TaskState["verdict"]>;
type Finding = Verdict["findings"][number];
const severities: unknown[] = ["blocker", "major", "minor"];
const categories: unknown[] = ["bug", "testing", "maintainability", "documentation", "security", "performance"];
const findingKeys = ["category", "fix", "line", "path", "severity", "title", "why"];
const commit = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const text = (value: unknown) => typeof value === "string" && value !== "";

/** A requested change that is already a contract finding. The reviewer's `{path, line, comment}` changes are not. */
function isFinding(item: unknown): item is Finding {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const value = item as Record<string, unknown>;
  return Object.keys(value).every(key => findingKeys.includes(key)) && severities.includes(value.severity) && categories.includes(value.category) &&
    [value.title, value.why, value.fix, value.path].every(text) && (value.line === undefined || (Number.isInteger(value.line) && (value.line as number) >= 1));
}

/** The TaskState of the card on `repo`'s board that has `key`, or undefined when no card has it. */
export function taskState(board: Board, repo: string, key: string): TaskState | undefined {
  const card = board.getCardByIdempotencyKey(repo, key);
  if (!card) return undefined;
  // Reviews newest first; a review still running, or one that stopped without a verdict, leaves the last verdict standing.
  const review = board.listAutoReviewJobs(card.id).find(job => job.verdict);
  const requests: unknown = review?.requests ? JSON.parse(review.requests) : [];
  const merged = board.listMergeCommits(repo).get(card.id);
  return {
    contract: 1,
    key,
    cardId: card.id,
    // Interrupted waits for a person to release a run a restart cut off; the contract has no such status.
    status: card.status === "interrupted" ? "failed" : card.status,
    verdict: review ? {
      contract: 1,
      verdict: review.verdict as Verdict["verdict"],
      reason: review.verdictReason,
      criteria: readCriteria(review.criteria),
      findings: Array.isArray(requests) ? requests.filter(isFinding) : [],
    } : null,
    mergedSha: merged && commit.test(merged) ? merged : null,
    prUrl: card.prUrl?.startsWith("https://") ? card.prUrl : null,
    updatedAt: card.updatedAt,
  };
}
