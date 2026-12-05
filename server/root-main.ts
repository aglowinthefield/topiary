import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "./blocking.js";
import { safeGitOutput, gitOutputStream } from "./secrets.js";

// Topiary writes the repository root's main itself in four places: Approve's merge, bringing main level with origin
// before it, resetting main to origin/main, and a pull-request board's fast-forward after a sync. Each moves main
// through `moveRootMain`, so none can move another branch the root has checked out meanwhile.

/**
 * Git off the event loop: `read-tree` runs filters and fsmonitor, and the ref update the reference-transaction hook.
 * The error keeps the last 4,000 characters of Git's output, redacted first.
 */
function run(repo: string, args: string[], index?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // No output limit: the path lists read here grow with the change.
    execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY, env: { ...process.env, ...(index && { GIT_INDEX_FILE: index }), GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) =>
      error ? reject(new Error(`${args[0]} failed: ${safeGitOutput(stderr || stdout || error.message).trim().slice(-4000)}`)) : resolve(stdout));
  });
}

/** The branch checked out at `repo`, or "" for a detached HEAD. `symbolic-ref` reads no index, so it runs no repository program. */
export function rootBranch(repo: string): string {
  try { return execFileSync("root-main.rootBranch.symbolic-ref", "git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
}
/**
 * Refuses unless the root has main checked out at `tip`. Call it with no await before a write to the root: any await
 * lets the checkout change, and Git writes whichever branch the root has checked out.
 */
function requireRootOnMain(repo: string, tip: string): void {
  const head = rootBranch(repo);
  if (head !== "main") throw new Error(`The repository root left main while Topiary was updating it (it is ${head ? `on ${head}` : "in detached HEAD"}), so Topiary stopped. Check out main at ${repo}, then try again`);
  const main = execFileSync("root-main.requireRootOnMain.main", "git", ["-C", repo, "rev-parse", "refs/heads/main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (main !== tip) throw new Error("Main moved while Topiary was updating it, so Topiary stopped; try again");
}

/** Git would not update the files at the repository root (a local change or an untracked file was in the way); nothing moved. */
export class FilesRefused extends Error {}

/**
 * Paths an update from tree `from` to tree `to` would create in `worktree` where a local file already sits that Git
 * does not track, such as an ignored `.env` that main starts tracking: anything already on disk at an added path, or a
 * file `from` does not lose where an added path needs a directory. `read-tree -u` would overwrite those without asking.
 */
async function ignoredCollisions(worktree: string, from: string, to: string): Promise<string[]> {
  const [added, deleted] = [[] as string[], new Set<string>()];
  const fields = (await run(worktree, ["diff", "--no-renames", "--name-status", "-z", "--diff-filter=AD", from, to])).split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === "A") added.push(fields[i + 1]); else deleted.add(fields[i + 1]);
  const kind = (path: string) => { try { return lstatSync(join(worktree, path)).isDirectory() ? "dir" : "file"; } catch { return ""; } };
  const others = (await run(worktree, ["ls-files", "--others", "--directory", "-z"])).split("\0").filter(Boolean);
  return added.filter(path => {
    const parts = path.split("/"), parent = (i: number) => parts.slice(0, i + 1).join("/");
    if (kind(path) === "dir" && [...deleted].some(old => old.startsWith(path + "/"))) return others.some(other => other === path || other.startsWith(path + "/"));
    return !!kind(path) || parts.slice(0, -1).some((_, i) => kind(parent(i)) === "file" && !deleted.has(parent(i)));
  });
}

// This private, worktree-local ref pins both commits until main moves. Its deletion and the
// main update share one Git transaction, including when the parent process dies.
const intentRef = "refs/worktree/topiary-main-move";
type Kind = "merge" | "rebase" | "reset";
export async function pendingRootMove(repo: string) {
  const line = (await run(repo, ["for-each-ref", "--format=%(objectname)%00%(parent)%00%(subject)", intentRef])).trimEnd();
  if (!line) return null;
  const [id, parents, subject] = line.split("\0"), [from, to, extra] = parents.split(" ");
  const metadata: unknown = JSON.parse(subject);
  if (extra || !to || !Array.isArray(metadata) || metadata.length !== 4 || metadata[0] !== 1 ||
      !["merge", "rebase", "reset"].includes(metadata[1]) || typeof metadata[2] !== "string")
    throw new Error(`Invalid ${intentRef}; inspect the interrupted checkout at ${repo}`);
  return { id, from, to, kind: metadata[1] as Kind, owner: metadata[2] };
}

/** Never write checkout files or the real index on recovery. Rebuild the tracked work tree in
 * a fresh index: a copied index could hide an edit behind its stat cache or assume-unchanged bits. */
async function requireWrittenCheckout(repo: string, to: string) {
  const temp = await mkdtemp(join(tmpdir(), "topiary-root-retry-")), index = join(temp, "index");
  try {
    const tree = (await run(repo, ["rev-parse", `${to}^{tree}`])).trim();
    await run(repo, ["-c", "core.sparseCheckout=false", "read-tree", to], index);
    await run(repo, ["-c", "core.sparseCheckout=false", "-c", "core.fsmonitor=false", "add", "-A"], index);
    await run(repo, ["-c", "core.fsmonitor=false", "diff-files", "--quiet", "--ignore-submodules=none"], index);
    // `--quiet` answers by exit status, so no path list is read; Git failing counts as a difference too.
    if ((await run(repo, ["write-tree"], index)).trim() !== tree ||
        await run(repo, ["diff", "--cached", "--ita-visible-in-index", "--no-ext-diff", "--no-renames", "--quiet", "--ignore-submodules=none", to]).then(() => false, () => true))
      throw new Error(`The index or files at ${repo} differ from the interrupted update. Inspect the checkout before retrying`);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

/** Prepare the named ref update before writing files. After the prepare hook returns, recheck the
 * checkout and authorization under Git's ref locks. The index and worktree are not part of that transaction.
 */
export async function moveRootMain(repo: string, from: string, to: string, kind: Kind, allowed: () => void, owner: string = kind, resume?: string): Promise<void> {
  const paths = (await run(repo, ["rev-parse", ...["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"].flatMap(name => ["--git-path", name])])).trimEnd().split("\n");
  const check = () => {
    allowed(); requireRootOnMain(repo, from);
    if (paths.some(path => existsSync(resolve(repo, path)))) throw new FilesRefused("A merge, rebase, cherry-pick or revert is in progress at the repository root");
  };
  if (kind === "merge") await run(repo, ["merge-base", "--is-ancestor", from, to]);
  const checkCollisions = async () => {
    const collisions = await ignoredCollisions(repo, from, to);
    if (collisions.length) throw new FilesRefused(`${kind} failed: it would overwrite files Git does not track at ${repo}: ${collisions.slice(0, 10).join(", ")}. Move them aside, then try again`);
  };
  check();
  let intent = resume;
  if (resume) {
    const saved = await pendingRootMove(repo);
    if (saved?.id !== resume || saved.from !== from || saved.to !== to || saved.kind !== kind || saved.owner !== owner)
      throw new Error("The interrupted main update changed; inspect the repository before retrying");
  } else {
    intent = (await run(repo, ["-c", "user.name=Topiary", "-c", "user.email=topiary@localhost", "-c", "commit.gpgSign=false", "commit-tree", `${to}^{tree}`, "-p", from, "-p", to, "-m", JSON.stringify([1, kind, owner, randomUUID()])])).trim();
    // Create only. A different caller cannot replace an interrupted operation, even at the same main tip.
    await run(repo, ["update-ref", intentRef, intent, "0".repeat(intent.length)]);
  }
  const child = spawn("git", ["-C", repo, "update-ref", "--stdin", "-m", `${kind}: Topiary moved main to ${to}`], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<number | null>(done => child.once("close", done));
  let failure = "";
  const errors = gitOutputStream();
  child.stderr.setEncoding("utf8").on("data", chunk => { failure = (failure + errors.write(chunk)).slice(-4000); });
  child.on("error", error => { failure = safeGitOutput(error.message); });
  child.stdin.on("error", () => {}); // An early Git failure closes stdin too. Report its stderr.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let checkoutStarted = false;
  try {
    child.stdin.write(`start\nupdate refs/heads/main ${to} ${from}\nupdate ORIG_HEAD ${from}\ndelete ${intentRef} ${intent}\nprepare\n`);
    const expect = async (reply: string) => {
      if ((await lines.next()).value !== reply) { child.stdin.end(); await closed; throw new Error(`update-ref failed: ${failure + errors.end() || "unexpected transaction response"}`); }
    };
    await expect("start: ok");
    await expect("prepare: ok");
    if (resume) await requireWrittenCheckout(repo, to);
    else {
      await checkCollisions();
      check();
      checkoutStarted = true;
      try { await run(repo, ["read-tree", "-m", "-u", from, to]); }
      catch (error) { throw new FilesRefused((error as Error).message.replace(/^read-tree failed/, `${kind} failed`)); }
    }
    check();
    child.stdin.end("commit\n");
    await expect("commit: ok");
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
    // Once read-tree started, even a failed command may have written files. Leave the intent;
    // neither an exception nor a restart is permission to undo somebody's subsequent edit.
    if (!resume && !checkoutStarted) await run(repo, ["update-ref", "-d", intentRef, intent!]);
  }
  // The hook's output and exit status change nothing, as with `merge`.
  if (kind === "merge") await new Promise(resolve => spawn("git", ["-C", repo, "hook", "run", "--ignore-missing", "post-merge", "--", "0"], { stdio: "ignore" }).on("close", resolve).on("error", resolve));
}
