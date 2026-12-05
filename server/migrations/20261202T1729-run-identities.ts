import type { DatabaseSync } from "node:sqlite";

/** Pin the run's launch specification and the public half of the signing key passed to its shim. */
export default function up(db: DatabaseSync): void {
  db.exec("CREATE TABLE run_identities (runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, publicKey TEXT NOT NULL, specHash TEXT NOT NULL)");
}
