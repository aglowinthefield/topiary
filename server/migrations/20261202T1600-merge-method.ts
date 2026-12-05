import type { DatabaseSync } from "node:sqlite";

// Every board starts not knowing how its pull requests merge until Topiary reads main's config on GitHub.
export default function mergeMethod(db: DatabaseSync): void {
  db.exec(`-- How PRs merge: direct, mergify or trunk, or NULL when main's config could not be read. Detection writes it
    -- unless mergeMethodChosen.
    ALTER TABLE boards ADD COLUMN mergeMethod TEXT;
    ALTER TABLE boards ADD COLUMN mergeMethodChosen INTEGER NOT NULL DEFAULT 0;
    -- Pull requests Topiary put in a comment-driven merge queue, by lowercase owner/name, number and queue, whether or
    -- not a card links them. One row per queue, so a later push takes the PR out of each with that queue's own command.
    CREATE TABLE pr_queues (repo TEXT NOT NULL, number INTEGER NOT NULL, method TEXT NOT NULL, queuedAt TEXT NOT NULL, PRIMARY KEY (repo, number, method));`);
}
