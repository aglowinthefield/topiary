import type { DatabaseSync } from "node:sqlite";

// P10 (docs/lifecycle.md, "Queued starts"): a queued start keeps the intent that asked for it, so its consumer applies
// that intent's own rules: a person's start skips the machine's agent limit (runs/I3), and a restart retry starts only
// from the Failed attempt it retries (runs/I4). Rows from before this column say who queued them only through `why`,
// whose texts are copied here as they were written. A drain row was always a person's. A restart retry stays only while
// its card is still Failed on the attempt the restart cut off. Any other row is cancelled with a note rather than given
// an intent that could start paid work nobody can account for.
export default function up(db: DatabaseSync): void {
  db.exec("ALTER TABLE queued_starts ADD COLUMN intent TEXT NOT NULL DEFAULT 'person'");
  const kinds: [string, string][] = [
    ["requested-changes", "why='with your requested changes'"],
    ["send-back", "why='to apply the agent reviewer''s requested changes'"],
    ["conflict-repair", "why LIKE 'to repair its conflict with main automatically (repair % of %)'"],
    ["restart-retry", `why LIKE 'after a server restart cut off attempt %' AND EXISTS (SELECT 1 FROM cards c JOIN runs r ON r.cardId=c.id
      WHERE c.id=queued_starts.cardId AND c.status='failed' AND r.status='interrupted' AND queued_starts.why='after a server restart cut off attempt ' || r.attempt
      AND r.attempt=(SELECT MAX(attempt) FROM runs WHERE cardId=c.id))`],
  ];
  for (const [kind, where] of kinds) db.prepare(`UPDATE queued_starts SET intent=? WHERE untilSlot=1 AND ${where}`).run(kind);
  const known = "untilSlot=0 OR intent<>'person' OR why='from a start queued during the last restart'";
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO card_events(cardId, at, reason) SELECT cardId, ?, ? FROM queued_starts WHERE NOT (${known})`)
    .run(now, "Topiary cancelled this card's queued start while upgrading, because it could not tell who asked for it. Run it again if it is still wanted.");
  db.exec(`DELETE FROM queued_starts WHERE NOT (${known})`);
}
