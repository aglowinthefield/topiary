import type { DatabaseSync } from "node:sqlite";

/**
 * A review that handed its requested changes to a person used to append them to its details as JSON, after the reason.
 * Review and History responses return details, and JSON escaping hid a multi-line secret in that list from redaction
 * (a newline written as \n). The same list is in `requests`, so this drops it from details, and from a reason the
 * review-verdict migration recovered with the list still on it.
 *
 * Only a verified list is dropped: details end with the row's `requests` as a hand-off wrote them, `{path, comment,
 * line}` in that key order, whole or cut short by the 4,000 characters details kept. Comments are not compared, since
 * `requests` can hold one redacted where details hold it JSON-escaped. Any other row, such as a reason that only quotes
 * JSON, stays as it is.
 */
export default function reviewDetailsWithoutFindings(db: DatabaseSync): void {
  const save = db.prepare("UPDATE auto_review_jobs SET details=?, verdictReason=? WHERE runId=?");
  const rows = db.prepare("SELECT runId, details, verdict, verdictReason, requests FROM auto_review_jobs WHERE details LIKE 'Agent requested changes: %'").all();
  for (const row of rows) {
    const details = String(row.details), saved = String(row.verdictReason ?? ""), expected = appendedList(String(row.requests ?? ""));
    if (!details.startsWith(prefix) || !expected) continue;
    const at = listStart(details, expected);
    if (at === undefined) continue;
    const reason = details.slice(prefix.length, at);
    // The review-verdict migration kept the whole tail, trimmed, as the reason when the list didn't match `requests`.
    const verdictReason = row.verdict === "request_changes" && saved === details.slice(prefix.length).trim() ? reason.trim() : saved;
    save.run(details.slice(0, at), verdictReason, row.runId);
  }
}

const prefix = "Agent requested changes: ";
/** finishAutoReview kept this many characters of details. */
const cap = 4000;

/** `requests` as a hand-off appended them after its reason, comments masked, or "" when they are not in that shape. */
function appendedList(requests: string): string {
  let list: unknown;
  try { list = JSON.parse(requests); } catch { return ""; }
  if (!Array.isArray(list) || !list.length) return "";
  const items = list.map(item => {
    const { path, comment, line, ...rest } = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return typeof path === "string" && typeof comment === "string" && (line === undefined || Number.isInteger(line)) && !Object.keys(rest).length
      ? { path, comment, ...(line === undefined ? {} : { line }) } : null;
  });
  return items.every(Boolean) ? masked(` ${JSON.stringify(items)}`) : "";
}

/** JSON text with each comment's content dropped. A comment the cap cut, even after a lone backslash, stays open. */
function masked(text: string): string {
  return text.replace(/"comment":"(?:[^"\\]|\\[\s\S]?)*("?)/g, '"comment":"$1');
}

/** Where the list starts in `details`: the leftmost ` [` from which the rest is the whole list, or a start of it cut by the cap. */
function listStart(details: string, expected: string): number | undefined {
  for (let at = details.indexOf(" [", prefix.length); at >= 0; at = details.indexOf(" [", at + 1)) {
    const tail = masked(details.slice(at));
    if (tail === expected || (details.length === cap && expected.startsWith(tail))) return at;
  }
  return undefined;
}
