import type { DatabaseSync } from "node:sqlite";

/**
 * Every agent review that reached a verdict, in order: `auto_review_jobs` keeps one row per attempt, which a second
 * review of the same attempt overwrites. A round keeps its verdict and reason, the tree it judged, the changes it asked
 * for (JSON findings), `fixItems` (JSON, for each change the fix-list item it asks for again, or null) and the criteria
 * it checked (JSON), whose "Fix N" items say what became of the fix list. The pull request's review record reads them
 * (server/review-record.ts).
 *
 * Each earlier job with a verdict, or with a send-back from before verdicts were saved, becomes one round with its last
 * criteria; repeat reviews of an attempt were not kept, and a hand-off reused for a later attempt is not a review. Nor
 * is Topiary's own merge conflict verdict, which saw no tree (as in 20261205T0515-fix-list-known-gaps).
 */
export default function reviewRounds(db: DatabaseSync): void {
  db.exec(`CREATE TABLE review_rounds (id INTEGER PRIMARY KEY AUTOINCREMENT, cardId TEXT NOT NULL, runId TEXT NOT NULL, at TEXT NOT NULL,
      verdict TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', reviewedTree TEXT NOT NULL DEFAULT '', findings TEXT NOT NULL DEFAULT '[]',
      fixItems TEXT NOT NULL DEFAULT '[]', criteria TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX review_rounds_card ON review_rounds(cardId, id);
    INSERT INTO review_rounds(cardId, runId, at, verdict, reason, reviewedTree, findings, criteria)
      SELECT cardId, runId, COALESCE(finishedAt, startedAt), CASE WHEN verdict<>'' THEN verdict ELSE 'request_changes' END, verdictReason, reviewedTree,
        CASE WHEN requests<>'' THEN requests WHEN changes<>'' THEN changes ELSE '[]' END, CASE WHEN criteria<>'' THEN criteria ELSE '[]' END
      FROM auto_review_jobs WHERE (verdict<>'' OR changes<>'') AND reusedFrom=''
        AND NOT (reviewedTree='' AND (verdictReason LIKE 'The work does not merge cleanly with current %' OR details LIKE '%The work does not merge cleanly with current %'))
      ORDER BY startedAt, runId;`);
}
