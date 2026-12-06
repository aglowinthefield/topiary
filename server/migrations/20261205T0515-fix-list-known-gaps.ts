import type { DatabaseSync } from "node:sqlite";

/**
 * A card's fix list and known gaps (see server/auto-review.ts), JSON lists of findings on the card:
 *
 * - `fixList`: its first agent review's requested changes, frozen as part of its scope. Empty until a review of the
 *   card gives a verdict, and `[]` when that review asked for nothing. A card reviewed before gets the requests of its
 *   earliest review with a verdict, or its earliest send-back from before verdicts were saved. Topiary's own merge
 *   conflict verdict, sent before any reviewer ran, is not a review: it saw no tree, and its reason says the work does
 *   not merge cleanly, so it never becomes the fix list.
 * - `knownGaps`: findings a reviewer recorded that the card does not fix, listed on the card and in its pull request.
 * - `knownGapsPending`: nonzero while the card's open pull request body may not list its latest known gaps, so a sync
 *   can bring it up to date and retry a failed edit. It grows with each addition.
 *
 * Known gaps replace the reviewer's follow-ups. Each card's follow-ups become its known gaps, with an empty path and the
 * title and body as why, so a suggestion nobody decided on stays readable, and are due for the card's open pull request;
 * then their columns go.
 */
export default function fixListKnownGaps(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN fixList TEXT NOT NULL DEFAULT '';
    ALTER TABLE cards ADD COLUMN knownGaps TEXT NOT NULL DEFAULT '';
    ALTER TABLE cards ADD COLUMN knownGapsPending INTEGER NOT NULL DEFAULT 0;
    UPDATE cards SET fixList=COALESCE((SELECT CASE WHEN j.requests<>'' THEN j.requests WHEN j.changes<>'' THEN j.changes ELSE '[]' END
      FROM auto_review_jobs j WHERE j.cardId=cards.id AND (j.verdict<>'' OR j.changes<>'')
        AND NOT (j.reviewedTree='' AND (j.verdictReason LIKE 'The work does not merge cleanly with current %' OR j.details LIKE '%The work does not merge cleanly with current %'))
      ORDER BY j.startedAt LIMIT 1), '');`);
  const gaps = new Map<string, { path: string; why: string }[]>();
  for (const row of db.prepare("SELECT cardId, followUps FROM auto_review_jobs WHERE followUps<>'' ORDER BY startedAt").all()) {
    let listed: unknown;
    try { listed = JSON.parse(String(row.followUps)); } catch { continue; }
    if (!Array.isArray(listed)) continue;
    const list = gaps.get(String(row.cardId)) ?? [];
    for (const item of listed as { title?: unknown; body?: unknown }[]) {
      if (typeof item?.title !== "string" || typeof item.body !== "string") continue;
      const why = `${item.title}\n${item.body}`;
      if (!list.some(gap => gap.why === why)) list.push({ path: "", why });
    }
    gaps.set(String(row.cardId), list);
  }
  // Due for publication: a card whose pull request is open gets its imported gaps on the next GitHub sync.
  const save = db.prepare("UPDATE cards SET knownGaps=?, knownGapsPending=1 WHERE id=?");
  for (const [cardId, list] of gaps) if (list.length) save.run(JSON.stringify(list), cardId);
  db.exec(`ALTER TABLE auto_review_jobs DROP COLUMN followUps;
    ALTER TABLE auto_review_jobs DROP COLUMN followUpsIssued;`);
}
