import type { DatabaseSync } from "node:sqlite";

/**
 * `external_integrations.prNumber`: the pull request whose merge GitHub sync settled, so a card reopened after one
 * merge can tell that settled PR from a later one that merged and is not settled yet. Null for a merge found outside
 * a PR (local boards) and for a settlement this backfill can't prove.
 *
 * An earlier settlement was of the PR the card still links when that link is MERGED and Topiary pushed nothing to it
 * from an attempt newer than the settled one. A card reopened, pushed again and merged again (whose second merge could
 * not settle before this) fails that test, keeps null, and the next GitHub sync settles its second merge.
 */
export default function settledPullRequest(db: DatabaseSync): void {
  db.exec(`ALTER TABLE external_integrations ADD COLUMN prNumber INTEGER;
    UPDATE external_integrations SET prNumber=(SELECT cards.prNumber FROM cards WHERE cards.id=external_integrations.cardId AND cards.prState='MERGED'
      AND NOT EXISTS (SELECT 1 FROM runs pushed JOIN runs settled ON settled.id=external_integrations.runId
        WHERE pushed.id=cards.prPushedRunId AND pushed.attempt>settled.attempt));`);
}
