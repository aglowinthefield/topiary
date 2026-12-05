/**
 * An item an agent listed under a "Follow-ups" heading in its report, or the agent reviewer listed in its verdict: work
 * for later, not part of this card. `key` is the idempotency key of the card made from it, `follow-up:<runId>:<index>`.
 * A report's item `index` has key index `index`; the reviewer's items carry the key Topiary gave them.
 */
export type FollowUp = { title: string; body: string; key?: string };
/** What a reviewer does with a follow-up: leave it in Triage for later, move it to Ready, or close it without a run. */
export type FollowUpDecision = "triage" | "start" | "drop";

/**
 * Reads the list items under the report's last "Follow-ups" (or "Follow up") heading, up to the next heading.
 * A top-level bullet starts an item; indented lines continue it. The first line, with Markdown emphasis and
 * code ticks stripped, is the title, capped at 120 characters; the full item text is the body.
 */
export function followUps(report: string): FollowUp[] {
  const lines = report.split("\n");
  let start = -1;
  lines.forEach((line, index) => { if (/^#{1,6}\s*\**follow[- ]?ups?\b/i.test(line.trim())) start = index; });
  if (start < 0) return [];
  const items: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (/^([-*+]|\d+[.)])\s+/.test(line)) items.push([line.replace(/^([-*+]|\d+[.)])\s+/, "")]);
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1].push(line.trim());
  }
  return items.slice(0, 20).map(parts => {
    const text = parts.join("\n").trim();
    const first = parts[0].replace(/[*_`]/g, "").trim();
    return { title: first.length > 120 ? `${first.slice(0, 117)}...` : first, body: text };
  }).filter(item => item.title);
}

/** The idempotency key of the card made from a run's follow-up. */
export const followUpKey = (runId: string, index: number) => `follow-up:${runId}:${index}`;
/** The run a follow-up key belongs to; a run id never holds a colon. */
export const followUpRun = (key: string) => key.split(":")[1] ?? "";

/** The agent reviewer's follow-ups from its review job's JSON list, each with its key; none when the list is unreadable. */
export function reviewerFollowUps(json = ""): (FollowUp & { key: string })[] {
  try {
    const listed: unknown = json ? JSON.parse(json) : [];
    return Array.isArray(listed)
      ? listed.filter((item): item is FollowUp & { key: string } => typeof item?.title === "string" && typeof item?.body === "string" && typeof item?.key === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Gives each of a review's follow-ups for run `runId` a key, so a decision on one never lands on another. One that
 * repeats an earlier review's suggestion with its key (`carried`) keeps that key, which may name an earlier run. Any
 * other gets the next index of this run no suggestion has had: past `issued` (how many the run has handed out, kept
 * through empty and failed reviews) and skipping keys in `taken` (the report's follow-ups and cards already
 * made). An index is never handed to a different suggestion, even one nobody decided on, since a page still showing the
 * old one could make it a card. Returns the keyed list and the run's new `issued`.
 */
export function keyFollowUps(listed: FollowUp[], runId: string, carried: FollowUp[], taken: string[], issued = 0): { items: (FollowUp & { key: string })[]; issued: number } {
  const known = new Set(carried.map(item => item.key));
  const reserved = new Set([...taken, ...known]);
  let next = issued;
  function allocate() {
    while (reserved.has(followUpKey(runId, next))) next++;
    return followUpKey(runId, next++);
  }
  const used = new Set<string>();
  const items = listed.map(item => {
    const key = item.key && known.has(item.key) && !used.has(item.key) ? item.key : allocate();
    used.add(key);
    return { title: item.title, body: item.body, key };
  });
  return { items, issued: next };
}
