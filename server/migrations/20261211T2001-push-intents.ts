import type { DatabaseSync } from "node:sqlite";

export default function up(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN prPushedHead TEXT;
    CREATE TABLE push_intents (
      cardId TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('review-push', 'publish')),
      runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      remoteUrl TEXT NOT NULL,
      candidate TEXT NOT NULL,
      approvalCandidate TEXT,
      pushedBy TEXT NOT NULL,
      expectedHead TEXT NOT NULL,
      previousClosedPr INTEGER,
      remoteHead TEXT,
      moved INTEGER NOT NULL DEFAULT 0,
      failedRepair INTEGER,
      note TEXT
    );`);
}
