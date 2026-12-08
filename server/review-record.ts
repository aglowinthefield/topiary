import { createHash } from "node:crypto";
import type { GitHub } from "./github.js";
import { asRole, githubMarkdown } from "./github-markdown.js";
import { findingHeading, findingPlace, type CriterionCheck, type StoredFinding } from "../shared/findings.js";

// When Topiary opens a pull request, reviewers on GitHub see the whole of what its agent reviewer did before it: one
// comment with the review rounds and finding counts, then every finding as an inline review thread. A finding a later
// review confirmed fixed or judged not valid carries the replies that settled it and is resolved; one left for a person
// stays open. Once the summary's threads are posted, it says how many were posted and resolved. Later, the GitHub sync
// answers and resolves each open thread a review has settled since: a rebuttal at once, a fix once it is on the PR.

/**
 * One agent review that reached a verdict (`Board.recordReviewRound`): the changes it asked for, sent back or handed
 * off, with `fixItems[i]` the fix-list item change i asks for again (null for a new one), and the criteria it checked.
 */
export type ReviewRound = {
  runId: string; verdict: string; reason: string; reviewedTree: string; findings: StoredFinding[];
  fixItems: (number | null)[]; criteria: CriterionCheck[];
};
/**
 * One finding of the record. `id` names it across rounds and in its thread on GitHub; `tree` is the tree of the review
 * that last raised it ("" when unknown). An open finding is `unverified` when no review checked it after it was raised.
 * A fixed or dropped one keeps the `evidence` of the review that settled it and the tree that review saw (`checkedTree`).
 */
export type RecordedFinding = {
  id: string; finding: StoredFinding; tree: string; state: "open" | "fixed" | "dropped"; unverified: boolean; evidence: string; checkedTree: string;
};
/** What the agent reviewer did before a pull request opened, oldest finding first. `humanReview` is why the last verdict asked for a person, when it did. */
export type ReviewRecord = { rounds: number; findings: RecordedFinding[]; humanReview?: string };

const key = (finding: StoredFinding) => JSON.stringify([finding.path, finding.line ?? 0, finding.severity ?? "", finding.category ?? "", finding.title ?? "", finding.why, finding.fix ?? ""]);

/**
 * The record of the review rounds before a pull request, oldest first, or null when no agent reviewed the card.
 * `fixList` is the card's frozen fix list (server/auto-review.ts): its first review's requested changes, which every
 * re-review checks and records as criteria "Fix 1", "Fix 2" and so on. Each item keeps one identity across rounds: a
 * change citing it (`fixItems`) asks for it again, and the last criterion on it decides it: met is fixed, met with
 * evidence starting "Not valid" is dropped, anything else stays open. A later change asked for word for word is the same
 * finding too. Every other finding, a re-review's new changes included, is left for a person, as unverified when no
 * later review recorded a status for it. Each finding counts once, and its `id` is its first wording's.
 */
export function reviewRecord(rounds: ReviewRound[], fixList: StoredFinding[]): ReviewRecord | null {
  if (!rounds.length) return null;
  type Item = RecordedFinding & { raisedIn: number; checked: boolean };
  const items: Item[] = [], byKey = new Map<string, Item>();
  const find = (finding: StoredFinding) => byKey.get(key(finding)) ?? (() => {
    const item: Item = { id: createHash("sha256").update(key(finding)).digest("hex").slice(0, 16), finding, tree: "", state: "open", unverified: false, evidence: "", checkedTree: "", raisedIn: -1, checked: false };
    items.push(item); byKey.set(key(finding), item);
    return item;
  })();
  const fixItems = fixList.map(find);
  rounds.forEach((round, index) => {
    for (const { id, verdict, evidence } of round.criteria) {
      const item = fixItems[Number(/^fix (\d+)$/i.exec(id.trim())?.[1]) - 1];
      if (item) Object.assign(item, { state: verdict !== "met" ? "open" : /^not valid\b/i.test(evidence.trim()) ? "dropped" : "fixed", checked: true, evidence: evidence.trim(), checkedTree: round.reviewedTree });
    }
    round.findings.forEach((finding, at) => {
      const item = fixItems[(round.fixItems[at] ?? 0) - 1] ?? find(finding);
      Object.assign(item, { finding, tree: round.reviewedTree, state: "open", raisedIn: index, checked: false });
      byKey.set(key(finding), item);
    });
  });
  const last = rounds.at(-1)!;
  return {
    rounds: rounds.length,
    findings: items.map(({ raisedIn, checked, ...item }) => ({ ...item, unverified: item.state === "open" && !checked && raisedIn < rounds.length - 1 })),
    ...(last.verdict === "needs_human" ? { humanReview: last.reason } : {}),
  };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * What became of the record's findings on the pull request: how many threads were posted and how many could not be, and
 * of the settled findings posted, how many threads are resolved and how many are still open after a failed reply or
 * resolve, which the GitHub sync retries.
 */
type Delivery = { posted: number; failed: number; resolved: number; unresolved: number };

/**
 * The one comment posted when the pull request opens, without its role icon: the review's outcome, then what was
 * posted. Without `delivery` the threads are still being posted, and it says so rather than claim them.
 */
export function reviewSummary(record: ReviewRecord, delivery?: Delivery): string {
  const of = (state: RecordedFinding["state"]) => record.findings.filter(item => item.state === state);
  const open = of("open"), fixed = of("fixed").length, dropped = of("dropped").length, unverified = open.filter(item => item.unverified).length;
  const left = open.length ? `${count(open.length, "finding")}${unverified ? `; no later review recorded a status for ${unverified} of them` : ""}`
    : record.humanReview !== undefined ? `no findings, but the reviewer asked for a person to check it${record.humanReview.trim() ? `: ${record.humanReview.trim()}` : ""}` : "none";
  const total = record.findings.length, settled = delivery ? delivery.resolved + delivery.unresolved : 0;
  const threads = !total ? [] : !delivery ? ["Topiary is posting each finding as a review thread on the diff."] : [
    `Posted as review threads on the diff: ${delivery.posted} of ${count(total, "finding")}.${delivery.failed ? ` ${delivery.failed} could not be posted; Topiary logged why.` : ""}`,
    ...(settled ? [`Resolved after the replies that settled them: ${delivery.resolved} of ${count(settled, "fixed or dropped finding")}.${delivery.unresolved ? ` Topiary retries the ${count(delivery.unresolved, "thread")} a failed reply or resolve left open on its next GitHub sync.` : ""}`] : []),
    ...(open.length ? ["The findings left for a person stay open for you to resolve."] : [])];
  return [`Topiary's agent reviewer checked this work in ${count(record.rounds, "review round")} before this pull request opened.`, "",
    `- Fixed before this pull request, as a later review confirmed: ${fixed ? count(fixed, "finding") : "none"}`,
    ...(dropped ? [`- Judged not valid by a later review: ${count(dropped, "finding")}`] : []),
    `- Left for a person: ${left}`, ...(threads.length ? ["", threads.join(" ")] : [])].join("\n");
}

/**
 * A finding as an inline review comment, opening with the reviewer's icon: "Severity · Category: title", why, then the
 * fix. `moved` says it is on its file because its line could not be matched on the pull request: it names the line and
 * the tree the reviewer saw.
 */
export function findingComment({ finding, tree, state, unverified }: RecordedFinding, moved = false): string {
  const heading = findingHeading(finding);
  return asRole("reviewer", [
    ...(moved ? [`\`${findingPlace(finding)}\`${tree ? ` in the work the reviewer saw (tree ${tree.slice(0, 12)})` : ""}`] : []),
    ...(heading ? [`**${heading}**`] : []), finding.why.trim(), ...(finding.fix ? [`Fix: ${finding.fix.trim()}`] : []),
    state !== "open" ? "Raised by Topiary's agent reviewer" : `Left for a person by Topiary's agent reviewer${unverified ? ". No review after the one that raised it recorded whether it was fixed" : ""}`,
  ].join("\n\n"));
}

/**
 * The replies that settle a fixed or dropped finding's thread, in order: for a fix, the fix and then the reviewer's
 * confirmation; for a finding judged not valid, the reviewer's evidence. `head` is the pull request's head commit when
 * its tree is the one the confirming review saw; otherwise the fix is named by that tree.
 */
function settlingReplies(item: RecordedFinding, head?: string): string[] {
  if (item.state === "dropped") return [asRole("reviewer", item.evidence)];
  const tree = item.checkedTree ? `tree ${item.checkedTree.slice(0, 12)}` : "";
  const fixed = head ? `Fixed in ${head.slice(0, 12)}, this pull request's head, which is the work the review below checked.`
    : tree ? `Fixed in ${tree}, the work the review below checked.` : "Fixed in a later attempt.";
  return [asRole("creator", fixed), asRole("reviewer", `Confirmed fixed${item.evidence ? `: ${item.evidence}` : "."}`)];
}

/** The paths among `paths` whose content differs between `tree` and `head`. */
export type ChangedPaths = (tree: string, head: string, paths: string[]) => Promise<string[]>;

/** Hidden in a finding's first comment, so a later pass finds its thread. */
const findingMarker = (id: string) => `<!-- topiary-finding ${id} -->`;
/** Hidden in the last settling reply, so a thread whose resolve failed is resolved, not answered again. */
const settledMarker = "<!-- topiary-settled -->";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
type Failed = (what: string, error: unknown) => void;

/**
 * The findings among `items` whose file at `head` is as the tree `treeOf` names had it, so what the reviewer saw there
 * still holds on the pull request. A comparison that fails is logged, and its findings count as changed.
 */
async function unchangedAt(items: RecordedFinding[], treeOf: (item: RecordedFinding) => string, head: string, changedPaths: ChangedPaths): Promise<Set<RecordedFinding>> {
  const same = new Set<RecordedFinding>();
  for (const tree of new Set(items.map(treeOf).filter(Boolean))) {
    const at = items.filter(item => treeOf(item) === tree);
    try {
      const changed = new Set(await changedPaths(tree, head, [...new Set(at.map(item => item.finding.path))]));
      for (const item of at) if (!changed.has(item.finding.path)) same.add(item);
    } catch (error) { console.error(`Could not compare the reviewed tree ${tree.slice(0, 12)} with ${head.slice(0, 12)}, so its findings count as changed: ${message(error)}`); }
  }
  return same;
}

/**
 * Answers and resolves the threads of `items`, settled findings, found by the marker in their first comment. Each open
 * one gets its settling replies (naming `head` when given), unless its last comment already carries them, and is then
 * resolved, only once its replies posted. A thread someone resolved counts as resolved. `complete` is false when anything
 * is left to try again: a failed read, reply or resolve, or a thread list GitHub returned only in part.
 */
async function settleThreads(github: GitHub, repo: string, number: number, items: RecordedFinding[], head: string | undefined, failed: Failed): Promise<{ resolved: number; unresolved: number; complete: boolean }> {
  if (!items.length) return { resolved: 0, unresolved: 0, complete: true };
  let read: Awaited<ReturnType<GitHub["reviewThreads"]>>;
  try { read = await github.reviewThreads(repo, number); }
  catch (error) { failed("read the review threads", error); return { resolved: 0, unresolved: items.length, complete: false }; }
  if (!read.complete) failed("read every review thread", new Error(`GitHub returned the first ${read.threads.length} and more follow; the rest wait for the next try`));
  let resolved = 0, unresolved = 0, complete = read.complete;
  for (const item of items) {
    const thread = read.threads.find(entry => entry.first.includes(findingMarker(item.id)));
    // Not in a whole list, it was never posted or was deleted, and trying again would not find it.
    if (!thread) { unresolved++; continue; }
    if (thread.isResolved) { resolved++; continue; }
    let done = thread.last.includes(settledMarker);
    if (!done) {
      try {
        const replies = settlingReplies(item, head);
        for (const [at, reply] of replies.entries()) await github.replyToReviewComment(repo, number, thread.commentId, `${githubMarkdown(reply)}${at === replies.length - 1 ? `\n\n${settledMarker}` : ""}`);
        done = true;
      } catch (error) { failed(`reply in the review thread of ${findingPlace(item.finding)}`, error); }
    }
    if (done) {
      try { await github.resolveReviewThread(thread.id); resolved++; continue; }
      catch (error) { failed(`resolve the review thread of ${findingPlace(item.finding)}`, error); }
    }
    unresolved++; complete = false;
  }
  return { resolved, unresolved, complete };
}

const failure = (repo: string, number: number): Failed => (what, error) => console.error(`Could not ${what} on ${repo}#${number}: ${message(error)}`);

/**
 * Posts `record` on pull request `number`, which Topiary just opened at `head`. The summary goes first; every finding
 * then becomes a thread, on its line only when its file is the same on `head` as in the tree the reviewer saw, so the
 * line still points at the code it judged; otherwise, or when GitHub will not take the line (outside the diff, say), on
 * its file, naming the line. A fixed or dropped finding's thread gets its settling replies and is resolved. Last, the
 * summary is edited to say what was posted and resolved. Like `commentOnPullRequest`, every failure is logged and none
 * is thrown (delivery/I4). Returns false when a settled thread is still open, for the GitHub sync to try again.
 */
export async function postReviewRecord(github: GitHub, repo: string, number: number, head: string, record: ReviewRecord, changedPaths: ChangedPaths): Promise<boolean> {
  const failed = failure(repo, number);
  const body = (delivery?: Delivery) => `${githubMarkdown(asRole("reviewer", reviewSummary(record, delivery)))}\n\nPosted by Topiary`;
  let summary: string | undefined;
  try { summary = await github.createComment(repo, number, body()); }
  catch (error) { failed("post the review record's summary", error); }
  const anchored = await unchangedAt(record.findings.filter(item => item.finding.line), item => item.tree, head, changedPaths);
  const post = (item: RecordedFinding, line: number | undefined) =>
    github.reviewComment(repo, number, head, item.finding.path, line, `${githubMarkdown(findingComment(item, !line && !!item.finding.line))}\n\n${findingMarker(item.id)}`);
  const posted: RecordedFinding[] = [];
  for (const item of record.findings) {
    const line = anchored.has(item) ? item.finding.line : undefined;
    try { await post(item, line).catch(error => { if (!line) throw error; return post(item, undefined); }); posted.push(item); }
    catch (error) { failed(`post a review comment (${findingPlace(item.finding)})`, error); }
  }
  const settled = await settleThreads(github, repo, number, posted.filter(item => item.state !== "open"), undefined, failed);
  if (summary && record.findings.length) {
    try { await github.editComment(repo, summary, body({ posted: posted.length, failed: record.findings.length - posted.length, resolved: settled.resolved, unresolved: settled.unresolved })); }
    catch (error) { failed("update the review record's summary", error); }
  }
  return settled.complete;
}

/**
 * Answers and resolves the open threads of findings a review has settled since they were posted, on pull request
 * `number`, whose head commit `head` has tree `headTree`: one judged not valid at once, and a fix only once the pull
 * request holds exactly the work its confirming review checked, so a fix not pushed yet, or pushed with other changes
 * no review saw, never settles a published thread. Every failure is logged and none is thrown (delivery/I4). Returns
 * false when something is left to try again.
 */
export async function settleReviewRecord(github: GitHub, repo: string, number: number, head: string, headTree: string, record: ReviewRecord): Promise<boolean> {
  const items = record.findings.filter(item => item.state === "dropped" || (item.state === "fixed" && item.checkedTree === headTree));
  return (await settleThreads(github, repo, number, items, head, failure(repo, number))).complete;
}
