import type { DatabaseSync } from "node:sqlite";

/**
 * `boards.reviewerSendBackLimit`: how many times the agent reviewer may send a card back to its implementer before its
 * next request for changes goes to a person. It was a fixed 2; every board, existing or new, starts at 10.
 */
export default function reviewerSendBackLimit(db: DatabaseSync): void {
  db.exec("ALTER TABLE boards ADD COLUMN reviewerSendBackLimit INTEGER NOT NULL DEFAULT 10");
}
