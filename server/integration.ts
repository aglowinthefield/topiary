import { ensurePublishedWorktree } from "./finished-worktrees.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "./blocking.js";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approvalInProgress, Board, RunLimitError, type AutoReviewJob, type Card } from "./board.js";
import { LifecycleRefusal, type HookRefusal, type Operation, type PushSource } from "./lifecycle.js";
import { loopGuards } from "./repo-limits.js";
import { mergesLocally } from "../shared/card-state.js";
import { boardGithubRepo, changedPaths, fetchOrigin, pushToPullRequest, repairStillConflicts, syncKnownGaps, type GitHub, type PullRequest, postPullRequestComment, updatePullRequestStatus } from "./github.js";
import { cardTitle, pullRequestBody, pullRequestTitle, readPullRequestRules, type DraftDiff } from "./pr-draft.js";
import { semanticTitleProblem } from "../src/pr-title.js";
import { asRole, githubMarkdown } from "./github-markdown.js";
import { postReviewRecord, reviewRecord } from "./review-record.js";
import { githubRepo } from "./github-url.js";
import { commitIdentityArgs } from "./git-identity.js";
import { behindOriginMessage, fetchOriginBestEffortAsync, hasOrigin } from "./origin.js";
import { redact, gitOutputStream, safeGitOutput } from "./secrets.js";
import { FilesRefused, moveRootMain, pendingRootMove, rootBranch } from "./root-main.js";
import { applyCatchUpAsync, CatchUpChanged, CatchUpGitError, planCatchUp } from "./catch-up.js";

/**
 * Git printed more than the call's buffer holds, and was stopped. Node then reports no stderr, so the output must not
 * become the message; `partial` is what Git printed before it stopped, possibly cut mid-line.
 */
class GitOutputTooLarge extends Error { constructor(message: string, readonly partial: string) { super(message); } }
const overflowed = (error: unknown) => ["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"].includes((error as { code?: string }).code ?? "");
const tooLarge = (args: string[], maxBuffer: number, partial = "") => new GitOutputTooLarge(`git ${args[0]} printed more than ${Math.round(maxBuffer / 1024 / 1024)} MB`, partial);
/** The most patch text, in bytes, the review diff carries. Past it, files are listed without their patch. */
const reviewPatchBudget = 2_000_000;
/**
 * The output limit for `diff --check`, which prints offending lines and so grows with file contents. Other Git output has
 * no limit: path lists, statuses and refs grow with the change, and their callers hold them whole anyway.
 */
const checkOutputLimit = 8 * 1024 * 1024;
const cEscapes: Record<string, string> = { "\x07": "a", "\b": "b", "\t": "t", "\n": "n", "\v": "v", "\f": "f", "\r": "r", '"': '"', "\\": "\\" };
/** A name as Git prints it in a patch header with `core.quotePath` off: quoted only for `"`, `\` and control characters. */
function quotedName(name: string): string {
  let escaped = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    escaped += char in cEscapes ? `\\${cEscapes[char]}` : code < 0x20 || code === 0x7f ? `\\${code.toString(8).padStart(3, "0")}` : char;
  }
  return escaped === name ? name : `"${escaped}"`;
}
/** The first line of `path`'s patch from `diff-tree -p` with `a/` and `b/` prefixes. */
const patchHeader = (path: string) => `diff --git ${quotedName(`a/${path}`)} ${quotedName(`b/${path}`)}`;
function gitCommand(site: string, repo: string, args: string[], index?: string, raw = false, maxBuffer = Number.POSITIVE_INFINITY): string {
  try {
    const output = execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env, maxBuffer });
    return raw ? output : output.trim();
  } catch (error) {
    if (overflowed(error)) throw tooLarge(args, maxBuffer, String((error as { stdout?: unknown }).stdout ?? ""));
    const result = error as { stderr?: Buffer; stdout?: Buffer };
    const detail = (result.stderr?.toString() || result.stdout?.toString() || "Git command failed").trim();
    const operation = args[0] === "-c" ? args.find(arg => arg === "merge" || arg === "commit") ?? "git" : args[0];
    throw new Error(`${operation} failed: ${safeGitOutput(detail).slice(0, 4000)}`);
  }
}
function git(site: string, repo: string, ...args: string[]): string { return gitCommand(site, repo, args); }
/**
 * `gitCommand` without blocking the event loop, for work that runs on a timer. Under load one git call can take
 * seconds, and a synchronous one stalls every request the server is handling meanwhile.
 */
function gitCommandAsync(repo: string, args: string[], raw = false, index?: string, maxBuffer = Number.POSITIVE_INFINITY): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer, env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env }, (error, stdout, stderr) => {
      if (!error) return resolve(raw ? stdout : stdout.trim());
      if (overflowed(error)) return reject(tooLarge(args, maxBuffer));
      const detail = (stderr || stdout || "Git command failed").trim();
      reject(Object.assign(new Error(`${args[0]} failed: ${safeGitOutput(detail).slice(0, 4000)}`), { status: typeof error.code === "number" ? error.code : undefined }));
    });
  });
}
const readGit = (repo: string, ...args: string[]) => gitCommandAsync(repo, args);
/** The first `chars` characters of a Git command's output. Stops Git once it has them, so a huge diff is never held whole. */
function gitHeadAsync(repo: string, args: string[], chars: number): Promise<{ text: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "", stderr = "", truncated = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;
      text += chunk;
      if (text.length > chars) { truncated = true; text = text.slice(0, chars); child.kill(); }
    });
    const errors = gitOutputStream();
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + errors.write(chunk)).slice(-4000); });
    child.once("error", reject);
    child.once("close", code => truncated || code === 0 ? resolve({ text, truncated }) : reject(new Error(`${args[0]} failed: ${(stderr + errors.end()).trim() || "Git command failed"}`)));
  });
}
/** Whether the index differs from HEAD, from Git's exit status, so no path list is read however many files changed. */
async function hasStagedChanges(worktree: string): Promise<boolean> {
  try { await readGit(worktree, "diff", "--cached", "--quiet"); return false; }
  catch (error) { if ((error as { status?: number }).status === 1) return true; throw error; }
}
async function isAncestorAsync(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  try { await readGit(repo, "merge-base", "--is-ancestor", ancestor, descendant); return true; }
  catch (error) { if ((error as { status?: number }).status === 1) return false; throw error; }
}
/**
 * A three-way merge done on objects only (`git merge-tree`), so nothing in any worktree or ref changes. Returns the
 * merged tree, or the paths that conflict. `sides` are the two commits or trees to merge, optionally preceded by
 * `--merge-base=<tree-ish>`.
 */
function mergeTreeAsync(repo: string, sides: string[]): Promise<{ tree: string; conflicts: string[] }> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repo, "merge-tree", "--write-tree", "--name-only", "-z", ...sides], { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }, (error, stdout, stderr) => {
      // Exit 1 is a merge with conflicts; anything else is Git failing.
      if (error && error.code !== 1) return reject(new Error(`merge-tree failed: ${safeGitOutput(stderr || stdout || error.message).trim().slice(0, 4000)}`));
      const [tree, ...rest] = stdout.split("\0");
      const end = rest.indexOf("");
      resolve({ tree: tree.trim(), conflicts: error ? [...new Set(rest.slice(0, end < 0 ? rest.length : end))] : [] });
    });
  });
}
/**
 * The worktree as it stands, uncommitted and untracked files included, as a tree, written through a copy of its index
 * at `index` so the real index is only read. See `snapshot`.
 */
async function workTree(worktree: string, index: string): Promise<string> {
  try {
    const source = resolve(worktree, await readGit(worktree, "rev-parse", "--git-path", "index"));
    copyFileSync(source, index);
    // Git decides whether an entry is "racily clean" from the index file's own time, so the copy keeps it, or a
    // same-size edit in the same second as the last index write would be missed.
    const { atime, mtime } = statSync(source);
    utimesSync(index, atime, mtime);
  }
  catch { await gitCommandAsync(worktree, ["read-tree", "HEAD"], false, index); }
  await gitCommandAsync(worktree, ["add", "-A"], false, index);
  return gitCommandAsync(worktree, ["write-tree"], false, index);
}
/** A review's fingerprint and the work it covers (run, tree and diff base); see `Integration.snapshot`. */
function reviewIdentity(runId: string, base: string, tree: string) {
  return { fingerprint: createHash("sha256").update(JSON.stringify({ run: runId, base, tree })).digest("hex"), work: `${runId}:${tree}:${base}` };
}
/**
 * What an approval Topiary makes without a person (a repaired conflict's) must pass: `check` sees the prepared merge's
 * tree and the main tip it was made on, and `blocker` is asked again right before each write to the repository root.
 * A reason from either refuses the merge.
 */
type Unattended = { check: (mergedTree: string, main: string) => Promise<string>; blocker: () => string };
/** What happened to one card that depends on a card that just merged; see `Integration.updateDependents`. */
export type DependentUpdate = { cardId: string; outcome: "updated" | "current" | "conflict" | "deferred" | "skipped"; detail: string };
/** What `location` reads from Git to confirm a card worktree is the card's, on its branch, with no conflicts. */
type WorktreeFacts = { repoTop: string; worktreeTop: string; repoCommon: string; worktreeCommon: string; branch: string; unmerged: string };
const worktreeArgs = {
  top: ["rev-parse", "--show-toplevel"], common: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  branch: ["symbolic-ref", "--short", "HEAD"], unmerged: ["ls-files", "-u"],
} as const;
function worktreeProblem(facts: WorktreeFacts, repo: string, worktree: string, cardId: string): string | null {
  if (realpathSync.native(facts.repoTop) !== realpathSync.native(repo) || realpathSync.native(facts.worktreeTop) !== realpathSync.native(worktree) ||
    realpathSync.native(facts.repoCommon) !== realpathSync.native(facts.worktreeCommon) || facts.branch !== `topiary/${cardId}`) return "Card worktree is not on its expected branch in this repository";
  if (facts.unmerged) return "Resolve conflicts in the card worktree before review";
  return null;
}
/**
 * What auto-review needs of a diff: the changed paths and, when asked, the patch's size. No patches are held and no size cap applies.
 * `work` names the reviewed run and its tree. `git add -A` leaves out untracked files Git ignores, so build output does not
 * change it; every tracked file counts, ignored or not. Unlike `fingerprint`, it ignores the merge base.
 * `base` (the merge base with the main the diff is measured from) and `tree` are kept with a hand-off for `onlyMainMoved` later.
 */
export type ReviewSummary = { fingerprint: string; work: string; paths: string[]; patchChars: number | null; unsupported: boolean; base: string; tree: string };
export type { ReviewDiff } from "../shared/api.js";
import type { LocalMerge, MainRecovery, PullRequestHead, PushProgress, ReviewDiff } from "../shared/api.js";
/** An unattended approval's check or blocker refused the prepared merge (see `Unattended`); main did not move. */
class MergeCheckError extends Error {}
export class IntegrationConflictError extends Error {
  readonly code = "merge_conflict";
  constructor(readonly cardId: string, readonly files: string[], readonly details: string) {
    super("Changes conflict with current main");
  }
}
function clean(site: string, repo: string) { return git(site, repo, "status", "--porcelain") === ""; }
function hasCommit(site: string, repo: string, rev: string) {
  try { execFileSync(site, "git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { stdio: "ignore" }); return true; }
  catch { return false; }
}
/** Refuses, before anything is pushed, a new pull request title that would fail the repository's title check. */
function refuseTitle(root: string, title: string, fix: string) {
  const semantic = readPullRequestRules(root).semantic;
  const problem = semantic ? semanticTitleProblem(title, semantic) : "";
  if (problem) throw new Error(redact(`Pull request title "${title}" would fail ${semantic!.source}: ${problem}. ${fix}`));
}
/** Why a locally merged card's candidate cannot become a PR as it is, or "". */
function publishBlocker(repo: string, card: Card, candidate: string): string {
  if (card.prOverrideUrl) return `Linked to ${card.prOverrideUrl}; Topiary only pushes topiary/${card.id}`;
  if (!hasCommit("integration.publishBlocker.has-commit", repo, candidate)) return `The approved commit ${candidate.slice(0, 12)} is no longer in the repository`;
  // The candidate was built on local main. Other local merges under it would ride along in this PR.
  const merges = git("integration.publishBlocker.rev-list", repo, "rev-list", "--merges", `refs/remotes/origin/main..${candidate}`).split("\n").filter(Boolean);
  if (merges.length) return `topiary/${card.id} includes ${merges.length} merge commit${merges.length === 1 ? "" : "s"} from local main that origin/main lacks (${git("integration.publishBlocker.log", repo, "log", "-1", "--format=%s", merges[0])}), which would land in this pull request. Rebase the card branch onto origin/main yourself, then publish`;
  return "";
}
function isAncestor(site: string, repo: string, ancestor: string, descendant: string) {
  try {
    execFileSync(site, "git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore" });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

/**
 * Where `candidate` stands against `branch` on origin, after a fetch. "push" when the branch is new there or a plain
 * push fast-forwards it; "on-origin" when origin's branch already contains the candidate (someone pushed to the pull
 * request, for example merging main into it, and Topiary has nothing new). When both sides hold commits the other
 * lacks, throws instead of letting Git reject the push, naming what origin has so nobody's work is overwritten.
 */
function remoteBranchState(repo: string, branch: string, candidate: string, resolve: string | null): "push" | "on-origin" | "diverged" {
  const remote = `refs/remotes/origin/${branch}`;
  if (!hasCommit("integration.remoteBranchState.has-commit", repo, remote) || isAncestor("integration.remoteBranchState.fast-forward", repo, remote, candidate)) return "push";
  if (isAncestor("integration.remoteBranchState.on-origin", repo, candidate, remote)) return "on-origin";
  if (resolve === null) return "diverged";
  const theirs = Number(git("integration.remoteBranchState.count-theirs", repo, "rev-list", "--count", `${candidate}..${remote}`));
  const ours = Number(git("integration.remoteBranchState.count-ours", repo, "rev-list", "--count", `${remote}..${candidate}`));
  const latest = git("integration.remoteBranchState.log", repo, "log", "-1", "--format=%h %s (%an)", remote);
  throw new Error(`${branch} on origin has ${theirs} commit${theirs === 1 ? "" : "s"} this card lacks (latest: ${latest}), and the card has ${ours} that origin lacks. Someone pushed to the pull request; Topiary will not overwrite it. ${resolve}`);
}

/** Why the card worktree cannot take an automatic merge of `origin/<branch>`, or "" when it is safe to try. */
function mergeBlocker(worktree: string, branch: string): string {
  const gitPath = (name: string) => resolve(worktree, git("integration.mergeBlocker.git-path", worktree, "rev-parse", "--git-path", name));
  for (const [name, what] of [["MERGE_HEAD", "a merge"], ["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"], ["CHERRY_PICK_HEAD", "a cherry-pick"], ["REVERT_HEAD", "a revert"]] as const)
    if (existsSync(gitPath(name))) return `the card worktree is in the middle of ${what}`;
  let head = "";
  try { head = git("integration.mergeBlocker.symbolic-ref", worktree, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { /* Detached HEAD. */ }
  if (head !== branch) return `the card worktree is ${head ? `on branch ${head}` : "in detached HEAD"}, not ${branch}`;
  if (!clean("integration.mergeBlocker.status", worktree)) return "the card worktree has uncommitted changes";
  return "";
}

/**
 * Merges `origin/<branch>` into the card worktree when both sides hold commits the other lacks, keeping every
 * commit on both sides; nothing is pushed or rewritten. A conflict is aborted so the worktree is exactly as it was,
 * and an unsafe worktree is left alone. Either throws with what to do. The merged tree was never reviewed, so the
 * caller stops after this: approval, verification and review run again on the result.
 */
function mergeRemoteBranch(worktree: string, branch: string, scratch = false): { merged: number; head: string } {
  const remote = `refs/remotes/origin/${branch}`;
  const theirs = Number(git("integration.mergeRemoteBranch.count-theirs", worktree, "rev-list", "--count", `HEAD..${remote}`)), ours = Number(git("integration.mergeRemoteBranch.count-ours", worktree, "rev-list", "--count", `${remote}..HEAD`));
  const blocker = scratch ? "" : mergeBlocker(worktree, branch);
  if (blocker) throw new Error(`${branch} on origin has ${theirs} commit${theirs === 1 ? "" : "s"} this card lacks, and the card has ${ours} that origin lacks, but Topiary could not merge them: ${blocker}. Nothing was changed or pushed. Fix that in ${worktree}, then approve again`);
  try {
    git("integration.mergeRemoteBranch.merge", worktree, ...commitIdentityArgs(worktree), "merge", "--no-edit", "--no-ff", "-m", `Merge origin/${branch} into ${branch}`, remote);
  } catch (error) {
    let files = "";
    try { files = git("integration.mergeRemoteBranch.diff", worktree, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean).join(", "); } catch { /* Not mid-merge. */ }
    try { git("integration.mergeRemoteBranch.merge-abort", worktree, "merge", "--abort"); } catch { /* Nothing in progress. */ }
    const detail = error instanceof Error ? safeGitOutput(error.message).slice(0, 500) : String(error);
    throw new Error(`${branch} on origin has ${theirs} commit${theirs === 1 ? "" : "s"} this card lacks, and the card has ${ours} that origin lacks. Merging them ${files ? `conflicts in ${files}` : `failed (${detail})`}. Topiary aborted the merge and changed nothing; nothing was pushed. ${scratch ? `Reconcile origin/${branch} with the approved commit yourself, then publish again` : `Merge origin/${branch} into ${worktree} yourself and resolve the conflict, then approve again`}`);
  }
  return { merged: theirs, head: git("integration.mergeRemoteBranch.rev-parse", worktree, "rev-parse", "HEAD") };
}

// The title is user text. It reaches Git only as an argv entry, never through a shell.
function mergeMessage(card: Pick<Card, "id" | "title">, branch = `topiary/${card.id}`): string[] {
  const prefix = "Merge card: ", limit = 72 - prefix.length;
  const title = card.title.replace(/\s+/g, " ").trim() || "(untitled)";
  const chars = [...title];
  const subject = prefix + (chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : title);
  return ["-m", subject, "-m", `Card: ${card.id}\nBranch: ${branch}`];
}

const progressLogLines = 400;
const pushOutputLines = 2000, pushLineChars = 8000;

/**
 * `git push` without blocking the server, streaming stdout and stderr together into `onLine`. A pre-push hook's own
 * stdout is part of the push output, so a failure message carries everything it printed, not only stderr. Git passes
 * the hook's stdout to its stdout, a separate pipe, so each stream's lines stay in order but the two interleave as read. `\r` progress redraws replace the line they redraw.
 */
/** A failed `git push`. `hookFailed` when a pre-push hook refused it, as opposed to the remote or the network. */
export class PushError extends Error {
  constructor(message: string, readonly output: string, readonly hookFailed: boolean) { super(message); }
}
/** A pre-push hook refused the push of `sha`, which Topiary had committed from the card's reviewed work. */
export class PushHookError extends PushError {
  constructor(error: PushError, readonly sha: string) { super(error.message, error.output, true); }
}
/** The repository's pre-commit or commit-msg hook refused the commit Topiary made of the card's work, so nothing was committed. */
export class CommitHookError extends Error {
  constructor(message: string, readonly output: string) { super(message); }
}
/**
 * The work `openPullRequest` would push is not the work that was reviewed: the worktree changed since (another writer
 * edited it, say), or a commit hook rewrote files as `commitReviewed` committed it (a formatter run by lint-staged, say).
 */
export class ReviewedWorkChanged extends Error {}

/** Kills a child started with `detached`, and what it started, such as a hook's test run. */
function killGroup(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  try { if (process.platform === "win32") child.kill(); else process.kill(-child.pid, "SIGTERM"); }
  catch { child.kill(); }
}

/**
 * Git without blocking the server, for commands that run hooks or filters. Only the last 8,000 characters of their
 * output are kept, for the error when they fail, so a hook that prints without end cannot fill memory. Commands whose
 * output is read go through `gitCommandAsync`, which caps it. Aborting kills Git and what it started.
 */
function gitAsync(cwd: string, args: string[], signal = new AbortController().signal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Cancelled")); return; }
    const child = spawn("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, detached: process.platform !== "win32" });
    let output = "";
    const abort = () => killGroup(child);
    signal.addEventListener("abort", abort, { once: true });
    // Each stream is redacted on its own before the two are mixed and capped; see `redactingStream`.
    const streams = [child.stdout!, child.stderr!].map(stream => {
      const redacting = gitOutputStream();
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => { output = (output + redacting.write(chunk)).slice(-8000); });
      return redacting;
    });
    child.on("error", error => { signal.removeEventListener("abort", abort); reject(error); });
    child.on("close", code => {
      signal.removeEventListener("abort", abort);
      output = (output + streams.map(stream => stream.end()).join("")).slice(-8000);
      if (signal.aborted) reject(new Error("Cancelled"));
      else if (code === 0) resolve();
      else reject(new Error(`${args.find(arg => !arg.includes("=") && arg !== "-c") ?? "git"} failed: ${output.trim() || `exit code ${code}`}`));
    });
  });
}

/**
 * `flags` go before the remote: `--dry-run` to run only the pre-push hook, `--no-verify` to skip it. Aborting
 * `signal` kills Git and the hook it is running (their whole process group).
 */
function pushBranch(cwd: string, refspec: string, onLine: (line: string, replace: boolean) => void, options: { flags?: string[]; signal?: AbortSignal } = {}): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("Cancelled")); return; }
    const child = spawn("git", ["-C", cwd, "push", "--porcelain", "--progress", ...(options.flags ?? []), "origin", refspec], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, detached: !!options.signal && process.platform !== "win32" });
    const abort = () => killGroup(child);
    options.signal?.addEventListener("abort", abort, { once: true });
    let updated = false, record = "";
    // Parse only Git's original porcelain fields. Display redaction and line caps cannot prove a push.
    const porcelain = (chunk: string) => {
      const parts = chunk.split(/[\r\n]/);
      for (let i = 0; i < parts.length; i++) {
        record += parts[i].slice(0, Math.max(0, refspec.length + 3 - record.length));
        if (i < parts.length - 1) {
          if (record.slice(1) === `\t${refspec}\t`) updated = record[0] === " " || record[0] === "*";
          record = "";
        }
      }
    };
    // The last `pushOutputLines` lines, for the error. A hook prints whatever it likes, as much as it likes.
    const output: string[] = [];
    // Git prints "! [rejected]" lines when the remote refuses and "fatal:" when it cannot connect. A hook failing
    // prints neither: only the hook's own output, then "error: failed to push some refs".
    let remoteRefused = false;
    // Per stream: its redaction, text not yet ended by a newline, and whether the next line redraws the last (after a
    // bare \r). Each stream is redacted as it arrives, before it is cut into lines (see `redactingStream`).
    const state = { stdout: { redacting: gitOutputStream(), pending: "", redraw: false }, stderr: { redacting: gitOutputStream(), pending: "", redraw: false } };
    // A line longer than `pushLineChars`, ended or not, goes out in pieces of that length.
    const emit = (line: string, replace: boolean) => {
      for (let at = 0; at === 0 || at < line.length; at += pushLineChars) {
        const text = line.slice(at, at + pushLineChars).trimEnd();
        if (/^!\t|^\s*! \[|^(fatal|remote):/.test(text)) remoteRefused = true;
        if (replace && at === 0 && output.length) output[output.length - 1] = text; else output.push(text);
        if (output.length > pushOutputLines) output.splice(0, output.length - pushOutputLines);
        onLine(text, replace && at === 0);
      }
    };
    const read = (stream: "stdout" | "stderr") => (chunk: string) => {
      const current = state[stream];
      const parts = (current.pending + current.redacting.write(chunk)).split(/(\r\n|\r|\n)/);
      current.pending = parts.pop() ?? "";
      // A line that never ends goes out once it is `pushLineChars` long, so it is never held whole.
      const whole = current.pending.length - current.pending.length % pushLineChars;
      if (whole) { parts.push(current.pending.slice(0, whole), "\n"); current.pending = current.pending.slice(whole); }
      for (let i = 0; i < parts.length; i += 2) {
        emit(parts[i], current.redraw);
        current.redraw = parts[i + 1] === "\r";
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", porcelain);
    child.stdout.on("data", read("stdout"));
    child.stderr.on("data", read("stderr"));
    child.on("error", reject);
    child.on("close", code => {
      options.signal?.removeEventListener("abort", abort);
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = state[stream].pending + state[stream].redacting.end();
        if (rest) emit(rest, state[stream].redraw);
      }
      if (options.signal?.aborted) { reject(new Error("Cancelled")); return; }
      if (code === 0) { resolve(updated); return; }
      const detail = output.filter(line => line.trim()).join("\n") || `git push exited with code ${code}`;
      // The end of the output names the failing check; keep it when the output is long.
      const hookFailed = !remoteRefused;
      const body = (detail.length > 6000 ? "…" + detail.slice(-6000) : detail);
      reject(new PushError(`push failed: ${hookFailed ? "the repository's pre-push hook refused it.\n\n" : ""}${body}`, detail, hookFailed));
    });
  });
}

export class Integration {
  private reconciliationErrors = new Set<string>();
  private progress = new Map<string, PushProgress>();
  /** Each repository's last queued Approve, settled or not; see `inTurn`. */
  private turns = new Map<string, Promise<void>>();
  /** Starts the implementer after a hook-refused outcome has run the normal claim guards. */
  startHookFix?: (op: Operation, hook: HookRefusal) => boolean;
  /** Review records being posted on pull requests Topiary opened; see `reviewRecordsPosted`. */
  private postingRecords = new Set<Promise<void>>();
  /** Non-blocking problems seen while approving, such as an offline fetch. Kept for inspection; also logged. */
  readonly warnings: string[] = [];
  /** Called with "merge" or "pr" when Topiary merges a card into local main or opens or updates its pull request. Used for usage telemetry. */
  onDelivered: (kind: "merge" | "pr") => void = () => {};
  /**
   * Starts a conflict-repair run on a local card; the server sets it to `Worker.start`. Without it a conflict is only
   * recorded on the card for a person. Throws `RunLimitError` when no agent slot is free.
   */
  startConflictRepair?: (card: Card, why: string) => unknown;
  constructor(private board: Board, readonly dataDir: string, private fetchTimeoutMs = 30_000) {}

  /**
   * Runs `work` once every Approve queued earlier on `repo` has finished. Approve waits on Git (commit hooks, the
   * push), and two at once could merge onto the same main tip or push main twice, so each takes its turn.
   */
  private inTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const result = (this.turns.get(repo) ?? Promise.resolve()).then(work);
    const settled = result.then(() => {}, () => {});
    this.turns.set(repo, settled);
    void settled.then(() => { if (this.turns.get(repo) === settled) this.turns.delete(repo); });
    return result;
  }

  /** Approves running or waiting for their turn. A restart waits for them: it would cut the merge or push short. */
  get activeApproves(): number { return this.turns.size; }
  /** Resolves once no Approve is running or waiting, including any queued meanwhile. */
  async drain(): Promise<void> { while (this.turns.size) await Promise.all(this.turns.values()); }

  /** The current or last push of `cardId` to GitHub, or null when Topiary has not pushed it since starting. */
  pushProgress(cardId: string): PushProgress | null { return this.progress.get(cardId) ?? null; }

  /** Runs `work` as a tracked push of `cardId`: steps and push output go to `pushProgress`, and so does the outcome. */
  private async trackPush<T>(cardId: string, work: (step: (name: string) => void, push: (cwd: string, refspec: string, flags?: string[]) => Promise<boolean>) => Promise<T>): Promise<T> {
    const entry: PushProgress = { step: "Starting", log: [], startedAt: new Date().toISOString(), finishedAt: null, error: null };
    this.progress.set(cardId, entry);
    const step = (name: string) => { entry.step = name; };
    const push = (cwd: string, refspec: string, flags?: string[]) => pushBranch(cwd, refspec, (line, replace) => {
      if (replace && entry.log.length) entry.log[entry.log.length - 1] = line; else entry.log.push(line);
      if (entry.log.length > progressLogLines) entry.log.splice(0, entry.log.length - progressLogLines);
    }, { flags });
    try {
      const result = await work(step, push);
      entry.step = "Done";
      return result;
    } catch (error) {
      entry.error = redact(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      entry.finishedAt = new Date().toISOString();
    }
  }

  /** The card's latest reviewed (or, with `allowFailed`, failed) run and its worktree, before any Git check. */
  private reviewedRun(card: Card, allowFailed: boolean) {
    const run = this.board.listRuns(card.id)[0];
    if (!run || !run.worktree || !(card.status === "review" && run.status === "review" ||
      allowFailed && card.status === "failed" && run.status === "failed")) throw new Error("Only a reviewed run can be inspected or approved");
    const repo = card.repo, worktree = join(this.dataDir, "worktrees", card.id);
    if (!existsSync(worktree) || realpathSync.native(worktree) !== realpathSync.native(run.worktree)) throw new Error("Card worktree is missing or has moved");
    return { repo, worktree, run };
  }
  private location(card: Card, allowFailed = false) {
    const found = this.reviewedRun(card, allowFailed), { repo, worktree } = found;
    const problem = worktreeProblem({
      repoTop: git("integration.location.repo-top", repo, ...worktreeArgs.top), worktreeTop: git("integration.location.worktree-top", worktree, ...worktreeArgs.top),
      repoCommon: git("integration.location.repo-common", repo, ...worktreeArgs.common), worktreeCommon: git("integration.location.worktree-common", worktree, ...worktreeArgs.common),
      branch: git("integration.location.branch", worktree, ...worktreeArgs.branch), unmerged: git("integration.location.unmerged", worktree, ...worktreeArgs.unmerged),
    }, repo, worktree, card.id);
    if (problem) throw new Error(problem);
    return found;
  }
  /** `location` without blocking the event loop. */
  private async locationAsync(card: Card, allowFailed = false) {
    const found = this.reviewedRun(card, allowFailed), { repo, worktree } = found;
    const [repoTop, worktreeTop, repoCommon, worktreeCommon, branch, unmerged] = await Promise.all([
      readGit(repo, ...worktreeArgs.top), readGit(worktree, ...worktreeArgs.top), readGit(repo, ...worktreeArgs.common),
      readGit(worktree, ...worktreeArgs.common), readGit(worktree, ...worktreeArgs.branch), readGit(worktree, ...worktreeArgs.unmerged)]);
    const problem = worktreeProblem({ repoTop, worktreeTop, repoCommon, worktreeCommon, branch, unmerged }, repo, worktree, card.id);
    if (problem) throw new Error(problem);
    return found;
  }


  /**
   * The main a card's diff is measured from: origin/main on a pull-request board, where cards start and are brought up
   * to date, and local main otherwise or before origin/main was ever fetched. Local main can lag origin/main, or hold
   * changes nobody pushed, so on a pull-request board it would count upstream commits as the card's work.
   */
  private mainTip(repo: string): string {
    if (this.board.integrationFor(repo) === "github-pr") try { return git("integration.mainTip.origin-main", repo, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"); } catch { /* Never fetched. */ }
    return git("integration.mainTip.main", repo, "rev-parse", "main");
  }
  /** `summary.main` pins the main the diff is measured from (see `mainTip`), as an agent review does. */
  private snapshot(card: Card, includeFiles: boolean, summary?: { measureChars: boolean; main?: string }) {
    const { repo, worktree, run } = this.location(card);
    // The fingerprint keys on the merge base, not the branch tip: committing the reviewed work (as opening a PR
    // does) moves HEAD without changing the tree, and must not mark the loaded diff stale. It leaves out main's tip:
    // the diff shown is base to tree, which another card merging does not change. Approve merges with the main of that
    // moment, and refuses if main moves while it does.
    const main = summary?.main ?? this.mainTip(repo), branch = git("integration.snapshot.head", worktree, "rev-parse", "HEAD");
    const base = git("integration.snapshot.merge-base", worktree, "merge-base", main, branch);
    const temp = mkdtempSync(join(tmpdir(), "topiary-review-"));
    try {
      const index = join(temp, "index");
      // Seed from the worktree's own index: its stat cache lets `add -A` rehash only changed files.
      // A fresh read-tree makes git rehash the whole tree (about 0.5s on a 3 GB worktree).
      try {
        const source = resolve(worktree, git("integration.snapshot.index-path", worktree, "rev-parse", "--git-path", "index"));
        copyFileSync(source, index);
        // Git decides whether an entry is "racily clean" by comparing file times with the index file's own
        // time, so the copy must keep the original's, or a same-second edit could be missed.
        const { atime, mtime } = statSync(source);
        utimesSync(index, atime, mtime);
      }
      catch { gitCommand("integration.snapshot.read-tree", worktree, ["read-tree", "HEAD"], index); }
      gitCommand("integration.snapshot.add", worktree, ["add", "-A"], index);
      const tree = gitCommand("integration.snapshot.write-tree", worktree, ["write-tree"], index);
      const { fingerprint, work } = reviewIdentity(run.id, base, tree);
      // The run, the tree and the base the diff is taken from. Main moving on keeps the base; a branch moved onto another
      // base does not, since the same tree on a new base is a different diff (it can delete what the new base added).
      if (!includeFiles && !summary) return { fingerprint, work, base, tree, main, files: [] as ReviewDiff["files"], paths: [] as string[], patchChars: null as number | null, unsupported: false };
      // Plumbing, like the patches below, so `diff.orderFile` cannot order the two lists differently.
      const paths = gitCommand("integration.snapshot.diff-names", worktree, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, tree], undefined, true).split("\0").filter(Boolean);
      if (summary) {
        let patchChars: number | null = null;
        // A diff too big for the buffer counts as infinitely large, so a board's size limit still catches it.
        if (summary.measureChars && paths.length) {
          try { patchChars = gitCommand("integration.snapshot.diff-size", worktree, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", base, tree], undefined, true, 512 * 1024 * 1024).length; }
          catch { patchChars = Number.POSITIVE_INFINITY; }
        }
        // Binary files, symlinks and submodules need a person; modes and numstat show them without reading patches.
        const raw = paths.length ? gitCommand("integration.snapshot.diff-stat", worktree, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--numstat", "--no-color", base, tree], undefined, true) : "";
        const unsupported = /^:(120000|160000) |^:\d+ (120000|160000) |^-\t-\t/m.test(raw);
        return { fingerprint, work, base, tree, main, files: [] as ReviewDiff["files"], paths, patchChars, unsupported };
      }
      // One diff for every file, split at each header. Git is stopped once it prints past the budget, so patches beyond it
      // are never read; the files they belong to are listed with no patch. Plumbing `diff-tree` ignores `diff.submodule`,
      // `diff.noprefix` and the like, so every section starts with the `diff --git` line for its path. A file whose type
      // changed (a symlink replaced by a file, say) has two sections in a row, a deletion and an addition, under one path.
      let output = "", cut = false;
      if (paths.length) {
        const args = ["-c", "core.quotePath=false", "diff-tree", "-p", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", base, tree];
        try { output = gitCommand("integration.snapshot.diff-patches", worktree, args, undefined, true, reviewPatchBudget); }
        catch (error) { if (!(error instanceof GitOutputTooLarge)) throw error; output = error.partial; cut = true; }
      }
      // Only a header at the start of an LF-delimited line starts a section; content lines all carry a prefix, and other
      // line breaks such as U+2028 are content.
      const sections = output ? output.replace(/\n$/, "").split(/\n(?=diff --git )/) : [];
      const partial = cut ? sections.pop() : undefined; // Cut short where Git stopped.
      // A file's patch is every section in a row whose header names it, in path order. It is shown only whole and when it
      // fits what is left of the budget in bytes (Git can print a little past the buffer before Node stops it). The rest
      // of the files get no patch.
      const patches: string[] = [];
      let next = 0, left = reviewPatchBudget;
      for (const path of paths) {
        const header = `${patchHeader(path)}\n`;
        let end = next;
        while (end < sections.length && sections[end].startsWith(header)) end++;
        const patch = sections.slice(next, end).join("\n");
        if (end === next || (left -= Buffer.byteLength(patch)) < 0) break;
        patches.push(patch);
        next = end;
      }
      // After a cut, the last file read may have more sections past where Git stopped, unless the cut one's whole header
      // line names another file.
      const last = `${patchHeader(paths[patches.length - 1] ?? "")}\n`;
      if (partial !== undefined && next === sections.length && (!partial.includes("\n") || partial.startsWith(last))) patches.pop();
      const files = paths.map((path, i) => ({ path, patch: patches[i] ?? null }));
      return { fingerprint, work, base, tree, main, files, paths, patchChars: null as number | null, unsupported: false };
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }

  // Git refuses a fast-forward that would overwrite uncommitted edits at the repository root. Name the overlap
  // before approval starts so it fails early and clearly instead of as a raw "merge failed" after verification.
  private localConflicts(rootStatus: string, worktree: string, work: { base: string; tree: string }): string[] {
    const fields = rootStatus.split("\0");
    const dirty: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i];
      if (entry.length < 4) continue;
      dirty.push(entry.slice(3));
      if (entry[0] === "R" || entry[0] === "C") dirty.push(fields[++i]); // Renames and copies carry their source path next.
    }
    if (!dirty.length) return [];
    const changed = gitCommand("integration.localConflicts.diff", worktree, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", work.base, work.tree], undefined, true).split("\0").filter(Boolean);
    const overlaps = (a: string, b: string) => a === b || a.startsWith(b.endsWith("/") ? b : b + "/") || b.startsWith(a.endsWith("/") ? a : a + "/");
    return [...new Set(dirty.filter(path => changed.some(file => overlaps(path, file))))];
  }

  /**
   * `snapshot` without files, off the event loop: `git add -A` runs the repository's clean filters and `fsmonitor`
   * for as long as they take. Approve reads the work this way.
   */
  private async workState(card: Card) {
    const { repo, worktree, run } = await this.locationAsync(card);
    const [main, head] = await Promise.all([readGit(repo, "rev-parse", "main"), readGit(worktree, "rev-parse", "HEAD")]);
    const base = await readGit(worktree, "merge-base", main, head);
    const temp = mkdtempSync(join(tmpdir(), "topiary-review-"));
    try {
      const tree = await workTree(worktree, join(temp, "index"));
      return { ...reviewIdentity(run.id, base, tree), base, tree, main };
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }

  // Cheap staleness check: the fingerprint alone, without building any patches.
  reviewFingerprint(card: Card): string { return this.snapshot(card, false).fingerprint; }

  /**
   * The card's latest agent review when it stopped without a verdict (see `Board.reviewAgainJob`) and the work is
   * unchanged since, so another review sees exactly what it did. Git runs only for such a card.
   */
  async reviewAgainJob(card: Card): Promise<AutoReviewJob | undefined> {
    const job = this.board.reviewAgainJob(card.id);
    if (!job) return undefined;
    try {
      const { repo, worktree, run } = await this.locationAsync(card);
      let main = "main";
      if (this.board.integrationFor(repo) === "github-pr") try { main = await readGit(repo, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"); } catch { /* Never fetched. */ }
      const tip = await readGit(repo, "rev-parse", main), base = await readGit(worktree, "merge-base", tip, "HEAD");
      if (base !== tip) return undefined; // Catching up before review would change the work this retry is for.
      const temp = mkdtempSync(join(tmpdir(), "topiary-review-"));
      try {
        const tree = await workTree(worktree, join(temp, "index"));
        const { fingerprint } = reviewIdentity(run.id, base, tree), current = this.board.reviewAgainJob(card.id);
        return current?.runId === run.id && current.fingerprint === fingerprint ? current : undefined;
      } finally { rmSync(temp, { recursive: true, force: true }); }
    }
    catch { return undefined; } // A missing or moved worktree has nothing to review.
  }
  /** Review again: queues `reviewAgainJob`'s run for another agent review and returns the card, or throws when it no longer may. */
  async reviewAgain(card: Card): Promise<Card> {
    this.board.reviewAgain(card.id, (await this.reviewAgainJob(card))?.runId ?? "");
    return this.board.getCard(card.id)!;
  }

  /** The fingerprint and the work it covers (run, tree and diff base), from one snapshot. */
  reviewState(card: Card): { fingerprint: string; work: string } {
    const { fingerprint, work } = this.snapshot(card, false);
    return { fingerprint, work };
  }

  /** The paths that differ between two `work` values, to say what changed. Empty when the run changed or Git cannot tell. */
  workChanges(card: Card, before: string, after: string): string[] {
    const [run, from] = before.split(":"), [nextRun, to] = after.split(":");
    if (run !== nextRun || !from || !to) return [];
    try { return gitCommand("integration.workChanges.diff", this.location(card).worktree, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, to], undefined, true).split("\0").filter(Boolean); }
    catch { return []; }
  }

  /**
   * What the pull request drafter reads: a `path (+added -removed)` line per changed file and the first `chars`
   * characters of the patch, which `review`'s display budget does not limit.
   */
  async draftDiff(card: Card, chars: number): Promise<DraftDiff> {
    const { base, tree } = this.snapshot(card, false), { worktree } = this.reviewedRun(card, false);
    const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", base, tree];
    const numstat = gitCommand("integration.draftDiff.numstat", worktree, [...diffArgs, "--numstat", "-z"], undefined, true);
    // With -z and no renames, each file is `added\tremoved\tpath\0`; a binary file counts `-` for both.
    const files = numstat.split("\0").filter(Boolean).map(record => {
      const [added, removed, ...path] = record.split("\t");
      return added === "-" ? `${path.join("\t")} (binary)` : `${path.join("\t")} (+${added} -${removed})`;
    });
    const { text, truncated } = await gitHeadAsync(worktree, diffArgs, chars);
    return { files, patch: text, truncated };
  }

  /**
   * Changed paths, and the full patch size when `measureChars`, measured from `main` (see `mainTip`) when given.
   */
  reviewSummary(card: Card, measureChars: boolean, main?: string): ReviewSummary {
    const { fingerprint, work, paths, patchChars, unsupported, tree, base } = this.snapshot(card, false, { measureChars, main });
    return { fingerprint, work, paths, patchChars, unsupported, base, tree };
  }

  /**
   * The card's merge base with the main Topiary brings it up to date with (see `updateDependent`): origin/main on a
   * pull-request board, local main otherwise. Local main can lag origin/main there and would hide that main moved.
   */
  private ownBase(card: Card): string {
    const ref = this.board.integrationFor(card.repo) === "github-pr" ? "refs/remotes/origin/main" : "refs/heads/main";
    return git("integration.reviewState.merge-base", this.reviewedRun(card, false).worktree, "merge-base", ref, "HEAD");
  }

  /**
   * Whether the card differs from `reviewed` (a `ReviewSummary`'s base and tree) only by main moving under it: its
   * merge base moved, and the reviewed tree carried onto the new one by a clean three-way merge is the current tree.
   * Any edit to the card's own changes, whitespace included, fails this, and so does a merge Git cannot make cleanly.
   */
  onlyMainMoved(card: Card, reviewed: { base: string; tree: string }): { fingerprint: string; onlyMainMoved: boolean } {
    const { fingerprint, tree } = this.snapshot(card, false), base = this.ownBase(card);
    if (!reviewed.base || base === reviewed.base) return { fingerprint, onlyMainMoved: false };
    let carried = "";
    // Exit 1 is a conflict, and a reviewed tree Git has since pruned fails too; either way it is not only main.
    try { carried = gitCommand("integration.reviewState.merge-tree", this.reviewedRun(card, false).worktree, ["merge-tree", "--write-tree", `--merge-base=${reviewed.base}`, base, reviewed.tree]).split("\n")[0]; }
    catch { /* See above. */ }
    return { fingerprint, onlyMainMoved: carried === tree };
  }

  /** Notes how many files the card's reviewed run changes, so Review tiles can say Approve or Accept report. Best effort. */
  recordChangedFiles(card: Card): void {
    const run = this.board.listRuns(card.id)[0];
    if (card.status !== "review" || run?.status !== "review") return;
    try { this.board.recordChangedFiles(run.id, this.reviewSummary(card, false).paths.length); } catch { /* The tile just stays unlabeled. */ }
  }

  review(card: Card): Pick<ReviewDiff, "fingerprint" | "files"> {
    const { fingerprint, files } = this.snapshot(card, true);
    return { fingerprint, files };
  }
  /** The review as the card dialog reads it, with where the card's open pull request stands against that work. */
  async reviewWithPullRequest(card: Card, includeFiles: boolean): Promise<ReviewDiff> {
    const { fingerprint, files, tree } = this.snapshot(card, includeFiles);
    return { fingerprint, files, pullRequestHead: await this.pullRequestHead(card, tree) };
  }
  /** What Approve would find on the card's branch: see `remoteBranchState`, which decides again after a fetch. */
  private async pullRequestHead(card: Card, tree: string): Promise<PullRequestHead | null> {
    const pr = this.board.pullRequestHead(card.id);
    if (!pr) return null;
    try {
      const { worktree } = this.location(card);
      const [head, headTree] = (await readGit(worktree, "rev-parse", "HEAD", "HEAD^{tree}")).split("\n");
      if (head === pr) return headTree === tree ? "same" : "lacks";
      // Someone else's push that was never fetched has no commit here, so Git cannot say what it holds.
      await readGit(worktree, "cat-file", "-e", `${pr}^{commit}`);
      return await isAncestorAsync(worktree, pr, head) ? "lacks" : "ahead";
    } catch { return null; }
  }

  // A merge parent proves the branch was deliberately integrated. An old, unchanged
  // branch tip being an ancestor of main does not. Do not count an "ours" merge
  // whose result tree is identical to its first parent.
  private reconciling: Promise<void> | null = null;
  /**
   * Marks cards whose work someone merged into local main outside Topiary. Runs on the auto-review timer with async
   * Git, so it never stalls the server; a call while one is still running waits for that one instead of starting another.
   */
  reconcileExternallyMerged(): Promise<void> {
    this.reconciling ??= this.reconcile().finally(() => { this.reconciling = null; });
    return this.reconciling;
  }
  private async reconcile(): Promise<void> {
    for (const { card } of this.board.listExternalMergeCandidates()) {
      try {
        const { repo, worktree, run } = await this.locationAsync(card, true);
        const status = () => gitCommandAsync(worktree, ["status", "--porcelain", "-z", "--untracked-files=all"], true);
        if (await status() || await readGit(worktree, "ls-files", "-u")) continue;
        const candidate = await readGit(worktree, "rev-parse", "HEAD");
        if (!await isAncestorAsync(repo, candidate, "main")) continue;
        const main = await readGit(repo, "rev-parse", "main");
        const merges = (await readGit(repo, "rev-list", "--first-parent", "--parents", "--merges", `${candidate}..${main}`)).split("\n").filter(Boolean).map(line => line.split(" "));
        let merged: string[] | undefined;
        for (const [merge, firstParent, ...others] of merges) {
          if (others.includes(candidate) && await readGit(repo, "rev-parse", `${merge}^{tree}`) !== await readGit(repo, "rev-parse", `${firstParent}^{tree}`)) { merged = [merge, firstParent, ...others]; break; }
        }
        if (!merged || await readGit(repo, "rev-parse", "main") !== main || await readGit(worktree, "rev-parse", "HEAD") !== candidate || await status()) continue;
        // Git ran while the card could change; record only if it is still a candidate.
        if (!this.board.listExternalMergeCandidates().some(item => item.card.id === card.id)) continue;
        this.board.recordExternalIntegration(card.id, run.id, candidate, merged[0]);
        this.reconciliationErrors.delete(card.id);
        this.afterMerge(card.id);
        console.log(`Reconciled externally merged card ${card.id} at ${merged[0]}`);
      } catch (error) {
        // Git worktrees can disappear independently of Topiary. Leave ambiguous cards unchanged.
        if (!this.reconciliationErrors.has(card.id)) console.error(`Could not reconcile card ${card.id}: ${String(error)}`);
        this.reconciliationErrors.add(card.id);
      }
    }
  }


  private dependentUpdates: Promise<unknown> = Promise.resolve();
  /**
   * After `parentId` merges (Approve, its pull request, or by hand), brings every Review card that depends on it up to
   * date with main, so it does not conflict later. Updates run one at a time, queued behind earlier ones.
   */
  updateDependents(parentId: string): Promise<DependentUpdate[]> { return this.queueDependentWork(() => this.updateDependentsNow(parentId)); }
  /**
   * Retries the updates deferred because the card was busy when its parent merged (see `updateDependent`), for cards
   * that are back in Review and free. The auto-review tick calls it before starting reviews, so a card's next review
   * sees current main.
   */
  retryDeferredDependents(): Promise<DependentUpdate[]> { return this.queueDependentWork(() => this.retryDeferredNow()); }
  private queueDependentWork(work: () => Promise<DependentUpdate[]>): Promise<DependentUpdate[]> {
    const next = this.dependentUpdates.then(work);
    this.dependentUpdates = next.catch(() => {});
    return next;
  }
  /** Resolves once every dependent update queued so far has finished. */
  async dependentUpdatesSettled(): Promise<void> { await this.dependentUpdates; }
  /**
   * After `parentId` merged into local main, checks every Review card against the new main (see
   * `checkReviewConflicts`), then brings its dependents up to date. Started without waiting; a merge never fails
   * because another card could not follow.
   */
  private afterMerge(parentId: string) {
    const repo = this.board.getCard(parentId)?.repo;
    if (!repo || !this.board.listCards(repo).some(card => card.status === "review")) return;
    // Conflicts first, so a conflicting dependent goes to its repair instead of only being marked conflicting.
    this.queueDependentWork(async () => { await this.checkReviewConflicts(repo); return this.updateDependentsNow(parentId); })
      .catch(error => console.error(`Could not update the cards that depend on ${parentId}: ${String(error)}`));
  }
  /** GitHub sync fast-forwarded local main: checks the board's Review cards against it when the board merges locally. */
  async mainMoved(repo: string): Promise<void> { await this.queueDependentWork(async () => { await this.checkReviewConflicts(repo); return []; }); }
  private async updateDependentsNow(parentId: string): Promise<DependentUpdate[]> {
    const parent = this.board.getCard(parentId);
    if (!parent) return [];
    const results: DependentUpdate[] = [];
    for (const ref of this.board.listDependencies(parentId).dependents) {
      const card = this.board.getCard(ref.id);
      if (card?.status === "review") results.push(await this.updateDependentNoted(card, parent));
    }
    return results;
  }
  private async retryDeferredNow(): Promise<DependentUpdate[]> {
    // Conflict checks first, for the same reason as in `afterMerge`. A card that was sent back keeps waiting.
    for (const cardId of this.board.listDeferredConflictChecks()) {
      const card = this.board.getCard(cardId);
      if (!card || card.status === "done" || card.status === "archived" || this.board.integrationFor(card.repo) !== "local") this.board.clearDeferredConflictCheck(cardId);
      else if (card.status === "review") {
        try { await this.checkReviewConflict(card, await readGit(card.repo, "rev-parse", "--verify", "refs/heads/main")); }
        catch (error) { console.error(`Could not check card ${card.id} against main: ${String(error)}`); }
      }
    }
    const results: DependentUpdate[] = [];
    for (const { cardId, parentId } of this.board.listDeferredDependentUpdates()) {
      const card = this.board.getCard(cardId), parent = this.board.getCard(parentId);
      // A card that was sent back keeps waiting until its next run reaches Review.
      if (!card || !parent || card.status === "done" || card.status === "archived") this.board.clearDeferredDependentUpdate(cardId);
      else if (card.status === "review") results.push(await this.updateDependentNoted(card, parent));
    }
    return results;
  }
  /** `updateDependent`, with what happened noted on the card. Anything but a deferral settles a waiting update. */
  private async updateDependentNoted(card: Card, parent: Card): Promise<DependentUpdate> {
    let result: DependentUpdate;
    try { result = await this.updateDependent(card, parent); }
    catch (error) {
      const message = error instanceof CatchUpGitError ? `${error.message}: ${redact(error.detail).slice(0, 1000)}` : error instanceof Error ? error.message : String(error);
      result = { cardId: card.id, outcome: "skipped", detail: `Topiary could not bring this card up to date after "${parent.title}" merged: ${message}` };
    }
    if (result.outcome !== "deferred") this.board.clearDeferredDependentUpdate(card.id);
    if (result.outcome !== "current" && result.detail) this.board.noteCard(card.id, result.detail);
    return result;
  }
  /**
   * Merges current main into one dependent card's worktree (`planCatchUp`, then `applyCatchUpAsync`), keeping its uncommitted work
   * uncommitted. Review worktrees usually hold the agent's work as uncommitted changes, which a plain rebase or merge
   * would refuse. A conflict records the usual merge failure and changes nothing. The write holds the card's worktree
   * slot (L27, P12), so a claim, Approve or push waits for it, and the update defers while anything else holds the slot.
   */
  private async updateDependent(card: Card, parent: Card): Promise<DependentUpdate> {
    const result = (outcome: DependentUpdate["outcome"], detail: string): DependentUpdate => ({ cardId: card.id, outcome, detail });
    const after = `after "${parent.title}" merged`;
    const run = this.board.listRuns(card.id)[0];
    if (run?.status !== "review") return result("current", "");
    // GitHub already tests an open pull request against main, and Topiary sends its conflicts back from there.
    if (card.prState === "OPEN" || card.prOverrideUrl) return result("current", "");
    const busy = () => this.board.approvalPending(card.id) ? "an approval is in progress" :
      this.board.worktreeHeld(card.id) ? "a push or worktree check is in progress" :
      this.board.getAutoReviewJob(run.id)?.state === "running" ? "an agent review is in progress" : "";
    // Its worktree is in use. It is brought up to date once that finishes; see `retryDeferredDependents`.
    const defer = () => {
      const why = busy();
      return result("deferred", this.board.deferDependentUpdate(card.id, parent.id) ? `Not brought up to date with main ${after} yet: ${why}. Topiary updates it once that finishes` : "");
    };
    if (busy()) return defer();
    const { repo, worktree } = await this.locationAsync(card);
    const prMode = this.board.integrationFor(card.repo) === "github-pr";
    const mainName = prMode ? "origin/main" : "main", cardRef = `topiary/${card.id}`;
    const main = await readGit(repo, "rev-parse", "--verify", prMode ? "refs/remotes/origin/main" : "refs/heads/main");
    const planned = await planCatchUp(worktree, main, cardRef);
    if (planned.outcome === "current") return result("current", "");
    if (planned.outcome === "blocked") return result("skipped", `Not brought up to date with main ${after}: ${planned.reason}`);
    if (planned.outcome === "conflict") {
      if (this.board.getCard(card.id)?.status !== "review" || this.board.listRuns(card.id)[0]?.id !== run.id) return result("skipped", "The card changed during the check");
      if (busy()) return defer();
      const details = `Bringing the card up to date with ${mainName} (${main.slice(0, 12)}) ${after} ${planned.what} ${planned.files.join(", ")}. Topiary changed nothing in the card worktree.`;
      this.board.recordMergeFailure(card.id, planned.files, details);
      return result("conflict", `${details} Choose Fix conflict with Pi, or resolve it yourself`);
    }
    let merged: boolean;
    try {
      // The start rechecks the card, its run, any approval and agent review in the transaction that takes the slot.
      let op: Operation;
      try { op = this.board.lifecycle.begin(card.id, "dependent-update", { runId: run.id }); }
      catch (error) {
        if (!(error instanceof LifecycleRefusal)) throw error;
        return error.wait || this.board.worktreeHeld(card.id) ? defer() : result("skipped", `Not brought up to date with main ${after}: ${error.message}`);
      }
      try { merged = await applyCatchUpAsync(planned.plan, [`Merge ${mainName} into ${cardRef}`, `${parent.title} (${parent.id}) merged; Topiary brought this card up to date.`], `topiary: update onto ${mainName} ${after}`); }
      finally { this.board.lifecycle.end(op); }
    } catch (error) {
      if (error instanceof CatchUpChanged) return result("skipped", `Not brought up to date with main ${after}: ${error.message}`);
      throw error;
    } finally { planned.plan.dispose(); }
    this.board.clearMergeFailure(card.id);
    const requeued = this.board.requeueAutoReview(card.id, run.id);
    return result("updated", `Brought up to date with ${mainName} (${main.slice(0, 12)}) ${after}${merged ? ", with a merge commit on the card branch" : ""}.${requeued ? " Agent review is queued again on the result." : " Refresh the diff to review it against the new main."}`);
  }

  /**
   * After main moves on a local board, merges every Review card's work with the new main on Git objects alone
   * (`merge-tree`), so a conflict is found and repaired before Approve rather than at it. Nothing in a card worktree
   * changes, so a card that merges cleanly keeps its review. A card with an approval or agent review in progress is
   * checked once that finishes (see `retryDeferredNow`); one with feedback waiting for a run is skipped.
   */
  private async checkReviewConflicts(repo: string): Promise<void> {
    if (this.board.integrationFor(repo) !== "local") return;
    const main = await readGit(repo, "rev-parse", "--verify", "refs/heads/main");
    for (const card of this.board.listCards(repo).filter(item => item.status === "review")) {
      try { await this.checkReviewConflict(card, main); }
      catch (error) { console.error(`Could not check card ${card.id} against main: ${String(error)}`); }
    }
  }
  private async checkReviewConflict(card: Card, main: string): Promise<void> {
    const run = this.board.listRuns(card.id)[0];
    if (run?.status !== "review") return;
    const busy = () => this.board.worktreeHeld(card.id) || this.board.approvalPending(card.id) || this.board.getAutoReviewJob(run.id)?.state === "running";
    // Its worktree is in use: the auto-review tick checks it against the main of that moment once it is free.
    if (busy()) { this.board.deferConflictCheck(card.id); return; }
    this.board.clearDeferredConflictCheck(card.id);
    if (card.prState === "OPEN" || card.prOverrideUrl || this.board.getCiFeedback(card.id)) return;
    const { worktree } = await this.locationAsync(card);
    const head = await readGit(worktree, "rev-parse", "HEAD");
    if (await isAncestorAsync(worktree, main, head)) return;
    const temp = mkdtempSync(join(tmpdir(), "topiary-conflict-check-"));
    try {
      const work = await workTree(worktree, join(temp, "index"));
      const { conflicts } = await mergeTreeAsync(worktree, [`--merge-base=${await readGit(worktree, "merge-base", head, main)}`, work, main]);
      if (!conflicts.length) return;
      // Git ran while the card could change; act only on the same Review run.
      if (this.board.getCard(card.id)?.status !== "review" || this.board.listRuns(card.id)[0]?.id !== run.id || this.board.getCiFeedback(card.id)) return;
      if (busy()) { this.board.deferConflictCheck(card.id); return; }
      // The work as a commit on the branch tip, so a repair can be measured against it like an approved commit.
      const candidate = git("integration.checkReviewConflict.commit-tree", worktree, ...commitIdentityArgs(worktree), "commit-tree", work, "-p", head, "-m", `Topiary card ${card.id}: work in Review`);
      this.recordConflict(card, { candidate, key: work, files: conflicts,
        details: `Merging this card's work with main (${main.slice(0, 12)}) would conflict in ${conflicts.join(", ")}. Topiary found it after another card merged and changed nothing in the card worktree.` });
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }

  /**
   * A local card's work conflicts with main, found at Approve or by `checkReviewConflicts`. Like a pull request's
   * conflict (`GitHubSync.sendBackConflict`), it goes to an automatic repair run: the same `conflictRepairs` count, its own
   * limit (`loopGuards.localConflictRepairs`), a ciFix=2 run, and a wait for a free agent slot. `key` (the work's tree) is sent once, so a repair that left
   * the work as it was is not tried again. Out of rounds, already tried, or with no way to start runs, the conflict
   * stays on the card for a person. `candidate` is the work as a commit, for `mergeRepairedConflict`.
   */
  private recordConflict(card: Card, { candidate, key, files, details }: { candidate: string; key: string; files: string[]; details: string }): void {
    const fresh = this.board.getCard(card.id) ?? card;
    // Recorded once: logging a conflict the card already shows again would bring back a dismissed hotspot.
    const keep = () => { if (this.board.getMergeFailure(card.id)?.files.join("\0") !== files.join("\0")) this.board.recordMergeFailure(card.id, files, details); };
    if (!this.startConflictRepair || fresh.conflictRepairKey === key || fresh.conflictRepairKey === `${key}!`) return keep();
    if (fresh.conflictRepairs >= loopGuards.localConflictRepairs) {
      this.board.markConflictHandled(card.id, `${key}!`);
      this.board.recordMergeFailure(card.id, files, details);
      this.board.noteCard(card.id, `The card conflicts with main in ${files.join(", ")}. Topiary stopped repairing it automatically after ${loopGuards.localConflictRepairs} repairs; choose Fix conflict with Pi, or resolve it yourself.`);
      return;
    }
    this.board.recordConflictRepair(card.id, key, candidate, files, details);
    this.board.recordRepairMerge(card.id, candidate, files);
    const why = `to repair its conflict with main automatically (repair ${fresh.conflictRepairs + 1} of ${loopGuards.localConflictRepairs})`;
    try { this.startConflictRepair(this.board.getCard(card.id)!, why); }
    catch (error) {
      if (error instanceof RunLimitError) {
        this.board.queueStart(card.id, "conflict-repair", { why });
        this.board.noteCard(card.id, `The card conflicts with main in ${files.join(", ")}. Its automatic repair starts when an agent slot is free (${error.message}).`);
        return;
      }
      this.board.noteCard(card.id, `Topiary could not start the automatic conflict repair: ${error instanceof Error ? error.message : String(error)}. Choose Fix conflict with Pi, or resolve it yourself.`);
    }
  }

  /**
   * The agent reviewer approved a local card's latest run, with `fingerprint`. When that run is the one `recordConflict`
   * started to repair the card's conflict, the reviewer listed no checks for a person, and `blocker` (asked right
   * before the merge) gives no reason to stop, it merges into local main as Approve does, with no second Approve. The
   * merge Approve prepares must differ from the original candidate merged with the same main tip only in files that
   * conflicted, or main is left alone. Otherwise the card waits in Review and its history says why. Returns the Done
   * card, or null.
   */
  async mergeRepairedConflict(card: Card, fingerprint: string, humanChecks: string[], blocker: () => string): Promise<Card | null> {
    const record = this.board.takeRepairMerge(card.id), run = this.board.listRuns(card.id)[0];
    if (!record || !run || record.runId !== run.id || run.ciFix !== 2) return null;
    const wait = (why: string) => { this.board.noteCard(card.id, `The agent reviewer approved the automatic conflict repair, but ${why}, so it waits in Review for your Approve`); return null; };
    if (humanChecks.length) return wait("it listed checks only a person can do");
    const blocked = blocker();
    if (blocked) return wait(blocked);
    const conflicted = new Set(record.files);
    // Measured on what would land: Git can carry a repair's edits into paths main renamed since the conflict.
    // `merge-tree` runs any merge driver the repository configures, so it runs off the event loop.
    const outsideConflicts = async (merged: string, main: string) => {
      const expected = (await mergeTreeAsync(card.repo, [record.candidate, main])).tree;
      const outside = (await gitCommandAsync(card.repo, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", expected, merged], true)).split("\0").filter(path => path && !conflicted.has(path));
      return outside.length ? `it also changed ${outside.slice(0, 10).join(", ")}${outside.length > 10 ? ", …" : ""}, which did not conflict` : "";
    };
    try {
      // `blocker` is asked again right before main moves: the settings can change while the merge waits on Git.
      const done = await this.approve(this.board.getCard(card.id)!, fingerprint, { check: outsideConflicts, blocker });
      this.board.noteCard(card.id, `Merged into local main without another Approve: the agent reviewer approved the automatic conflict repair, which changed only files that conflicted (${record.files.join(", ")})`);
      return done;
    } catch (error) {
      // A new conflict has already gone to `recordConflict`: another repair round, or a person.
      if (error instanceof IntegrationConflictError) return null;
      return wait(error instanceof MergeCheckError ? error.message : `Topiary could not merge it: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  withdraw(card: Card): Card {
    if (this.board.held(card.id)) throw new Error("Approve is still merging this card; wait for it to finish");
    const approval = this.board.getApproval(card.id);
    if (card.status !== "review" || !approval) throw new Error("No pending approval to withdraw");
    if (approval.preparedHead && isAncestor("integration.withdraw.is-ancestor", card.repo, approval.preparedHead, "main")) throw new Error("This approval reached main; inspect it before withdrawing");
    this.board.cancelApproval(card.id, approval.runId, true);
    return this.board.getCard(card.id)!;
  }

  /**
   * Approve on a github-pr board: commit the reviewed work on `topiary/<id>`, push that branch to origin, and open
   * a PR (or reuse the open one). Nothing merges locally; the card stays in Review until the PR merges on GitHub.
   * The operator's Approve (or, with auto-review on, the agent reviewer's approval) authorizes the push; the
   * implementing agent itself never pushes.
   * `draft` is the title and body the operator approved; without it the card title and body are used. A new PR's
   * title must pass the repository's semantic-PR check, when it has one, before anything is pushed.
   * `pushedBy` says who authorized the push, for the PR comment: the operator's Approve, an automatic CI fix, or
   * the agent reviewer's approval on a board with auto-review on. Only "operator" means a person reviewed it.
   * `prechecked` waits for the hook check that started when the run reached Review (see `checkHooks`) and returns
   * the commit whose pre-push hook passed, or null; pushing exactly that commit skips the hook.
   * `handoff` puts the agent reviewer's findings first in a new PR or in a comment on an existing one.
   */
  async openPullRequest(card: Card, reviewedFingerprint: string, github: GitHub, draft?: { title: string; body: string }, pushedBy: PushSource = "operator", prechecked?: () => Promise<string | null>, handoff?: string): Promise<Card> {
    const runId = this.board.listRuns(card.id)[0]?.id;
    // Drop any queued check and capture the result of a running one before taking the push slot.
    // The start revalidates the run after waiting; taking the slot before prechecked would deadlock.
    const passed = prechecked ? await prechecked() : null;
    const input = { runId, source: pushedBy };
    const op = this.board.lifecycle.holdKind(card.id)
      ? await this.board.lifecycle.beginWhenFree(card.id, "push", input)
      : this.board.lifecycle.begin(card.id, "push", input);
    /** Posts the review record of a pull request this opened, after the hold ends. */
    let publish: (() => Promise<void>) | undefined;
    const open = () => this.trackPush(card.id, async (step, push) => {
      card = this.board.getCard(card.id)!;
      const repoBoard = this.board.boardForRepo(card.repo)!;
      const slug = boardGithubRepo(repoBoard);
      step("Checking GitHub access");
      await github.check();
      const { repo, worktree, run } = this.location(card);
      if (this.board.hasRequestedChanges(card.id, run.id)) throw new Error("Changes requested; review a new attempt before approving");
      if (this.board.hasDraftReviewComments(card.id, run.id)) throw new Error("Submit or remove draft review comments before approving");
      const inspected = this.snapshot(card, false);
      if (!reviewedFingerprint || inspected.fingerprint !== reviewedFingerprint) throw new ReviewedWorkChanged("Work changed since review; refresh the diff before approving");
      const branch = `topiary/${card.id}`;
      // An open PR keeps its title and body; only a new one must pass the repository's title check.
      const existing = await github.findByBranch(slug, branch);
      const hasOpenPr = existing?.state === "OPEN";
      const merged = this.unsettledMerge(op, existing);
      if (merged) throw new Error(`Pull request #${merged} has merged, so Topiary pushed nothing and opened no other; GitHub sync settles the card`);
      // Only Approve replaces a pull request that closed, which sync may not have recorded yet (a run was going).
      if (pushedBy === "auto-pull-request" && existing && !hasOpenPr) throw new Error(`Pull request #${existing.number} is ${existing.state.toLowerCase()}, so Topiary did not open another on its own`);
      const title = draft ? pullRequestTitle(draft.title) : cardTitle(card);
      // Fetched before the title check, which reads a title policy file from origin/main as the PR's base will have it.
      step("Fetching origin");
      await fetchOrigin(repo);
      if (!hasOpenPr) refuseTitle(worktree, title, "Edit the title in the Approve dialog");
      if (draft && !title) throw new Error("Pull request title is required");
      step("Committing the reviewed work");
      if (pushedBy === "operator" && this.snapshot(card, false).fingerprint !== reviewedFingerprint)
        throw new Error("Work changed since review; refresh the diff before approving");
      const candidate = await this.commitReviewed(card, worktree, inspected.tree);
      if (!git("integration.openPullRequest.rev-list", repo, "rev-list", "refs/remotes/origin/main.." + candidate)) throw new Error("This card has no commits that are not already on origin/main");
      const state = remoteBranchState(repo, branch, candidate, null);
      let updated = false;
      if (state === "diverged") {
        step(`Merging origin/${branch} into the card worktree`);
        const { merged, head } = mergeRemoteBranch(worktree, branch);
        throw new Error(`Merged ${merged} commit${merged === 1 ? "" : "s"} from origin/${branch} into the card worktree (now ${head.slice(0, 12)}), keeping the card's own commits. Nothing was pushed. The merged result is new work, so refresh the diff: verification and review run on it again before it is pushed`);
      }
      const failedRepair = await repairStillConflicts(card, run.id, worktree, candidate);
      const expectedHead = state === "on-origin" ? git("integration.openPullRequest.origin-head", repo, "rev-parse", `refs/remotes/origin/${branch}`) : candidate;
      this.board.lifecycle.preparePush(op, { runId: run.id, remoteUrl: repoBoard.remoteUrl, candidate, expectedHead, pushedBy, failedRepair,
        previousClosedPr: existing?.state === "CLOSED" ? existing.number : undefined });
      if (state === "on-origin") {
        // Origin is ahead with nothing of ours missing: catch the worktree up so the next attempt builds on it.
        step(`Fast-forwarding the card worktree to origin/${branch}`);
        git("integration.openPullRequest.merge", worktree, "merge", "--ff-only", "--quiet", expectedHead);
      } else {
        // An attempt nobody approved goes up as a draft, so a merge queue is never offered work no one approved.
        if (pushedBy === "auto-pull-request" && existing?.state === "OPEN" && !existing.isDraft) {
          step(`Marking pull request #${existing.number} a draft until this attempt is approved`);
          await github.markDraft(slug, existing.number);
        }
        const checked = passed === candidate;
        const pushCandidate = async () => {
          step(checked ? `Pushing ${branch} (its pre-push hook already passed when the run reached Review)` : `Pushing ${branch} (the repository's pre-push hooks run first)`);
          const moved = await push(worktree, `${candidate}:refs/heads/${branch}`, checked ? ["--no-verify"] : []);
          this.board.lifecycle.recordPushReceipt(op, moved);
          return moved;
        };
        // A fetched tip can roll back before Git starts. Even an apparent no-op takes the branch lock and dequeues.
        try { updated = await pushToPullRequest(this.board, github, repoBoard, worktree, branch, step, pushCandidate); }
        catch (error) {
          if (error instanceof PushError && error.hookFailed) throw new PushHookError(error, candidate);
          // Origin's branch moved between the fetch and the push. Git refused rather than overwrite it; do not retry.
          if (error instanceof PushError && /\[(remote )?rejected\]|non-fast-forward|fetch first/.test(error.output))
            throw new Error(`${branch} on origin changed while Topiary was pushing, so Git refused the push and nothing was overwritten. Approve again to merge the new commits into the card worktree\n\n${error.message}`);
          throw error;
        }
      }
      step(hasOpenPr ? "Updating the pull request" : "Opening the pull request");
      const why = { "operator": "changes the operator reviewed and approved in Topiary", "ci-fix": "a fix for the failing CI, pushed automatically without human review", "agent-review": "changes Topiary's agent reviewer approved, pushed automatically without human review", "auto-pull-request": "changes pushed automatically when the run reached Review, without human review" }[pushedBy];
      const pushed = updated ? { sha: candidate, why } : null;
      const pr = await this.ensurePullRequest(op, card, run.output, slug, github, pushed, hasOpenPr ? null : { title, body: draft ? draft.body : card.body }, handoff, pushedBy === "auto-pull-request");
      // A failed findings comment is kept and retried by the GitHub sync rather than lost.
      if (handoff && !pr.handoffPosted) this.board.setHandoffPending(run.id, true);
      // Unapproved attempts go up as drafts. A person's Approve makes the PR ready and settles any hand-off, unless origin
      // has commits they never saw ("on-origin"), which stay a draft for them to review (delivery/I2).
      if (pushedBy === "operator") {
        if (pr.isDraft && state === "push") await github.ready(slug, pr.number);
        if (this.board.autoReviewHandoff(run.id) !== null) this.board.resolveHandoff(run.id);
      }
      // An agent approval makes the draft ready too. If GitHub refuses, the error leaves the card in Review for a
      // person, whose Approve marks it ready, instead of waiting on GitHub. Only a draft whose branch is now exactly
      // the approved commit is marked ready: if origin had commits the reviewer never saw ("on-origin", which
      // fast-forwarded the worktree to them), the draft stays for a person to review.
      if (pushedBy === "agent-review" && existing?.state === "OPEN" && existing.isDraft) {
        if (state !== "push") throw new Error(`The agent reviewer approved, but draft pull request #${pr.number} has commits on origin that it did not review, so Topiary left it a draft. Refresh the diff and review the work`);
        const live = await github.findByBranch(slug, branch);
        if (live?.state !== "OPEN" || live.number !== card.prNumber || live.number !== existing.number || live.number !== pr.number || live.headRefName !== branch || live.headRefOid !== candidate)
          throw new Error("The draft pull request or its head changed after review. Refresh the diff and review the work");
        try { if (live.isDraft) await github.ready(slug, pr.number); }
        catch (error) { throw new Error(`The agent reviewer approved, but Topiary could not mark draft pull request #${pr.number} ready for review: ${error instanceof Error ? error.message : String(error)}. Approve marks it ready`); }
      }
      // Only a commit Topiary's push put on origin counts (delivery/I5): when origin was ahead, or already held this exact
      // commit, its head may be someone else's. An up-to-date push keeps the proof of an earlier push of Topiary's to this
      // exact commit, whichever run recorded it: a later run that changed nothing still holds that commit (card 45e20de0).
      const earlier = this.board.getCard(card.id);
      const sameRemote = this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl;
      const verified = sameRemote && state === "push" && (updated || earlier?.prPushedSha === candidate);
      this.board.lifecycle.end(op, { push: { pr, runId: run.id, head: sameRemote ? expectedHead : null, sha: verified ? candidate : null, failed: failedRepair } });
      // A new pull request gets the whole record. A push to an open one may carry fixes its reviews confirmed, so the
      // GitHub sync settles their threads against the new head.
      if (pr.opened) publish = () => this.publishReviewRecord(github, slug, card, pr.number, run.id, state === "on-origin" ? undefined : candidate);
      else this.board.queueReviewThreads(card.id);
      return this.board.getCard(card.id)!;
    });
    try {
      const opened = await open();
      this.postInBackground(publish);
      return opened;
    } catch (error) {
      if (!(error instanceof PushHookError)) throw error;
      const hook = { source: "push", sha: error.sha, output: error.output, pushedBy } as const;
      const capped = pushedBy !== "operator" && this.board.hookSendBacksCapped(card.id);
      if (!this.startHookFix || capped) {
        this.board.finishHook(op, hook);
        if (capped) throw new Error(`${error.message}\n\nTopiary reached the hook send-back limit. Approve to retry.`);
        throw error;
      }
      let started: boolean;
      try { started = this.startHookFix(op, hook); }
      catch (startError) {
        throw new Error(`${error.message}\n\nTopiary could not send it back to the agent: ${startError instanceof Error ? startError.message : String(startError)}`);
      }
      if (started) return this.board.getCard(card.id)!;
      this.board.noteCard(card.id, "The pre-push hook refused the push. Its output goes to the agent once a run can start.");
      throw new Error(`${error.message}\n\nTopiary cannot start a run yet, so it sends this to the agent as soon as one can start.`);
    } finally {
      this.board.lifecycle.end(op);
    }
  }

  /**
   * Starts posting a review record without waiting for it, so a slow or stuck GitHub never holds up the pull request
   * it describes (delivery/I4). `publishReviewRecord` never throws.
   */
  private postInBackground(publish: (() => Promise<void>) | undefined): void {
    if (!publish) return;
    const posting = publish().finally(() => this.postingRecords.delete(posting));
    this.postingRecords.add(posting);
  }
  /** Settles once every review record started so far has been posted, or has failed and been logged. */
  async reviewRecordsPosted(): Promise<void> {
    while (this.postingRecords.size) await Promise.all(this.postingRecords);
  }

  /**
   * Posts the review record (server/review-record.ts) on a pull request Topiary just opened, started in the background
   * once the pull request and its push are on the card and the card's hold is released, so it never changes or delays
   * their outcome. Every failure, reading the review rounds and comparing trees included, is logged and none is thrown
   * (delivery/I4); a settled thread left open is queued for the GitHub sync. `runId` is the pushed attempt; `head` the
   * pushed commit, or undefined when origin's branch already held the work and stays its head.
   */
  private async publishReviewRecord(github: GitHub, slug: string, card: Card, number: number, runId: string, head: string | undefined): Promise<void> {
    try {
      const record = reviewRecord(this.board.listReviewRounds(card.id, runId), this.board.fixList(card.id) ?? []);
      if (!record) return;
      const at = head ?? await readGit(card.repo, "rev-parse", `refs/remotes/origin/topiary/${card.id}`);
      if (!await postReviewRecord(github, slug, number, at, record, changedPaths(card.repo))) this.board.queueReviewThreads(card.id);
    } catch (error) { console.error(`Could not post the review record on ${slug}#${number}: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Gets a github-pr card ready for Approve when its run reaches Review: commits the work on `topiary/<id>` as Approve
   * would (the repository's pre-commit and commit-msg hooks run), then runs the pre-push hook on that commit with
   * `git push --dry-run`, so nothing reaches origin. A refused commit throws `CommitHookError` and a refused pre-push
   * hook `PushHookError`. "unchecked" means Git
   * stopped the dry run for another reason (origin's branch moved, no network), so Approve runs the hook as before.
   * A hook that rewrites files (a formatter) changes the diff under review, which then shows its changes.
   */
  async checkHooks(card: Card, signal: AbortSignal, step: (text: string) => void): Promise<{ candidate: string; state: "passed" | "unchecked"; detail: string }> {
    const { worktree } = this.location(card);
    await gitAsync(worktree, ["add", "-A"], signal);
    if (await hasStagedChanges(worktree)) {
      await gitAsync(worktree, ["diff", "--cached", "--check"], signal);
      step("Committing the card's work (the repository's pre-commit hooks run)");
      try { await gitAsync(worktree, [...commitIdentityArgs(worktree), "commit", "-m", `Topiary card: ${card.title.slice(0, 70)}`], signal); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Identity and message are always set, so a failed commit here is the repository's commit hooks refusing it.
        if (signal.aborted || !message.startsWith("commit failed: ")) throw error;
        throw new CommitHookError(message, message.slice("commit failed: ".length));
      }
    }
    if (!clean("integration.checkHooks.status", worktree)) throw new Error("The card worktree has uncommitted changes after Topiary committed it; a hook may have changed files");
    const candidate = git("integration.checkHooks.rev-parse", worktree, "rev-parse", "HEAD");
    step("Running the pre-push hook on that commit (git push --dry-run, nothing is pushed)");
    try { await pushBranch(worktree, `${candidate}:refs/heads/topiary/${card.id}`, () => {}, { flags: ["--dry-run"], signal }); }
    catch (error) {
      if (error instanceof PushError && error.hookFailed) throw new PushHookError(error, candidate);
      if (error instanceof PushError) return { candidate, state: "unchecked", detail: error.message };
      throw error;
    }
    return { candidate, state: "passed", detail: "" };
  }

  /**
   * The open PR from `topiary/<id>`, or a new one with `content` (default: the card title and body) plus the footer and
   * run summary. `pushed` is what Topiary just pushed, added to an open PR's status comment; null when nothing was pushed.
   */
  private async ensurePullRequest(op: Operation, card: Card, output: string, slug: string, github: GitHub, pushed: { sha: string; why: string } | null, content: { title: string; body: string } | null, handoff?: string, draft = false): Promise<{ number: number; url: string; isDraft: boolean; handoffPosted: boolean; opened: boolean }> {
    const branch = `topiary/${card.id}`;
    const existing = await github.findByBranch(slug, branch);
    let url = existing?.state === "OPEN" ? existing.url : "";
    const opened = !url;
    const summary = (output || "").trim().slice(-3000);
    if (existing && url && pushed) await updatePullRequestStatus(github, this.board, card.id, slug, existing.number, `Topiary pushed ${pushed.sha.slice(0, 12)}: ${pushed.why}.`, summary || undefined);
    // Read now: the agent review that led here may have recorded known gaps after `card` was read.
    const current = this.board.getCard(card.id) ?? card;
    // Gaps a review found after the pull request opened; a failure leaves them due for the next sync.
    if (existing && url) await syncKnownGaps(github, this.board, card.id, slug, existing.number);
    let handoffPosted = true;
    if (!url) {
      // Put the findings in the body so the first reviewer sees them even if comments fail.
      // Null content means the caller found the PR open and checked no title, so a PR that closed since gets none.
      const merged = this.unsettledMerge(op, existing);
      if (merged) throw new Error(`Pull request #${merged} merged while Topiary was pushing, so no other was opened; GitHub sync settles the card`);
      if (!content) throw new Error(`The pull request for ${branch} closed while Topiary was pushing, so no new one was opened with an unchecked title. ${pushed ? `${branch} is pushed. ` : ""}Try again to open a new pull request`);
      const pending = this.board.knownGapsPending(card.id), body = pullRequestBody(content.body, current, { output });
      url = await github.create(slug, branch, content.title, handoff ? `${githubMarkdown(asRole("reviewer", handoff))}\n\n---\n\n${body}` : body, draft);
      // The new body lists the gaps as they were read; any recorded since stay due.
      this.board.clearKnownGapsPending(card.id, pending);
      this.delivered("pr", undefined);
    } else if (handoff && existing?.state === "OPEN") {
      // An existing pull request gets the findings as a comment; if it fails, the caller records it as pending.
      try { await postPullRequestComment(github, slug, existing.number, "reviewer", handoff); }
      catch (error) { console.error(`Could not post the reviewer's findings on ${slug}#${existing.number}: ${error instanceof Error ? error.message : String(error)}`); handoffPosted = false; }
    }
    return { number: Number(url.match(/\/pull\/(\d+)/)?.[1]), url, isDraft: opened ? draft : !!existing?.isDraft, handoffPosted, opened };
  }

  /**
   * The number of `pr`, found by the card's branch, when it merged without a settlement of that exact PR, else null. Before every push and PR
   * creation: a squash merge leaves the branch outside origin/main, so only the PR says the work landed, and a new PR
   * would duplicate it. The operation ends there, and its outcome links a Review or Failed card to the merge so GitHub
   * sync settles it Done. Only a card reopened after sync settled this very PR may open another from the branch.
   */
  private unsettledMerge(op: Operation, pr: PullRequest | undefined): number | null {
    // A card that ran again past an unproven merge (P6) set that PR aside, as it does a closed one.
    if (pr?.state !== "MERGED" || this.board.settledPullRequest(op.cardId) === pr.number || op.facts.pr.closedNumber === pr.number) return null;
    // A run that changed meanwhile refuses the outcome; the merged PR still stops this push, and sync links it.
    try { this.board.lifecycle.end(op, { merged: { number: pr.number, url: pr.url } }); }
    catch (error) { if (!(error instanceof LifecycleRefusal)) throw error; }
    return pr.number;
  }

  /**
   * Done cards Topiary merged into local main whose approved candidate is not on origin/main, after a fetch, and
   * whether local main can be reset to origin/main. Works on a local board too, so switching to github-pr can list them.
   */
  async localMerges(repo: string): Promise<{ cards: LocalMerge[]; main: MainRecovery | null }> {
    // Without an origin there is no origin/main to compare against, and a failed fetch would show as an error
    // in every local-only repository's settings.
    if (!hasOrigin(repo)) return { cards: [], main: null };
    await fetchOrigin(repo);
    const cards: LocalMerge[] = [];
    for (const { card, candidate } of this.board.listLocalMerges(repo)) {
      if (hasCommit("integration.localMerges.has-commit", repo, candidate) && isAncestor("integration.localMerges.is-ancestor", repo, candidate, "refs/remotes/origin/main")) continue;
      cards.push({ card, candidate, commits: hasCommit("integration.localMerges.has-commit-to-count", repo, candidate) ? Number(git("integration.localMerges.rev-list", repo, "rev-list", "--count", `refs/remotes/origin/main..${candidate}`)) : 0, blocker: publishBlocker(repo, card, candidate) });
    }
    return { cards, main: await this.mainRecovery(repo) };
  }

  /**
   * "Publish as PR" for a Done card that Topiary merged into local main on a github-pr board: push the approved
   * candidate to `topiary/<id>`, open its PR (or reuse the open one) as Approve does, then clear the local integration
   * record and move the card back to Review, so it reaches Done when the PR merges. Local main is not touched here;
   * the result says whether it can be reset, which needs a separate confirmation.
   */
  async publishLocalMerge(card: Card, github: GitHub): Promise<{ card: Card; main: MainRecovery | null }> {
    let publish: (() => Promise<void>) | undefined;
    // The start refuses a local board, a card that is not Done, and a linked pull request, before any Git or GitHub call.
    const op = this.board.lifecycle.begin(card.id, "publish");
    const published = await this.trackPush(card.id, async (step, push) => {
      const repoBoard = this.board.boardForRepo(card.repo)!, slug = boardGithubRepo(repoBoard);
      step("Checking GitHub access");
      await github.check();
      const repo = card.repo;
      step("Fetching origin");
      await fetchOrigin(repo);
      const merge = this.board.listLocalMerges(repo).find(item => item.card.id === card.id);
      if (!merge) throw new Error("This card was not merged into local main by Topiary; there is nothing to publish");
      const { candidate } = merge;
      const blocker = publishBlocker(repo, card, candidate);
      if (blocker) throw new Error(blocker);
      if (isAncestor("integration.publishLocalMerge.is-ancestor", repo, candidate, "refs/remotes/origin/main")) throw new Error("This card's approved work is already on origin/main; there is nothing to publish");
      const branch = `topiary/${card.id}`;
      // An open PR keeps its title; a new one gets the card title, which must pass the repository's title check first.
      const existing = await github.findByBranch(slug, branch);
      if (existing?.state === "MERGED" && this.board.settledPullRequest(card.id) !== existing.number) {
        // The work went out as this PR, which then merged, but the card never moved off its local merge (or a person
        // pushed the branch and merged it): link the card to that merge for GitHub sync to settle, and open nothing.
        const head = existing.headRefOid ?? "";
        if (head !== candidate && !(head && hasCommit("integration.publishLocalMerge.has-merged-head", repo, head) && isAncestor("integration.publishLocalMerge.merged-head", repo, candidate, head)))
          throw new Error(`Pull request #${existing.number} from ${branch} merged without this card's approved commit, so Topiary opened no other from that branch. Open one by hand and link it to the card`);
        await ensurePublishedWorktree(repo, this.dataDir, card.id);
        this.board.lifecycle.end(op, { publish: { candidate, head, remoteUrl: repoBoard.remoteUrl, pr: existing } });
        const cardAfter = this.board.getCard(card.id)!;
        return { card: cardAfter, main: await this.mainRecovery(repo) };
      }
      const content = existing?.state === "OPEN" ? null : { title: cardTitle(card), body: card.body };
      if (content) refuseTitle(repo, content.title, "Rename the card so its title passes, then publish again");
      const state = remoteBranchState(repo, branch, candidate, null);
      // Open PRs from the branch may be in a merge queue Topiary put them in; each push below takes them out first.
      let toPush = candidate;
      let merged = 0;
      const authorize = (expectedHead: string) => this.board.lifecycle.preparePush(op, {
        runId: merge.runId, remoteUrl: repoBoard.remoteUrl, candidate, approvalCandidate: candidate, expectedHead, pushedBy: "operator",
        previousClosedPr: existing?.state === "CLOSED" ? existing.number : undefined,
      });
      const pushAuthorized = async (cwd: string) => {
        step(`Pushing ${branch} (the repository's pre-push hooks run first)`);
        const moved = await push(cwd, `${toPush}:refs/heads/${branch}`);
        this.board.lifecycle.recordPushReceipt(op, moved);
      };
      if (state === "diverged") {
        // No card worktree to merge into: merge in a scratch worktree, then push the result as a plain fast-forward.
        step(`Merging origin/${branch} into the approved commit`);
        const scratch = mkdtempSync(join(tmpdir(), "topiary-publish-merge-"));
        try {
          git("integration.publishLocalMerge.worktree-add", repo, "worktree", "add", "--detach", scratch, candidate);
          ({ merged, head: toPush } = mergeRemoteBranch(scratch, branch, true));
          authorize(toPush);
          try { await pushToPullRequest(this.board, github, repoBoard, scratch, branch, step, () => pushAuthorized(scratch)); }
          catch (error) {
            if (error instanceof PushError && !error.hookFailed && /\[(remote )?rejected\]|non-fast-forward|fetch first/.test(error.output))
              throw new Error(`${branch} on origin changed while Topiary was pushing, so Git refused the push and nothing was overwritten. Publish again to merge the new commits`);
            throw error;
          }
        } finally {
          try { git("integration.publishLocalMerge.worktree-remove", repo, "worktree", "remove", "--force", scratch); } catch { rmSync(scratch, { recursive: true, force: true }); }
        }
      } else if (state === "push") {
        // A plain push: if topiary/<id> on GitHub moved after the fetch, Git still refuses instead of overwriting it.
        authorize(toPush);
        await pushToPullRequest(this.board, github, repoBoard, repo, branch, step, () => pushAuthorized(repo));
      } else {
        toPush = git("integration.publishLocalMerge.origin-head", repo, "rev-parse", `refs/remotes/origin/${branch}`);
        authorize(toPush);
      }
      step("Opening the pull request");
      const pr = await this.ensurePullRequest(op, card, this.board.listRuns(card.id)[0]?.output ?? "", slug, github, state === "on-origin" ? null : { sha: toPush, why: merged ? `work the operator approved in Topiary and merged into local main earlier, merged with ${merged} commit${merged === 1 ? "" : "s"} already on the branch, now published as a pull request` : "work the operator approved in Topiary and merged into local main earlier, now published as a pull request" }, content);
      // Back in Review, the card needs the worktree a finished card may have lost.
      await ensurePublishedWorktree(repo, this.dataDir, card.id);
      // The approval's attempt, which may be older than the card's latest.
      if (pr.opened) publish = () => this.publishReviewRecord(github, slug, card, pr.number, merge.runId, state === "on-origin" ? undefined : toPush);
      this.board.lifecycle.end(op, { publish: { candidate, head: toPush, remoteUrl: repoBoard.remoteUrl, pr } });
      const cardAfter = this.board.getCard(card.id)!;
      return { card: cardAfter, main: await this.mainRecovery(repo) };
    }).finally(() => { this.board.lifecycle.end(op); });
    this.postInBackground(publish);
    return published;
  }

  /**
   * Whether local main can go back to origin/main without losing anything: it is checked out with no uncommitted
   * tracked changes, and every local commit on its first-parent line is a Topiary card merge whose card branch is
   * on origin. Null when local main has no commits that origin/main lacks.
   */
  private async mainRecovery(repo: string, interrupted?: Awaited<ReturnType<typeof pendingRootMove>>): Promise<MainRecovery | null> {
    const saved = interrupted === undefined ? await pendingRootMove(repo) : interrupted;
    let head = "";
    try { head = git("integration.mainRecovery.symbolic-ref", repo, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { /* Detached HEAD. */ }
    if (!hasCommit("integration.mainRecovery.has-origin-main", repo, "refs/remotes/origin/main") || !hasCommit("integration.mainRecovery.has-main", repo, "refs/heads/main")) return null;
    const tip = git("integration.mainRecovery.main", repo, "rev-parse", "refs/heads/main"), originMain = git("integration.mainRecovery.origin-main", repo, "rev-parse", "refs/remotes/origin/main");
    const local = git("integration.mainRecovery.local-commits", repo, "rev-list", "--first-parent", `${originMain}..${tip}`).split("\n").filter(Boolean);
    if (!local.length) return null;
    const recovery = { tip, originMain, recoveryBranch: `topiary-recovery/${tip.slice(0, 12)}`, localCommits: local.length };
    const refuse = (reason: string): MainRecovery => ({ ...recovery, resettable: false, reason });
    if (head !== "main") return refuse(`The repository root is ${head ? `on branch ${head}` : "in detached HEAD"}, not main`);
    const retry = saved?.kind === "reset" && saved.owner === "reset" && saved.from === tip && saved.to === originMain;
    if (saved && !retry) return refuse("Another main update was interrupted; inspect the checkout before retrying");
    const dirty = !retry && await readGit(repo, "status", "--porcelain", "--untracked-files=no");
    if (dirty) return refuse("Local main has uncommitted changes");
    for (const commit of local) {
      const [, ...parents] = git("integration.mainRecovery.parents", repo, "rev-list", "--parents", "-n", "1", commit).split(" ");
      const id = git("integration.mainRecovery.message", repo, "log", "-1", "--format=%B", commit).match(/^Card: ([\w-]+)$/m)?.[1];
      const subject = git("integration.mainRecovery.subject", repo, "log", "-1", "--format=%s", commit);
      if (parents.length < 2 || !id || !subject.startsWith("Merge card: ")) return refuse(`Local main has commit ${commit.slice(0, 12)} (${subject}) that is not a Topiary card merge`);
      const card = this.board.getCard(id);
      if (card?.locallyMerged) return refuse(`${card.title} (${id}) is still merged only into local main; publish it as a pull request first`);
      const onOrigin = (ref: string) => hasCommit("integration.mainRecovery.has-commit", repo, ref) && parents.slice(1).every(parent => isAncestor("integration.mainRecovery.is-ancestor", repo, parent, ref));
      if (!onOrigin(`refs/remotes/origin/topiary/${id}`) && !onOrigin("refs/remotes/origin/main")) return refuse(`Card ${id}'s merged work is not on origin yet; publish it as a pull request first`);
    }
    return { ...recovery, resettable: true, reason: "" };
  }

  /**
   * Resets local main to origin/main after saving its tip as `topiary-recovery/<sha>`. Only on the operator's
   * confirmation of the exact tip they saw, and only while `mainRecovery` still allows it. `reset --keep`
   * refuses instead of overwriting untracked files.
   */
  async resetLocalMain(repo: string, confirmedTip: string): Promise<MainRecovery | null> {
    await fetchOrigin(repo);
    const interrupted = await pendingRootMove(repo);
    const recovery = await this.mainRecovery(repo, interrupted);
    if (!recovery) throw new Error("Local main has no commits that origin/main lacks; nothing to reset");
    if (recovery.tip !== confirmedTip) throw new Error("Local main moved since you confirmed; review it again before resetting");
    if (!recovery.resettable) throw new Error(recovery.reason);
    const branch = `refs/heads/${recovery.recoveryBranch}`;
    if (hasCommit("integration.resetLocalMain.has-commit", repo, branch)) {
      if (git("integration.resetLocalMain.rev-parse", repo, "rev-parse", branch) !== recovery.tip) throw new Error(`${recovery.recoveryBranch} already exists at another commit`);
    } else git("integration.resetLocalMain.branch", repo, "branch", recovery.recoveryBranch, recovery.tip);
    // `reset --keep` as a conditional move of main, so a checkout that changes meanwhile is left alone.
    await moveRootMain(repo, recovery.tip, recovery.originMain, "reset", () => {}, "reset", interrupted?.id);
    return this.mainRecovery(repo);
  }

  /**
   * Commits the reviewed worktree on the card branch, if it has uncommitted changes, and returns the commit. The
   * commit runs the repository's commit hooks, for as long as they take, so it does not block the server.
   */
  private async commitReviewed(card: Card, worktree: string, reviewedTree: string): Promise<string> {
    // Every Git call here that reads the index runs `fsmonitor`, and `add` runs clean filters, so all run off the event loop.
    await gitCommandAsync(worktree, ["add", "-A"]);
    if (await readGit(worktree, "write-tree") !== reviewedTree) throw new ReviewedWorkChanged("Worktree changed since review; refresh the diff before approving");
    if (await hasStagedChanges(worktree)) {
      await gitCommandAsync(worktree, ["diff", "--cached", "--check"], false, undefined, checkOutputLimit);
      await gitAsync(worktree, [...commitIdentityArgs(worktree), "commit", "-m", `Topiary card: ${card.title.slice(0, 70)}`]);
    }
    if (await readGit(worktree, "status", "--porcelain")) throw new Error("Card worktree changed while committing; inspect it and retry");
    const candidate = await readGit(worktree, "rev-parse", "HEAD");
    if (await readGit(worktree, "rev-parse", "HEAD^{tree}") !== reviewedTree) throw new ReviewedWorkChanged("Committed work changed since review; refresh the diff before approving");
    return candidate;
  }

  /**
   * When the repository has an `origin`, fetch it and refuse to merge into a main that is behind origin/main, so a
   * card never lands on a stale main. Ahead is fine (local work not yet pushed). A failed fetch only warns.
   * Behind main is brought level when that is safe (see `catchUpWithOrigin`). The review diff and its fingerprint were
   * taken against the old main, so the operator still refreshes and approves again.
   */
  private async requireMainCurrent(repo: string, allowed: () => void) {
    if (!hasOrigin(repo)) return;
    const warning = await fetchOriginBestEffortAsync(repo, this.fetchTimeoutMs);
    if (warning) { this.warnings.push(warning); this.warnings.splice(0, this.warnings.length - 20); console.warn(`${repo}: ${warning}`); }
    const tip = await readGit(repo, "rev-parse", "refs/heads/main");
    let origin: string;
    try { origin = await readGit(repo, "rev-parse", "--verify", "refs/remotes/origin/main"); } catch { return; }
    const [ahead, behind] = (await readGit(repo, "rev-list", "--left-right", "--count", `${tip}...${origin}`)).split(/\s+/).map(Number);
    const state = { ahead, behind };
    if (!behind) return;
    const synced = await this.catchUpWithOrigin(repo, state, tip, origin, allowed);
    throw new Error(synced ? `${synced}. Refresh the diff and approve again` : behindOriginMessage(repo, state)!);
  }
  /**
   * Brings local main level with origin/main from a clean tracked checkout: a fast-forward, or main's unpushed commits
   * rebased onto origin/main in a scratch checkout, so the rebase's hooks never run on the root. Returns what it did, or
   * null when it left main alone (local changes, a rebase that conflicts, files in the way). Throws when the root left
   * main or the board stopped merging locally meanwhile.
   */
  private async catchUpWithOrigin(repo: string, state: { ahead: number; behind: number }, tip: string, origin: string, allowed: () => void): Promise<string | null> {
    const interrupted = await pendingRootMove(repo), owner = `catch-up:${origin}`;
    if (interrupted && (interrupted.owner !== owner || interrupted.from !== tip)) throw new Error("Another main update was interrupted; inspect the checkout before retrying");
    try { if (!interrupted && await readGit(repo, "status", "--porcelain", "--untracked-files=no")) return null; }
    catch { return null; }
    const to = !state.ahead ? origin : interrupted?.to ?? await this.inScratch(repo, "main", tip, async scratch => {
      try { await gitAsync(scratch, [...commitIdentityArgs(scratch), "rebase", "--no-update-refs", origin]); }
      catch { await gitAsync(scratch, ["rebase", "--abort"]).catch(() => {}); return null; }
      return readGit(scratch, "rev-parse", "HEAD");
    });
    if (!to) return null;
    try { await moveRootMain(repo, tip, to, state.ahead ? "rebase" : "merge", allowed, owner, interrupted?.id); }
    catch (error) { if (error instanceof FilesRefused) return null; throw error; }
    const commits = (count: number) => `${count} ${state.ahead ? "local " : ""}commit${count === 1 ? "" : "s"}`;
    return state.ahead ? `Rebased ${commits(state.ahead)} on main onto origin/main` : `Fast-forwarded main over ${commits(state.behind)} from origin/main`;
  }

  /**
   * Runs `work` in a temporary detached checkout of `at`, named for `name`, and removes it after. `worktree add` runs
   * the post-checkout hook and `remove` reads the checkout's index (`fsmonitor`), so both run off the event loop.
   */
  private async inScratch<T>(repo: string, name: string, at: string, work: (scratch: string) => Promise<T>): Promise<T> {
    const directory = join(this.dataDir, "integrations");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const scratch = mkdtempSync(join(directory, `${name}-`));
    try {
      await gitAsync(repo, ["worktree", "add", "--detach", scratch, at]);
      return await work(scratch);
    } finally {
      // Only Topiary's own checkout goes; the card worktree is kept on every failure.
      await gitAsync(repo, ["worktree", "remove", "--force", scratch]).catch(() => rmSync(scratch, { recursive: true, force: true }));
    }
  }

  /**
   * Accepting a run's findings closes the card as Done, for a research run that changed no files and answers in its final
   * message. The lifecycle refuses it for changed files or an open pull request; Close ends those without merging.
   */
  acceptFindings(card: Card, reviewedFingerprint: string): Card {
    // Before any Git call: Approve may be running this card's `git add` (and its clean filters) right now.
    if (this.board.approvalPending(card.id)) throw new Error(approvalInProgress);
    const { run } = this.location(card);
    const inspected = this.snapshot(card, false, { measureChars: false });
    if (!reviewedFingerprint || inspected.fingerprint !== reviewedFingerprint) throw new Error("Work changed since review; refresh the diff before accepting");
    return this.board.acceptFindings(card.id, run.id, inspected.paths.length);
  }

  /** Marks the card Done, then pushes main when the board asks for it. A failed push never undoes the merge; it goes in the card's history. */
  private delivered<T>(kind: "merge" | "pr", value: T): T {
    try { this.onDelivered(kind); } catch { /* telemetry never affects a merge */ }
    return value;
  }
  private async completeAndPush(card: Card, runId: string, candidate: string, repo: string): Promise<Card> {
    const done = this.board.completeApproval(card.id, runId, candidate);
    this.afterMerge(card.id);
    // Board settings cannot change while Approve holds a card on the board (see `Board.hold`), so this is the mode that merged.
    if (!this.board.boardForRepo(card.repo)?.pushMainAfterMerge || this.localMergeBlocker(card.repo)) return done;
    // The timeout kills the push and the pre-push hook it runs.
    const timeout = AbortSignal.timeout(120_000);
    try {
      await gitAsync(repo, ["push", "origin", "main"], timeout);
      this.board.noteCard(card.id, "Pushed main to origin after the merge");
    } catch (error) {
      const detail = timeout.aborted ? "it took longer than 2 minutes" : (error instanceof Error ? error.message : String(error)).replace(/^push failed: /, "");
      this.board.noteCard(card.id, `Merged into local main, but pushing main to origin failed: ${safeGitOutput(detail).slice(0, 500)}. Push it yourself.`);
    }
    return done;
  }
  /** Why Topiary must not merge into `repo`'s local main, or "". */
  private localMergeBlocker(repo: string): string {
    if (this.board.integrationFor(repo) === "github-pr") return "This board integrates through GitHub pull requests; Approve opens a pull request instead of merging locally";
    const repoBoard = this.board.boardForRepo(repo);
    if (repoBoard && !mergesLocally(repoBoard))
      return `main on ${githubRepo(repoBoard.remoteUrl) ?? repoBoard.remoteUrl} only accepts pull requests, so merging into local main would leave it ahead of GitHub. Switch Integration to GitHub pull requests in the board's settings, or choose Local merge there to merge locally anyway`;
    return "";
  }
  private requireLocal(repo: string): void {
    const notLocal = this.localMergeBlocker(repo);
    if (notLocal) throw new Error(notLocal);
  }
  /**
   * Runs `work` with the card held (see `Board.hold`) from before its first Git call until it settles, so no run,
   * close, comment or agent review can change the card while Approve awaits Git. Approve waits out a readiness check
   * or a dependent update's write, and refuses while a push holds the slot.
   */
  private async holding<T>(cardId: string, work: (release: () => void) => Promise<T>): Promise<T> {
    const release = await this.board.holdForApproval(cardId);
    try { return await work(release); }
    finally { release(); }
  }
  /**
   * Git's hooks, filters and the push run off the event loop. Approves on one repository take turns (see `inTurn`), and
   * each holds its card while it runs. `unattended` is for an approval no person made; see `Unattended`.
   */
  approve(card: Card, reviewedFingerprint: string, unattended?: Unattended): Promise<Card> {
    return this.inTurn(card.repo, () => {
      // Read again: the card can change while Approve waits for its turn.
      const fresh = this.board.getCard(card.id);
      if (!fresh) throw new Error("Card not found");
      return this.holding(card.id, release => this.mergeLocally(fresh, reviewedFingerprint, release, unattended));
    });
  }
  /** Approve's checks, commit, merge and push, with the card held; see `approve`. */
  private async mergeLocally(card: Card, reviewedFingerprint: string, release: () => void, unattended?: Unattended): Promise<Card> {
    this.requireLocal(card.repo);
    const { repo, worktree, run } = await this.locationAsync(card);
    this.board.checkLocalApproval(card.id, run.id);
    if (rootBranch(repo) !== "main") throw new Error("Check out main at the repository root before approving");
    const allowed = () => {
      this.requireLocal(repo);
      const blocked = unattended?.blocker();
      if (blocked) { this.board.cancelApproval(card.id, run.id, true); throw new MergeCheckError(blocked); }
    };
    const pending = this.board.getApproval(card.id);
    if (!(pending?.preparedHead && isAncestor("integration.approve.pending-merged", repo, pending.preparedHead, "main"))) await this.requireMainCurrent(repo, allowed);
    const rootStatus = () => gitCommandAsync(repo, ["status", "--porcelain", "-z", "--untracked-files=all"], true);
    const localStatus = await rootStatus();
    const inspected = await this.workState(card);
    const interrupted = await pendingRootMove(repo), owner = `${card.id}:${run.id}:${reviewedFingerprint}`;
    if (interrupted && (interrupted.owner !== owner || interrupted.kind !== "merge" || !pending?.preparedHead ||
        interrupted.to !== pending.preparedHead || interrupted.from !== inspected.main))
      throw new Error("Another main update was interrupted; inspect the checkout before retrying");
    const blocked = interrupted ? [] : this.localConflicts(localStatus, worktree, inspected);
    if (blocked.length) throw new Error(`Uncommitted changes on main would be overwritten: ${blocked.slice(0, 10).join(", ")}${blocked.length > 10 ? ", …" : ""}. Commit or stash them at ${repo}, then approve again`);
    if (!reviewedFingerprint || inspected.fingerprint !== reviewedFingerprint) throw new Error("Work changed since review; refresh the diff before approving");

    let approved = this.board.getApproval(card.id);
    if (approved) {
      if (approved.runId !== run.id || await readGit(worktree, "rev-parse", "HEAD") !== approved.candidate || await readGit(worktree, "status", "--porcelain")) throw new Error("Card worktree changed after approval; inspect it before retrying");
    } else {
      const candidate = await this.commitReviewed(card, worktree, inspected.tree);
      // A card must contribute a commit, not merely close an unchanged run.
      if (!git("integration.approve.rev-list", repo, "rev-list", "main.." + candidate)) throw new Error("This card has no unmerged commits to approve");
      approved = this.board.recordApproval(card.id, run.id, candidate);
    }

    if (approved.preparedHead && isAncestor("integration.approve.approved-merged", repo, approved.preparedHead, "main"))
      return this.finishLocalMerge(card, run.id, approved.candidate, repo, approved.preparedHead);
    if (isAncestor("integration.approve.candidate-merged", repo, approved.candidate, "main")) throw new Error("Card branch was merged outside Topiary; inspect main before closing this card");
    const base = git("integration.approve.main", repo, "rev-parse", "main");
    if (base !== inspected.main) throw new Error("Main changed during approval; approve again");
    const { candidate } = approved;
    if (interrupted) {
      const merged = interrupted.to;
      if (await readGit(repo, "show", "-s", "--format=%P", merged) !== `${base} ${candidate}` ||
          await readGit(worktree, "rev-parse", `${candidate}^{tree}`) !== inspected.tree) throw new Error("Interrupted merge no longer matches the approved work");
      const refused = await unattended?.check(await readGit(repo, "rev-parse", `${merged}^{tree}`), base);
      if (refused) throw new MergeCheckError(refused);
      await moveRootMain(repo, base, merged, "merge", allowed, owner, interrupted.id);
      return this.finishLocalMerge(card, run.id, candidate, repo, merged);
    }
    // `merge` runs the merge and commit hooks in the scratch checkout.
    const outcome = await this.inScratch(repo, card.id, base, async (scratch): Promise<{ merged: string } | { error: unknown; files: string[] }> => {
      try { await gitAsync(scratch, [...commitIdentityArgs(scratch), "merge", "--no-ff", "--no-edit", ...mergeMessage(card, `topiary/${card.id}`), candidate]); }
      catch (error) {
        // No integration was published. Read the scratch index before removing it so the UI can name the conflicts.
        let files: string[] = [];
        try { files = [...new Set((await gitCommandAsync(scratch, ["ls-files", "-u", "-z"], true)).split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\t") + 1)))]; }
        catch { /* Keep the original Git failure if the scratch index cannot be read. */ }
        return { error, files };
      }
      return { merged: await readGit(scratch, "rev-parse", "HEAD") };
    });
    if ("error" in outcome) {
      this.board.cancelApproval(card.id, run.id);
      if (!outcome.files.length) throw outcome.error;
      const details = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      // Approve is over for this card, and the repair run `recordConflict` starts must be able to claim it.
      release();
      this.recordConflict(card, { candidate, key: inspected.tree, files: outcome.files, details });
      throw new IntegrationConflictError(card.id, outcome.files, details);
    }
    const { merged } = outcome;
    gitCommand("integration.approve.diff", repo, ["diff", "--check", base, merged], undefined, false, checkOutputLimit);
    const refused = await unattended?.check(git("integration.approve.merged-tree", repo, "rev-parse", `${merged}^{tree}`), base);
    if (refused) {
      this.board.cancelApproval(card.id, run.id);
      throw new MergeCheckError(refused);
    }
    if (git("integration.approve.main-recheck", repo, "rev-parse", "main") !== base || await rootStatus() !== localStatus) throw new Error("Main or its local changes changed during approval; retry before merging");
    this.board.recordPreparedMerge(card.id, run.id, candidate, merged);
    // Rechecked right before each write to the root: an unattended approval stops when its settings no longer allow it.
    await moveRootMain(repo, base, merged, "merge", allowed, owner);
    return this.finishLocalMerge(card, run.id, candidate, repo, merged);
  }

  private async finishLocalMerge(card: Card, runId: string, candidate: string, repo: string, merged: string) {
    if (await readGit(repo, "rev-parse", "refs/heads/main") !== merged) throw new Error("Main changed after Topiary merged this card; inspect the result before closing it");
    return this.delivered("merge", await this.completeAndPush(card, runId, candidate, repo));
  }

  /**
   * Approve for a card the agent reviewer approved, without a diff the person opened. It reads the card and its latest
   * review afresh, so an approval that turned into a hand-off meanwhile is refused, and the card's work (run, tree and
   * diff base) must be what the reviewer saw. Main moving on (an earlier card in Approve all merging) keeps the work, so
   * the cards approve one after another.
   */
  async approveAgentApproved(cardId: string): Promise<Card> {
    const notApproved = "This card is not agent-approved; review the diff and approve it yourself";
    const repo = this.board.getCard(cardId)?.repo;
    if (!repo) throw new Error(notApproved);
    return this.inTurn(repo, () => {
      const card = this.board.getCard(cardId);
      if (!card || card.reviewAction !== "agent_approved") throw new Error(notApproved);
      const { run } = this.reviewedRun(card, false), job = this.board.getAutoReviewJob(run.id);
      if (job?.state !== "approved") throw new Error(notApproved);
      return this.holding(cardId, async release => {
        const now = await this.workState(card);
        if (job.work ? job.work !== now.work : !this.reviewedOnEarlierMain(card.repo, job.fingerprint, now.work))
          throw new Error(job.work ? "The work or its diff base changed since the agent reviewed it; review the diff and approve it yourself"
            : "The agent review is from an older version of Topiary and its work cannot be matched any more. Run the agent review again, or review the diff and approve it yourself");
        return this.mergeLocally(card, now.fingerprint, release);
      });
    });
  }

  /**
   * Reviews from before the work was recorded kept only the fingerprint. Since conflict repair (#163) it covers the run,
   * tree and diff base; before that it also covered main's tip at review time. Either still describes this work if it
   * matches today's run, tree and diff base, the older kind with some recent tip of main: the same test the recorded
   * work makes, without needing to know when Approve all started.
   */
  private reviewedOnEarlierMain(repo: string, fingerprint: string, work: string): boolean {
    const [run, tree, base] = work.split(":");
    if (createHash("sha256").update(JSON.stringify({ run, base, tree })).digest("hex") === fingerprint) return true;
    return git("integration.reviewedOnEarlierMain.rev-list", repo, "rev-list", "--first-parent", "--max-count=1000", "main").split("\n")
      .some(main => createHash("sha256").update(JSON.stringify({ run, main, base, tree })).digest("hex") === fingerprint);
  }
}
