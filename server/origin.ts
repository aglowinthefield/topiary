import { safeGitOutput } from "./secrets.js";
import { execFile } from "node:child_process";
import { execFileSync } from "./blocking.js";

// Local-mode boards never push, but their `main` should still track the shared repository when there is one.
// These helpers fetch `origin` best-effort: being offline is a warning, never a block.

function git(site: string, repo: string, args: string[], timeout?: number) {
  return execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}
/** `git` without blocking the server, for Approve: a fetch waits on the network and on origin. */
function gitAsync(repo: string, args: string[], timeout?: number): Promise<string> {
  return new Promise((resolve, reject) => execFile("git", ["-C", repo, ...args], { encoding: "utf8", timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout.trim())));
}

export function hasOrigin(repo: string): boolean {
  try { git("origin.hasOrigin.remote", repo, ["remote", "get-url", "origin"]); return true; } catch { return false; }
}

const fetchArgs = ["fetch", "origin", "--prune", "--quiet"];
function fetchWarning(error: unknown, timeoutMs: number): string {
  const failure = error as { stderr?: Buffer | string; code?: string; signal?: string };
  const detail = failure.code === "ETIMEDOUT" || failure.signal === "SIGTERM" ? `timed out after ${Math.round(timeoutMs / 1000)}s`
    : failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "Git output exceeded its buffer"
    : safeGitOutput(failure.stderr?.toString() || String(error)).trim().slice(0, 500);
  return `git fetch origin failed (${detail}); continuing with the last fetched origin/main`;
}
/** `git fetch origin` with a bounded timeout. Returns a warning instead of throwing when the fetch fails. */
export async function fetchOriginBestEffortAsync(repo: string, timeoutMs = 30_000): Promise<string | null> {
  try { await gitAsync(repo, fetchArgs, timeoutMs); return null; }
  catch (error) { return fetchWarning(error, timeoutMs); }
}

/** Commits on `ref` not on origin/main (`ahead`) and the reverse (`behind`), or null when origin/main is unknown. */
export function compareWithOriginMain(repo: string, ref = "main"): { ahead: number; behind: number } | null {
  try { git("origin.compareWithOriginMain.rev-parse", repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]); } catch { return null; }
  const [ahead, behind] = git("origin.compareWithOriginMain.rev-list", repo, ["rev-list", "--left-right", "--count", `${ref}...refs/remotes/origin/main`]).split(/\s+/).map(Number);
  return { ahead, behind };
}

/** Why approving into local main must wait, or null. Ahead of origin/main is fine; behind or diverged is not. */
export function behindOriginMessage(repo: string, state: { ahead: number; behind: number }): string | null {
  if (!state.behind) return null;
  const count = `${state.behind} commit${state.behind === 1 ? "" : "s"}`;
  if (state.ahead) return `Local main has diverged from origin/main (${state.ahead} local, ${count} behind). Reconcile main with origin/main at ${repo}, then approve again`;
  return `Local main is ${count} behind origin/main. Update main first (git -C ${repo} merge --ff-only origin/main), then refresh the diff and approve again`;
}
