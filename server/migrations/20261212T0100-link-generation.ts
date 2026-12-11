import type { DatabaseSync } from "node:sqlite";

// P5 (docs/lifecycle.md, "Observations"): every change to a card's PR link, by override or by a new PR number or URL,
// moves its generation on, so a GitHub sync result read before the change is dropped instead of written.
export default function up(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN linkGeneration INTEGER NOT NULL DEFAULT 0;
    CREATE TRIGGER card_link_generation AFTER UPDATE OF prNumber, prUrl, prOverrideUrl ON cards
      WHEN old.prNumber IS NOT new.prNumber OR old.prUrl IS NOT new.prUrl OR old.prOverrideUrl IS NOT new.prOverrideUrl
      BEGIN UPDATE cards SET linkGeneration=linkGeneration+1 WHERE id=new.id; END;`);
}
