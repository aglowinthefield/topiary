import type { DatabaseSync } from "node:sqlite";

// Older records don't name their head branch. Pushes must still check them live.
export default function queueHeadBranch(db: DatabaseSync): void {
  db.exec(`ALTER TABLE pr_queues ADD COLUMN headBranch TEXT;
    CREATE INDEX pr_queues_head_branch ON pr_queues(headBranch);`);
}
