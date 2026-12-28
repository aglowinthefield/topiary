import { ensurePublishedWorktree, restorableWorktree } from "./finished-worktrees.js";
import { execFile } from "node:child_process";
import { command, worktrunkVersion } from "./platform.js";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { AutoReviewJob, Board, Card, RepoBoard, Run } from "./board.js";
import { githubRepo, parsePullRequestUrl } from "./github-url.js";
import { asRole, githubMarkdown, type Role } from "./github-markdown.js";
import { withKnownGaps } from "./pr-draft.js";
import { reviewRecord, settleReviewRecord, type ChangedPaths } from "./review-record.js";
import { adviseOnFirstLine } from "./failure-summary.js";
import { conflictRepairRefusal, loopGuards } from "./repo-limits.js";
import { redact } from "./secrets.js";
import { moveRootMain, pendingRootMove } from "./root-main.js";
import { integratedRun, LifecycleRefusal, type FeedbackRef, type LinkRead, type MergeProof, type Observed, type Operation, type PushIntent } from "./lifecycle.js";
import { isDeepStrictEqual } from "node:util";

// GitHub pull request integration. On a `github-pr` board a card is Done once its PR has merged on GitHub
// and the merge commit is on origin/main. Local main is only ever fast-forwarded to origin/main.
// `gh` is required: when it is missing or not signed in the board shows the error and nothing else happens.

export type PullRequest = {
  number: number; url: string; state: "OPEN" | "CLOSED" | "MERGED"; mergedAt: string | null;
  mergeCommit: { oid: string } | null; headRefName: string; headRefOid?: string; isDraft?: boolean; isCrossRepository?: boolean;
  statusCheckRollup?: Check[]; mergeable?: RepoPullRequest["mergeable"]; comments?: PrComment[];
  /**
   * The unresolved review threads when they are all that stops the merge: GitHub reports it BLOCKED with no review
   * decision against it, no conflict and no draft. 0 otherwise, or when the sync did not ask. `threadsUnread`: GitHub
   * reports it blocked that way, but Topiary could not read every thread and found none unresolved, so it can't tell.
   */
  threadsBlock?: number; threadsUnread?: boolean;
  /** Why GitHub could not return the checks or the comments this time, when it could not; the field is then unset. */
  checksError?: string; commentsError?: string;
};
/** One entry of `statusCheckRollup`: a CheckRun (name, workflowName) or a commit StatusContext (context). */
export type Check = {
  conclusion?: string | null; state?: string | null; status?: string | null;
  name?: string; context?: string; workflowName?: string; startedAt?: string; completedAt?: string; detailsUrl?: string; targetUrl?: string;
};
import type { PullRequestMerged, RepoPullRequest } from "../shared/api.js";
import { queueCommands, type MergeMethod, type QueueMethod } from "../shared/merge-method.js";
import { parse as parseYaml } from "yaml";
export type { RepoPullRequest };
const prFields = "number,url,state,mergedAt,mergeCommit,headRefName,headRefOid,isDraft,statusCheckRollup";
/** GitHub refuses a comment longer than this. */
const maxCommentChars = 65_536;
/** A comment body, redacted, and cut to fit GitHub's limit instead of failing to post. */
export function commentBody(body: string): string {
  const safe = redact(body);
  if (safe.length <= maxCommentChars) return safe;
  const note = "\n\n… (cut to fit GitHub's comment limit; the full text is on the Topiary card)";
  return safe.slice(0, maxCommentChars - note.length) + note;
}

type Exec = { stdout: string; stderr: string };
/** gh output is capped; Git's is not, since the path lists and statuses it prints grow with the change. */
const maxOutput = 16 * 1024 * 1024;
/**
 * Runs `bin`. A failure's message is its stderr, else its stdout (git merge-tree reports conflicts there), else why it
 * failed. The error also carries `stdout`, `stderr` and `reason`, which is why it failed without quoting any output.
 */
function run(bin: string, args: string[], cwd?: string, timeout = 60_000): Promise<Exec> {
  const started = Date.now(), label = redact(`${bin} ${args.filter(arg => !arg.startsWith("body=") && !arg.includes("\n")).slice(0, 6).join(" ").slice(0, 120)}`);
  return new Promise((resolve, reject) => {
    execFile(...command(bin, args), { cwd, timeout, maxBuffer: bin === "git" ? Number.POSITIVE_INFINITY : maxOutput, encoding: "utf8", env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      console.debug(`[gh] ${error ? "FAILED" : "ok"} ${Date.now() - started}ms ${label}`);
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const { killed, signal } = error as { killed?: boolean; signal?: string | null };
        // Without output, Node's message is only "Command failed: <the command>", which says nothing about why.
        // A timeout kills the process with SIGTERM before it prints anything, so name the timeout instead. An overflow
        // also kills it, with whatever it printed so far, which must not become the message: it can quote private text.
        const what = `${bin} ${args[0] === "-C" ? args[2] : args[0]}`;
        const overflowed = code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const reason = code === "ENOENT" ? `${bin} is not installed or not on PATH`
          : overflowed ? `${what} printed more than ${maxOutput / 1024 / 1024} MB`
          : killed && signal === "SIGTERM" ? `${what} timed out after ${Math.round(timeout / 1000)}s`
          : signal ? `${bin} was stopped by ${signal}` : `${bin} exited with code ${typeof code === "number" ? code : "unknown"}${stdout.trim() || stderr.trim() ? "" : " and printed nothing"}`;
        const detail = code === "ENOENT" || overflowed ? reason : (stderr || stdout).trim() || reason;
        reject(Object.assign(new Error(detail.slice(0, 4000)), { exitCode: typeof code === "number" ? code : (error as { code?: unknown }).code, stdout, stderr, reason }));
      } else resolve({ stdout, stderr });
    });
  });
}
const git = async (repo: string, ...args: string[]) => (await run("git", ["-C", repo, ...args])).stdout.trim();
/**
 * The review record's `ChangedPaths` in `repo`. Raw and NUL-separated: Git quotes a path with unusual characters
 * (café.txt) in its plain output, and trimming would change one that starts or ends with a space, so neither would
 * match the finding's path.
 */
export const changedPaths = (repo: string): ChangedPaths => async (tree, commit, paths) =>
  (await run("git", ["-C", repo, "--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", tree, commit, "--", ...paths])).stdout.split("\0").filter(Boolean);
async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  try { await run("git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant]); return true; }
  catch (error) { if ((error as { exitCode?: unknown }).exitCode === 1) return false; throw error; }
}

/** Throws the reason `gh` cannot be used: not installed, or `gh auth status` fails. */
async function checkGh(ghBin: string): Promise<void> {
  try { await run(ghBin, ["--version"], undefined, 15_000); }
  catch (error) { throw new Error(`GitHub CLI unavailable: ${(error as Error).message}`); }
  try { await run(ghBin, ["auth", "status", "--hostname", "github.com"], undefined, 15_000); }
  catch (error) { throw new Error(`GitHub CLI is not signed in (gh auth status failed): ${(error as Error).message}`); }
}

/** Judge the exact commit being published, not either branch tip at a later poll. A Git error is not a verdict. */
export async function repairStillConflicts(card: Card, runId: string, worktree: string, head: string): Promise<boolean | null> {
  if (card.conflictRepairRunId !== runId || !card.conflictRepairMain) return null;
  try { await git(worktree, "merge-tree", "--write-tree", "--no-messages", head, card.conflictRepairMain); return false; }
  catch (error) { if ((error as { exitCode?: unknown }).exitCode === 1) return true; throw error; }
}

/** `git fetch origin --prune`. A fetch failure is a board error. */
export async function fetchOrigin(repo: string): Promise<void> {
  try { await git(repo, "fetch", "origin", "--prune", "--quiet"); }
  catch (error) { throw new Error(`git fetch origin failed: ${(error as Error).message}`); }
}

/**
 * Fast-forwards the main checkout to origin/main. The main checkout is never a workspace, so local main is
 * always clean and behind or equal to origin/main. When that does not hold, nothing is reset, rebased, stashed,
 * or forced: the problem is thrown so the board can show it. Untracked files do not count as dirty; Git still
 * refuses a fast-forward that would overwrite one. Returns true when main moved.
 */
export async function fastForwardMain(repo: string): Promise<boolean> {
  let origin: string;
  try { origin = await git(repo, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"); }
  catch { throw new Error("origin/main does not exist; fetch the repository's origin and check its default branch is main"); }
  let head = "";
  try { head = await git(repo, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { /* Detached HEAD. */ }
  if (head !== "main") throw new Error(`The repository root is ${head ? `on branch ${head}` : "in detached HEAD"}, not main. Check out main at ${repo}; Topiary keeps it in step with origin/main`);
  const dirty = (await run("git", ["-C", repo, "status", "--porcelain", "--untracked-files=no"])).stdout.split("\n").filter(Boolean).map(line => line.slice(3));
  const tip = await git(repo, "rev-parse", "refs/heads/main");
  const interrupted = await pendingRootMove(repo);
  if (interrupted && (interrupted.owner !== "pr-sync" || interrupted.to !== origin || interrupted.from !== tip)) throw new Error("Another main update was interrupted; inspect the checkout before retrying");
  if (!interrupted && dirty.length) throw new Error(`Local main at ${repo} has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}). Topiary fast-forwards main only from a clean checkout; commit them on a branch or discard them`);
  const ahead = Number(await git(repo, "rev-list", "--count", `${origin}..${tip}`));
  const behind = Number(await git(repo, "rev-list", "--count", `${tip}..${origin}`));
  if (ahead) throw new Error(`Local main ${behind ? "has diverged from" : "is ahead of"} origin/main (${ahead} local commit${ahead === 1 ? "" : "s"}${behind ? `, ${behind} behind` : ""}). Topiary only fast-forwards main; move the local commits to a branch and reset main yourself`);
  if (!behind) return false;
  // Not `merge --ff-only`: Git would fast-forward whichever branch the root has checked out by the time it writes.
  try { await moveRootMain(repo, tip, origin, "merge", () => {}, "pr-sync", interrupted?.id); }
  catch (error) { throw new Error(`Fast-forward of main to origin/main failed: ${(error as Error).message}`); }
  return true;
}

const failed = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
const unfinished = ["", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING", "REQUESTED"];
// Failures an agent can act on. A cancelled or action-required check needs a person, not a code change.
const fixable = ["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"];
const outcome = (check: Check) => (check.conclusion || check.state || check.status || "").toUpperCase();
const checkName = (check: Check) => check.context ?? [check.workflowName, check.name].filter(Boolean).join(" / ");

/**
 * The newest run of each check. The rollup keeps every run on the head commit, so a check that was
 * cancelled and rerun, or that failed and then passed, appears more than once; only the newest counts.
 */
function latestChecks(pr: Pick<PullRequest, "statusCheckRollup">): Check[] {
  const latest = new Map<string, Check>();
  (pr.statusCheckRollup ?? []).forEach((check, index) => {
    const key = checkName(check) || `#${index}`, seen = latest.get(key);
    if (!seen || (check.startedAt ?? "") >= (seen.startedAt ?? "")) latest.set(key, check);
  });
  return [...latest.values()];
}

type CheckedPr = Pick<PullRequest, "statusCheckRollup"> & { isDraft?: boolean };

/**
 * Mergify's own merge gate. It fails while it waits on CI or a person and passes once they are done, so a red one is a
 * wait, not a CI failure: sent back as one, it paid for a fix run with nothing to fix (card f91a1660). On a draft whose CI
 * is skipped it stays red until a person marks the PR ready, so there it still counts as failing, which leaves Approve open.
 */
const mergeGate = (pr: CheckedPr, check: Check) => !pr.isDraft && check.name === "Mergify Merge Protections" && !check.workflowName;

/** One-word state of a PR's checks, or null when it has none. */
export function checksState(pr: CheckedPr): string | null {
  const checks = latestChecks(pr);
  if (!checks.length) return null;
  const red = checks.filter(check => failed.includes(outcome(check)));
  if (red.some(check => !mergeGate(pr, check))) return "failing";
  if (red.length || checks.some(check => unfinished.includes(outcome(check)))) return "pending";
  return "passing";
}

/** Checks whose newest run failed in a way a code change can fix. */
export function fixableFailures(pr: CheckedPr): Check[] {
  return latestChecks(pr).filter(check => fixable.includes(outcome(check)) && !mergeGate(pr, check));
}

/** GitHub Actions job id from a check's details link, when the check is an Actions job. */
function actionsJobId(check: Check): string | undefined {
  return (check.detailsUrl || check.targetUrl || "").match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
}

/** `gh run view --log-failed` output reduced to its last lines, without the job/step/timestamp prefix or colour codes. */
export function trimFailedLog(log: string, maxLines = 60, maxChars = 4000): string {
  const lines = log.split("\n")
    .map(line => line.replace(/^[^\t]*\t[^\t]*\t\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[\d;]*m/g, "").replace(/\^\[\[[\d;]*m/g, "").trimEnd())
    .filter(line => line && !/^##\[(group|endgroup)\]/.test(line));
  return lines.slice(-maxLines).join("\n").slice(-maxChars);
}

const draftCi = "CI is failing on a draft PR. Topiary doesn't send drafts back for CI fixes; mark the PR ready for review and it will.";

/** Most automatic CI fix runs per card. After that a failing PR waits for the operator. */
export const maxCiReworks = loopGuards.ciFixRuns;
const ciFixUnchanged = (head: string) => `The CI fix run made no change, so CI still fails at ${head.slice(0, 12)}. Read its report, then rerun the failed checks on GitHub or fix it in the card worktree.`;

/**
 * A comment, review, or inline review comment on a PR, as `GitHub.cardPullRequests` reads it. `reviewId` ties an inline
 * comment to its review. `at` is when it was posted; a pending (unsubmitted) review has none and is never read.
 */
export type PrComment = { id: string; at: string; author: string; association: string; body: string; path?: string; line?: number | null; reviewId?: string };
/** One change a person asked Topiary for on GitHub, as the agent's prompt lists it. */
export type PrRequest = { author: string; comment: string; path?: string; line?: number | null };
// Only people with a say in the repository can send a card back; anyone else's comment is just a comment.
const trustedAssociations = ["OWNER", "MEMBER", "COLLABORATOR"];
const mentionsTopiary = (body: string) => /^\s*\/topiary(?![\w-])/i.test(body);

/**
 * The requests in `comments` posted after `since`: each comment by a trusted author that starts with `/topiary`
 * (not `@topiary`, which would notify an unrelated GitHub account). A review whose summary starts that way brings all of its inline comments along, so "Request changes"
 * with `/topiary` in the summary sends the whole review. `latest` is the newest request's time, the next `since`.
 */
export function topiaryRequests(comments: PrComment[], since: string): { requests: PrRequest[]; latest: string | null; asked: PrComment[] } {
  const asked = comments.filter(item => item.at > since && trustedAssociations.includes(item.association) && mentionsTopiary(item.body));
  const reviews = new Set(asked.filter(item => !item.path).map(item => item.id));
  const picked = comments.filter(item => asked.includes(item) || (item.reviewId && reviews.has(item.reviewId) && item.body.trim()));
  return {
    requests: picked.map(item => ({ author: item.author, comment: item.body.trim().slice(0, 4000), ...(item.path ? { path: item.path, line: item.line } : {}) })),
    latest: asked.reduce<string | null>((max, item) => !max || item.at > max ? item.at : max, null),
    asked,
  };
}

/** One check of a commit's status rollup: a CheckRun or a commit StatusContext. */
const checkFragment = `fragment CardCheck on StatusCheckRollupContext { __typename
  ... on CheckRun { name status conclusion startedAt completedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }
  ... on StatusContext { context state targetUrl createdAt } }`;
const checkPageFields = "pageInfo { hasNextPage endCursor } nodes { ...CardCheck }";
/**
 * Everything a sync needs to settle a card from its PR: state, merge, head, the first 100 checks, mergeability and, unless
 * left out, comments. Leaving them out is the lighter query a PR falls back to when the full one fails.
 */
const cardPrFragment = (comments: boolean) => `fragment CardPr on PullRequest { number url state mergedAt mergeCommit { oid } headRefName headRefOid isDraft mergeable
  mergeStateStatus reviewDecision reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
  commits(last: 1) { nodes { commit { id statusCheckRollup { contexts(first: 100) { ${checkPageFields} } } } } }${comments ? `
  comments(last: 100) { nodes { id createdAt authorAssociation author { login } body } }
  reviews(last: 50) { nodes { id submittedAt authorAssociation author { login } body comments(first: 100) { nodes { id createdAt authorAssociation author { login } body path line originalLine } } } }` : ""}
}
${checkFragment}`;
/**
 * Most PRs asked for in one query. Each asks for up to about 5,250 nodes, nearly all of them 50 reviews of 100 inline
 * comments, and GitHub refuses a query over 500,000 nodes. A board rarely has 40 cards in Review, so a poll is one query.
 */
export const prsPerQuery = 40;
/** Most pages of checks read after a PR's first 100. A PR with more than 1,100 checks shows them as unreadable. */
export const maxCheckPages = 10;
type GraphQLError = { message: string; path?: (string | number)[] };
const messages = (errors: GraphQLError[] | undefined) => (errors ?? []).map(error => error.message).join("; ");
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
type CommentNode = { id: string; createdAt?: string; submittedAt?: string | null; authorAssociation: string; author: { login: string } | null; body: string; path?: string; line?: number | null; originalLine?: number | null };
type ContextNode = { __typename: string; name?: string; status?: string; conclusion?: string | null; startedAt?: string; completedAt?: string; detailsUrl?: string;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } | null } | null } | null; context?: string; state?: string; targetUrl?: string; createdAt?: string };
// GraphQL nulls a field it failed to resolve, so every connection and list item may be missing.
type List<T> = { nodes?: (T | null)[] | null } | null | undefined;
type Contexts = { pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null } & List<ContextNode>;
type PrNode = Omit<PullRequest, "statusCheckRollup" | "comments" | "checksError" | "commentsError" | "threadsBlock" | "threadsUnread"> & {
  mergeStateStatus?: string; reviewDecision?: string | null; reviewThreads?: List<{ isResolved: boolean }> & { pageInfo?: { hasNextPage?: boolean } | null };
  commits?: List<{ commit: { id: string; statusCheckRollup: { contexts: Contexts } | null } }>;
  comments?: List<CommentNode>; reviews?: List<CommentNode & { comments?: List<CommentNode> }>;
};
/** Every item of a connection, or undefined when GitHub left any of it out: a list with gaps is unread, not shorter. */
const complete = <T,>(list: List<T>): T[] | undefined => list?.nodes && !list.nodes.includes(null) ? list.nodes as T[] : undefined;
/** A check in the shape `gh pr view --json statusCheckRollup` gives, so checks read the same from either. */
const toCheck = (item: ContextNode): Check => item.__typename === "StatusContext"
  ? { context: item.context, state: item.state, targetUrl: item.targetUrl, startedAt: item.createdAt }
  : { name: item.name, status: item.status, conclusion: item.conclusion, startedAt: item.startedAt, completedAt: item.completedAt, detailsUrl: item.detailsUrl, workflowName: item.checkSuite?.workflowRun?.workflow?.name };
/** One page of checks and the cursor of the next. Throws when the page has gaps or says more follow without a cursor. */
function checkPage(contexts: Contexts | undefined): { checks: Check[]; next?: string } {
  const nodes = complete(contexts);
  if (!contexts?.pageInfo || !nodes) throw new Error("GitHub returned an incomplete list of checks");
  if (contexts.pageInfo.hasNextPage && !contexts.pageInfo.endCursor) throw new Error("GitHub said more checks follow but gave no cursor");
  return { checks: nodes.map(toCheck), next: contexts.pageInfo.hasNextPage ? contexts.pageInfo.endCursor! : undefined };
}
/** A PR's comments, reviews and inline review comments, or undefined when any of those lists came back incomplete. */
function readComments(comments: PrNode["comments"], reviews: PrNode["reviews"]): PrComment[] | undefined {
  const issue = complete(comments), submitted = complete(reviews), inline = submitted?.map(review => complete(review.comments));
  if (!issue || !submitted || !inline || inline.some(list => !list)) return undefined;
  const item = (node: CommentNode, at: string, extra: Partial<PrComment> = {}): PrComment => ({ id: node.id, at, author: node.author?.login ?? "ghost", association: node.authorAssociation, body: node.body ?? "", ...extra });
  return [
    ...issue.map(node => item(node, node.createdAt!)),
    ...submitted.flatMap((review, i) => review.submittedAt ? [
      item(review, review.submittedAt),
      ...inline[i]!.map(node => item(node, node.createdAt!, { path: node.path, line: node.line ?? node.originalLine ?? null, reviewId: review.id })),
    ] : []),
  ];
}
/**
 * One looked-up PR. `errors` are GitHub's errors inside it, each with the PR field it hit. Checks or comments that
 * failed or came back incomplete leave `statusCheckRollup` or `comments` unset, with the reason, so the rest of the PR
 * still settles; an error in any other field fails the PR. `leftOut` says why the query asked for no comments. `more` is
 * where its checks continue past the first page.
 */
function pullRequestFromNode(node: PrNode, errors: { field: unknown; message: string }[], leftOut?: string): { pr: PullRequest; more?: { commit: string; after: string }; moreThreads?: boolean } | Error {
  const failed = (...fields: string[]) => errors.filter(error => fields.includes(String(error.field))).map(error => error.message).join("; ");
  const other = errors.filter(error => !["commits", "comments", "reviews"].includes(String(error.field)));
  if (other.length) return new Error(messages(other));
  const { commits, comments, reviews, mergeStateStatus, reviewDecision, reviewThreads, ...pr } = node;
  // A required review or one asking for changes blocks the merge too, and resolving threads would not lift it. Past
  // the first 100 threads the count is only a start: `moreThreads` has `cardPullRequests` read the rest.
  const blocked = mergeStateStatus === "BLOCKED" && !pr.isDraft && pr.mergeable !== "CONFLICTING" && reviewDecision !== "CHANGES_REQUESTED" && reviewDecision !== "REVIEW_REQUIRED";
  const threadsBlock = blocked ? reviewThreads?.nodes?.filter(thread => thread && !thread.isResolved).length ?? 0 : 0;
  let checksError = failed("commits"), page: { checks: Check[]; next?: string } | undefined, commit: { id: string } | undefined;
  if (!checksError) {
    try {
      const head = complete(commits);
      if (!head) throw new Error("GitHub returned an incomplete list of commits");
      const rollup = head[0]?.commit.statusCheckRollup;
      commit = head[0]?.commit;
      page = rollup ? checkPage(rollup.contexts) : { checks: [] };
    } catch (error) { checksError = reason(error); }
  }
  const read = leftOut || failed("comments", "reviews") ? undefined : readComments(comments, reviews);
  const commentsError = leftOut || failed("comments", "reviews") || (read ? "" : "GitHub returned an incomplete list of comments or reviews");
  return {
    pr: { ...pr, threadsBlock, ...page ? { statusCheckRollup: page.checks } : { checksError }, ...read ? { comments: read } : { commentsError } },
    more: page?.next && commit ? { commit: commit.id, after: page.next } : undefined,
    moreThreads: blocked && !!reviewThreads?.pageInfo?.hasNextPage,
  };
}

/** Where Mergify reads its config, in its order; detection only needs to know one exists. */
const mergifyConfigs = [".mergify.yml", ".mergify/config.yml", ".github/mergify.yml"];
// Read from refs/heads/main explicitly: a tag or other ref named main must not stand in for the branch.
const mergeConfigFields = `ref(qualifiedName: "refs/heads/main") { name }
  ${mergifyConfigs.map((path, index) => `mergify${index}: object(expression: "refs/heads/main:${path}") { oid }`).join(" ")}
  trunk: object(expression: "refs/heads/main:.trunk/trunk.yaml") { oid ... on Blob { text isTruncated } }`;
type ConfigFields = { ref?: { name: string }; trunk?: { text?: string; isTruncated?: boolean } | null } & Record<string, unknown>;
function methodFromConfig(found: ConfigFields | null | undefined): MergeMethod {
  if (!found?.ref) throw new Error("GitHub did not return the main branch");
  if (!["trunk", ...mergifyConfigs.map((_, i) => `mergify${i}`)].every(key => Object.hasOwn(found, key))) throw new Error("GitHub omitted a merge config field");
  const trunk = found.trunk;
  if (trunk && (typeof trunk.text !== "string" || trunk.isTruncated !== false)) throw new Error("GitHub did not return the whole of .trunk/trunk.yaml on main");
  if (mergifyConfigs.some((_, i) => found[`mergify${i}`])) return "mergify";
  if (!trunk) return "direct";
  let parsed: unknown;
  try { parsed = parseYaml(trunk.text!); }
  catch (error) { throw new Error(`.trunk/trunk.yaml on main is not valid YAML: ${reason(error)}`); }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, "merge") ? "trunk" : "direct";
}
const mainChecksQuery = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: "refs/heads/main") { target { oid ... on Commit { statusCheckRollup { state } } } } } }`;
const reviewThreadsQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved root: comments(first: 1) { nodes { databaseId body } } latest: comments(last: 1) { nodes { body } } } }
} } }`;
/** gh sends this preview for `mergeStateStatus` too; GitHub's schema still lists the field under it. */
const mergeInfoPreview = "Accept: application/vnd.github.merge-info-preview+json";
/** Pages of 100 review threads `reviewThreads` reads at most. */
const maxThreadPages = 10;
/** One review thread on a PR: its GraphQL id, its first comment's REST id and body, and its latest comment's body. */
type ReviewThread = { id: string; isResolved: boolean; commentId: number; first: string; last: string };
/** A PR's review threads as read; `complete` is false when more followed than `maxThreadPages` pages hold. */
export type ReviewThreads = { threads: ReviewThread[]; complete: boolean };
const mergeStateQuery = `query($owner: String!, $name: String!, $number: Int!) { viewer { login } repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  state isDraft baseRefName headRefName headRepository { nameWithOwner } headRefOid mergeable isMergeQueueEnabled isInMergeQueue autoMergeRequest { enabledAt }
  mergedBy { login } mergeCommit { oid parents { totalCount } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
} } }`;
/** What automatic merging needs to know about one PR, read live from GitHub in one call. `checks` is the combined state of `checksOf`, its newest commit. */
export type MergeState = {
  headRepo: string; headRefName: string; viewer: string; state: PullRequest["state"]; isDraft: boolean; baseRefName: string; headRefOid: string; mergeable: string;
  isMergeQueueEnabled: boolean; isInMergeQueue: boolean; autoMerge: boolean; mergedBy: string | null; mergeCommit: string | null; mergeParents: number;
  checksOf: string | null; checks: string | null;
};

/** The reaction Topiary leaves on a `/topiary` comment it has read. GitHub's set has no pie; eyes says "seen". */
const acknowledgedReaction = "eyes";

/** How gh reports a missing or rejected sign-in on any command. */
const signedOut = /HTTP 401|Bad credentials|not logged in|gh auth login/i;
/** How long a passing `check()` is reused. `gh auth status` calls GitHub's API, which costs most of a second. */
const checkTtlMs = 10 * 60_000;
/** A gh call failed because gh is signed out. Board sync lets it through instead of filing it on one card. */
class GhSignedOutError extends Error {}

export class GitHub {
  private checkedAt = 0;
  private checking?: Promise<void>;
  /**
   * Per head branch (`owner/name:branch`): the end of Topiary's last queue comment or push there, and how many pushes
   * have ended. Keyed by branch, not PR, because a push changes the head of every open PR from the branch at once.
   */
  private branchWrites = new Map<string, { tail: Promise<void>; pushes: number }>();
  constructor(private readonly ghBin = "gh", private readonly cwd?: string) {}
  private branchWrite(repo: string, branch: string) {
    const key = `${repo.toLowerCase()}:${branch}`;
    let entry = this.branchWrites.get(key);
    if (!entry) this.branchWrites.set(key, entry = { tail: Promise.resolve(), pushes: 0 });
    return entry;
  }
  /**
   * Runs `work` after every queue comment and push Topiary started earlier on `branch`'s pull requests has finished, and
   * before any started later begins, so a queue command and a push that changes the PR's head never interleave.
   */
  exclusive<T>(repo: string, branch: string, work: () => Promise<T>): Promise<T> {
    const entry = this.branchWrite(repo, branch), result = entry.tail.then(work);
    entry.tail = result.then(() => {}, () => {});
    return result;
  }
  /** How many of Topiary's pushes to `branch` have ended; a queue command checks no push ended since its checks began. */
  pushesEnded(repo: string, branch: string): number { return this.branchWrite(repo, branch).pushes; }
  /** Records the end, whatever its outcome, of a push to `branch`; see `pushToPullRequest`. */
  pushEnded(repo: string, branch: string): void { this.branchWrite(repo, branch).pushes++; }
  private async gh(args: string[]): Promise<string> { return (await this.ghRun(args)).stdout; }
  private async ghRun(args: string[]): Promise<Exec> {
    try { return await run(this.ghBin, args, this.cwd); }
    catch (error) {
      // A sign-out after a cached check shows up here first; forget the check so the next one runs for real.
      if (!signedOut.test((error as Error).message)) throw error;
      this.checkedAt = 0;
      throw new GhSignedOutError(`GitHub CLI is not signed in: ${(error as Error).message}`);
    }
  }
  /** `checkGh`, reusing a pass for 10 minutes. A failure is never reused. */
  check(): Promise<void> {
    if (Date.now() - this.checkedAt < checkTtlMs) return Promise.resolve();
    this.checking ??= checkGh(this.ghBin)
      .then(() => { this.checkedAt = Date.now(); })
      .finally(() => { this.checking = undefined; });
    return this.checking;
  }
  /**
   * `gh api graphql`. When GitHub answers with errors beside data (a PR number that doesn't exist, say), gh fails but
   * still prints the response, so the data is kept; a call that returns no data throws. The response body can quote
   * private text (a pending review, say), so an error never quotes it: it gives gh's stderr, or why gh failed, or the
   * body's size.
   */
  private async graphql<T>(args: string[]): Promise<{ data: T; errors?: GraphQLError[] }> {
    let stdout: string, failure: { stderr?: string; reason?: string } | undefined;
    try { stdout = await this.gh(["api", "graphql", ...args]); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      failure = error as { stderr?: string; reason?: string };
      stdout = (error as { stdout?: string }).stdout ?? "";
    }
    let out: { data?: T | null; errors?: GraphQLError[] } | undefined;
    try { out = JSON.parse(stdout); } catch { out = undefined; }
    if (out?.data) return out as { data: T; errors?: GraphQLError[] };
    if (failure) throw new Error(`gh api graphql failed: ${failure.stderr?.trim().slice(0, 1000) || failure.reason || "no reason given"}`);
    throw new Error(out ? `GitHub returned no data: ${messages(out.errors) || "it gave no errors either"}` : `GitHub's response could not be read as JSON (${stdout.length} bytes)`);
  }
  /** The files at the root of `ref` (a branch or commit) in `repo`, with the commit it is at; null when there is no such ref. */
  async folderFiles(repo: string, ref: string): Promise<{ commit: string; names: string[] } | null> {
    const [owner, name] = repo.split("/");
    const query = "query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { object(expression: $ref) { ... on Commit { oid tree { entries { name type } } } } } }";
    const { data } = await this.graphql<{ repository: { object: { oid?: string; tree?: { entries: { name: string; type: string }[] } } | null } | null }>(["-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `ref=${ref}`]);
    const commit = data.repository?.object;
    return commit?.oid && commit.tree ? { commit: commit.oid, names: commit.tree.entries.filter(entry => entry.type === "blob").map(entry => entry.name) } : null;
  }
  /**
   * Several PRs in one GraphQL call, each by number or by head branch (the newest PR from it), with everything a sync
   * needs. Each result is the PR, undefined when no PR has that branch, or the error GitHub gave for that lookup alone:
   * one lookup's errors never cost the others their data. With `leftOut`, the query asks for no comments and the PRs
   * carry that reason instead. Throws when the call as a whole fails (an HTTP 504, say).
   */
  async cardPullRequests(repo: string, lookups: (number | string)[], leftOut?: string, config?: (method: MergeMethod | null) => void): Promise<(PullRequest | undefined | Error)[]> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!${lookups.map((lookup, i) => `, $p${i}: ${typeof lookup === "number" ? "Int" : "String"}!`).join("")}) {
  ${config ? `config: repository(owner: $owner, name: $name) { ${mergeConfigFields} }` : ""}
  repository(owner: $owner, name: $name) {
${lookups.map((lookup, i) => typeof lookup === "number" ? `  p${i}: pullRequest(number: $p${i}) { ...CardPr }`
    : `  p${i}: pullRequests(headRefName: $p${i}, first: 1, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...CardPr } }`).join("\n")}
  }
}
${cardPrFragment(!leftOut)}`;
    type Found = Record<string, PrNode | { nodes?: (PrNode | null)[] | null } | null>;
    const out = await this.graphql<{ repository: Found | null; config?: ConfigFields | null }>(["-H", mergeInfoPreview, "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
      ...lookups.flatMap((lookup, i) => [typeof lookup === "number" ? "-F" : "-f", `p${i}=${lookup}`])]);
    if (config) {
      let method: MergeMethod | null = null;
      try {
        const errors = out.errors?.filter(e => !e.path?.length || e.path[0] === "config");
        if (errors?.length) throw new Error(messages(errors));
        method = methodFromConfig(out.data.config);
      } catch (error) { console.error(`[sync ${repo}] could not read merge config: ${reason(error)}`); }
      config(method);
    }
    const found = out.data.repository;
    if (!found) throw new Error(`GitHub could not read ${repo}: ${messages(out.errors) || "no repository in the response"}`);
    const results = lookups.map((lookup, i) => {
      const byNumber = typeof lookup === "number", errors = (out.errors ?? []).filter(error => error.path?.[1] === `p${i}`);
      try {
        const value = found[`p${i}`], branch = byNumber ? undefined : value as { nodes?: (PrNode | null)[] | null } | null;
        const node = byNumber ? value as PrNode | null : branch?.nodes?.[0];
        if (node) return pullRequestFromNode(node, errors.map(error => ({ field: error.path?.[byNumber ? 2 : 4], message: error.message })), leftOut);
        // An empty branch is only "no PR" when GitHub reported nothing wrong with it.
        if (!errors.length && branch?.nodes?.length === 0) return undefined;
        return new Error(messages(errors) || `GitHub returned nothing for ${byNumber ? `pull request #${lookup}` : `branch ${lookup}`}`);
      } catch (error) { return new Error(`GitHub's answer for ${byNumber ? `pull request #${lookup}` : `branch ${lookup}`} could not be read: ${reason(error)}`); }
    });
    await this.moreChecks(results.filter((result): result is { pr: PullRequest; more: { commit: string; after: string } } =>
      !!result && !(result instanceof Error) && !!result.more && result.pr.state === "OPEN"));
    for (const result of results) if (result && !(result instanceof Error) && result.moreThreads && result.pr.state === "OPEN") await this.moreThreads(repo, result.pr);
    return results.map(result => result instanceof Error || !result ? result : result.pr);
  }
  /**
   * Counts the unresolved threads of a blocked PR with more than 100, which `reviewThreads` reads in bounded pages. A
   * partial read is logged, never taken as the whole: unresolved threads it found still block, and finding none leaves
   * the PR `threadsUnread`.
   */
  private async moreThreads(repo: string, pr: PullRequest): Promise<void> {
    let why: string;
    try {
      const read = await this.reviewThreads(repo, pr.number);
      pr.threadsBlock = read.threads.filter(thread => !thread.isResolved).length;
      if (read.complete) return;
      why = `GitHub returned the first ${read.threads.length} and more follow`;
    } catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      why = reason(error);
    }
    console.error(`[sync ${repo}] could not read every review thread of #${pr.number}: ${why}`);
    if (!pr.threadsBlock) pr.threadsUnread = true;
  }
  /**
   * Reads open PRs' checks past their first 100: each round is one query holding the next page of every PR still paging,
   * for at most `maxCheckPages` rounds. A PR whose page fails, has gaps, repeats a cursor, or runs past the bound has its
   * checks marked unreadable, so a partial list is never judged as the whole.
   */
  private async moreChecks(paging: { pr: PullRequest; more: { commit: string; after: string } }[]): Promise<void> {
    const unreadable = (pr: PullRequest, why: string) => { delete pr.statusCheckRollup; pr.checksError = `GitHub could not list the checks past the first 100: ${why}`; };
    const seen = new Map(paging.map(item => [item.pr, new Set([item.more.after])]));
    for (let round = 0; paging.length; round++) {
      if (round === maxCheckPages) { for (const item of paging) unreadable(item.pr, `the pull request has more than ${(maxCheckPages + 1) * 100}`); return; }
      const query = `query(${paging.map((_, i) => `$c${i}: ID!, $a${i}: String!`).join(", ")}) {
${paging.map((_, i) => `  c${i}: node(id: $c${i}) { ... on Commit { statusCheckRollup { contexts(first: 100, after: $a${i}) { ${checkPageFields} } } } }`).join("\n")}
}
${checkFragment}`;
      let out: { data: Record<string, { statusCheckRollup?: { contexts: Contexts } | null } | null>; errors?: GraphQLError[] };
      try { out = await this.graphql(["-f", `query=${query}`, ...paging.flatMap((item, i) => ["-f", `c${i}=${item.more.commit}`, "-f", `a${i}=${item.more.after}`])]); }
      catch (error) {
        if (error instanceof GhSignedOutError) throw error;
        for (const item of paging) unreadable(item.pr, reason(error));
        return;
      }
      paging = paging.filter((item, i) => {
        try {
          const errors = (out.errors ?? []).filter(error => error.path?.[0] === `c${i}`);
          if (errors.length) throw new Error(messages(errors));
          const page = checkPage(out.data[`c${i}`]?.statusCheckRollup?.contexts);
          item.pr.statusCheckRollup!.push(...page.checks);
          if (!page.next) return false;
          if (seen.get(item.pr)!.has(page.next)) throw new Error("GitHub repeated a page");
          seen.get(item.pr)!.add(page.next);
          item.more.after = page.next;
          return true;
        } catch (error) { unreadable(item.pr, reason(error)); return false; }
      });
    }
  }
  /** Open PRs for the Pull requests page: the cheap fields, about a second even on a busy repo. */
  async listOpenPullRequests(repo: string, author?: string): Promise<RepoPullRequest[]> {
    return JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--state", "open", ...(author ? ["--author", author] : []), "--limit", "1000", "--json", "number,title,url,author,headRefName,headRefOid,isDraft,updatedAt,createdAt,labels,assignees"])) as RepoPullRequest[];
  }
  /** The fields GitHub is slow to compute (seconds on a busy repo), fetched apart so they never hold up the list. */
  async listOpenPullRequestExtras(repo: string): Promise<(Pick<RepoPullRequest, "number" | "additions" | "deletions" | "reviewDecision"> & { mergeable?: string; statusCheckRollup?: Check[] })[]> {
    return JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", "number,reviewDecision,additions,deletions,mergeable,statusCheckRollup"]));
  }
  /** The failed steps' log of one GitHub Actions job. */
  async failedLog(repo: string, jobId: string): Promise<string> {
    return this.gh(["run", "view", "--job", jobId, "--repo", repo, "--log-failed"]);
  }
  /** The newest PR whose head is `branch`, if any. */
  async findByBranch(repo: string, branch: string): Promise<PullRequest | undefined> {
    const found = JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", prFields + ",isCrossRepository"])) as PullRequest[];
    return found[0];
  }
  /**
   * Why `main` on GitHub accepts changes only through pull requests, or null when direct pushes are allowed.
   * Checks the branch rules (rulesets) and then classic branch protection. Throws when GitHub cannot say.
   */
  async mainPullRequestRule(repo: string): Promise<string | null> {
    const rules = JSON.parse(await this.gh(["api", `repos/${repo}/rules/branches/main`])) as { type?: string }[];
    const rule = rules.find(item => item.type === "pull_request" || item.type === "merge_queue");
    if (rule) return `a ruleset requires ${rule.type === "merge_queue" ? "a merge queue" : "a pull request"}`;
    let protection: { required_pull_request_reviews?: unknown };
    try { protection = JSON.parse(await this.gh(["api", `repos/${repo}/branches/main/protection`])); }
    catch (error) {
      if (/Branch not protected/i.test((error as Error).message)) return null;
      throw new Error(`could not read branch protection: ${(error as Error).message}`);
    }
    return protection.required_pull_request_reviews ? "branch protection requires a pull request" : null;
  }
  /**
   * Squash-merges a PR, with `head` only while its head is still that commit: GitHub refuses if anyone pushed since.
   * Never `--admin`, so branch protection and required reviews still apply. `gh` errors are thrown verbatim.
   */
  async merge(repo: string, number: number, head: string): Promise<{ alreadyMerged: boolean }> {
    const { stdout, stderr } = await this.ghRun(["pr", "merge", String(number), "--repo", repo, "--squash", "--match-head-commit", head]);
    // gh exits 0 on a PR someone merged first and only warns, so that warning is the one sign nothing merged now.
    return { alreadyMerged: /was already merged/i.test(`${stdout}\n${stderr}`) };
  }
  /** main's current tip on GitHub and the combined state of its checks (`SUCCESS`, `FAILURE`, `ERROR`, `PENDING`, `EXPECTED`), or null when it has none. */
  async mainChecks(repo: string): Promise<{ sha: string; state: string | null }> {
    const [owner, name] = repo.split("/");
    const target = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${mainChecksQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`])).data?.repository?.ref?.target;
    if (!target?.oid) throw new Error(`GitHub reports no main branch for ${repo}`);
    return { sha: target.oid, state: target.statusCheckRollup?.state ?? null };
  }
  /**
   * The main branch's merge queue config on GitHub, in one call: whether a Mergify config is there, and the text of
   * Trunk's `.trunk/trunk.yaml` (null when GitHub confirms there is none). Throws when GitHub cannot say, reports no
   * main branch, or has the file but not its whole text (binary, or cut short as too large), so an unreadable config
   * is never taken for an absent one.
   */
  async mergeConfig(repo: string): Promise<MergeMethod> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${mergeConfigFields} } }`;
    const out = await this.graphql<{ repository: ConfigFields | null }>(["-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]);
    if (out.errors?.length) throw new Error(messages(out.errors));
    return methodFromConfig(out.data.repository);
  }
  /** One PR's merge state, live; see `MergeState`. */
  async mergeState(repo: string, number: number): Promise<MergeState> {
    const [owner, name] = repo.split("/");
    const out = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${mergeStateQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])).data;
    const pr = out?.repository?.pullRequest;
    if (!pr) throw new Error(`GitHub did not return pull request #${number}`);
    const last = pr.commits?.nodes?.[0]?.commit;
    return {
      headRepo: pr.headRepository?.nameWithOwner?.toLowerCase() ?? "", headRefName: pr.headRefName ?? "", viewer: out.viewer?.login ?? "", state: pr.state, isDraft: !!pr.isDraft, baseRefName: pr.baseRefName ?? "", headRefOid: pr.headRefOid ?? "", mergeable: pr.mergeable ?? "UNKNOWN",
      isMergeQueueEnabled: !!pr.isMergeQueueEnabled, isInMergeQueue: !!pr.isInMergeQueue, autoMerge: !!pr.autoMergeRequest, mergedBy: pr.mergedBy?.login ?? null,
      mergeCommit: pr.mergeCommit?.oid ?? null, mergeParents: pr.mergeCommit?.parents?.totalCount ?? 0, checksOf: last?.oid ?? null, checks: last?.statusCheckRollup?.state ?? null,
    };
  }
  /** Marks a draft PR ready for review. */
  async ready(repo: string, number: number): Promise<void> {
    await this.gh(["pr", "ready", String(number), "--repo", repo]);
  }
  /** Turns an open PR back into a draft, so nobody queues work no one approved. */
  async markDraft(repo: string, number: number): Promise<void> {
    await this.gh(["pr", "ready", String(number), "--repo", repo, "--undo"]);
  }
  /** Posts a comment on a PR. The body may quote an agent's report, so it is redacted. */
  async comment(repo: string, number: number, body: string): Promise<void> {
    await this.gh(["pr", "comment", String(number), "--repo", repo, "--body", commentBody(body)]);
  }
  /**
   * Posts an inline review comment on `commit` of a PR: on `line` of `path` in the new file, or on the whole file when
   * there is no line. GitHub refuses a line outside the PR's diff. The body is redacted.
   */
  async reviewComment(repo: string, number: number, commit: string, path: string, line: number | undefined, body: string): Promise<number> {
    return Number(await this.gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/comments`, "-f", `body=${commentBody(body)}`, "-f", `commit_id=${commit}`, "-f", `path=${path}`,
      ...(line ? ["-F", `line=${line}`, "-f", "side=RIGHT"] : ["-f", "subject_type=file"]), "--jq", ".id"]));
  }
  /** Replies in the thread of inline review comment `commentId` (its first comment's REST id). The body is redacted. */
  async replyToReviewComment(repo: string, number: number, commentId: number, body: string): Promise<void> {
    await this.gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/comments/${commentId}/replies`, "-f", `body=${commentBody(body)}`, "--jq", ".id"]);
  }
  /**
   * A PR's review threads, oldest first. Reads at most `maxThreadPages` pages: a PR with more threads, or a page that
   * says more follow without a cursor, comes back in part and says so.
   */
  async reviewThreads(repo: string, number: number): Promise<ReviewThreads> {
    const [owner, name] = repo.split("/"), found: ReviewThread[] = [];
    type Node = { id: string; isResolved?: boolean; root?: { nodes?: { databaseId?: number; body?: string }[] }; latest?: { nodes?: { body?: string }[] } } | null;
    type Pr = { reviewThreads?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Node[] } };
    let after: string | undefined;
    for (let page = 0; page < maxThreadPages; page++) {
      const out = await this.graphql<{ repository?: { pullRequest?: Pr | null } | null }>(["-f", `query=${reviewThreadsQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, ...(after ? ["-f", `after=${after}`] : [])]);
      const pr = out.data.repository?.pullRequest;
      if (out.errors?.length || !pr) throw new Error(messages(out.errors) || `GitHub did not return pull request #${number}`);
      for (const node of pr.reviewThreads?.nodes ?? []) {
        const root = node?.root?.nodes?.[0];
        if (node && root?.databaseId) found.push({ id: node.id, isResolved: !!node.isResolved, commentId: root.databaseId, first: root.body ?? "", last: node.latest?.nodes?.[0]?.body ?? "" });
      }
      const next = pr.reviewThreads?.pageInfo;
      if (!next?.hasNextPage) return { threads: found, complete: true };
      if (!next.endCursor) break;
      after = next.endCursor;
    }
    return { threads: found, complete: false };
  }
  /** Resolves a review thread by its GraphQL id. */
  async resolveReviewThread(threadId: string): Promise<void> {
    const out = await this.graphql<unknown>(["-f", "query=mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }", "-f", `id=${threadId}`]);
    if (out.errors?.length) throw new Error(messages(out.errors));
  }
  /** Reacts to a comment or review found by `cardPullRequests`, by its GraphQL node id. */
  async reactToNode(nodeId: string): Promise<void> {
    await this.gh(["api", "graphql", "-f", "query=mutation($id: ID!, $content: ReactionContent!) { addReaction(input: {subjectId: $id, content: $content}) { reaction { content } } }", "-f", `id=${nodeId}`, "-f", `content=${acknowledgedReaction.toUpperCase()}`]);
  }
  /** The signed-in GitHub user. */
  async viewer(): Promise<string> { return (await this.gh(["api", "user", "--jq", ".login"])).trim(); }
  /** Every comment on a PR, oldest first. */
  async listComments(repo: string, number: number): Promise<{ id: string; body: string; author: string }[]> {
    const out = await this.gh(["api", "--paginate", `repos/${repo}/issues/${number}/comments`, "--jq", ".[] | {id: (.id | tostring), body: .body, author: .user.login} | tojson"]);
    return out.split("\n").filter(Boolean).map(line => JSON.parse(line) as { id: string; body: string; author: string });
  }
  /** Posts a comment and returns its id. The body is redacted. */
  async createComment(repo: string, number: number, body: string): Promise<string> {
    return (await this.gh(["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${commentBody(body)}`, "--jq", ".id"])).trim();
  }
  /** A comment's body, or null when it no longer exists (someone deleted it). */
  async getComment(repo: string, commentId: string): Promise<string | null> {
    try { return (await this.gh(["api", `repos/${repo}/issues/comments/${commentId}`, "--jq", ".body"])).replace(/\n$/, ""); }
    catch (error) { if (/HTTP 404/.test((error as Error).message)) return null; throw error; }
  }
  /** Replaces a comment's body, redacted. */
  async editComment(repo: string, commentId: string, body: string): Promise<void> {
    await this.gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${commentBody(body)}`]);
  }
  /** A PR as GitHub has it now: its body, and what says whose it is. */
  async pullRequestForEdit(repo: string, number: number): Promise<{ body: string; state: string; url: string; headRefName: string; isCrossRepository?: boolean }> {
    const pr = JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "body,state,url,headRefName,isCrossRepository"])) as { body?: string; state?: string; url?: string; headRefName?: string; isCrossRepository?: boolean };
    return { body: pr.body ?? "", state: pr.state ?? "", url: pr.url ?? "", headRefName: pr.headRefName ?? "", isCrossRepository: pr.isCrossRepository };
  }
  /** Replaces a PR's body, redacted. */
  async editPullRequestBody(repo: string, number: number, body: string): Promise<void> {
    await this.gh(["pr", "edit", String(number), "--repo", repo, "--body", redact(body)]);
  }
  /** Opens a PR, ready for review or as a draft, and returns its URL. The title and body are redacted. `gh` errors (title rules, permissions) are thrown verbatim. */
  async create(repo: string, branch: string, title: string, body: string, draft = false): Promise<string> {
    const output = await this.gh(["pr", "create", "--repo", repo, "--head", branch, "--base", "main", "--title", redact(title), "--body", redact(body), ...(draft ? ["--draft"] : [])]);
    const url = output.trim().split("\n").reverse().find(line => parsePullRequestUrl(line.trim()));
    if (!url) throw new Error(`gh pr create did not print a pull request URL: ${output.trim().slice(0, 500)}`);
    return url.trim();
  }
}

/**
 * Topiary posts a new comment on its PRs when a person is needed (a loop cap reached, a request blocked, a fix run
 * that changed nothing), since a new comment notifies and an edit does not. Routine progress goes on the status comment
 * (`updatePullRequestStatus`). A comment that fails to post never blocks the work; it is logged.
 */
async function commentOnPullRequest(github: GitHub, repo: string, number: number | null | undefined, role: Role | null, body: string): Promise<void> {
  if (!number) return;
  try { await postPullRequestComment(github, repo, number, role, body); }
  catch (error) { console.error(`Could not comment on ${repo}#${number}: ${error instanceof Error ? error.message : String(error)}`); }
}

const statusStart = (cardId: string) => `<!-- topiary-status ${cardId} -->`, statusEnd = "<!-- /topiary-status -->";
const summaryStart = "<!-- topiary-summary -->", summaryEnd = "<!-- /topiary-summary -->";
/** A long-lived PR keeps its newest lines; GitHub caps a comment at 65,536 characters. */
const maxStatusLines = 60;
const between = (body: string, start: string, end: string) => {
  const from = body.indexOf(start), to = body.indexOf(end, from + 1);
  return from < 0 || to < 0 ? undefined : body.slice(from + start.length, to);
};
function statusBody(cardId: string, lines: string[], summary: string | undefined): string {
  return [statusStart(cardId), asRole("creator", "Topiary's progress on this pull request. Routine steps are added here; anything that needs a person gets its own comment."), "",
    ...lines.slice(-maxStatusLines), statusEnd,
    ...(summary ? [`${summaryStart}\n<details><summary>Latest run summary</summary>\n\n${summary}\n\n</details>\n${summaryEnd}`] : []),
    "", "Posted by Topiary"].join("\n");
}
/** Where Topiary keeps each card's status comment id. `Board` is one. */
export type StatusCommentStore = { getCard(cardId: string): Pick<Card, "prStatusComment"> | undefined; setPrStatusComment(cardId: string, value: string): void };
/** Per card, so two updates (a sync pass and a push) never read the same body and drop each other's line, or post two comments. */
const statusQueues = new Map<string, Promise<void>>();

/**
 * Routine progress (sent back for CI, conflict repair started, a fix or update pushed) goes on one Topiary status
 * comment per PR, edited in place with a new timeline line each time, so it does not bury human review. Edits notify
 * nobody, so anything that needs a person goes through `commentOnPullRequest` instead. The comment id is stored on the
 * card; a comment someone deleted is posted again. `summary` replaces the run summary shown under the timeline. Like
 * `commentOnPullRequest`, a failure is logged and never blocks the work.
 */
export function updatePullRequestStatus(github: GitHub, store: StatusCommentStore, cardId: string, repo: string, number: number | null | undefined, line: string, summary?: string): Promise<void> {
  if (!number) return Promise.resolve();
  const next = (statusQueues.get(cardId) ?? Promise.resolve())
    .then(() => appendStatus(github, store, cardId, repo, number, line, summary))
    .catch(error => console.error(`Could not update Topiary's status comment on ${repo}#${number}: ${error instanceof Error ? error.message : String(error)}`));
  statusQueues.set(cardId, next);
  void next.then(() => { if (statusQueues.get(cardId) === next) statusQueues.delete(cardId); });
  return next;
}
async function appendStatus(github: GitHub, store: StatusCommentStore, cardId: string, repo: string, number: number, line: string, summary: string | undefined): Promise<void> {
  const key = `${repo}#${number}:`, stored = store.getCard(cardId)?.prStatusComment;
  const entry = `- ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC: ${githubMarkdown(line).replace(/\s*\n\s*/g, " ").trim()}`;
  const id = stored?.startsWith(key) ? stored.slice(key.length) : undefined;
  if (id) {
    const body = await github.getComment(repo, id);
    if (body !== null) {
      const lines = (between(body, statusStart(cardId), statusEnd) ?? "").split("\n").filter(item => item.startsWith("- "));
      await github.editComment(repo, id, statusBody(cardId, [...lines, entry], summary ?? between(body, summaryStart, summaryEnd)?.match(/<\/summary>\n\n([\s\S]*)\n\n<\/details>/)?.[1]));
      return;
    }
    console.log(`[status ${repo}#${number}] Topiary's status comment ${id} was deleted; posting a new one`);
  }
  const created = await github.createComment(repo, number, statusBody(cardId, [entry], summary));
  store.setPrStatusComment(cardId, `${key}${created}`);
}
/** Per card, so a push and a sync never refresh one pull request body at once and the older write never lands last. */
const knownGapsQueues = new Map<string, Promise<void>>();
/** Refusals already logged, so a pull request that stays refused is not reported on every sync. */
const refusedKnownGaps = new Set<string>();

/**
 * Brings the Known gaps section of card `cardId`'s open pull request `repo#number` up to date when a review recorded gaps
 * it may not list yet, whether or not anything was pushed. Refreshes for one card run one at a time, each reading the
 * card's gaps when its turn comes and clearing only the version it published, so a later addition stays due.
 *
 * The live pull request must be the card's own before anything changes: open, in `repo` under `number`, from the card's
 * `topiary/<card>` branch in that repository. Otherwise (the board's remote changed, say, so the number names another
 * pull request) nothing is edited and the gaps stay due. A failure is logged and leaves them due, so the next GitHub sync
 * retries it; it never blocks delivery (delivery/I4). Only Topiary's own section changes; see `withKnownGaps`.
 */
export function syncKnownGaps(github: GitHub, board: Board, cardId: string, repo: string, number: number): Promise<void> {
  const next = (knownGapsQueues.get(cardId) ?? Promise.resolve()).then(async () => {
    const pending = board.knownGapsPending(cardId), card = board.getCard(cardId);
    if (!pending || !card) return;
    const pr = await github.pullRequestForEdit(repo, number), owner = parsePullRequestUrl(pr.url);
    const refusal = card.prOverrideUrl ? "the card is linked to another pull request"
      : pr.state !== "OPEN" ? "it is not open"
        : owner?.repo.toLowerCase() !== repo.toLowerCase() || owner.number !== number ? `GitHub returned ${pr.url || "no URL"} for it`
          : pr.headRefName !== `topiary/${cardId}` || pr.isCrossRepository ? `it is from ${pr.headRefName || "another branch"}, not this card's branch` : "";
    const edit = refusal ? { refused: refusal } : withKnownGaps(pr.body, card);
    // Refused, the gaps stay due, so the next sync publishes them once the body is Topiary's to edit again.
    if ("refused" in edit) {
      const key = `${cardId} ${repo}#${number} ${edit.refused}`;
      if (!refusedKnownGaps.has(key)) console.error(`Did not update the known gaps on ${repo}#${number} for card ${cardId}: ${edit.refused}`);
      refusedKnownGaps.add(key);
      return;
    }
    if ("body" in edit) await github.editPullRequestBody(repo, number, edit.body);
    board.clearKnownGapsPending(cardId, pending);
  }).catch(error => console.error(`Could not update the known gaps on ${repo}#${number}: ${error instanceof Error ? error.message : String(error)} (retrying)`));
  knownGapsQueues.set(cardId, next);
  void next.then(() => { if (knownGapsQueues.get(cardId) === next) knownGapsQueues.delete(cardId); });
  return next;
}
/** Like `commentOnPullRequest`, but a failure to post is thrown, for comments that must not be lost. */
export function postPullRequestComment(github: GitHub, repo: string, number: number, role: Role | null, body: string): Promise<void> {
  // Text only: GitHub's image proxy can't reach a Topiary server, so it can't show the packaged icons.
  return github.comment(repo, number, `${githubMarkdown(asRole(role, body))}\n\nPosted by Topiary`);
}

/** Runs a reaction; one that fails is logged, never blocking the work it acknowledges. */
async function acknowledge(react: () => Promise<void>, what: string): Promise<void> {
  try { await react(); }
  catch (error) { console.error(`Could not react to ${what}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The repository `gh` should query for a github-pr board. */
export function boardGithubRepo(repoBoard: Pick<RepoBoard, "remoteUrl">): string {
  const repo = githubRepo(repoBoard.remoteUrl);
  if (!repo) throw new Error("github-pr integration requires the board's remote to be a GitHub repository link (https://github.com/OWNER/REPO)");
  return repo;
}

/**
 * Checks whether the board's GitHub `main` only accepts pull requests and records it, with a note for board settings.
 * With `switchMode` (a remote was just set), a protected main moves the board to github-pr unless the operator chose
 * its mode. When `gh` is missing, signed out, or GitHub cannot say, the mode is left alone and the note says why.
 */
export async function detectGithubIntegration(board: Board, boardId: string, github: GitHub, switchMode: boolean): Promise<RepoBoard | undefined> {
  const before = board.getBoard(boardId);
  const repo = before && githubRepo(before.remoteUrl);
  if (!before || !repo) return before;
  let rule: string | null;
  try {
    await github.check();
    rule = await github.mainPullRequestRule(repo);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return board.recordGithubProtection(boardId, before.remoteUrl, null,
      `Could not check whether main on ${repo} requires pull requests, so Integration was left as is: ${message}`, false);
  }
  if (!rule) return board.recordGithubProtection(boardId, before.remoteUrl, false, `main on ${repo} accepts direct pushes, so Local merge works.`, switchMode);
  const after = board.recordGithubProtection(boardId, before.remoteUrl, true, `main on ${repo} only accepts pull requests (${rule}).`, switchMode);
  if (!after || after.remoteUrl !== before.remoteUrl) return after;
  const outcome = after.integration === "github-pr"
    ? (before.integration === "local" ? " Topiary switched Integration to GitHub pull requests." : "")
    : after.integrationChosen ? " Integration stays Local merge because you chose it; Approve merges into local main only." : " Choose an Integration mode: Approve refuses to merge locally until you do.";
  return board.recordGithubProtection(boardId, after.remoteUrl, true, `main on ${repo} only accepts pull requests (${rule}).${outcome}`, false);
}

/**
 * How main's config on GitHub says PRs merge: a Mergify config means its queue, a top-level `merge` key in Trunk's
 * `.trunk/trunk.yaml` means Trunk's merge queue (the file alone may only configure Trunk Check), and anything else
 * merges directly. Throws when GitHub cannot say or Trunk's config is not valid YAML, so an unreadable main is never
 * taken for one without a queue.
 */
export async function detectMergeMethod(github: GitHub, repo: string): Promise<MergeMethod> {
  return github.mergeConfig(repo);
}

/**
 * The board's merge method: the operator's choice, else what main's config on GitHub says now, recorded for the
 * settings. When it cannot be read the board records that it does not know, and this throws: nothing merges on a guess.
 */
export async function mergeMethodOf(board: Board, github: GitHub, repoBoard: RepoBoard): Promise<MergeMethod> {
  if (repoBoard.mergeMethodChosen && repoBoard.mergeMethod) return repoBoard.mergeMethod;
  const repo = boardGithubRepo(repoBoard);
  let detected: MergeMethod | null = null, failure: unknown;
  try { detected = await detectMergeMethod(github, repo); }
  catch (error) { failure = error; }
  // A remote changed while GitHub was asked is another repository; its own detection writes its value.
  const current = board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl ? board.recordDetectedMergeMethod(repoBoard.id, detected) : undefined;
  if (current?.mergeMethodChosen && current.mergeMethod) return current.mergeMethod;
  if (detected) return detected;
  if (failure instanceof GhSignedOutError) throw failure;
  throw new Error(`Topiary could not read how ${repo} merges pull requests from main's config on GitHub, so it merges nothing until it can: ${failure instanceof Error ? failure.message : String(failure)}`);
}

/** Why GitHub's live state of a PR does not allow an unattended merge or queue at `head`; GitHub's own merge queue is checked apart. */
const liveBlocks = (live: MergeState, head: string) => live.state !== "OPEN" || live.isDraft || live.headRefOid !== head || live.checksOf !== head ||
  live.checks !== "SUCCESS" || live.mergeable !== "MERGEABLE" || live.baseRefName !== "main" || live.isInMergeQueue || live.autoMerge;
const methodNames: Record<MergeMethod, string> = { direct: "a direct squash merge", mergify: queueCommands.mergify.queue, trunk: queueCommands.trunk.queue };
/** The merge button was pressed on a view that no longer matches GitHub or the board: nothing was merged or queued. */
export class StaleMergeError extends Error {}

/**
 * The Pull requests page's merge button. `shown` is what the page displayed: the PR URL, the board's method, and the PR head. A
 * changed method or head is refused (`StaleMergeError`) rather than merged some other way. A direct board squash-merges
 * at that head; a queue board posts its command alone among Topiary's pushes to the PR (`postQueueCommand`). The
 * outcome is what GitHub reports afterwards, not what the command implies.
 */
export async function mergePullRequest(board: Board, github: GitHub, repoBoard: RepoBoard, number: number, shown: { url: string; method: MergeMethod; head: string }): Promise<PullRequestMerged> {
  const repo = boardGithubRepo(repoBoard), link = parsePullRequestUrl(shown.url);
  const checkRepository = () => {
    if (link?.repo.toLowerCase() !== repo.toLowerCase() || link.number !== number || board.getBoard(repoBoard.id)?.remoteUrl !== repoBoard.remoteUrl)
      throw new StaleMergeError(`This board's repository or pull request changed since the page loaded. Refresh before merging pull request #${number}`);
  };
  checkRepository();
  const method = await mergeMethodOf(board, github, repoBoard);
  const checkMethod = () => {
    checkRepository();
    const current = board.getBoard(repoBoard.id)?.mergeMethod;
    if (method !== shown.method || current !== shown.method) throw new StaleMergeError(`This repository's pull requests now merge with ${current ? methodNames[current] : "a method Topiary has not read yet"}, not ${methodNames[shown.method]}, so nothing was merged or queued. Check pull request #${number} and press again`);
  };
  checkMethod();
  if (method === "direct") {
    // GitHub refuses when the head moved since the page showed it.
    await github.merge(repo, number, shown.head);
    const after = await github.mergeState(repo, number);
    return { outcome: after.state === "MERGED" ? "merged" : after.isInMergeQueue ? "queued" : "open" };
  }
  const changed = (pr: MergeState) => pr.state !== "OPEN" || pr.headRefOid !== shown.head
    ? new StaleMergeError(`Pull request #${number} changed since the page loaded (it is ${pr.state.toLowerCase()} at ${(pr.headRefOid ?? "").slice(0, 12)}), so nothing was queued. Check it and press again`) : undefined;
  const before = await github.mergeState(repo, number);
  const early = changed(before);
  if (early) throw early;
  if (!before.headRepo || !before.headRefName) throw new StaleMergeError(`GitHub did not identify the head branch of pull request #${number}`);
  return github.exclusive(before.headRepo, before.headRefName, async () => {
    // Read again with the branch to ourselves: a push may have moved the head while this waited.
    await checkQueueDestination(repoBoard.repo, repo);
    const pr = await github.mergeState(repo, number), late = changed(pr);
    if (late) throw late;
    if (pr.headRepo !== before.headRepo || pr.headRefName !== before.headRefName) throw new StaleMergeError(`Pull request #${number} now comes from ${pr.headRepo}:${pr.headRefName}, not ${before.headRepo}:${before.headRefName}, so nothing was queued. Check it and press again`);
    // The board as it is now, after every lookup: nothing is awaited from here until the comment is recorded.
    checkMethod();
    await postQueueCommand(board, github, repo, number, method, pr.headRefName);
    // GitHub confirmed the comment, not that the queue accepted it.
    return { outcome: "posted" };
  });
}

/**
 * Posts `method`'s queue command on PR `number`; callers hold `GitHub.exclusive` for its branch. The queue is recorded
 * first, so a push waiting for the PR takes it out again. A failed post keeps the record, since the comment may still
 * have reached GitHub: the next push takes the PR out, and a dequeue of a PR that is not queued does no harm.
 */
async function postQueueCommand(board: Board, github: GitHub, repo: string, number: number, method: QueueMethod, branch: string): Promise<void> {
  board.recordQueued(repo, number, method, branch);
  await github.comment(repo, number, queueCommands[method].queue);
}

/** With an explicit push destination, queue commands are safe only when Git resolves it to the one repository we locked. */
async function checkQueueDestination(cwd: string, repo: string): Promise<void> {
  try { await git(cwd, "config", "--get-all", "remote.origin.pushurl"); }
  catch (error) { if ((error as { exitCode?: number }).exitCode === 1) return; throw error; }
  const urls = (await git(cwd, "remote", "get-url", "--push", "--all", "origin")).split("\n");
  if (urls.length !== 1 || githubRepo(urls[0])?.toLowerCase() !== repo.toLowerCase())
    throw new Error(`Cannot use the merge queue: set remote.origin.pushurl to a single GitHub URL for ${repo}, or remove the override`);
}

/**
 * Runs `push`, which moves `branch` on GitHub, alone among Topiary's queue commands and pushes for that branch. Every
 * open PR from the branch (the push changes all their heads) is first taken out of each merge queue Topiary put it in,
 * with that queue's own command, so no queue merges a head nobody approved. Each queue stays recorded until its own
 * dequeue comment succeeds; if one fails, or GitHub cannot identify a tracked PR, nothing is pushed (delivery/I4).
 */
export async function pushToPullRequest<T>(board: Board, github: GitHub, repoBoard: RepoBoard, cwd: string, branch: string, step: (text: string) => void, push: () => Promise<T>): Promise<T> {
  const repo = boardGithubRepo(repoBoard);
  step(`Waiting for Topiary's earlier queue comments and pushes on ${branch}`);
  return github.exclusive(repo, branch, async () => {
    // The PR can target another repository from this fork. Read tracked PRs by identity rather than listing a page of the push repository's PRs.
    const tracked = board.trackedQueuePrs(branch);
    const checkDestination = () => {
      const current = board.getBoard(repoBoard.id);
      if (current?.remoteUrl !== repoBoard.remoteUrl) throw new Error("The board's repository changed before the push. Refresh and try again");
      if (tracked.length || (current.mergeMethod && current.mergeMethod !== "direct")) return checkQueueDestination(cwd, repo);
    };
    await checkDestination();
    for (const { repo: target, number } of tracked) {
      const pr = await github.mergeState(target, number);
      if (pr.state === "CLOSED" || pr.state === "MERGED") continue;
      if (pr.state !== "OPEN" || !pr.headRepo || !pr.headRefName) throw new Error(`Cannot identify the head of ${target}#${number}; nothing was pushed`);
      if (pr.headRepo !== repo.toLowerCase() || pr.headRefName !== branch) continue;
      for (const method of board.queuesOf(target, number)) {
        const command = queueCommands[method].dequeue;
        await checkDestination();
        step(`Taking pull request #${number} out of the merge queue (${command})`);
        try { await github.comment(target, number, command); }
        catch (error) { throw new Error(`Topiary could not take pull request #${number} out of the merge queue with ${command}, so it pushed nothing: ${error instanceof Error ? error.message : String(error)}`); }
        board.clearQueued(target, number, method);
      }
    }
    if (tracked.length) await checkDestination();
    try { return await push(); }
    finally { github.pushEnded(repo, branch); }
  });
}

/** The repository a card's PR lives in: its override link's repository, else the board's. */
function prRepo(card: Card, repo: string): string {
  return (card.prOverrideUrl && parsePullRequestUrl(card.prOverrideUrl)?.repo) || repo;
}

/**
 * Each card's PR: its override link's PR if set, else the PR recorded on it (from Approve or an earlier sync) when that
 * is in the board's repository, else the newest PR from its `topiary/<id>` branch, however old. A number recorded in
 * another repository (the board's remote changed since) is that repository's PR, not this one's, so the branch decides.
 * One GraphQL call per repository and `prsPerQuery` cards, so in practice one per board. When GitHub fails a call as a
 * whole (an HTTP 504 on a busy repo), each of its cards is looked up on its own, and a card whose own query fails too is
 * read once more without its comments, so its state, CI and conflicts still settle. A card whose lookup failed maps to
 * the error; a card with no PR maps to undefined.
 */
export async function findCardPullRequests(github: GitHub, repo: string, cards: Card[], config?: (method: MergeMethod | null) => void): Promise<Map<string, PullRequest | undefined | Error>> {
  type Lookup = { id: string; lookup: number | string };
  const found = new Map<string, PullRequest | undefined | Error>(), groups = new Map<string, { repo: string; items: Lookup[] }>();
  const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const add = (prRepo: string, id: string, lookup: number | string) => {
    // GitHub names are case-insensitive, and a link may spell the board's repository another way: still one query.
    const key = prRepo.toLowerCase(), group = groups.get(key) ?? { repo: sameRepo(prRepo, repo) ? repo : prRepo, items: [] };
    group.items.push({ id, lookup });
    groups.set(key, group);
  };
  for (const card of cards) {
    const link = card.prOverrideUrl ? parsePullRequestUrl(card.prOverrideUrl) : undefined, recorded = card.prUrl ? parsePullRequestUrl(card.prUrl) : undefined;
    if (card.prOverrideUrl && !link) found.set(card.id, new Error(`Invalid pull request link ${card.prOverrideUrl}`));
    else if (link) add(link.repo, card.id, link.number);
    else add(repo, card.id, recorded && recorded.number === card.prNumber && sameRepo(recorded.repo, repo) ? recorded.number : `topiary/${card.id}`);
  }
  const ask = async (prRepo: string, batch: Lookup[], leftOut?: string) =>
    (await github.cardPullRequests(prRepo, batch.map(item => item.lookup), leftOut, sameRepo(repo, prRepo) && config ? method => { config?.(method); config = undefined; } : undefined)).forEach((pr, i) => found.set(batch[i].id, pr));
  const alone = async (prRepo: string, item: Lookup, failure?: unknown) => {
    if (!failure) {
      try { return await ask(prRepo, [item]); }
      catch (error) { if (error instanceof GhSignedOutError) throw error; failure = error; }
    }
    try { await ask(prRepo, [item], `the query with comments failed (${reason(failure)})`); }
    catch (error) { if (error instanceof GhSignedOutError) throw error; found.set(item.id, error as Error); }
  };
  for (const { repo: prRepo, items } of groups.values()) {
    for (let start = 0; start < items.length; start += prsPerQuery) {
      const batch = items.slice(start, start + prsPerQuery);
      try { await ask(prRepo, batch); }
      catch (error) {
        if (error instanceof GhSignedOutError) throw error;
        if (batch.length === 1) { await alone(prRepo, batch[0], error); continue; }
        console.error(`GitHub sync for ${prRepo}: the pull request query failed, checking each card on its own: ${reason(error)}`);
        for (const item of batch) await alone(prRepo, item);
      }
    }
  }
  return found;
}

/**
 * The github-pr timer. Every tick visits each github-pr board at most once per `intervalMs`:
 * check `gh`, fetch origin, settle Review cards from their PRs, then fast-forward local main.
 * Any failure is recorded as the board's integration error, which pauses auto pickup; success clears it.
 * A failed fetch is the exception: networks drop and fetches time out, so for `fetchGraceMs` it is only a
 * warning and the pass stops there (settling against a stale origin/main could misjudge a merge). It becomes
 * an error once fetches have failed for longer than that.
 */
export class GitHubSync {
  private timer?: ReturnType<typeof setInterval>;
  /** Set by shutdown: a pass still in flight then finds the database closed, and must end quietly instead of crashing the server. */
  private stopped = false;
  private removals = new Set<Promise<void>>();
  private ciPushes = new Map<string, Promise<void>>();
  private lastRun = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();
  /** When fetching first failed in the current run of failures, per board. */
  private fetchFailingSince = new Map<string, number>();
  fetchGraceMs = 5 * 60_000;
  /** Called after a card's pull request merges and the card is Done; brings the cards that depend on it up to date. */
  onMerged: (cardId: string) => Promise<unknown> = async () => {};
  /** Called with the repository after a pass fast-forwarded local main; checks local Review cards against the new main. */
  onMainMoved: (repo: string) => Promise<unknown> = async () => {};
  /** `rework` starts a fix run on a card whose PR failed CI; without it failures are only shown. */
  constructor(private readonly board: Board, private readonly dataDir: string, private readonly github: GitHub, private readonly wtBin?: string, private readonly intervalMs = 60_000,
    private readonly rework?: (card: Card, feedback?: FeedbackRef) => unknown, private readonly autoApprove?: (card: Card) => Promise<unknown>) {}
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), 5000);
    void this.tick();
  }
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // A replacement server can reopen a Done card once it owns the data directory.
    await Promise.allSettled([...this.removals, this.finishCiPushes()]);
  }
  /** Waits for CI-fix pushes already started, independently of a board's observation pass. */
  async finishCiPushes(): Promise<void> { await Promise.allSettled(this.ciPushes.values()); }
  /** Starts due boards; resolves when the boards it started have finished. */
  async tick(force = false): Promise<void> {
    const due = this.board.listBoards().filter(item => item.integration === "github-pr" &&
      (force || Date.now() - (this.lastRun.get(item.id) ?? 0) >= this.intervalMs));
    await Promise.all(due.map(item => this.syncBoard(item.id)));
  }
  /** Runs one board now, sharing an in-flight pass instead of starting a second one. */
  syncBoard(boardId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const existing = this.inFlight.get(boardId);
    if (existing) return existing;
    this.lastRun.set(boardId, Date.now());
    const pass = this.syncBoardOnce(boardId).finally(() => this.inFlight.delete(boardId));
    this.inFlight.set(boardId, pass);
    return pass;
  }
  private async syncBoardOnce(boardId: string): Promise<void> {
    const repoBoard = this.board.getBoard(boardId);
    if (!repoBoard || repoBoard.integration !== "github-pr") return;
    try {
      const repo = boardGithubRepo(repoBoard);
      await this.github.check();
      // An intent whose writer was still active before this fetch needs a later observation.
      const pending = this.board.lifecycle.pendingPushes(repoBoard.repo).filter(intent => !this.board.worktreeHeld(intent.cardId));
      try { await fetchOrigin(repoBoard.repo); this.fetchFailingSince.delete(boardId); }
      catch (error) {
        const since = this.fetchFailingSince.get(boardId) ?? Date.now();
        this.fetchFailingSince.set(boardId, since);
        if (Date.now() - since >= this.fetchGraceMs) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (this.board.getBoard(boardId)?.integrationWarning !== message) console.error(`GitHub sync for ${repoBoard.repo}: ${message} (retrying)`);
        this.board.setIntegrationWarning(boardId, message);
        return;
      }
      const syncStart = Date.now();
      await this.recoverPushes(repoBoard, repo, pending);
      // main's checks drive the pause banner every pass, whether or not a card is ready to merge.
      if (repoBoard.autoMergeEnabled) await this.mergingPaused(repoBoard, repo);
      for (const pending of this.board.listPendingHandoffs(repoBoard.repo)) {
        try { await postPullRequestComment(this.github, repo, pending.prNumber, "reviewer", pending.handoff); this.board.setHandoffPending(pending.runId, false); }
        catch (error) { console.error(`Could not post the reviewer's findings on ${repo}#${pending.prNumber}: ${error instanceof Error ? error.message : String(error)} (retrying)`); }
      }
      for (const due of this.board.listKnownGapsPending(repoBoard.repo)) await syncKnownGaps(this.github, this.board, due.cardId, repo, due.prNumber);
      for (const due of this.board.listReviewThreadsPending(repoBoard.repo)) {
        if (await this.settleReviewThreads(repoBoard.repo, repo, due.cardId, due.prNumber)) this.board.clearReviewThreadsPending(due.cardId, due.pending);
      }
      await this.settleCards(repoBoard, repo, new Map(pending.map(intent => [intent.cardId, intent.id])));
      // After the fast-forward, not from `onMerged`: a card checked against main must see the main the merge produced.
      if (await fastForwardMain(repoBoard.repo)) {
        try { await this.onMainMoved(repoBoard.repo); }
        catch (error) { console.error(`[sync ${repo}] could not check Review cards against the new main: ${error instanceof Error ? error.message : String(error)}`); }
      }
      console.debug(`[sync ${repo}] settled ${this.board.listPullRequestCards(repoBoard.repo).length} PR card(s) in ${Date.now() - syncStart}ms`);
      this.board.recordIntegrationSync(boardId);
    } catch (error) {
      if (this.stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      if (this.board.getBoard(boardId)?.integrationError !== message) console.error(`GitHub sync for ${repoBoard.repo}: ${message}`);
      this.board.setIntegrationError(boardId, message);
    }
  }
  /**
   * Answers and resolves the open threads of findings the card's reviews settled since its PR opened, against the PR
   * head this pass fetched (server/review-record.ts). True once nothing is left to try again.
   */
  private async settleReviewThreads(repoPath: string, repo: string, cardId: string, number: number): Promise<boolean> {
    const latest = this.board.listRuns(cardId)[0];
    const record = latest && reviewRecord(this.board.listReviewRounds(cardId, latest.id), this.board.fixList(cardId) ?? []);
    if (!record?.findings.some(item => item.state !== "open")) return true;
    try {
      const head = await git(repoPath, "rev-parse", "--verify", `refs/remotes/origin/topiary/${cardId}^{commit}`);
      return await settleReviewRecord(this.github, repo, number, head, await git(repoPath, "rev-parse", `${head}^{tree}`), record);
    } catch (error) {
      console.error(`Could not settle the review threads on ${repo}#${number}: ${reason(error)} (retrying)`);
      return false;
    }
  }
  /** Reconcile remote results only; recovery never repeats an authorized write or starts a run. */
  private async recoverPushes(repoBoard: RepoBoard, repo: string, pending: PushIntent[]): Promise<void> {
    const { lifecycle } = this.board;
    for (const intent of pending) {
      const { cardId, id: intentId } = intent;
      if (this.board.worktreeHeld(cardId)) continue;
      const current = () => !this.stopped && !this.board.worktreeHeld(cardId) && this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl;
      if (intent.remoteUrl !== repoBoard.remoteUrl) {
        if (current()) lifecycle.apply(cardId, { type: "recover-push", intentId, observation: { kind: "discard", note: "Topiary did not restore the interrupted push because the board's remote changed." } });
        continue;
      }
      const branch = `topiary/${cardId}`, publish = intent.operation === "publish";
      try {
        const pr = await this.github.findByBranch(repo, branch);
        if (!current()) continue;
        const matches = pr && !pr.isCrossRepository && pr.headRefName === branch && pr.headRefOid === (intent.remoteHead ?? intent.expectedHead)
          && intent.previousClosedPr !== pr.number && this.board.settledPullRequest(cardId) !== pr.number;
        if (matches) {
          if (publish && pr.state === "CLOSED") {
            lifecycle.apply(cardId, { type: "recover-push", intentId, observation: { kind: "discard", note: `Pull request #${pr.number} closed before publication finished. Topiary kept the local merge; Publish again to open a pull request.` } });
          } else if (publish) {
            const op = lifecycle.beginPublishRecovery(cardId, intentId);
            if (!op) continue;
            try {
              await ensurePublishedWorktree(repoBoard.repo, this.dataDir, cardId);
              if (this.stopped) return;
              lifecycle.end(op, { publish: { candidate: intent.approvalCandidate!, head: pr.headRefOid!, remoteUrl: intent.remoteUrl, intentId, pr } });
            } finally { lifecycle.end(op); }
          } else {
            lifecycle.apply(cardId, { type: "recover-push", intentId, observation: { kind: "linked", pr } });
          }
          continue;
        }
        const remote = `refs/remotes/origin/${branch}`;
        let present = true;
        try { await git(repoBoard.repo, "show-ref", "--verify", "--quiet", remote); }
        catch (error) { if ((error as { exitCode?: unknown }).exitCode !== 1) throw error; present = false; }
        const onOrigin = present && await isAncestor(repoBoard.repo, intent.candidate, remote);
        if (!current()) continue;
        const retry = publish ? "Publish again" : "Review the branch and Approve again";
        const observation = onOrigin
          ? { kind: "park" as const, note: pr
            ? `The interrupted push's commit is on origin, but pull request #${pr.number} does not match the push. ${retry} to continue.`
            : `The interrupted push's commit is on origin without a pull request. ${retry} to open one.` }
          : { kind: "discard" as const, note: `Topiary could not find the interrupted push's commit on origin or in a matching pull request. ${retry}.` };
        lifecycle.apply(cardId, { type: "recover-push", intentId, observation });
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof GhSignedOutError) throw error;
        console.error(`[sync ${repo}] could not recover the push for card ${cardId.slice(0, 8)}: ${reason(error)} (retrying)`);
      }
    }
  }

  private async settleCards(repoBoard: RepoBoard, repo: string, pending: ReadonlyMap<string, string>): Promise<void> {
    const cards = this.board.listPullRequestCards(repoBoard.repo);
    // What each card looked like before GitHub is asked: every write this pass makes for a card is checked against it (P5).
    const reads = new Map(cards.map(card => [card.id, this.board.lifecycle.linkRead(card.id)]));
    // A lookup error is about the PR the sync asked for, so it holds the same guards as an observation (P5): nothing
    // holds the card, the board still points at the queried repository, and the link, run and push are as read.
    const asked = (cardId: string) => !this.board.worktreeHeld(cardId) && this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl &&
      isDeepStrictEqual(this.board.lifecycle.linkRead(cardId), reads.get(cardId));
    // Read config in the board's existing PR query (#204). An empty board or links only to other repos need a separate read.
    let read = repoBoard.mergeMethodChosen;
    const found = await findCardPullRequests(this.github, repo, cards, read ? undefined : method => {
      read = true;
      if (this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl) this.board.recordDetectedMergeMethod(repoBoard.id, method);
    });
    if (!read) {
      try { await mergeMethodOf(this.board, this.github, repoBoard); }
      catch (error) { if (error instanceof GhSignedOutError) throw error; console.error(`[sync ${repo}] ${reason(error)}`); }
    }
    for (const card of cards) {
      try {
        const pr = found.get(card.id), read = reads.get(card.id);
        if (pr instanceof Error) throw pr;
        if (pr && read && this.board.getCard(card.id)?.attempts === card.attempts) await this.board.settlingPullRequest(card.id, () => this.settle(repoBoard, card, pr, prRepo(card, repo), read, pending.get(card.id)));
      } catch (error) {
        if (error instanceof GhSignedOutError) throw error;
        if (!asked(card.id)) continue;
        this.board.recordPullRequestError(card.id, `Could not check the pull request: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  /** `read` is what the sync read about the card before it awaited GitHub; each observation below carries it (P5). */
  private async settle(repoBoard: RepoBoard, card: Card, pr: PullRequest, repo: string, read: LinkRead, pendingId?: string): Promise<void> {
    // A push or worktree writer owns the card: the next sync settles it.
    if (this.board.worktreeHeld(card.id) || this.ciPushes.has(card.id)) return;
    const { lifecycle } = this.board, intent = lifecycle.pushIntent(card.id);
    if (intent) {
      // A terminal observation by PR number can settle the existing link without proving this push.
      // Leave a matching head for recovery, which can attach the right run and receipt before settlement.
      if (intent.id !== pendingId || intent.operation !== "review-push" || pr.state === "OPEN" || !pr.headRefOid ||
          pr.headRefOid === (intent.remoteHead ?? intent.expectedHead) || card.prNumber !== pr.number) return;
      const fresh = this.board.getCard(card.id);
      if (fresh?.prNumber !== pr.number || fresh.prUrl !== card.prUrl || fresh.prOverrideUrl !== card.prOverrideUrl ||
          this.board.getBoard(repoBoard.id)?.remoteUrl !== repoBoard.remoteUrl) return;
      lifecycle.apply(card.id, { type: "recover-push", intentId: intent.id, observation: { kind: "discard",
        note: `Pull request #${pr.number} ended at a different head. Topiary could not attribute the interrupted push to it.` } });
      if (lifecycle.hasPushIntent(card.id)) return;
    }
    // Checks GitHub could not return this time keep the card's last known state, and send nothing back or drop nothing.
    const checks = pr.checksError ? card.prChecks : checksState(pr);
    const observe = (extra: { error?: string | null; ciPending?: boolean; threads?: number } = {}) => this.board.recordPullRequest(card.id, { ...pr, checks, ...extra }, read);
    if (pr.state !== "MERGED" && card.prState === "MERGED" && card.prNumber === pr.number) return;
    // A card reopened after this PR's merge was settled waits for the PR its next Approve opens. An unproven merge
    // waits for a person (P6).
    if (pr.state === "MERGED" && (this.board.settledPullRequest(card.id) === pr.number ||
      (card.prNumber === pr.number && this.board.lifecycle.facts(card.id)?.pr.mergeUnproven))) return;
    if (pr.state === "OPEN") {
      const refusal = this.refusal(card, pr.headRefOid);
      if (refusal) { observe({ error: refusal, threads: pr.threadsBlock }); return; }
      // A Failed card's open PR is a person's to finish: record it, but start no fix or conflict-repair runs.
      if (card.status === "failed") { observe({ threads: pr.threadsBlock }); return; }
      if (await this.pushCiFix(card, pr, repo) || this.board.worktreeHeld(card.id)) return;
      const observed = { read, pr };
      // P11: feedback stored for another head, run or PR goes before any admission gate reads its cursors.
      this.dropStaleFeedback(card.id, pr.headRefOid, observed);
      const fresh = this.board.getCard(card.id) ?? card;
      const comments = await this.sendBackComments(fresh, pr, repo, observed);
      const sentBack = comments && !comments.blockMerge ? comments : this.board.hasReviewHandoff(card.id) ? {} :
        await this.sendBackConflict(fresh, pr, repo, observed) ?? (pr.checksError ? { error: `GitHub could not return the pull request's checks, so Topiary checks them again on the next sync: ${pr.checksError}` } : await this.sendBackFailingCi(fresh, pr, repo, observed));
      const ci: { rework?: () => unknown; error?: string; pending?: boolean } = sentBack.rework || sentBack.error || sentBack.pending || comments?.blockMerge || this.board.hasReviewHandoff(card.id)
        ? sentBack : await this.autoMerge(repoBoard, fresh, pr, repo, checks, read);
      if (this.board.worktreeHeld(card.id) || this.board.getCard(card.id)?.prState === "MERGED") return;
      console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} open checks=${checks}${ci.pending ? " ci-pending" : ""}${ci.rework ? " sending-back" : ""}${ci.error ? ` note=${ci.error.slice(0, 160)}` : ""}`);
      // A refusal of this head stays on the card whatever later polls find, since that head is never tried again.
      observe({ error: ci.error ?? this.refusal(this.board.getCard(card.id) ?? fresh, pr.headRefOid), ciPending: ci.pending || !!ci.rework, threads: pr.threadsBlock });
      if (ci.rework) {
        try { await ci.rework(); }
        catch (error) { this.board.recordPullRequestError(card.id, `Topiary could not start a fix run yet: ${error instanceof Error ? error.message : String(error)}. It retries on the next sync, and the failures go to whichever run starts next.`); }
      }
      return;
    }
    // The closed or unproven merged PR a card ran again past (`prClosedNumber`) stays unlinked, so Approve opens a new
    // one; reopened and linked again, it counts. Read the card now, not from the start of the sync: a rerun may have begun since.
    const aside = this.board.getCard(card.id);
    if (aside?.prClosedNumber === pr.number && aside.prNumber !== pr.number) return;
    if (pr.state === "CLOSED") {
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} was closed without merging`);
      observe();
      return;
    }
    // `card` is what this sync read before it awaited GitHub and Git. Every write below first checks that the card's
    // status, PR link and its generation, pushed run and head, and latest run still match; if not, it writes nothing and
    // the next sync decides again, so a merged PR the card no longer stands behind cannot settle it or delete its work
    // (delivery/I3).
    let seen = this.mergeState(card);
    const stale = () => {
      if (this.stopped || this.board.worktreeHeld(card.id) || this.board.approvalPending(card.id)) return true;
      const fresh = this.board.getCard(card.id);
      if (fresh && this.mergeState(fresh) === seen && isDeepStrictEqual(this.board.lifecycle.linkRead(card.id), read) &&
        this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl) return false;
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} changed while merged PR #${pr.number} was checked; the next sync settles it`);
      return true;
    };
    if (stale()) return;
    // Freeze the confirmed PR before awaiting Git: no run or relink may race settlement.
    observe();
    const confirmed = this.board.getCard(card.id);
    if (!confirmed || confirmed.prState !== "MERGED" || confirmed.prNumber !== pr.number) return;
    // The freeze may have linked the card to this PR: that is this sync's own write, so the next checks start from it.
    seen = this.mergeState(confirmed);
    read = this.board.lifecycle.linkRead(card.id)!;
    const merge = pr.mergeCommit?.oid;
    if (!merge) { if (!stale()) observe({ error: "GitHub reports the pull request merged but gave no merge commit" }); return; }
    // The merge must be on origin/main, not just reported by GitHub: local main fast-forwards from there.
    let onMain = false;
    try { onMain = await isAncestor(repoBoard.repo, merge, "refs/remotes/origin/main"); }
    catch { onMain = false; /* The merge commit is not fetched yet. */ }
    if (!onMain) { if (!stale()) observe({ error: `Merged on GitHub; waiting for ${merge.slice(0, 12)} to reach origin/main` }); return; }
    // P6: tie the merge to a run before it settles anything. The lifecycle checks the read again as it writes.
    const proved = await this.mergeProof(repoBoard.repo, card.id, read, pr.headRefOid), link = { number: pr.number, url: pr.url };
    if (stale()) return;
    if ("why" in proved) {
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged as ${merge.slice(0, 12)}, unproven: ${proved.why}`);
      try { this.board.lifecycle.apply(card.id, { type: "merge-unproven", read, pr: link, mergeCommit: merge, why: proved.why }); }
      catch (error) { if (!(error instanceof LifecycleRefusal)) throw error; }
      return;
    }
    // The card goes Done in the transaction that takes the cleanup hold, so no reopen or run reaches the worktree until it ends.
    let op: Operation;
    try { op = this.board.lifecycle.begin(card.id, "cleanup", { merge: { read, pr: link, mergeCommit: merge, head: pr.headRefOid!, proof: proved.proof } }); }
    catch (error) { if (error instanceof LifecycleRefusal) return; throw error; }
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged as ${merge.slice(0, 12)}, proved by ${proved.proof}`);
    // A newer attempt the merge left out keeps everything; the settlement noted it.
    const removal = integratedRun(read, proved.proof) === read.runId ? this.removeWorktree(repoBoard.repo, card.id, pr.headRefOid!) : Promise.resolve();
    this.removals.add(removal);
    try { await removal; }
    finally { this.board.lifecycle.end(op); this.removals.delete(removal); }
    try { await this.onMerged(card.id); }
    catch (error) { console.error(`[sync ${repo}] could not update the cards that depend on ${card.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /**
   * delivery/I5: on a board with Merge automatically on, squash-merges the card's PR once the agent reviewer approved the
   * exact tree at the PR head on the latest attempt, every check it left for a person is ticked, the head is the commit
   * Topiary pushed for that attempt (or an earlier one, when later runs changed nothing), the card has no local work beyond it, and GitHub reports, live, that the PR still
   * targets main at that head with no conflict, no merge queue and passing combined checks, while main is not paused.
 * Unresolved review threads that GitHub says block the merge wait for the operator to resolve them, and refuse nothing;
 * so does a blocked PR whose threads Topiary could not all read.
   * The card's own conditions are read again after the last await and the merge starts in the same step, holding the card
   * so no run starts while gh works (runs/I1). A refusal is kept on the card and that head is never tried again.
   */
  private async autoMerge(repoBoard: RepoBoard, card: Card, pr: PullRequest, repo: string, checks: string | null, read: LinkRead): Promise<{ error?: string }> {
    const merged = () => this.board.recordPullRequest(card.id, { ...pr, state: "MERGED", checks }, read);
    const head = pr.headRefOid;
    // The PR list's rollup is only a cheap first filter; GitHub's live combined state for the head decides below.
    // A queued PR waits for its queue; Topiary takes it out before it pushes a new attempt.
    if (!head || checks !== "passing" || this.refusal(card, head) || this.board.queuesOf(repo, pr.number).length) return {};
    // GitHub would refuse it, and that refusal would keep Topiary off this head; the card waits on the operator instead.
    if (pr.threadsBlock || pr.threadsUnread) return {};
    // The method and the count of ended pushes are fixed before any lookup: a change to either during them is seen below.
    const method = this.board.getBoard(repoBoard.id)?.mergeMethod, pushes = this.github.pushesEnded(repo, pr.headRefName);
    if (!method) return { error: "Topiary does not merge this pull request automatically yet: it could not read how this repository merges pull requests from main's config on GitHub, and retries on the next sync." };
    const short = head.slice(0, 12);
    const first = this.mergeBlocker(repoBoard.id, card.id, pr.number, head, repo);
    if (typeof first === "string" || await this.localBlocker(repoBoard.repo, card.id, head, first.job.approvedTree)) return {};
    /** Keeps Topiary off this head from now on, and puts the reason on the card before a sign-out stops the board. */
    const refuse = (why: string, error?: unknown) => {
      this.board.recordAutoMergeRefusal(card.id, head, why);
      const result = { error: this.refusal(this.board.getCard(card.id)!, head) };
      if (error instanceof GhSignedOutError) { this.board.recordPullRequestError(card.id, result.error!); throw error; }
      return result;
    };
    let live: MergeState;
    try { live = await this.github.mergeState(repo, pr.number); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      console.error(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: could not read its merge state, so it waits: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
    if (live.state === "MERGED") {
      const current = this.board.getCard(card.id);
      if (this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl && current?.prNumber === pr.number && current.attempts === first.run.attempt) merged();
      return {};
    }
    if (liveBlocks(live, head) || live.headRepo !== repo.toLowerCase() || live.headRefName !== `topiary/${card.id}` || live.headRefName !== pr.headRefName) return {};
    // gh would add it to the queue, ignoring --squash, instead of merging it.
    if (live.isMergeQueueEnabled) return { error: `Topiary does not merge this pull request automatically: main requires a merge queue, so a person adds it to the queue.` };
    if (await this.mergingPaused(repoBoard, repo) || await this.localBlocker(repoBoard.repo, card.id, head, first.job.approvedTree)) return {};
    // No await from here to the spawn: whatever the operator changed while GitHub and Git were asked is seen now.
    const last = this.mergeBlocker(repoBoard.id, card.id, pr.number, head, repo);
    if (typeof last === "string") { console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: not merging, since ${last}`); return {}; }
    if (last.run.id !== first.run.id || last.job.approvedTree !== first.job.approvedTree) return {};
    const { run, forPerson } = last;
    // A method changed during the lookups was not the one they were made for; the next pass decides with the new one.
    const currentBoard = this.board.getBoard(repoBoard.id);
    if (currentBoard?.remoteUrl !== repoBoard.remoteUrl || currentBoard.mergeMethod !== method) return {};
    const why = `the agent reviewer approved attempt ${run.attempt} at this exact tree, ${forPerson ? `all ${forPerson} of its checks for a person are ticked` : "it left no checks for a person"}, the head ${short} is the commit Topiary pushed, GitHub reported no conflict with main, and the head's combined checks passed`;
    if (method !== "direct") return this.queue(repoBoard, card.id, pr, head, repo, method, why, pushes, first.job.approvedTree);
    if (!this.board.beginAutoMerge(card.id)) return {};
    let after: MergeState;
    try {
      let result: { alreadyMerged: boolean };
      try { result = await this.github.merge(repo, pr.number, head); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: gh pr merge refused: ${message}`);
        return refuse(`GitHub refused it: ${message}`, error);
      }
      if (result.alreadyMerged) {
        merged();
        console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} was already merged by someone else; Topiary claims nothing`);
        return {};
      }
      // gh can still exit 0 without merging: it may queue the PR or turn on deferred merging.
      try { after = await this.github.mergeState(repo, pr.number); }
      catch (error) { return refuse(`gh pr merge exited without error, but Topiary could not read the result back (${error instanceof Error ? error.message : String(error)})`, error); }
      if (after.state === "MERGED") merged();
    } finally { this.board.endAutoMerge(card.id); }
    if (after.state === "MERGED" && (after.mergedBy !== after.viewer || after.mergeParents !== 1)) {
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged, but not as Topiary's squash merge (by ${after.mergedBy ?? "unknown"}), so Topiary claims nothing`);
      return {};
    }
    if (after.state !== "MERGED") return refuse(`gh pr merge exited without error, but the pull request is still ${after.state.toLowerCase()}${after.isInMergeQueue ? " and in the merge queue" : after.autoMerge ? " with automatic merging turned on" : ""}`);
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged automatically at ${short} (attempt ${run.attempt})`);
    this.board.noteCard(card.id, `Topiary squash-merged pull request #${pr.number} automatically: ${why}`);
    await commentOnPullRequest(this.github, repo, pr.number, null, `Topiary squash-merged this pull request because **Merge automatically** is on for this board and every condition held: ${why}. No person merged it.`);
    return {};
  }
  /**
   * Automatic merging on a board whose PRs merge through a comment-driven queue: posts the queue's command and lets the
   * queue merge. The card is held so no run starts meanwhile (runs/I1), and the command waits for any push to the PR's
   * branch in progress. With the branch to itself it reads main's checks, the card's local work, and finally the PR's live state
   * again, then, with no await before the comment is recorded, checks that no push ended since the lookups began
   * (`pushes`) and the board's and card's conditions still hold, so the command never follows a head nobody approved.
   * A failed post keeps the queue on record (see `postQueueCommand`) and is not retried automatically.
   */
  private async queue(repoBoard: RepoBoard, cardId: string, pr: PullRequest, head: string, repo: string, method: QueueMethod, why: string, pushes: number, approvedTree: string): Promise<{ error?: string }> {
    const number = pr.number, branch = pr.headRefName, boardId = repoBoard.id;
    if (!this.board.beginAutoMerge(cardId)) return {};
    const command = queueCommands[method].queue;
    try {
      return await this.github.exclusive(repo, branch, async () => {
        if (await this.mergingPaused(repoBoard, repo) || await this.localBlocker(repoBoard.repo, cardId, head, approvedTree)) return {};
        const worktree = join(this.dataDir, "worktrees", cardId);
        await checkQueueDestination(existsSync(worktree) ? worktree : repoBoard.repo, repo);
        let live: MergeState;
        try { live = await this.github.mergeState(repo, number); }
        catch (error) { if (error instanceof GhSignedOutError) throw error; return {}; }
        if (liveBlocks(live, head) || live.isMergeQueueEnabled || live.headRepo !== repo.toLowerCase() || live.headRefName !== branch) {
          console.log(`[sync ${repo}] card ${cardId.slice(0, 8)} PR #${number}: not queuing, since it changed while Topiary waited to queue it`);
          return {};
        }
        const again = this.mergeBlocker(boardId, cardId, number, head, repo);
        if (this.github.pushesEnded(repo, branch) !== pushes || typeof again === "string" || again.job.approvedTree !== approvedTree ||
          this.board.getBoard(boardId)?.remoteUrl !== repoBoard.remoteUrl || this.board.getBoard(boardId)?.mergeMethod !== method || this.board.queuesOf(repo, number).length) return {};
        try { await postQueueCommand(this.board, this.github, repo, number, method, branch); }
        catch (error) {
          const message = `Topiary could not post ${command} on pull request #${number}: ${error instanceof Error ? error.message : String(error)}. The comment may still have reached GitHub, so Topiary treats the pull request as queued and takes it out before its next push. Press Queue merge on the Pull requests page to queue it.`;
          this.board.noteCard(cardId, message);
          if (error instanceof GhSignedOutError) { this.board.recordPullRequestError(cardId, message); throw error; }
          return { error: message };
        }
        console.log(`[sync ${repo}] card ${cardId.slice(0, 8)} PR #${number} posted ${command} automatically`);
        this.board.noteCard(cardId, `Topiary posted ${command} on pull request #${number} automatically: ${why}`);
        return {};
      });
    } finally { this.board.endAutoMerge(cardId); }
  }
  /** The card's error for a refusal of `head`, when Topiary has one on record; Topiary never tries that head again. */
  private refusal(card: Card, head: string | undefined): string | undefined {
    if (!head || !card.autoMergeRefusal?.startsWith(`${head} `)) return undefined;
    return `Topiary did not merge this pull request automatically at ${head.slice(0, 12)}: ${card.autoMergeRefusal.slice(head.length + 1)}. It tries again only after it pushes a new commit that meets every condition, so merge this one on GitHub yourself.`;
  }
  /**
   * Why the card's own conditions for an automatic merge of the PR at `head` fail, or the run and review that pass
   * them. Synchronous on purpose: it reads the board fresh, so a merge started in the same step acts on what it read.
   */
  private mergeBlocker(boardId: string, cardId: string, number: number, head: string, repo: string): string | { run: Run; job: AutoReviewJob; forPerson: number } {
    const repoBoard = this.board.getBoard(boardId), card = this.board.getCard(cardId), run = this.board.listRuns(cardId)[0];
    if (!repoBoard?.autoMergeEnabled) return "Merge automatically is off";
    let remote = "";
    try { remote = boardGithubRepo(repoBoard); } catch { /* No GitHub remote. */ }
    if (repoBoard.integration !== "github-pr" || remote.toLowerCase() !== repo.toLowerCase()) return "the board no longer integrates through this repository's pull requests";
    const link = card?.prUrl ? parsePullRequestUrl(card.prUrl) : undefined;
    if (card?.status !== "review" || card.prOverrideUrl || card.prNumber !== number || link?.number !== number || link.repo.toLowerCase() !== repo.toLowerCase()) return "the card or its pull request link changed";
    if (run?.status !== "review" || card.prPushedRunId !== run.id) return "its latest attempt is not the one Topiary pushed";
    if (card.prPushedSha !== head) return "the head is not the commit Topiary pushed";
    const job = this.board.getAutoReviewJob(run.id);
    // Positive evidence only: a hand-off a person approved, or a job from before approvals were kept, has no approved tree.
    if (!job || (job.state !== "pull_request" && job.state !== "approved") || job.requeued || job.handoff || !job.approvedTree) return "the agent reviewer has not approved this attempt";
    const forPerson: string[] = job.humanChecks ? JSON.parse(job.humanChecks) : [], ticked = new Set<number>(job.humanChecksTicked ? JSON.parse(job.humanChecksTicked) : []);
    if (forPerson.some((_, index) => !ticked.has(index))) return "a check for a person is not ticked";
    if (this.board.hasRequestedChanges(cardId, run.id) || this.board.hasDraftReviewComments(cardId, run.id)) return "a person is reviewing it";
    return { run, job, forPerson: forPerson.length };
  }
  /** Why Git says the PR head is not the approved tree, or the card holds local work beyond it; undefined when neither. */
  private async localBlocker(repo: string, cardId: string, head: string, approvedTree: string): Promise<string | undefined> {
    try { if (await git(repo, "rev-parse", "--verify", "--quiet", `${head}^{tree}`) !== approvedTree) return "the agent reviewer approved a different tree"; }
    catch { return "the head commit is not fetched"; }
    return this.localWorkBeyond(repo, cardId, head);
  }
  /** Why the card's worktree or local branch holds work that `head` lacks (delivery/I3), or undefined when it holds none. */
  private async localWorkBeyond(repo: string, cardId: string, head: string): Promise<string | undefined> {
    const worktree = join(this.dataDir, "worktrees", cardId);
    try {
      const present = await lstat(worktree).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (present) {
        if (!present.isDirectory()) return "the card's worktree is not a directory";
        if (await git(worktree, "status", "--porcelain", "--untracked-files=all")) return "the card's worktree has uncommitted changes";
        if (!await isAncestor(worktree, "HEAD", head)) return "the card's worktree has commits the pull request lacks";
      }
      const tip = await git(repo, "for-each-ref", "--format=%(objectname)", `refs/heads/topiary/${cardId}`);
      if (tip && !await isAncestor(repo, tip, head)) return `topiary/${cardId} has commits the pull request lacks`;
    } catch (error) { return `the card's local work could not be compared with ${head.slice(0, 12)} (${error instanceof Error ? error.message : String(error)})`; }
    return undefined;
  }
  /**
   * Whether main holds automatic merging back, from main's tip on GitHub, read live. A failing tip pauses the board on
   * that commit, which its banner names. The failed commit passing (a rerun of a flaky check), or a newer tip that
   * descends from it passing, resumes it. A rollback to an older green commit, or a newer commit still running its
   * checks, keeps the pause. When GitHub or Git cannot say, nothing merges.
   */
  private async mergingPaused(repoBoard: RepoBoard, repo: string): Promise<boolean> {
    const boardId = repoBoard.id;
    let main: { sha: string; state: string | null };
    try { main = await this.github.mainChecks(repo); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      console.error(`[sync ${repo}] could not read main's checks, so nothing merges automatically: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    const current = this.board.getBoard(boardId);
    if (current?.remoteUrl !== repoBoard.remoteUrl) return true;
    const paused = current.autoMergePausedSha;
    if (main.state === "FAILURE" || main.state === "ERROR") {
      if (paused !== main.sha) { console.log(`[sync ${repo}] main fails its checks at ${main.sha.slice(0, 12)}; automatic merging pauses`); this.board.setAutoMergePaused(boardId, main.sha); }
      return true;
    }
    let passed = paused !== "" && main.state === "SUCCESS" && main.sha === paused;
    if (paused && main.state === "SUCCESS" && !passed) {
      try { passed = await isAncestor(repoBoard.repo, paused, main.sha); }
      catch { /* main's tip is not fetched yet; the next pass fetches it. */ }
    }
    if (this.board.getBoard(boardId)?.remoteUrl !== repoBoard.remoteUrl) return true;
    if (passed) {
      console.log(`[sync ${repo}] main passes at ${main.sha.slice(0, 12)}; automatic merging resumes`);
      this.board.setAutoMergePaused(boardId, "");
      return false;
    }
    return !!paused;
  }
  /**
   * A comment on the PR that starts with `/topiary`, from someone with write-level access to the
   * repository, goes back to the card's agent as requested changes. So does a submitted review whose summary starts
   * that way, with its inline comments. Each is sent once: `prCommentsSeen` is the time of the newest one handled, and
   * a PR is first read from the moment Topiary first looks at it, so old comments are not replayed. Like CI, the work
   * is only sent when the card worktree is clean and holds the PR head; otherwise a person is already on it, and the
   * request waits (unmoved cursor) until that is so. Unlike a CI fix, the result waits for Approve. Returns undefined
   * when there is nothing to do, so conflict and CI handling carry on.
   */
  private async sendBackComments(card: Card, pr: PullRequest, repo: string, observed: Observed): Promise<{ blockMerge?: boolean; error?: string; rework?: () => unknown; pending?: boolean } | undefined> {
    const head = pr.headRefOid;
    if (card.prOverrideUrl || !head) return undefined;
    const waiting = this.board.lifecycle.facts(card.id)?.feedbackRef;
    // Sent back, but the run could not start (the board was at its run limit, say): try again if it still holds.
    if (waiting?.source === "comment") return this.rework ? this.retry(card, head, waiting, null, observed) : { blockMerge: true };
    if (waiting) return { blockMerge: true };
    // Reading comments is a courtesy on top of CI and conflict handling (delivery/I4): when GitHub could not return them,
    // the cursor stays put so nothing is skipped, and those still run.
    const comments = pr.comments;
    if (!comments) { console.error(`[sync ${repo}] could not read comments on PR #${pr.number}: ${pr.commentsError ?? "GitHub returned none"}`); return { blockMerge: true }; }
    if (!card.prCommentsSeen) { this.wrote(() => this.board.markCommentsSeen(card.id, comments.reduce((max, item) => item.at > max ? item.at : max, new Date().toISOString()), observed)); return undefined; }
    const { requests, latest, asked } = topiaryRequests(comments, card.prCommentsSeen);
    if (!latest) return undefined;
    if (!this.rework) return { blockMerge: true };
    // The person is told Topiary read the request at once, even when the card can't take it yet.
    const fresh = new Set(this.board.firstTime(asked.map(item => `react:${item.id}`)));
    for (const item of asked) if (fresh.has(`react:${item.id}`)) await acknowledge(() => this.github.reactToNode(item.id), `${repo}#${pr.number} comment ${item.id}`);
    const blocked = await this.worktreeBlock(card, head);
    if (blocked) {
      console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: a request is waiting: ${blocked}`);
      if (this.board.firstTime([`wait:${card.id}:${latest}`]).length) await commentOnPullRequest(this.github, repo, pr.number, "creator", `Topiary read the request above but can't hand it to the card's coding agent yet: ${blocked}. It will be sent on a later sync once the card is clean at the pull request head.`);
      return { blockMerge: true };
    }
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} has ${requests.length} requested change(s) from ${[...new Set(requests.map(item => item.author))].join(", ")}`);
    if (!this.wrote(() => this.board.recordCommentRequests(card.id, head, JSON.stringify(requests, null, 1), latest, observed))) return { blockMerge: true };
    const ref = this.board.lifecycle.facts(card.id)?.feedbackRef;
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `Sent back to the coding agent with ${requests.length === 1 ? "1 requested change" : `${requests.length} requested changes`} from ${[...new Set(requests.map(item => item.author))].join(", ")}. Its changes will wait for the operator's approval before they are pushed here.`);
    return this.startRework(card, false, ref);
  }
  /**
   * An open PR that GitHub says conflicts with main always goes back to the agent as a conflict-repair run,
   * whatever the files: the agent resolves what is mechanical and changes nothing when a human has to decide, which
   * `pushCiFix` then reports. Its resolution is pushed by `pushCiFix`. An unresolved head is tried once. A new main tip alone
   * does not retry it: on a busy main that re-ran the agent on a conflict it had already left for a person, and re-posted
   * the out-of-rounds notice on every main push. Repairs stop at the loop guards in `conflictRepairRefusal`: only
   * failed repairs count toward the first (see `repairStillConflicts`), so one that resolved its conflict and conflicts
   * again because main moved is repaired again. Returns undefined when there is no conflict to deal with, so CI
   * handling carries on.
   */
  private async sendBackConflict(card: Card, pr: PullRequest, repo: string, observed: Observed): Promise<{ error?: string; rework?: () => unknown; pending?: boolean } | undefined> {
    const head = pr.headRefOid;
    if (!this.rework || card.prOverrideUrl || !head || this.board.getCiFeedback(card.id)?.source === "ci") return undefined;
    const worktree = join(this.dataDir, "worktrees", card.id);
    // A card whose worktree was removed when it finished, then reopened, is judged by its kept branch; the repair run checks
    // the branch out again (`Worker.start`).
    const kept = !existsSync(worktree);
    if (kept && !restorableWorktree(card.repo, this.dataDir, card.id)) { console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: no card worktree to repair in or restore, so no conflict repair from here`); return undefined; }
    let mainTip: string;
    try {
      if (kept) { if (await git(card.repo, "rev-parse", "--verify", "--quiet", `refs/heads/topiary/${card.id}`) !== head) return undefined; }
      else if (await git(worktree, "rev-parse", "HEAD") !== head || await git(worktree, "status", "--porcelain")) return undefined;
      mainTip = await git(kept ? card.repo : worktree, "rev-parse", "origin/main");
      if (await isAncestor(kept ? card.repo : worktree, mainTip, head)) return undefined;
    } catch { return undefined; }
    if (pr.mergeable !== "CONFLICTING") return undefined;
    const key = head, short = head.slice(0, 12);
    const said = (error: string) => ({ error });
    // Keys stored before keying on the head alone were `head:mainTip`.
    const handled = card.conflictRepairKey?.replace(/:[0-9a-f]+(?=!?$)/, "");
    if (handled === key) {
      // Sent back, but the run could not start (the board was at its run limit, say): try again if it still holds. The
      // worktree or kept branch was checked at the head above; the reserved round is not counted against the cap.
      const waiting = this.board.lifecycle.facts(card.id)?.feedbackRef;
      if (waiting?.source === "conflict" && this.board.getMergeFailure(card.id))
        return await this.retry(card, head, waiting, conflictRepairRefusal({ failed: card.conflictRepairFailures, total: card.conflictRepairs - 1 }), observed, true) ?? {};
      return said(`The pull request still conflicts with main at ${short} and Topiary's automatic repair did not resolve it. Resolve it in the card worktree, or move the card to Ready for another attempt.`);
    }
    const refusal = conflictRepairRefusal({ failed: card.conflictRepairFailures, total: card.conflictRepairs });
    // Declined earlier (out of rounds): the reason is already on the card and the PR. A decline from before failed
    // repairs were counted apart lifts here, since its card may now have rounds left.
    if (handled === `${key}!` && refusal) return said(card.prError ?? `The pull request conflicts with main at ${short}; a person needs to resolve it.`);
    // GitHub can still report the previous conflict after main moves. Only queue work if these tips conflict.
    const files: string[] = [];
    let details = "";
    try { await git(kept ? card.repo : worktree, "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", head, mainTip); return undefined; }
    catch (error) {
      if ((error as { exitCode?: unknown }).exitCode !== 1) return undefined;
      // Raw stdout, NUL-delimited: the merged tree's id, then each conflicted path with its real spelling.
      const [, ...paths] = ((error as { stdout?: string }).stdout ?? "").split("\0");
      for (const path of paths) { if (!path) break; files.push(path); }
      details = files.length ? `Conflicting files:\n${files.join("\n")}` : (error as Error).message.replaceAll("\0", "\n");
    }
    if (refusal) {
      if (!this.wrote(() => this.board.markConflictHandled(card.id, `${key}!`, observed))) return {};
      this.board.recordConflictEvents(card.id, files);
      await commentOnPullRequest(this.github, repo, pr.number, "creator", `This pull request conflicts with main at ${short}${files.length ? ` in ${files.map(file => `\`${file}\``).join(", ")}` : ""}. Topiary stopped repairing it automatically because ${refusal}. A person needs to resolve it.`);
      return said(`The pull request conflicts with main${files.length ? ` in ${files.join(", ")}` : ""}; ${refusal}, so a person needs to resolve it.`);
    }
    if (this.board.hasReviewHandoff(card.id)) return {};
    if (!this.wrote(() => this.board.recordConflictRepair(card.id, key, head, files, details || "GitHub reports a conflict with main", observed))) return {};
    const ref = this.board.lifecycle.facts(card.id)?.feedbackRef, { failedConflictRepairs, conflictRepairs } = loopGuards;
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `This pull request conflicts with main at ${short}${files.length ? ` in ${files.map(file => `\`${file}\``).join(", ")}` : ""}. Topiary sent it back to its coding agent to merge main in (automatic conflict repair ${card.conflictRepairs + 1}; it hands the pull request to a person after ${failedConflictRepairs} repairs that don't resolve the conflict, or ${conflictRepairs} in all). The resolution will be pushed here when it's ready.`);
    return this.startRework(card, true, ref);
  }
  /**
   * A PR whose checks failed goes back to the agent with the failures, so it returns to Review only once it has a
   * fix for CI. Each head commit is sent back once, and only when it is what the card worktree holds: newer local
   * work, uncommitted changes, or someone else's push mean a person is already handling it. The fix is pushed by
   * `pushCiFix`. Each step is announced on the PR. After `maxCiReworks` rounds the card stays in Review with the reason.
   */
  private async sendBackFailingCi(card: Card, pr: PullRequest, repo: string, observed: Observed): Promise<{ error?: string; rework?: () => unknown; pending?: boolean }> {
    const head = pr.headRefOid, failures = fixableFailures(pr);
    if (!this.rework || card.prOverrideUrl || !head) return {};
    // CI is re-running or went green (a label added, say) before the fix run started: those failures are stale.
    if (!failures.length) { this.wrote(() => this.board.dropCiFeedback(card.id, observed)); return {}; }
    // Repositories often skip CI on drafts, so a draft's red checks (a merge protection waiting on a skipped job,
    // say) are not something a code change can fix. Leave it to the person who marks it ready.
    if (pr.isDraft) return { error: draftCi };
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} has failing CI: ${failures.map(check => check.name || check.context || "a check").join(", ").slice(0, 200)} (reworks ${card.ciReworks}/${maxCiReworks})`);
    const limit = `CI is failing after ${maxCiReworks} automatic fix runs. Fix it in the card worktree and push, or move the card to Ready for another attempt.`;
    if (card.ciReworkSha === head) {
      // Sent back, but the fix run could not start (the board was at its run limit, say): try again if it still holds.
      const waiting = this.board.lifecycle.facts(card.id)?.feedbackRef;
      if (waiting?.source === "ci") return await this.retry(card, head, waiting, card.ciReworks > maxCiReworks ? limit : null, observed) ?? {};
      if (card.ciReworks >= maxCiReworks) return { error: limit };
      const run = this.board.listRuns(card.id)[0];
      return run?.ciFix && run.status === "review" && card.prPushedRunId === run.id ? { error: ciFixUnchanged(head) } : {};
    }
    // Wait for checks still running, so the agent sees every failure at once, but not forever: a check that never
    // starts (a merge-queue-only check, say) must not hold back a failure that finished 10 minutes ago.
    const running = latestChecks(pr).some(check => unfinished.includes(outcome(check)));
    const settledFor = Date.now() - Math.max(...failures.map(check => Date.parse(check.completedAt ?? "") || 0));
    if (running && settledFor < 10 * 60_000) { console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} waiting for running checks`); return { pending: true }; }
    if (await this.worktreeBlock(card, head)) return {};
    if (card.ciReworks >= maxCiReworks) {
      if (!this.wrote(() => this.board.markCiHandled(card.id, head, observed))) return {};
      await commentOnPullRequest(this.github, repo, pr.number, "creator", `CI is still failing at ${head.slice(0, 12)} (${failures.map(checkName).join(", ")}) after ${maxCiReworks} automatic fix runs. Topiary has stopped sending it back; a person needs to take it from here.`);
      return { error: limit };
    }
    const sections: string[] = [];
    for (const check of failures.slice(0, 8)) {
      const jobId = actionsJobId(check);
      let log = "";
      if (jobId) {
        try { log = trimFailedLog(await this.github.failedLog(repo, jobId)); }
        catch (error) { log = `(log unavailable: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)})`; }
      }
      sections.push(`### ${checkName(check) || "check"}: ${outcome(check).toLowerCase()}\n${check.detailsUrl || check.targetUrl || ""}${log ? `\n\n\`\`\`\n${log}\n\`\`\`` : ""}`);
    }
    // A cancelled check (fail-fast stopping the other legs, say) never ran, so it may hide more failures behind these.
    const cancelled = latestChecks(pr).filter(check => outcome(check) === "CANCELLED").map(checkName).filter(Boolean);
    if (cancelled.length) sections.push(`### Not run\nThese checks were cancelled before they finished, so they may hide further failures: ${cancelled.slice(0, 12).join(", ")}.`);
    if (this.board.hasReviewHandoff(card.id)) return {};
    if (!this.wrote(() => this.board.recordCiFailure(card.id, head, sections.join("\n\n"), observed))) return {};
    const ref = this.board.lifecycle.facts(card.id)?.feedbackRef;
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `CI failed at ${head.slice(0, 12)}: ${failures.map(check => `\`${checkName(check) || "check"}\``).join(", ")}. Topiary sent this back to its coding agent with the failure logs (automatic fix run ${card.ciReworks + 1} of ${maxCiReworks}). The fix will be pushed here when it's ready.`);
    return this.startRework(card, false, ref);
  }
  /**
   * A CI fix run that reached Review is pushed to the PR without waiting for Approve: the operator chose to let
   * CI-only rounds run unattended. It still stops for review comments, and the PR still needs its merge review.
   * A fix run that changed nothing is said once on the PR and left on the card, because the PR comment that sent
   * it back promised a push. Returns true when it pushed.
   */
  private async pushCiFix(card: Card, pr: PullRequest, repo: string): Promise<boolean> {
    const run = this.board.listRuns(card.id)[0];
    if (card.prOverrideUrl || card.status !== "review" || run?.status !== "review" || !run.ciFix || card.prPushedRunId === run.id) return false;
    const worktree = join(this.dataDir, "worktrees", card.id);
    if (this.board.autoReviewHandoff(run.id) !== null) return false;
    let unchanged: boolean;
    try { unchanged = await git(worktree, "rev-parse", "HEAD") === pr.headRefOid && !(await git(worktree, "status", "--porcelain")); }
    catch { return false; }
    const fresh = this.board.getCard(card.id);
    if (this.stopped || this.board.worktreeHeld(card.id) || fresh?.status !== "review" || fresh.attempts !== card.attempts ||
        fresh.prOverrideUrl || fresh.prPushedRunId === run.id || this.board.hasReviewHandoff(card.id)) return true;
    if (unchanged) {
      // The PR already holds everything this run has, so the run counts as pushed and the card is the operator's turn.
      // No repair commit was published here. Judge the PR head that was handed to the run,
      // not a follow-up someone else may already have pushed and checked out.
      const unchangedHead = card.conflictRepairRunId === run.id ? card.conflictRepairKey : null;
      const failed = await repairStillConflicts(card, run.id, worktree, unchangedHead ?? pr.headRefOid!);
      if (this.stopped || this.board.worktreeHeld(card.id) || this.board.getCard(card.id)?.status !== "review" ||
          this.board.listRuns(card.id)[0]?.id !== run.id) return true;
      this.board.recordPullRequestPush(card.id, run.id, null, failed, pr.headRefOid);
      if (failed === false) return false; // Clean against the pinned tip; no human resolution needed.
      const report = (run.report ?? "").trim();
      const what = run.ciFix === 2 ? "conflict with main" : "CI failure";
      await commentOnPullRequest(this.github, repo, pr.number, "creator", `The automatic fix run for the ${what} at ${(pr.headRefOid ?? "").slice(0, 12)} made no change, so nothing was pushed. A person needs to ${run.ciFix === 2 ? "resolve the conflict" : "decide whether to rerun the failed checks or fix it by hand"}.${report ? `\n\nThe agent's report:\n\n${report.slice(0, 3000).split("\n").map(line => `> ${line}`).join("\n")}` : ""}`);
      return false;
    }
    if (!this.autoApprove) return false;
    if (this.board.hasRequestedChanges(card.id, run.id) || this.board.hasDraftReviewComments(card.id, run.id) || this.board.approvalPending(card.id)) return false;
    const approve = this.autoApprove;
    const push = Promise.resolve().then(() => approve(fresh)).then(() => {}, error => {
      if (this.board.listRuns(card.id)[0]?.id === run.id)
        this.board.recordPullRequestError(card.id, adviseOnFirstLine(`Topiary could not push the CI fix: ${error instanceof Error ? error.message : String(error)}`, "Review it and Approve to push it yourself."));
    }).finally(() => this.ciPushes.delete(card.id));
    this.ciPushes.set(card.id, push);
    void push.catch(error => console.error(`Could not record the CI fix push for card ${card.id}: ${String(error)}`));
    return true;
  }
  /**
   * The fix run starts once the sync gets to it, and only if the card is still in Review: a card that left Review
   * meanwhile (the operator stopped a fix run, say) is a person's, and any failures it kept wait for the run they start.
   */
  private startRework(card: Card, conflict: boolean, feedback: FeedbackRef | undefined): { rework: () => unknown } {
    const rework = this.rework!;
    return { rework: () => {
      const fresh = this.board.getCard(card.id);
      if (fresh?.status !== "review") return;
      if (this.board.hasReviewHandoff(card.id) && this.board.getCiFeedback(card.id)?.source !== "comment") return;
      if (conflict && (this.board.getCiFeedback(card.id)?.source !== "conflict" || !this.board.getMergeFailure(card.id))) return;
      // The claim takes exactly this feedback row, or refuses if it changed since (P11).
      return rework(fresh, feedback); } };
  }
  /**
   * P11: a stored feedback row whose first start was refused is retried only while it still holds (`staleFeedback`),
   * the cap (`capped`) is not passed, and the card worktree is clean at the PR head (a conflict checked its worktree or
   * kept branch already). Otherwise the row is dropped with a note, its round given back, and the next sync decides
   * again from the PR as it is now.
   */
  private async retry(card: Card, head: string, feedback: FeedbackRef, capped: string | null, observed: Observed, conflict = false): Promise<{ rework: () => unknown } | undefined> {
    const why = this.staleFeedback(card.id, feedback, head) ?? capped ?? (conflict ? undefined : await this.worktreeBlock(card, head));
    if (!why) return this.startRework(card, conflict, feedback);
    this.dropFeedback(card.id, feedback, why, observed);
    return undefined;
  }
  /**
   * P11 before admission: automatic feedback still waiting for a run is dropped once the PR head it was stored for, the
   * card's latest run or its PR moved on, whatever the cursors and worktree say. Admission then reads the card afresh,
   * so a new head is judged as a first admission and the dropped round is not charged twice. A card linked by override
   * gets no automatic feedback, so its waiting row is left for whichever run starts next.
   */
  private dropStaleFeedback(cardId: string, head: string | undefined, observed: Observed): void {
    const facts = this.board.lifecycle.facts(cardId), waiting = facts?.feedbackRef;
    if (!this.rework || !head || facts?.pr.overrideUrl || !waiting || !["ci", "conflict", "comment"].includes(waiting.source)) return;
    const why = this.staleFeedback(cardId, waiting, head);
    if (why) this.dropFeedback(cardId, waiting, why, observed);
  }
  /** Why a stored feedback row no longer belongs to the PR at `head` (P11): another head, a newer run, or another link. */
  private staleFeedback(cardId: string, feedback: FeedbackRef, head: string): string | undefined {
    const facts = this.board.lifecycle.facts(cardId);
    return feedback.headSha !== head ? `the pull request head moved to ${head.slice(0, 12)}`
      : facts?.run?.id !== feedback.runId ? "the card ran again since"
      : facts.pr.overrideUrl || facts.pr.number !== feedback.prNumber ? "the card's pull request link changed" : undefined;
  }
  /** Drops exactly `feedback` with a note, unless the card moved past `observed` or a hold took it meanwhile (P5). */
  private dropFeedback(cardId: string, feedback: FeedbackRef, why: string, observed: Observed): void {
    const what = feedback.source === "ci" ? `CI failures at ${feedback.headSha.slice(0, 12)}` : feedback.source === "comment" ? "pull request requests" : `conflict at ${feedback.headSha.slice(0, 12)}`;
    const next = feedback.source === "comment" ? "Ask again on the pull request if they still apply." : "GitHub sync decides again from the pull request as it is now.";
    this.wrote(() => this.board.lifecycle.apply(cardId, { type: "drop-feedback", observed, ref: feedback, note: `Topiary dropped the ${what} waiting for a run, because ${why}. ${next}` }));
  }
  /** Why the card worktree is not clean at the PR head, the only state Topiary hands PR feedback to its agent from. */
  private async worktreeBlock(card: Card, head: string): Promise<string | undefined> {
    const worktree = join(this.dataDir, "worktrees", card.id);
    try {
      if (!existsSync(worktree)) return "the card has no worktree";
      const at = await git(worktree, "rev-parse", "HEAD");
      if (at !== head) return `the card's worktree is at ${at.slice(0, 12)}, not the pull request head ${head.slice(0, 12)}. It holds work that has not been pushed, which waits for Approve in Topiary`;
      if (await git(worktree, "status", "--porcelain")) return "the card's worktree has uncommitted changes";
    } catch (error) { return `the card's worktree could not be read (${error instanceof Error ? error.message : String(error)})`; }
    return undefined;
  }
  /** Runs a feedback write the sync decided on; false when the card changed since the sync read it, so it wrote nothing (P5). */
  private wrote(write: () => void): boolean {
    try { write(); return true; }
    catch (error) { if (error instanceof LifecycleRefusal) return false; throw error; }
  }
  /** What merge settlement decides from: the card's status, PR link, pushed run and latest run. */
  private mergeState(card: Card): string {
    return JSON.stringify([card.status, card.attempts, card.prNumber, card.prUrl, card.prState, card.prOverrideUrl, card.prPushedRunId, card.prPushedSha]);
  }
  /**
   * P6, "Merge settlement": what ties the merged `head` to a run, or why nothing does. A recorded push proves it when
   * the head is or contains `prPushedHead`. With no pushed head (a person's push, an override), the card's clean
   * worktree proves it when its `HEAD` and branch tip are inside the head.
   */
  private async mergeProof(repo: string, cardId: string, read: LinkRead, head: string | undefined): Promise<{ proof: MergeProof } | { why: string }> {
    if (!head) return { why: "GitHub gave no head commit for it" };
    if (read.pushedHead) {
      let contained = false;
      try { contained = head === read.pushedHead || await isAncestor(repo, read.pushedHead, head); }
      catch { /* An unfetched commit proves nothing. */ }
      return contained ? { proof: "push" } : { why: `its head ${head.slice(0, 12)} does not contain ${read.pushedHead.slice(0, 12)}, which Topiary pushed` };
    }
    if (!existsSync(join(this.dataDir, "worktrees", cardId))) return { why: "Topiary recorded no push for it, and the card has no worktree to compare with it" };
    const beyond = await this.localWorkBeyond(repo, cardId, head);
    return beyond ? { why: `Topiary recorded no push for it, and ${beyond}` } : { proof: "content" };
  }
  /** Awaited between cleanup's check and its first Git write. Tests change the card here, with no real wait. */
  cleanupChecked: (cardId: string) => unknown = () => {};
  /**
   * Cleanup (P6), under the `cleanup` hold: removes a merged card's worktree, then its branch, only while neither holds
   * work the merged `head` lacks (delivery/I3). It checks, then checks again right before the first Git write, and each
   * write refuses on its own too: `git worktree remove` and `wt remove` without force keep a dirty worktree, and
   * `update-ref -d` keeps a branch whose tip moved since the check. Ignored files go with the worktree. What is left
   * gets a note.
   */
  private async removeWorktree(repo: string, cardId: string, head: string): Promise<void> {
    const branch = `topiary/${cardId}`, worktree = join(this.dataDir, "worktrees", cardId);
    const check = async () => this.stopped ? "the server stopped before removal" : await this.localWorkBeyond(repo, cardId, head);
    let kept = await check(), removed = false;
    try {
      const tip = kept ? "" : await git(repo, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
      if (!kept) { await this.cleanupChecked(cardId); kept = await check(); }
      if (!kept && existsSync(worktree)) {
        if (this.wtBin && worktrunkVersion(this.wtBin)) await run(this.wtBin, ["-C", repo, "remove", branch, "--yes", "--foreground", "--no-delete-branch"], repo, 120_000);
        else await git(repo, "worktree", "remove", worktree);
        removed = true;
      }
      if (!kept && tip) await git(repo, "update-ref", "-d", `refs/heads/${branch}`, tip);
    } catch (error) { kept = error instanceof Error ? error.message : String(error); }
    if (!kept) return;
    console.error(`Card ${cardId} is Done, but cleanup stopped: ${kept}`);
    this.board.noteCard(cardId, `Done, but Topiary kept the ${removed ? "branch" : "worktree and branch"} ${branch}: ${kept}`);
  }
}

