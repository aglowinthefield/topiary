import type { DatabaseSync } from "node:sqlite";

/** Preserve the last real verdict before a requeue clears its old state and snapshot fields.
 * `requests = '[]'` means a verdict with no requests; an empty string means no recorded verdict.
 * Nothing here grants approval or changes the count of actual send-backs. */
export default function reviewVerdictHistory(db: DatabaseSync): void {
  // Review again binds to fingerprint. Older jobs also saved a tree for a stopped review, but that tree
  // was never judged: it must not hide an earlier attempt's findings when the reviewer is retried.
  db.exec("UPDATE auto_review_jobs SET reviewedBase='', reviewedTree='' WHERE noVerdict=1 AND requests='' AND changes=''");
  const save = db.prepare("UPDATE auto_review_jobs SET requests=?, reviewedBase=?, reviewedTree=? WHERE runId=?");
  for (const row of db.prepare("SELECT runId, state, changes, details, handoff, reviewedBase, reviewedTree, reviewedWork, work FROM auto_review_jobs WHERE requests=''").all()) {
    const details = String(row.details), handoff = String(row.handoff);
    if (!row.reviewedTree && !row.changes && (handoff.startsWith("The agent review stopped before a verdict:") ||
      !(row.state === "approved" || row.state === "merged" || row.state === "pull_request" || /^(Agent requested (changes|human review):|Agent approved, but )/.test(details)))) continue;
    let requests = String(row.changes || "[]");
    if (!row.changes && details.startsWith("Agent requested changes:")) {
      // Details may be truncated. The full hand-off retained the path, optional line and comment of each request.
      const encoded = details.match(/ (\[\{"path":[\s\S]*\])$/)?.[1];
      if (encoded && db.prepare("SELECT json_valid(?) AS ok").get(encoded)?.ok) requests = encoded;
      else requests = JSON.stringify(handoff.split(/\n(?=- `)/).flatMap(part => {
        const change = /^- `(.*?)(?::(\d+))?`: ([\s\S]*)$/.exec(part);
        return change ? [{ path: change[1], ...(change[2] ? { line: Number(change[2]) } : {}), comment: change[3].trim() }] : [];
      }));
    }
    let [, tree, base] = String(row.work).split(":");
    if (row.reviewedWork) {
      try { ({ base, tree } = JSON.parse(String(row.reviewedWork))); } catch { /* No usable snapshot. */ }
    }
    save.run(requests, row.reviewedBase || base || "", row.reviewedTree || tree || "", row.runId);
  }
}
