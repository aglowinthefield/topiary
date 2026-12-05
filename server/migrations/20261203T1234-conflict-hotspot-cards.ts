import type { DatabaseSync } from "node:sqlite";

// The files each conflict hotspot card lists, with the counts and cards its body names. Closing the card, by any path
// that sets it Done, dismisses those files at their latest conflict, so a file comes back only when it conflicts again.
export default function conflictHotspotCards(db: DatabaseSync): void {
  db.exec(`CREATE TABLE conflict_hotspot_card_files (cardId TEXT NOT NULL REFERENCES cards(id), file TEXT NOT NULL, cards INTEGER NOT NULL, cardIds TEXT NOT NULL, PRIMARY KEY(cardId, file));
    CREATE TRIGGER conflict_hotspot_card_closed AFTER UPDATE OF status ON cards
      WHEN NEW.status IN ('done', 'archived') AND OLD.status NOT IN ('done', 'archived') BEGIN
      INSERT INTO conflict_hotspot_dismissals(repo, file, lastEventId)
        SELECT NEW.repo, f.file, MAX(e.id) FROM conflict_hotspot_card_files f JOIN conflict_events e ON e.repo=NEW.repo AND e.file=f.file
        WHERE f.cardId=NEW.id GROUP BY f.file
        ON CONFLICT(repo, file) DO UPDATE SET lastEventId=MAX(lastEventId, excluded.lastEventId);
    END;`);
}
