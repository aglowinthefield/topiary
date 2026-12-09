import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Board } from "./board.js";
import { execFileSync } from "./blocking.js";

const run = promisify(execFile);

const gitSync = (site: string, repo: string, ...args: string[]) => execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Whether a card's worktree is gone and its kept branch can be checked out again: the branch exists and Git lists it
 * in no worktree. A worktree Git still lists was moved or deleted by hand, not by `FinishedWorktrees`, and may hold
 * work, so it is never pruned or replaced.
 */
export function restorableWorktree(repo: string, dataDir: string, cardId: string): boolean {
  const branch = `topiary/${cardId}`;
  if (existsSync(join(dataDir, "worktrees", cardId))) return false;
  try { gitSync("finished-worktrees.restorable.branch", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return false; }
  return !gitSync("finished-worktrees.restorable.list", repo, "worktree", "list", "--porcelain").split("\n").includes(`branch refs/heads/${branch}`);
}

/** Checks out a card's kept branch again where `FinishedWorktrees` removed its worktree, and returns whether it did. */
export function restoreWorktree(repo: string, dataDir: string, cardId: string): boolean {
  if (!restorableWorktree(repo, dataDir, cardId)) return false;
  try { gitSync("finished-worktrees.restore.add", repo, "worktree", "add", join(dataDir, "worktrees", cardId), `topiary/${cardId}`); } catch { return false; }
  return true;
}
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000 })).stdout.trim();

/**
 * Removes Done and archived cards' worktrees and keeps their branches. A finished card's worktree can hold gigabytes
 * of dependencies and build output, and merge cleanup keeps it whenever it can't prove the merge holds every attempt,
 * so without this they pile up. Nothing is lost (delivery/I3): the branch keeps every commit, and a worktree with
 * uncommitted or untracked files, or whose HEAD is not its card branch (a rebase in progress, say), is kept. Reopening
 * the card checks its branch out again (`restoreWorktree`). It sweeps at startup and every hour. Removals run one at a time, off the event loop.
 */
export class FinishedWorktrees {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  constructor(private board: Board, private dataDir: string) {}
  start(): void {
    void this.release();
    this.timer = setInterval(() => void this.release(), 60 * 60_000);
    this.timer.unref();
  }
  /** Queues `ids`, or every finished card with a worktree when omitted. */
  release(ids?: string[]): Promise<void> {
    this.queue = this.queue.then(() => this.releaseNow(ids)).catch(error => console.error(`Could not remove finished cards' worktrees: ${error instanceof Error ? error.message : String(error)}`));
    return this.queue;
  }
  /** Starts no further removal and resolves once the one in progress has finished. */
  async drain(): Promise<void> { this.stopped = true; clearInterval(this.timer); await this.queue; }
  private async releaseNow(ids?: string[]): Promise<void> {
    const dir = join(this.dataDir, "worktrees");
    for (const id of ids ?? (existsSync(dir) ? readdirSync(dir) : [])) {
      if (this.stopped) return;
      const worktree = join(dir, id), card = this.board.getCard(id);
      if (!card || !existsSync(worktree) || !this.board.beginFinishedCleanup(id)) continue;
      try {
        const kept = await this.keepReason(worktree, `topiary/${id}`);
        if (kept) { console.debug(`Kept finished card ${id}'s worktree: ${kept}`); continue; }
        // Without --force, Git refuses a worktree with changes it would lose.
        await git(card.repo, "worktree", "remove", worktree);
        this.board.noteCard(id, `Removed the finished card's worktree; its branch topiary/${id} keeps the work, and reopening the card checks it out again`);
      } catch (error) {
        console.error(`Could not remove finished card ${id}'s worktree: ${error instanceof Error ? error.message : String(error)}`);
      } finally { this.board.endCleanup(id); }
    }
  }
  private async keepReason(worktree: string, branch: string): Promise<string | null> {
    let head = "";
    try { head = await git(worktree, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { /* Detached HEAD. */ }
    if (head !== branch) return head ? `it is on ${head}, not ${branch}` : "its HEAD is detached";
    if (await git(worktree, "status", "--porcelain", "--untracked-files=all")) return "it has uncommitted or untracked files";
    return null;
  }
}
