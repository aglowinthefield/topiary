import type { DatabaseSync } from "node:sqlite";

// P6 (docs/lifecycle.md, "Merge settlement"): a merged PR that GitHub sync could not tie to a run is marked on the
// card instead of settling it, so nothing is deleted and the card waits for a person (`review.merged_unproven`).
export default function up(db: DatabaseSync): void {
  db.exec("ALTER TABLE cards ADD COLUMN prMergeUnproven INTEGER NOT NULL DEFAULT 0");
}
