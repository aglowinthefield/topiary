import type { DatabaseSync } from "node:sqlite";

// What a restarted server needs to reattach to a card run whose Pi outlived the last one (server/worker.ts `reattach`):
// - pidStart: when the run's shim started, so a process that later reused its pid is never taken for it.
// - eventsOffset: bytes of the run's event log already applied, which a reattaching server replays without effects.
// - heldOutput: characters at the transcript's end held back while they might start a secret.
// - followState: the worker's state as of eventsOffset (JSON), which decides the transcript's next lines.
export default function up(db: DatabaseSync): void {
  db.exec(`ALTER TABLE runs ADD COLUMN pidStart TEXT;
    ALTER TABLE runs ADD COLUMN eventsOffset INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN heldOutput INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN followState TEXT;`);
}
