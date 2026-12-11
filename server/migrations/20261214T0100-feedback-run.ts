import type { DatabaseSync } from "node:sqlite";

// P11 (docs/lifecycle.md, "Retry of stored feedback"): stored feedback names the card's latest run and the pull request
// it was judged on, so a retried start takes only that row while both still hold. Rows stored before this get the
// card's run and PR as they are now, which is what a retry of them assumed before.
export default function up(db: DatabaseSync): void {
  db.exec(`ALTER TABLE ci_feedback ADD COLUMN runId TEXT;
    ALTER TABLE ci_feedback ADD COLUMN prNumber INTEGER;
    UPDATE ci_feedback SET runId=(SELECT id FROM runs WHERE runs.cardId=ci_feedback.cardId ORDER BY attempt DESC LIMIT 1),
      prNumber=(SELECT prNumber FROM cards WHERE cards.id=ci_feedback.cardId);`);
}
