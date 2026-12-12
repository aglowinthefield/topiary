import type { DatabaseSync } from "node:sqlite";

// P13 (docs/lifecycle.md, L21): a run remembers whether it is provably Topiary's own, so only Topiary's own CI fix or
// conflict repair keeps a reviewer hand-off that still waits on a person. A person's Fix conflict with Pi is a repair
// too, and gets no P13 keep. Runs started before this count as a person's, so P13 keeps nothing for them.
export default function up(db: DatabaseSync): void {
  db.exec("ALTER TABLE runs ADD COLUMN byPerson INTEGER NOT NULL DEFAULT 1");
}
