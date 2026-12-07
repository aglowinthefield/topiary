import { commentOnPullRequest, type GitHub } from "./github.js";
import { githubMarkdown } from "./github-markdown.js";
import { findingHeading, findingPlace, type CriterionCheck, type StoredFinding } from "../shared/findings.js";

// When Topiary opens a pull request, reviewers on GitHub see what its agent reviewer already checked: one comment with
// the review rounds and finding counts, and each finding left for a person as an inline review comment.

/**
 * One agent review that reached a verdict (`Board.recordReviewRound`): the changes it asked for, sent back or handed
 * off, with `fixItems[i]` the fix-list item change i asks for again (null for a new one), and the criteria it checked.
 */
export type ReviewRound = {
  runId: string; verdict: string; reason: string; reviewedTree: string; findings: StoredFinding[];
  fixItems: (number | null)[]; criteria: CriterionCheck[];
};
/** A finding still open when the pull request opened, with the tree of the review that raised it ("" when unknown). */
export type OpenFinding = { finding: StoredFinding; tree: string; unverified: boolean };
/**
 * What the agent reviewer did before a pull request opened. `fixed` and `dropped` count findings a later review checked
 * and found fixed or not valid. `open` is every other finding; `unverified` marks one no review checked after it was
 * raised. `humanReview` is why the last verdict asked for a person, when it did.
 */
export type ReviewRecord = { rounds: number; fixed: number; dropped: number; open: OpenFinding[]; humanReview?: string };

const key = (finding: StoredFinding) => JSON.stringify([finding.path, finding.line ?? 0, finding.severity ?? "", finding.category ?? "", finding.title ?? "", finding.why, finding.fix ?? ""]);

/**
 * The record of the review rounds before a pull request, oldest first, or null when no agent reviewed the card.
 * `fixList` is the card's frozen fix list (server/auto-review.ts): its first review's requested changes, which every
 * re-review checks and records as criteria "Fix 1", "Fix 2" and so on. Each item keeps one identity across rounds: a
 * change citing it (`fixItems`) asks for it again, and the last criterion on it decides it: met is fixed, met with
 * evidence starting "Not valid" is dropped, anything else stays open. A later change asked for word for word is the same
 * finding too. Every other finding, a re-review's new changes included, is left for a person, as unverified when no
 * later review recorded a status for it. Each finding counts once.
 */
export function reviewRecord(rounds: ReviewRound[], fixList: StoredFinding[]): ReviewRecord | null {
  if (!rounds.length) return null;
  type Item = { finding: StoredFinding; tree: string; state: "open" | "fixed" | "dropped"; raisedIn: number; checked: boolean };
  const items: Item[] = [], byKey = new Map<string, Item>();
  const find = (finding: StoredFinding) => byKey.get(key(finding)) ?? (() => {
    const item: Item = { finding, tree: "", state: "open", raisedIn: -1, checked: false };
    items.push(item); byKey.set(key(finding), item);
    return item;
  })();
  const fixItems = fixList.map(find);
  rounds.forEach((round, index) => {
    for (const { id, verdict, evidence } of round.criteria) {
      const item = fixItems[Number(/^fix (\d+)$/i.exec(id.trim())?.[1]) - 1];
      if (item) Object.assign(item, { state: verdict !== "met" ? "open" : /^not valid\b/i.test(evidence.trim()) ? "dropped" : "fixed", checked: true });
    }
    round.findings.forEach((finding, at) => {
      const item = fixItems[(round.fixItems[at] ?? 0) - 1] ?? find(finding);
      Object.assign(item, { finding, tree: round.reviewedTree, state: "open", raisedIn: index, checked: false });
      byKey.set(key(finding), item);
    });
  });
  const last = rounds.at(-1)!, count = (state: Item["state"]) => items.filter(item => item.state === state).length;
  return {
    rounds: rounds.length, fixed: count("fixed"), dropped: count("dropped"),
    open: items.filter(item => item.state === "open").map(item => ({ finding: item.finding, tree: item.tree, unverified: !item.checked && item.raisedIn < rounds.length - 1 })),
    ...(last.verdict === "needs_human" ? { humanReview: last.reason } : {}),
  };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The one comment posted when the pull request opens. */
export function reviewSummary(record: ReviewRecord): string {
  const unverified = record.open.filter(item => item.unverified).length;
  const left = record.open.length ? `${count(record.open.length, "finding")}, each posted as a review comment on the diff${unverified ? `; no later review recorded a status for ${unverified} of them` : ""}`
    : record.humanReview !== undefined ? `no findings, but the reviewer asked for a person to check it${record.humanReview.trim() ? `: ${record.humanReview.trim()}` : ""}` : "none";
  return [`Topiary's agent reviewer checked this work in ${count(record.rounds, "review round")} before this pull request opened.`, "",
    `- Fixed before this pull request, as a later review confirmed: ${record.fixed ? count(record.fixed, "finding") : "none"}`,
    ...(record.dropped ? [`- Judged not valid by a later review: ${count(record.dropped, "finding")}`] : []),
    `- Left for a person: ${left}`].join("\n");
}

/**
 * A finding as an inline review comment: "Severity · Category: title", why, then the fix. `moved` says it is on its
 * file because its line could not be matched on the pull request: it names the line and the tree the reviewer saw.
 */
export function findingComment({ finding, tree, unverified }: OpenFinding, moved = false): string {
  const heading = findingHeading(finding);
  return [
    ...(moved ? [`\`${findingPlace(finding)}\`${tree ? ` in the work the reviewer saw (tree ${tree.slice(0, 12)})` : ""}`] : []),
    ...(heading ? [`**${heading}**`] : []), finding.why.trim(), ...(finding.fix ? [`Fix: ${finding.fix.trim()}`] : []),
    `Left for a person by Topiary's agent reviewer${unverified ? ". No review after the one that raised it recorded whether it was fixed" : ""}`,
  ].join("\n\n");
}

/** The paths among `paths` whose content differs between `tree` and `head`. */
export type ChangedPaths = (tree: string, head: string, paths: string[]) => Promise<string[]>;

/**
 * Posts `record` on a pull request Topiary just opened at `head`. A finding goes on its line only when its file is the
 * same on `head` as in the tree the reviewer saw, so the line still points at the code it judged; otherwise, or when
 * GitHub will not take the line (outside the diff, say), it goes on its file and names the line. Like
 * `commentOnPullRequest`, every failure is logged and none is thrown (delivery/I4).
 */
export async function postReviewRecord(github: GitHub, repo: string, number: number, head: string, record: ReviewRecord, changedPaths: ChangedPaths): Promise<void> {
  await commentOnPullRequest(github, repo, number, reviewSummary(record));
  const anchored = new Set<OpenFinding>();
  for (const tree of new Set(record.open.filter(item => item.tree && item.finding.line).map(item => item.tree))) {
    const lined = record.open.filter(item => item.tree === tree && item.finding.line);
    try {
      const changed = new Set(await changedPaths(tree, head, [...new Set(lined.map(item => item.finding.path))]));
      for (const item of lined) if (!changed.has(item.finding.path)) anchored.add(item);
    } catch (error) { console.error(`Could not compare the reviewed tree ${tree.slice(0, 12)} with ${head.slice(0, 12)}; its findings go on their files: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const post = (item: OpenFinding, line: number | undefined) => github.reviewComment(repo, number, head, item.finding.path, line, githubMarkdown(findingComment(item, !line && !!item.finding.line)));
  for (const item of record.open) {
    const line = anchored.has(item) ? item.finding.line : undefined;
    try { await post(item, line).catch(error => { if (!line) throw error; return post(item, undefined); }); }
    catch (error) { console.error(`Could not post a review comment on ${repo}#${number} (${findingPlace(item.finding)}): ${error instanceof Error ? error.message : String(error)}`); }
  }
}
