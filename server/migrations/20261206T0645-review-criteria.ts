import type { DatabaseSync } from "node:sqlite";

/**
 * `criteria` on an agent review: the contract criteria its last verdict checked (acceptance criteria, fix-list items,
 * persona invariants), as JSON, so the card shows them as rows instead of prose in the reason. Older reviews have none.
 */
export default function reviewCriteria(db: DatabaseSync): void {
  db.exec("ALTER TABLE auto_review_jobs ADD COLUMN criteria TEXT NOT NULL DEFAULT ''");
}
