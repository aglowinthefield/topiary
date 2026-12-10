import type { DatabaseSync } from "node:sqlite";

/**
 * Two columns for the review threads Topiary keeps on a card's open pull request:
 * - `prUnresolvedThreads`: the unresolved review threads when they are all that stops the pull request merging, so the
 *   card shows the merge as the operator's to unblock rather than a wait on GitHub. 0 when they are not, or are unknown.
 * - `reviewThreadsPending`: nonzero while a review round, a push or a failed reply may have left a settled finding's
 *   thread open, so a sync answers and resolves it (server/review-record.ts). It grows with each, as `knownGapsPending`.
 */
export default function reviewThreads(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN prUnresolvedThreads INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE cards ADD COLUMN reviewThreadsPending INTEGER NOT NULL DEFAULT 0;`);
}
