import type { DatabaseSync } from "node:sqlite";

export default function reviewerCommand(db: DatabaseSync): void {
  db.exec(`-- The command line a board's unattended review runs instead of the built-in Pi reviewer; empty for the built-in one.
    ALTER TABLE boards ADD COLUMN reviewerCommand TEXT NOT NULL DEFAULT '';
    -- The last verdict's contract criteria (JSON), kept with its requests; empty for a run no verdict has judged.
    ALTER TABLE auto_review_jobs ADD COLUMN criteria TEXT NOT NULL DEFAULT '';`);
}
