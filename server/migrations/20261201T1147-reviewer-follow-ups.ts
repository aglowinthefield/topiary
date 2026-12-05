import type { DatabaseSync } from "node:sqlite";

/**
 * What the agent reviewer's last verdict on a run left for the next review and for a person, kept through reviews that
 * fail and copied with a kept hand-off.
 *
 * - `followUps`: its follow-ups, a JSON list of `{ title, body, key }`: work worth doing that the card did not ask for,
 *   each with the idempotency key of the card made from it. The card details list them after the run report's own.
 * - `requests`: the changes a request_changes verdict asked for, as JSON, whether the card went back to its implementer
 *   or to a person. Only `changes` (a send-back) counts toward the send-back limit.
 * - `followUpsIssued`: how many of the run's follow-up key indexes have been handed out, so no index ever names two
 *   different suggestions.
 *
 * Older reviews have none of these.
 */
export default function reviewerFollowUps(db: DatabaseSync): void {
  db.exec(`ALTER TABLE auto_review_jobs ADD COLUMN followUps TEXT NOT NULL DEFAULT '';
    ALTER TABLE auto_review_jobs ADD COLUMN requests TEXT NOT NULL DEFAULT '';
    ALTER TABLE auto_review_jobs ADD COLUMN followUpsIssued INTEGER NOT NULL DEFAULT 0;`);
}
