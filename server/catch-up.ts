import type { ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "./blocking.js";
import { commitIdentityArgs } from "./git-identity.js";
import { killTree, spawnHelper } from "./platform.js";
import { redactedTail } from "./secrets.js";

// Bringing a card worktree up to date with main, keeping its uncommitted work uncommitted. Planning runs Git
// asynchronously, since `merge-tree` runs the repository's merge drivers and one can take any time. Applying the plan
// is synchronous for a caller whose check of the card must hold until it is done (`applyCatchUp`), and asynchronous for
// one that holds the card's worktree slot while it writes (`applyCatchUpAsync`).

/** A Git step failed. The message names only the step; `detail` is Git's output, for local logs once redacted. */
export class CatchUpGitError extends Error {
  constructor(readonly step: string, readonly detail: string) { super(`git ${step} failed`); }
}
/** The worktree changed between planning and applying. Nothing was applied. */
export class CatchUpChanged extends Error {}

/** Called with each process a catch-up starts, so whoever owns the work (a run's Stop, say) can end it. */
export type OnSpawn = (child: ChildProcess) => void;
type Result = { code: number | null; stdout: string; stderr: string };
/** No single step of a catch-up takes longer than this, so a hung merge driver cannot hold an attempt or a review for ever. */
const stepTimeoutMs = 10 * 60_000;

/**
 * Runs a program as a `spawnHelper`, writing `input` to its stdin, and resolves with its exit code and output. A child
 * that exits before reading all of `input` closes the pipe under the write; its exit code and stderr then say why. A
 * timeout or any other input error ends what it started too.
 */
export function runProcess(bin: string, args: string[], { cwd, env, onSpawn, input, timeoutMs = stepTimeoutMs }: { cwd: string; env?: NodeJS.ProcessEnv; onSpawn?: OnSpawn; input?: string; timeoutMs?: number }): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawnHelper(bin, args, { cwd, env: env ?? process.env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    onSpawn?.(child);
    let stdout = "", stderr = "", failed = false;
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      try { killTree(child, "SIGKILL"); } catch { /* Already gone. */ }
      // A process that left the group would hold the pipes open; answer without waiting for `close`.
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new CatchUpGitError(args.find(arg => !arg.startsWith("-") && arg !== cwd) ?? bin, `timed out after ${timeoutMs / 60_000} minutes`)), timeoutMs);
    // EPIPE (EOF on Windows) is the child closing its stdin, usually by exiting early; `close` reports how it ended.
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE" && error.code !== "EOF") fail(error); });
    child.stdin?.end(input);
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    // Redacted before it is cut short, so a secret is never left half shown.
    child.stderr?.on("data", (chunk: Buffer) => { stderr = redactedTail(stderr + chunk.toString(), 8000); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); if (!failed) resolve({ code, stdout, stderr }); });
  });
}
async function gitAsync(worktree: string, args: string[], { index, onSpawn, input, ok = [0] }: { index?: string; onSpawn?: OnSpawn; input?: string; ok?: number[] } = {}): Promise<Result> {
  const result = await runProcess("git", ["-C", worktree, ...args], { cwd: worktree, env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env, onSpawn, input });
  if (result.code === null || !ok.includes(result.code)) throw new CatchUpGitError(args[0], (result.stderr || result.stdout).trim());
  return result;
}
const out = async (worktree: string, args: string[], options?: { index?: string; onSpawn?: OnSpawn; input?: string }) => (await gitAsync(worktree, args, options)).stdout.trim();
const isAncestor = async (worktree: string, ancestor: string, descendant: string, onSpawn?: OnSpawn) =>
  (await gitAsync(worktree, ["merge-base", "--is-ancestor", ancestor, descendant], { onSpawn, ok: [0, 1] })).code === 0;

/** A three-way merge on objects only (`git merge-tree`): the merged tree, or the paths that conflict. Nothing on disk changes. */
async function mergeTree(worktree: string, sides: string[], onSpawn?: OnSpawn): Promise<{ tree: string; conflicts: string[] }> {
  const { code, stdout } = await gitAsync(worktree, ["merge-tree", "--write-tree", "--name-only", "-z", ...sides], { onSpawn, ok: [0, 1] });
  const [tree, ...rest] = stdout.split("\0");
  const end = rest.indexOf("");
  return { tree: tree.trim(), conflicts: code === 1 ? [...new Set(rest.slice(0, end < 0 ? rest.length : end))] : [] };
}
/** Copies a worktree's index to `to`, keeping its file times: Git judges a "racily clean" entry from the index file's own time. */
function copyIndex(worktree: string, indexPath: string, to: string) {
  const source = resolve(worktree, indexPath);
  copyFileSync(source, to);
  const { atime, mtime } = statSync(source);
  utimesSync(to, atime, mtime);
}

/** Git operations a person or an agent can leave a worktree in the middle of. A catch-up never starts over one. */
const operations = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_LOG"];
/** The Git operation `worktree` is in the middle of, or "". */
export async function operationInProgress(worktree: string, onSpawn?: OnSpawn): Promise<string> {
  const paths = (await out(worktree, ["rev-parse", ...operations.flatMap(name => ["--git-path", name])], { onSpawn })).split("\n");
  return operations.find((_, i) => paths[i] && existsSync(resolve(worktree, paths[i]))) ?? "";
}

/**
 * Paths an update from tree `work` to tree `merged` would add where an ignored file or directory sits: an ignored
 * `.env` that main starts tracking, an added file inside or in place of ignored contents, or an added directory
 * where an ignored file is. `read-tree -u` overwrites ignored files without asking. Tracked and untracked files are
 * in `work`, so a path that only changes between file and directory there is Git's to handle.
 */
async function ignoredCollisions(worktree: string, work: string, merged: string, onSpawn?: OnSpawn): Promise<string[]> {
  const added = (await out(worktree, ["diff", "--no-renames", "--name-only", "-z", "--diff-filter=A", work, merged], { onSpawn })).split("\0").filter(Boolean);
  if (!added.length) return [];
  // `--directory` lists a wholly ignored directory once, with a trailing slash, so node_modules stays one line.
  const ignored = (await out(worktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { onSpawn })).split("\0").filter(Boolean);
  return added.filter(path => ignored.some(entry => {
    const dir = entry.endsWith("/"), name = dir ? entry.slice(0, -1) : entry;
    if (name === path || name.startsWith(`${path}/`)) return true;
    // A path inside an ignored file, or inside an ignored directory where something already sits on the way to it.
    return path.startsWith(`${name}/`) && (!dir || occupied(worktree, name, path));
  }));
}
/** Whether anything sits at `path`, or a non-directory sits on the way to it, below the existing directory `from`. */
function occupied(worktree: string, from: string, path: string): boolean {
  const parts = path.slice(from.length + 1).split("/");
  for (let i = 1; i <= parts.length; i++) {
    let stat;
    try { stat = lstatSync(join(worktree, from, ...parts.slice(0, i))); } catch { return false; }
    if (i === parts.length || !stat.isDirectory()) return true;
  }
  return false;
}

/** What `planCatchUp` found. `ready` carries a plan for `applyCatchUp`; the caller disposes of it either way. */
export type Planned =
  | { outcome: "current" }
  | { outcome: "blocked"; reason: string }
  | { outcome: "conflict"; files: string[]; what: string }
  | { outcome: "ready"; plan: CatchUpPlan };
export type CatchUpPlan = {
  worktree: string; ref: string; main: string; head: string; headTree: string; work: string; staged: string;
  ownCommits: boolean; branchTree: string; merged: string; stagedMerged: string; index: string; dispose: () => void;
};

/**
 * Works out how to bring `worktree`, on `branch`, up to date with the commit `main`, on Git objects alone: the branch
 * with main (a fast-forward when it has no commits of its own), then the uncommitted work on top, then anything staged.
 * Nothing in the worktree or its refs changes. A Git operation in progress, another branch checked out, a conflict in
 * any of the merges, or an ignored file in the way comes back as the outcome instead of a plan. A conflict's `what`
 * reads "conflicts in", "conflicts with changes staged in", or "would overwrite local files Git ignores:".
 */
export async function planCatchUp(worktree: string, main: string, branch: string, onSpawn?: OnSpawn): Promise<Planned> {
  const operation = await operationInProgress(worktree, onSpawn);
  const head = await out(worktree, ["rev-parse", "HEAD"], { onSpawn });
  if (await isAncestor(worktree, main, head, onSpawn)) return { outcome: "current" };
  if (operation) return { outcome: "blocked", reason: `the worktree is in the middle of a Git operation (${operation})` };
  const ref = (await gitAsync(worktree, ["symbolic-ref", "-q", "HEAD"], { onSpawn, ok: [0, 1] })).stdout.trim();
  if (ref !== `refs/heads/${branch}`) return { outcome: "blocked", reason: `the worktree has ${ref ? ref.replace(/^refs\/heads\//, "branch ") : "a detached HEAD"} checked out instead of ${branch}` };
  const temp = mkdtempSync(join(tmpdir(), "topiary-catch-up-"));
  const dispose = () => rmSync(temp, { recursive: true, force: true });
  try {
    const indexPath = await out(worktree, ["rev-parse", "--git-path", "index"], { onSpawn });
    // The work as it stands, untracked files included, written through a copy of the index so the real one is only read.
    const index = join(temp, "index");
    try { copyIndex(worktree, indexPath, index); }
    catch { await out(worktree, ["read-tree", "HEAD"], { index, onSpawn }); }
    await out(worktree, ["add", "-A"], { index, onSpawn });
    const work = await out(worktree, ["write-tree"], { index, onSpawn });
    // What is staged, usually the same as HEAD.
    const stagedIndex = join(temp, "staged");
    copyIndex(worktree, indexPath, stagedIndex);
    const staged = await out(worktree, ["write-tree"], { index: stagedIndex, onSpawn });
    const headTree = await out(worktree, ["rev-parse", `${head}^{tree}`], { onSpawn });
    const ownCommits = !await isAncestor(worktree, head, main, onSpawn);
    const branchMerge = ownCommits ? await mergeTree(worktree, [head, main], onSpawn) : { tree: await out(worktree, ["rev-parse", `${main}^{tree}`], { onSpawn }), conflicts: [] };
    const conflict = (files: string[], what = "conflicts in"): Planned => { dispose(); return { outcome: "conflict", files, what }; };
    if (branchMerge.conflicts.length) return conflict(branchMerge.conflicts);
    const merged = await mergeTree(worktree, [`--merge-base=${head}`, branchMerge.tree, work], onSpawn);
    if (merged.conflicts.length) return conflict(merged.conflicts);
    const stagedMerged = staged === headTree ? { tree: branchMerge.tree, conflicts: [] } : await mergeTree(worktree, [`--merge-base=${head}`, branchMerge.tree, staged], onSpawn);
    if (stagedMerged.conflicts.length) return conflict(stagedMerged.conflicts, "conflicts with changes staged in");
    const collisions = await ignoredCollisions(worktree, work, merged.tree, onSpawn);
    if (collisions.length) return conflict(collisions, "would overwrite local files Git ignores:");
    return { outcome: "ready", plan: { worktree, ref, main, head, headTree, work, staged, ownCommits, branchTree: branchMerge.tree, merged: merged.tree, stagedMerged: stagedMerged.tree, index, dispose } };
  } catch (error) { dispose(); throw error; }
}

function git(site: string, worktree: string, args: string[], { index, input }: { index?: string; input?: string } = {}): string {
  try {
    return execFileSync(site, "git", ["-C", worktree, ...args], { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: Number.POSITIVE_INFINITY, ...(index ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}) }).trim();
  } catch (error) {
    const failed = error as { stderr?: string; stdout?: string };
    throw new CatchUpGitError(args[0], (failed.stderr || failed.stdout || String(error)).trim());
  }
}

/** One Git command of applying a plan, with its call-site label. The step's trimmed output, or its `CatchUpGitError`, comes back. */
type GitStep = { site: string; args: string[]; index?: string; input?: string };
type Steps<T> = Generator<GitStep, T, string>;
/** Runs `steps` with blocking Git calls, so nothing else on the event loop runs until they are done. */
function runSteps<T>(worktree: string, steps: Steps<T>): T {
  let next = steps.next();
  while (!next.done) {
    let output: string;
    try { output = git(next.value.site, worktree, next.value.args, next.value); }
    catch (error) { next = steps.throw(error); continue; }
    next = steps.next(output);
  }
  return next.value;
}
/** Runs `steps` with each Git call off the event loop. */
async function runStepsAsync<T>(worktree: string, steps: Steps<T>): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    let output: string;
    try { output = await out(worktree, next.value.args, next.value); }
    catch (error) { next = steps.throw(error); continue; }
    next = steps.next(output);
  }
  return next.value;
}

/**
 * Applies a plan from `planCatchUp`: moves the branch (a fast-forward, or a merge commit titled `message` when it has
 * commits of its own) and updates the files with `read-tree -m -u`, keeping uncommitted work uncommitted and staged
 * changes staged. Synchronous, so the caller's check of the card holds throughout. Throws `CatchUpChanged`, having
 * changed nothing, when HEAD, the branch, what is staged or any planned file changed since planning. If writing the
 * files fails partway (a failing smudge filter, say), the branch goes back and the files it wrote go back to the work.
 * Returns whether it made a merge commit.
 */
export function applyCatchUp(plan: CatchUpPlan, message: [string, string], reflog: string): boolean {
  return runSteps(plan.worktree, applySteps(plan, message, reflog));
}
/**
 * `applyCatchUp` with each Git call off the event loop, for a caller that holds the card's worktree slot meanwhile
 * (the dependent update, L27), since the card can change between the calls.
 */
export function applyCatchUpAsync(plan: CatchUpPlan, message: [string, string], reflog: string): Promise<boolean> {
  return runStepsAsync(plan.worktree, applySteps(plan, message, reflog));
}
function* applySteps(plan: CatchUpPlan, message: [string, string], reflog: string): Steps<boolean> {
  const { worktree, ref, main, head, index } = plan;
  const stagedNow = join(index, "..", "staged-now");
  copyIndex(worktree, yield { site: "catch-up.applyCatchUp.index-path", args: ["rev-parse", "--git-path", "index"] }, stagedNow);
  if ((yield { site: "catch-up.applyCatchUp.head", args: ["rev-parse", "HEAD"] }) !== head || (yield { site: "catch-up.applyCatchUp.branch", args: ["symbolic-ref", "-q", "HEAD"] }) !== ref ||
    (yield { site: "catch-up.applyCatchUp.staged", args: ["write-tree"], index: stagedNow }) !== plan.staged) throw new CatchUpChanged("the card worktree changed while Topiary was bringing it up to date");
  // A dry run checks every file against the plan's snapshot (an edit since, or a new file in the way) before any is written.
  try { yield { site: "catch-up.applyCatchUp.dry-run", args: ["read-tree", "-m", "-u", "-n", plan.work, plan.merged], index }; }
  catch { throw new CatchUpChanged("files in the card worktree changed while Topiary was bringing it up to date"); }
  const newHead = plan.ownCommits
    ? yield { site: "catch-up.applyCatchUp.commit-tree", args: [...commitIdentityArgs(worktree), "commit-tree", plan.branchTree, "-p", head, "-p", main, "-m", message[0], "-m", message[1]] }
    : main;
  yield { site: "catch-up.applyCatchUp.update-ref", args: ["update-ref", "-m", reflog, ref, newHead, head] };
  try { yield { site: "catch-up.applyCatchUp.read-tree", args: ["read-tree", "-m", "-u", plan.work, plan.merged], index }; }
  catch (error) {
    yield { site: "catch-up.applyCatchUp.update-ref-undo", args: ["update-ref", ref, head, newHead] };
    yield* restoreWork(plan);
    throw error;
  }
  // The branch moved under the real index. Point it at the new commit, so the card's work stays unstaged as before,
  // or at the merged staged changes when some were staged. A refresh after `read-tree` only updates file stats.
  if (plan.staged === plan.headTree) yield { site: "catch-up.applyCatchUp.reset", args: ["reset", "-q"] };
  else {
    yield { site: "catch-up.applyCatchUp.read-tree-staged", args: ["read-tree", plan.stagedMerged] };
    try { yield { site: "catch-up.applyCatchUp.update-index", args: ["update-index", "-q", "--refresh"] }; } catch { /* Exit 1 only lists files that differ from the index. */ }
  }
  return plan.ownCommits;
}

/**
 * After `read-tree -u` failed partway, puts back each file it wrote: a file now holding main's version goes back to the
 * work's version, or is removed when the work did not have it, and a file it deleted comes back. A file that holds
 * anything else was not written by Topiary and is left alone. Best effort: Topiary already reports the failure.
 */
function* restoreWork(plan: CatchUpPlan): Steps<void> {
  const { worktree, work, merged } = plan;
  try {
    // `:old-mode new-mode old-blob new-blob status\0path\0` for each path the update would change.
    const fields = (yield { site: "catch-up.restoreWork.diff", args: ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", work, merged] }).split("\0");
    const zero = /^0+$/, restore: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [, , before, after] = fields[i].split(" "), path = fields[i + 1];
      const file = join(worktree, path);
      let now = "";
      // A filter that fails here too leaves `now` empty: the file is then not known to be Topiary's, and stays.
      try { if (lstatSync(file).isFile()) now = yield { site: "catch-up.restoreWork.hash", args: ["hash-object", "--", path] }; } catch { /* Missing, or unreadable. */ }
      if (zero.test(after)) { if (!existsSync(file)) restore.push(path); continue; }
      if (now !== after) continue;
      if (zero.test(before)) unlinkSync(file);
      else restore.push(path);
    }
    if (restore.length) yield { site: "catch-up.restoreWork.restore", args: ["restore", `--source=${work}`, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], input: `${restore.join("\0")}\0` };
  } catch { /* The branch is back; files that could not be restored show in `git status`. */ }
}
