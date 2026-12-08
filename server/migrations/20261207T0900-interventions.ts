import type { DatabaseSync } from "node:sqlite";

/**
 * Orchestration interventions that leave no other mark, so Statistics can show whether each pays off: `stuck_steer`
 * (the step-back message, server/stuck.ts), `wrap_up` (the message near the run timeout, at the time it was sent) and
 * `known_gaps` (a review whose requested changes Topiary moved to the known gaps). The interventions Topiary already
 * stores are derived when Statistics is read (`Board.statsInput`), not written here.
 */
export default function interventions(db: DatabaseSync): void {
  db.exec("CREATE TABLE interventions (id INTEGER PRIMARY KEY AUTOINCREMENT, cardId TEXT NOT NULL, runId TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL)");
}
