import type { DatabaseSync } from "node:sqlite";

/**
 * The agent reviewer's own verdict (approve, request_changes or needs_human) and reason, saved with the rest of the
 * verdict's context, so a TaskState can report them. A review's state and details can't always say which it was: an
 * approval whose push failed is needs_human, and a person's Approve of a hand-off turns needs_human into pull_request.
 *
 * Earlier reviews get the verdict their row proves, from marks only that verdict's path in server/auto-review.ts
 * writes. A review that stopped before a verdict, or any row these marks don't settle, stays without one, which a
 * TaskState reports as having none. This reads rows only to fill the two new columns; it changes nothing else.
 */
export default function reviewVerdict(db: DatabaseSync): void {
  db.exec(`ALTER TABLE auto_review_jobs ADD COLUMN verdict TEXT NOT NULL DEFAULT '';
    ALTER TABLE auto_review_jobs ADD COLUMN verdictReason TEXT NOT NULL DEFAULT '';`);
  const save = db.prepare("UPDATE auto_review_jobs SET verdict=?, verdictReason=? WHERE runId=?");
  const rows = db.prepare(`SELECT runId, state, details, handoff, changes, requests, approvedTree FROM auto_review_jobs
    WHERE state<>'running' AND noVerdict=0 AND handoff NOT LIKE 'The agent review stopped before a verdict:%'`).all();
  for (const row of rows) {
    const found = recovered({
      state: String(row.state), details: String(row.details), handoff: String(row.handoff ?? ""),
      changes: String(row.changes ?? ""), requests: String(row.requests ?? ""), approvedTree: String(row.approvedTree ?? ""),
    });
    if (found && found.reason.trim()) save.run(found.verdict, found.reason.trim(), row.runId);
  }
}

type Row = { state: string; details: string; handoff: string; changes: string; requests: string; approvedTree: string };

/** A JSON array with at least one item, as the send-back's requested changes are saved. */
function listed(text: string): boolean {
  try { const value: unknown = JSON.parse(text); return Array.isArray(value) && value.length > 0; } catch { return false; }
}

/** The verdict and reason a review's row proves, or null when it doesn't prove one. */
function recovered(row: Row): { verdict: string; reason: string } | null {
  const after = (prefix: string) => row.details.startsWith(prefix) ? row.details.slice(prefix.length) : null;
  // What Topiary added after an approval's reason: the pull request it opened, or why it reviews again first.
  const approval = () => ({ verdict: "approve", reason: row.details.replace(/\n\n(?:Opened https:\/\/\S+|A card this one depends on merged during the review, [\s\S]*)$/, "") });
  // Only an approval leaves a review approved, or merged after that; older approvals kept no tree.
  if (row.state === "approved" || row.state === "merged") return approval();
  // pull_request is an approval that opened one (with its tree, or before trees, the note naming it and no hand-off)
  // or a hand-off a person approved, which the rules below read as the hand-off it was.
  if (row.state === "pull_request" && (row.approvedTree || (!row.handoff && /\n\nOpened https:\/\/\S+$/.test(row.details)))) return approval();
  if (row.state !== "needs_human" && row.state !== "pull_request") return null;
  // A send-back saves the changes it asked for.
  const sentBack = after("Sent back to the implementer: ") ?? after("Agent requested changes, but the rerun could not start: ");
  if (sentBack !== null) return listed(row.changes) ? { verdict: "request_changes", reason: sentBack } : null;
  // A hand-off's reason was followed by its changes as JSON, the same list `requests` holds; anything else is the reason's.
  const changesHandOff = after("Agent requested changes: ");
  if (changesHandOff !== null) {
    if (!row.handoff.startsWith("The agent reviewer asked for changes")) return null;
    const appended = listed(row.requests) ? ` ${row.requests}` : null;
    return { verdict: "request_changes", reason: appended && changesHandOff.endsWith(appended) ? changesHandOff.slice(0, -appended.length) : changesHandOff };
  }
  const humanHandOff = after("Agent requested human review: ");
  if (humanHandOff !== null) return row.handoff.startsWith("The agent reviewer left this for a person:") ? { verdict: "needs_human", reason: humanHandOff } : null;
  // An approval whose push didn't reach a pull request leaves no hand-off.
  const pushFailed = after("Agent approved, but the push did not reach a pull request (the pre-push hook may have sent it back to the implementer): ");
  if (pushFailed !== null && row.state === "needs_human" && !row.handoff) return { verdict: "approve", reason: pushFailed };
  return null;
}
