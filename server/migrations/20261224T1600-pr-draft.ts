import type { DatabaseSync } from "node:sqlite";

// What GitHub sync last saw of the card's open pull request, so Approve can say what it will do. Both are null while
// unknown: before the first sync, and after Topiary pushes or the link changes.
export default function up(db: DatabaseSync): void {
  db.exec("ALTER TABLE cards ADD COLUMN prDraft INTEGER; ALTER TABLE cards ADD COLUMN prHead TEXT;");
}
