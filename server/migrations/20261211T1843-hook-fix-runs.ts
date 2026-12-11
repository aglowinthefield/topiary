import type { DatabaseSync } from "node:sqlite";

export default function up(db: DatabaseSync): void {
  db.exec(`CREATE TABLE hook_fix_runs (runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE);
    INSERT INTO hook_fix_runs(runId) SELECT id FROM runs WHERE EXISTS (
      SELECT 1 FROM card_events e WHERE e.cardId=runs.cardId AND e.toStatus='running'
        AND e.reason IN ('Attempt ' || runs.attempt || ' started to fix the failing pre-push hook',
                         'Attempt ' || runs.attempt || ' started to fix the failing commit hook')
    );`);
}
