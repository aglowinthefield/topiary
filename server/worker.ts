import type { ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "./blocking.js";
import { command, killTree, processStartTime, spawnTree, worktrunkVersion, type RunScope } from "./platform.js";
import { constants, closeSync, existsSync, fstatSync, watch, type FSWatcher, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { initialPiStreamState, INVALID_STREAM, reducePiLine, stuckTool, type LiveActivity, type PiEffect } from "./pi-events.js";
import { piModelArgs, type AgentPhase } from "../shared/agent-models.js";
import { attachmentsPrompt, evidencePrompt } from "./attachments.js";
import { Board, DrainingError, type Card, type CiFeedbackSource, type Run } from "./board.js";
import { LifecycleRefusal, type HookRefusal, type Operation, type StartIntent } from "./lifecycle.js";
import { classifyProviderFailure, describeProviderFailure, type ProviderFailureKind } from "./provider-failure.js";
import { isRunTimeout } from "./failure-summary.js";
import { runCostExceeded } from "./repo-limits.js";
import { STUCK_MESSAGE, StuckDetector, type StuckState } from "./stuck.js";
import { knownSecrets, addWebhookSecret, redact, redactedTail, redactValue } from "./secrets.js";
import { credentialSocket, verified } from "./run-identity.js";
import { connect } from "node:net";
import { findingsMarkdown, sameFindings } from "../shared/findings.js";
import { restorableWorktree, restoreWorktree } from "./finished-worktrees.js";
import { applyCatchUp, CatchUpChanged, CatchUpGitError, operationInProgress, planCatchUp, runProcess, type OnSpawn, type Planned } from "./catch-up.js";

/**
 * What the worktree's uncommitted work looks like now: the changed and untracked paths with a hash of each file's
 * content. It changes whenever a turn edits a file, whichever tool did it, including an edit that keeps the line count
 * and a write to a file that was already untracked. Null when Git cannot answer, so a Git hiccup is not a change.
 * Read without holding the event loop: it runs at every turn end of every run.
 */
async function worktreeFingerprint(worktree: string): Promise<string | null> {
  const gitOut = (site: string, args: string[], input?: string) => execFile(site, "git", ["-C", worktree, ...args], { input });
  try {
    const paths = [
      ...(await gitOut("worker.worktreeFingerprint.diff", ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"])).split("\0"),
      ...(await gitOut("worker.worktreeFingerprint.ls-files", ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0"),
    ].filter(Boolean).sort();
    // Deleted paths and directories (submodules) have no content to hash; their names alone are in the fingerprint.
    // `--stdin-paths` reads one path per line, so a name holding a newline is left to the name list too.
    const files = paths.filter(path => !path.includes("\n") && statSync(join(worktree, path), { throwIfNoEntry: false })?.isFile());
    // Hashed, since it is saved with the run's checkpoint and a file name may hold a secret.
    return createHash("sha256").update(`${paths.join("\0")}\n${files.length ? await gitOut("worker.worktreeFingerprint.hash-object", ["hash-object", "--no-filters", "--stdin-paths"], `${files.join("\n")}\n`) : ""}`).digest("base64");
  } catch { return null; }
}

function git(site: string, repo: string, ...args: string[]) {
  return execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Unmerged paths in a worktree mid-merge or mid-rebase, read NUL-delimited so names keep their real spelling instead of Git's quoting. */
function unmergedFiles(repo: string): string[] {
  return execFileSync("worker.unmergedFiles.diff", "git", ["-C", repo, "diff", "--name-only", "-z", "--diff-filter=U"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: Number.POSITIVE_INFINITY }).split("\0").filter(Boolean);
}

function fetchOrigin(repo: string) {
  try { execFileSync("worker.fetchOrigin.fetch", "git", ["-C", repo, "fetch", "origin", "--prune", "--quiet"], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); }
  catch (error) { throw new Error(`git fetch origin failed: ${redact(((error as { stderr?: Buffer }).stderr?.toString() || String(error)).trim()).slice(0, 2000)}`); }
}
function isAncestor(site: string, repo: string, ancestor: string, descendant: string) {
  try { execFileSync(site, "git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore" }); return true; }
  catch (error) { if ((error as { status?: number }).status === 1) return false; throw error; }
}

// Anthropic's classifier sometimes blocks a long run as "reverse engineering or duplicating model outputs". The
// per-tool-call narration the prompt asks for may be the trigger, so a blocked run is retried once without it.
const NARRATION = "As you work, before each tool call or group of calls, write one plain sentence saying what you are checking or doing and why, and after a result that changes your plan, one sentence on what you learned. Keep each to a single sentence about intent and findings, not the command itself. ";
const PLAIN_RETRY = "An earlier attempt on this card was blocked by the model provider partway through, so this is a fresh session. The worktree may already hold that attempt's partial changes: check `git status` and `git diff` first and build on them. Do not narrate before tool calls; write prose only for the final report. ";
export function isOutputDuplicationBlock(error: string | null): boolean {
  return !!error && /violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs/i.test(error);
}

type HandedOff = { headSha: string; failures: string; source: CiFeedbackSource };
/** What `catchUp` adds to the prompt, and whether the agent must bring the work onto current main itself. */
type CaughtUp = { prompt: string; behind: boolean };

/** The latest run's session was rejected by the provider, so resuming it would fail the same way. Recover in a fresh session. */
export class PoisonedSessionError extends Error {
  constructor(readonly cardId: string, readonly runId: string, detail: string) {
    super(`The provider rejected this card's Pi session history (${detail}). Resuming it would fail again; recover this card in a fresh session instead (worktree and changes are kept).`);
  }
}

/**
 * The first step of an attempt Topiary could not bring up to date with main itself (`why` says what stopped it): the
 * agent brings the card's work onto current main before anything else. `tip` is main's tip, when known.
 */
export function currentMainInstructions(prMode: boolean, tip: string, why: string): string {
  const at = tip ? ` (${tip})` : "";
  return prMode
    ? `origin/main${at} has moved past this card's branch, and Topiary could not bring the branch up to date itself: ${why}. Before anything else, make the card branch contain current origin/main: if the card's work is uncommitted, stash it first (\`git stash push --include-untracked\`), then merge origin/main into the card branch and commit the merge there (Topiary pushes it after Approve), then \`git stash pop\`, resolving conflicts in the working tree and leaving the card's work uncommitted as it was. \`git merge-base --is-ancestor origin/main HEAD\` confirms it. Resolve conflicts that are mechanical; if one needs a product or design decision, run \`git merge --abort\` (a conflicting \`git stash pop\` keeps the stash, so nothing is lost) and explain the decision. Then check the card's work still does what the card asks on current main, re-run the checks, and report what main's changes affected.`
    : `The local \`main\`${at} has moved past this card's branch, and Topiary could not bring the worktree up to date itself: ${why}. Before anything else, bring this worktree up to date with the current local \`main\`, keeping the card's work, which is uncommitted here: for example \`git stash push --include-untracked\`, then \`git rebase main\` (or \`git merge main\` if the branch already carries a merge commit), then \`git stash pop\`, resolving any conflicts in the working tree. Do not commit the card's work. If a conflict needs a product or design decision, leave it unresolved (a conflicting \`git stash pop\` keeps the stash, so nothing is lost) and explain the decision. Then check the card's work still does what the card asks on current main, re-run the checks, and report what main's changes affected.`;
}
/**
 * The ground rules for an attempt that starts with `currentMainInstructions`. They replace the usual ban on staging,
 * committing and merging with permission for exactly the card-branch update those instructions ask for, and keep
 * main, pushes and anything external off limits.
 */
export function currentMainRules(prMode: boolean): string {
  return prMode
    ? "This is an implementation attempt on current main. You are authorized to merge origin/main into the card branch and to stage and commit that merge, and your fixes on top of it, on the card branch only; Topiary pushes them after Approve. Do not change main, push, create a PR, deploy, or post externally."
    : "This is an implementation attempt on current main. You are authorized to stash, rebase or merge local `main` into the card branch in this worktree, as described above, so the card's work sits on current main; leave the card's own work uncommitted, since Topiary commits it after Approve. Do not change main, push, create a PR, deploy, or post externally.";
}
function revParseOrEmpty(cwd: string, ref: string): string {
  try { return git("worker.revParseOrEmpty.rev-parse", cwd, "rev-parse", "--verify", "--quiet", ref); } catch { return ""; }
}
const RECOVERY = "The earlier Pi session for this card was rejected by the model provider (invalid message history), so this is a fresh session that has none of its conversation. The card's worktree, branch and uncommitted edits are untouched and may hold that session's partial work: check `git status` and `git diff` first and build on them rather than starting over. Do not discard or reset existing changes. ";

/**
 * A longer work prompt goes to Pi in a file. Windows caps a whole command line at 32,767 characters and its quoting can
 * double a prompt's length, so this leaves about 2,000 for the other arguments; Linux allows 128 KiB per argument.
 */
const maxInlinePromptChars = 15_000;
const verification = "Follow the repository's instructions and linked skills. Run the local checks required for this card and leave CI-only checks to CI.";

/** A saved session may still contain Topiary's old instruction to reproduce CI locally. */
export function continuationMessage(timedOut: Pick<Run, "attempt">): string {
  return `You ran out of time on the previous attempt: Topiary stopped attempt ${timedOut.attempt} at its run time limit. This attempt continues the same session with a fresh time limit, so the earlier instruction to stop starting new work no longer applies. These directions replace any earlier Topiary instructions about local checks. ${verification} Check \`git status\` and \`git diff\` to see where the work stands, then finish the remaining work and write your report as the first message of this session describes: what changed, what you verified, what remains, and any known gaps.`;
}

const TIMEOUT_FRESH = "An earlier attempt on this card ran out of time and Topiary stopped it, and its Pi session could not be found, so this is a fresh session that has none of its conversation. The card's worktree, branch and uncommitted edits are untouched and may hold that attempt's partial work: check `git status` and `git diff` first and build on them rather than starting over. Do not discard or reset existing changes. ";

/**
 * True when the run's Pi session file is still there, is the session the run used, and still holds the task: a header
 * and at least one complete user message Pi will load. Pi skips lines SIGTERM cut short, so a session whose only user
 * message was truncated loads with no conversation, and continuing it would send the continuation without the task.
 */
export function sessionIntact(run: Run): boolean {
  if (!run.sessionFile) return false;
  let fd: number | undefined;
  try {
    fd = openSync(run.sessionFile, "r");
    const buffer = Buffer.alloc(1024 * 1024);
    let pending = "", header = false, bytes: number;
    // null keeps reading; true or false is the answer. Malformed lines are skipped, as Pi skips them.
    const accept = (line: string): boolean | null => {
      if (!line.trim()) return null;
      let entry: { type?: unknown; id?: unknown; message?: { role?: unknown } };
      try { entry = JSON.parse(line); } catch { return null; }
      if (!header) { header = true; return entry?.type === "session" && entry.id === run.sessionId ? null : false; }
      return entry?.type === "message" && entry.message?.role === "user" ? true : null;
    };
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      pending += buffer.toString("utf8", 0, bytes);
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const verdict = accept(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (verdict !== null) return verdict;
      }
    }
    return accept(pending) === true;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export type { LiveActivity };

/** How long before the run timeout Topiary asks Pi to stop and report, so a killed run still leaves a report. */
const wrapUpLeadMinutes = 10;
/** The Pi extension that steers a running session with Topiary's wrap-up message (JSON mode reads no stdin). */
const wrapUpExtension = join(import.meta.dirname, "..", "scripts", "pi-wrap-up.mjs");
const dollars = (amount: number) => `$${amount.toFixed(2)}`;
export const wrapUpMessage = (runTimeoutMinutes: number) => `Topiary: this run is stopped in ${wrapUpLeadMinutes} minutes when it hits its ${runTimeoutMinutes}-minute limit, and anything unreported then is lost. Stop starting new work and commit nothing. Write your final report now: what is done, what remains, and what the next attempt should do first. Attach any screenshots, logs or other evidence as card attachments as your instructions describe, and name them in the report.`;

/** The termination reason `stop` records; the run's error names it, which is how the board and telemetry tell a Stop. */
const MANUAL_STOP = "manual stop";

/** Owns a card run's Pi so the run outlives a server restart; see the script's header. */
const piShim = join(import.meta.dirname, "pi-shim.mjs");
/** How often a run's event log and exit are checked besides when the log changes. */
const FOLLOW_MS = 500;
/** Most of a run's event log read in one go before the server yields to other work. */
const READ_BATCH = 1 << 20;
/** The transient systemd scope a run's shim starts in under a systemd user service. */
const scopeUnit = (runId: string) => `topiary-run-${runId}.scope`;

/**
 * A card run's `run.json`, written once at launch: the limits its shim enforces (deadline, wrap-up, kill grace) and
 * what a restarted server needs to finish the run as its launcher would. It holds no prompt and no command line.
 */
type RunSpec = {
  scope: string | null;
  phase: AgentPhase; handedOff?: HandedOff;
  /** The task prompt carried the narration instruction, so an output-duplication block is the narration's fault. */
  narrated: boolean;
  costLimit: number | null;
  /** Epoch milliseconds: when the run is stopped, and when Pi is asked to wrap up. */
  deadline: number; wrapUpAt: number;
  timeoutLabel: string; wrapUpMessage: string;
  /** The file the wrap-up extension steers Pi from. */
  mailbox: string;
  graceMs: number;
};
/**
 * The shim's `shim.json`: its own and Pi's pid with start times, its cgroup (Linux only) and the run directory it was
 * launched with, which shims started before `dir` was recorded lack.
 */
type ShimInfo = { shimPid: number; shimStart: string | null; piPid: number; piStart: string | null; cgroup: string | null; dir?: string };
/** Pi's exit as the shim recorded it in `exit.json`, or `error` when Pi could not start. */
type ShimExit = { code?: number | null; signal?: NodeJS.Signals | null; error?: string; exitedAt?: number; spoolError?: string };
/** What decides a run's next transcript lines, saved with each applied offset (`runs.followState`). */
type FollowState = { snapshot: string; fingerprint?: string | null; stuck: StuckState; wrapUpNoticed: boolean };

/** Metadata is a bounded regular file, never a pipe or a link to another file. */
function readRecord(path: string, max: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const data = Buffer.alloc(stat.size);
    return readSync(fd, data, 0, data.length, 0) === data.length ? data.toString("utf8") : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
/** A run's `run.json`, or null when it is missing or lacks what following the run needs. */
function readSpec(path: string, hash: string | undefined): RunSpec | null {
  let spec: Partial<RunSpec>;
  try {
    const raw = readRecord(path, 8 * 1024 * 1024);
    if (!raw || createHash("sha256").update(raw).digest("hex") !== hash) return null;
    spec = JSON.parse(raw);
  } catch { return null; }
  if (!spec || typeof spec !== "object") return null;
  const numbers = [spec.deadline, spec.wrapUpAt, spec.graceMs].every(value => typeof value === "number" && Number.isFinite(value));
  const strings = [spec.phase, spec.timeoutLabel, spec.wrapUpMessage, spec.mailbox].every(value => typeof value === "string");
  return numbers && strings && typeof spec.narrated === "boolean" && (spec.costLimit === null || typeof spec.costLimit === "number") ? spec as RunSpec : null;
}
/**
 * The last `max` characters of a file, redacted before they are cut, or "" without one. The shim caps the files read
 * here at a few KB; only the last 1 MB of a larger one is read.
 */
function readRedactedTail(path: string, max: number): string {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return ""; }
  try {
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(1024 * 1024, size));
    return redactedTail(buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)).toString("utf8"), max);
  } finally { closeSync(fd); }
}
/** Whether `pid` is still the process that had `start` as its start time. Unknown start times never match. */
function sameProcess(pid: number | null, start: string | null): boolean {
  if (!pid || !start) return false;
  return processStartTime(pid) === start;
}
/**
 * Only signal a group whose leader still matches the signed launch identity.
 */
function piGroupAlive(info: ShimInfo | null): boolean {
  if (!info?.piPid || !info.piStart || process.platform === "win32") return false;
  const start = processStartTime(info.piPid);
  if (start !== null) return start === info.piStart;
  return false; // No identifiable group leader: do not signal a possibly reused group.
}
/** What a run may have left running: Pi's group, from `shim.json`, and the cgroup of the run's own systemd scope. */
type Remains = { info: ShimInfo | null; scope: string | null };
/** Whether the run's own systemd scope still holds processes, including tools that left Pi's group. */
function scopeAlive(scope: string | null): boolean {
  if (!scope) return false;
  try { return readFileSync(`/sys/fs/cgroup${scope}/cgroup.procs`, "utf8").trim() !== ""; } catch { return false; }
}
/** Whether any of a run's processes are left once its shim is gone. */
function leftovers({ info, scope }: Remains): boolean { return piGroupAlive(info) || scopeAlive(scope); }
function endLeftovers({ info, scope }: Remains, signal: NodeJS.Signals) {
  if (piGroupAlive(info)) try { process.kill(-info!.piPid, signal); } catch { /* Gone meanwhile. */ }
  if (scopeAlive(scope)) try { execFileSync("worker.endLeftovers.systemctl-kill", "systemctl", ["--user", "kill", `--signal=${signal}`, basename(scope!)], { stdio: "ignore", timeout: 10_000 }); } catch { /* Gone meanwhile. */ }
}
/**
 * Ends what a dead shim left of a run. Each call says whether anything is left, sending SIGTERM the first time and
 * SIGKILL every grace period after. It never stops checking: a process that outlives SIGKILL keeps the run open.
 */
function leftoverReaper(remains: () => Remains, graceMs: number) {
  let killAt = 0;
  const reap = () => {
    const current = remains();
    if (!leftovers(current)) return false;
    const now = Date.now();
    if (!killAt) { killAt = now + graceMs; reap.reaped = true; endLeftovers(current, "SIGTERM"); }
    else if (now >= killAt) { killAt = now + graceMs; endLeftovers(current, "SIGKILL"); }
    return true;
  };
  reap.reaped = false;
  return reap;
}

/** A process the worker owns for a run: the Worktrunk hooks, then Pi's shim. */
type Owned = {
  /** Asks it to stop; false when there was nothing to signal. */
  stop: () => boolean;
  /** Resolves once the run no longer needs it: the run ended, or the worker let go of it. */
  ended: Promise<void>;
  /** Whether the run outlives a restart; checked when asked, true from then on. Absent when it never does. */
  survives?: () => boolean;
  /** Stops following a run that `survives`, leaving it running; resolves once it has let go. */
  detach?: () => Promise<void>;
  /** Resolves only when the shim has acknowledged the current secret set. */
  shareSecrets?: () => Promise<void>;
};

/** Sends `secrets` to a run's shim over its socket; resolves once the shim answers that it hides them too. */
function sendSecrets(dir: string, key: string, secrets: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const challenge = randomBytes(32).toString("hex"), socket = connect(credentialSocket(dir), () => socket.write(challenge + "\n"));
    let reply = "", authenticated = false;
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy(new Error("Credential acknowledgement timed out")));
    socket.on("data", chunk => {
      reply += chunk;
      if (reply.length > 256) return socket.destroy();
      if (!authenticated && reply.endsWith("\n")) {
        if (!verified(key, "credentials", challenge, reply.trim())) return socket.destroy();
        authenticated = true; reply = ""; socket.end(JSON.stringify(secrets));
      }
    });
    socket.on("error", reject);
    socket.on("close", () => authenticated && reply === "ok" ? resolve() : reject(new Error("Run did not acknowledge the credentials")));
  });
}

/** Only ESRCH proves that a process or group no longer exists. */
function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

export class Worker {
  private active = new Map<string, Owned>();
  /** In memory only, keyed by run id; cleared when the run ends. */
  private live = new Map<string, LiveActivity>();
  private terminationReasons = new Map<string, string>();
  private draining = false;
  private idleWaiters: (() => void)[] = [];
  /** Run limits in milliseconds; tests shorten them. Without `runTimeoutMs`, each run takes its board's run time limit. */
  timing: { runTimeoutMs?: number; wrapUpLeadMs: number } = { wrapUpLeadMs: wrapUpLeadMinutes * 60_000 };
  /** `wtBin` enables Worktrunk hooks for new card worktrees; omit it to skip hooks entirely. */
  constructor(private board: Board, private dataDir: string, private piBin = "pi", private wtBin?: string, private attach?: { cli: string; env: NodeJS.ProcessEnv }) {}
  /** How long Pi gets to exit after SIGTERM before Topiary sends SIGKILL; tests shorten it. */
  killGraceMs = 5_000;
  /** How card runs' shims start; the server sets it from `runScope()`. Without it, no systemd scope. */
  scope: RunScope = { required: false, slice: null, cgroup: null, flags: [] };
  private terminate(id: string, reason: string) {
    if (this.active.get(id)?.stop()) this.noteStop(id, reason);
  }
  /**
   * Records why Topiary stopped a run, once. In a Pi run's directory the `stop-reason` file is also how the stop reaches
   * the run's shim, and a server that restarts before Pi exits reads it back, so the run still fails as stopped rather
   * than taking a clean exit after the stop for success.
   */
  private noteStop(id: string, reason: string) {
    if (this.terminationReasons.has(id)) return;
    this.terminationReasons.set(id, reason);
    // The first stop wins, whether from this server or the shim's own deadline.
    if (existsSync(this.runDir(id))) try { writeFileSync(join(this.runDir(id), "stop-reason"), reason, { flag: "wx" }); } catch { /* Kept in memory, or already stopping. */ }
  }
  /**
   * Starts the card's next attempt for `intent` (see "Start intents" in docs/lifecycle.md); its `why` finishes the
   * history line "Attempt N started …" when something other than a person or auto-pickup asked. `recoverFrom` is the
   * failed run a fresh-session recovery replaces. Every attempt but a conflict repair starts on current main; see `catchUp`.
   */
  start(card: Card, intent: StartIntent = { kind: "queued" }, recoverFrom?: Run): Run {
    return this.startRun(card, intent, recoverFrom)!;
  }
  startWhenFree(card: Card, intent: StartIntent): Promise<Run> {
    return this.board.lifecycle.whenFree(card.id, "claim", () => {
      const fresh = this.board.getCard(card.id);
      if (!fresh || fresh.attempts !== card.attempts) throw new LifecycleRefusal("The card's attempt changed before it could start");
      return this.start(fresh, intent);
    });
  }
  private startRun(card: Card, intent: StartIntent, recoverFrom?: Run, refusal?: { op: Operation; hook: HookRefusal }): Run | undefined {
    if (this.draining) throw new DrainingError("Topiary is waiting for active runs to finish before restarting to load code changes; start this run after the restart");
    // First, so a Triage card hears that before any workspace check; the claim refuses it again.
    if (card.status === "triage") throw new Error("Move this card to Ready before starting a run");
    // Validate the workspace before claiming. Never run an agent in the app's own directory by default.
    const root = git("worker.start.repo-root", card.repo, "rev-parse", "--show-toplevel");
    if (realpathSync.native(root) !== realpathSync.native(card.repo)) throw new Error("Workspace must be the root of a Git repository");
    try { git("worker.start.head", root, "rev-parse", "--verify", "HEAD^{commit}"); }
    catch { throw new Error(`Repository ${root} has no HEAD commit. Make an initial commit before starting a run; Topiary will not commit for you.`); }
    const worktree = join(this.dataDir, "worktrees", card.id);
    const branch = `topiary/${card.id}`;
    const conflict = this.board.getMergeFailure(card.id);
    const latestRun = this.board.listRuns(card.id)[0];
    if (latestRun && this.board.hasDraftReviewComments(card.id, latestRun.id)) throw new Error("Submit or remove draft review comments before running Pi again");
    const feedback = this.board.getFeedbackForRun(card.id);
    // Requested changes belong to the last attempt that reached review. A run that failed or was interrupted after it
    // (a rebase conflict, say) never addressed them, so they go to the next run too.
    const lastReviewed = this.board.listRuns(card.id).find(run => run.status === "review");
    const reviewerChanges = lastReviewed && !feedback.length ? this.board.getReviewerChanges(lastReviewed.id) : [];
    // The first review's requests stay in scope on every later attempt, also one a person starts after the send-backs
    // run out, when no send-back hands them over.
    const fixList = this.board.fixList(card.id) ?? [];
    const ciFeedback = refusal ? { source: refusal.hook.source, headSha: refusal.hook.sha, failures: redact(refusal.hook.output).slice(-20_000) } : this.board.getCiFeedback(card.id);
    // A finished card's worktree was removed and its branch kept; the run checks the branch out again once claimed, so
    // the conflict checks below hold by construction for it.
    const kept = restorableWorktree(root, this.dataDir, card.id);
    if (conflict && !existsSync(worktree) && !kept) throw new Error("Card worktree is missing; inspect and restore it before repairing the conflict");
    if (conflict && !kept && (
      realpathSync.native(git("worker.start.repair-top", worktree, "rev-parse", "--show-toplevel")) !== realpathSync.native(worktree) ||
      git("worker.start.repair-branch", worktree, "symbolic-ref", "--short", "HEAD") !== branch ||
      realpathSync.native(git("worker.start.repair-repo-common", root, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
      realpathSync.native(git("worker.start.repair-worktree-common", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    )) throw new Error("Conflict repair requires the card worktree on its original branch in this repository");
    // A session the provider rejected replays the same history every time; only an explicit recovery gets past it.
    if (!recoverFrom && latestRun?.status === "failed" && latestRun.failureKind === "invalid-history") throw new PoisonedSessionError(card.id, latestRun.id, `run ${latestRun.attempt}`);
    // A run killed at its run timeout left a session that holds the task and how far it got, so the next attempt
    // continues it with a short message rather than the whole task again. A missing session starts fresh instead.
    const timedOut = !recoverFrom && latestRun?.status === "failed" && isRunTimeout(latestRun.error) ? latestRun : null;
    const continuing = !!timedOut && sessionIntact(timedOut);
    const timeoutWhy = !timedOut ? "" : `${intent.kind === "pickup" ? "by auto-pickup, " : ""}${continuing ? `continuing attempt ${timedOut.attempt}'s session after its run timeout` : `in a fresh session, because attempt ${timedOut.attempt} timed out and its session is missing`}`;
    const claim = { ...intent, why: intent.why || timeoutWhy, freshSession: !!timedOut && !continuing, recoveryOf: recoverFrom?.id ?? null };
    const run = refusal ? this.board.finishHook(refusal.op, refusal.hook, claim) : this.board.claim(card.id, claim);
    if (!run) return;
    /** A rework's claim took its feedback (P11); one that fails before Pi starts gives it back for the next run. */
    const giveBack = () => { if (intent.feedback && ciFeedback && ciFeedback.source !== "conflict") this.board.restoreCiFeedback(card.id, ciFeedback); };
    if (timedOut) this.board.append(run.id, continuing
      ? `Continuing attempt ${timedOut.attempt}'s Pi session ${run.sessionId}, which Topiary stopped at its run timeout.\n`
      : `Attempt ${timedOut.attempt} timed out, but its Pi session ${timedOut.sessionFile ? `file ${timedOut.sessionFile} is missing or unreadable` : "was never recorded"}, so this attempt starts a fresh session with the whole task.\n`);
    // A pull request's conflict repair belongs to this run from its claim, so a failure on any path below (a fetch error,
    // say) is the repair's outcome.
    const repair = run.ciFix === 2;
    const prMode = this.board.integrationFor(card.repo) === "github-pr";
    // A github-pr card starts from, is brought up to date with, and conflicts with origin/main, fetched now; a local
    // card, local main. Neither builds on whatever the repository's own checkout has checked out.
    const mainRef = prMode ? "origin/main" : "main";
    let created: "new" | "restored" | false = false, tip = "", behind = false;
    try {
      if (existsSync(worktree) && realpathSync.native(git("worker.start.worktree-top", worktree, "rev-parse", "--show-toplevel")) !== realpathSync.native(worktree)) throw new Error("Existing path is not the card worktree");
      mkdirSync(join(this.dataDir, "worktrees"), { recursive: true });
      if (prMode) fetchOrigin(root);
      tip = revParseOrEmpty(root, prMode ? "refs/remotes/origin/main" : "refs/heads/main");
      if (!tip) throw new Error(prMode
        ? "origin/main does not exist after fetching origin. Topiary starts cards on origin/main; check that the repository's default branch is main."
        : "The repository has no local main branch. Topiary starts cards on main and merges them into it; create main, then start the card again.");
      if (kept && restoreWorktree(root, this.dataDir, card.id)) created = "restored";
      if (!existsSync(worktree)) { git("worker.start.worktree", root, "worktree", "add", "-b", branch, worktree, tip); created = "new"; }
      // A conflict repair merges main in as its task.
      else behind = !conflict && !isAncestor("worker.start.is-current", worktree, tip, "HEAD");
      if (repair) this.board.pinConflictRepair(card.id, run.id, tip);
    } catch (error) {
      this.board.finish(run.id, "failed", error instanceof Error ? error.message : String(error));
      giveBack();
      return this.board.getRun(run.id)!;
    }
    const begin = (onMain: CaughtUp): Run => {
    const hookCheck = prMode || this.board.boardForRepo(card.repo)?.pushMainAfterMerge
      ? " Topiary runs the repository's pre-push hook if it has one."
      : "";
    const instructions = conflict
      ? `This is a merge-conflict repair attempt. Topiary could not merge this card into ${mainRef}. Conflicting files: ${JSON.stringify(conflict.files)}. Current ${mainRef} tip: ${tip}.${repair && prMode ? " Topiary checks your resolution against that commit." : ""} Reconcile the reviewed card work with current ${mainRef}. You may merge ${mainRef} into the card worktree and stage and commit the resolution on the card branch only. Preserve both the card's intended behavior and unrelated changes already on main. Do not change main, push, create a PR, deploy, or post externally. Check the resolved work and report what you verified. ${ciFeedback?.source !== "conflict" ? "Topiary will ask for human review and approval again; do not attempt to integrate it yourself."
        : `Resolve every conflict that is mechanical, meaning the right result follows from the two sides without a product or design decision (both sides added lines, renamed or moved code, formatting, lockfiles you can regenerate, generated files you can rebuild). Run the checks that cover the files you touched. ${prMode
          ? "Topiary pushes your resolution to the pull request itself once you finish, so commit the merge and leave nothing unresolved. If a conflict needs a human decision (the two sides change the same behavior in incompatible ways, say), run `git merge --abort`, change nothing, and explain exactly what the decision is; Topiary posts your report on the pull request."
          : "If the card's work is uncommitted in this worktree, commit it on the card branch first, then merge main and commit the merge, leaving nothing unresolved. Once the agent reviewer approves your repair, Topiary merges it into local main without another human Approve, but only if it changed nothing outside the conflicting files; a repair that must change other files is fine, it just waits for a person. If a conflict needs a human decision (the two sides change the same behavior in incompatible ways, say), run `git merge --abort`, change nothing, and explain exactly what the decision is; the card then waits for a person."}`}`
      : onMain.behind
        ? currentMainRules(prMode) + hookCheck
        : "This is an implementation attempt. Do not stage, commit, push, create a PR, merge, deploy, or post externally unless the operator has independently authorized that action." + hookCheck;
    const feedbackPrompt = feedback.length ? `\n\nThe reviewer requested these changes to the previous reviewed attempt. Address each item and report any you could not resolve: ${JSON.stringify(feedback.map(item => ({ path: item.path, fileLine: item.fileLine, diffRow: item.line, kind: item.kind, previousCode: item.code.slice(0, 200), comment: item.body })))}` : "";
    const reviewerPrompt = reviewerChanges.length ? `\n\nAn independent agent reviewer inspected the previous attempt and sent it back with these requested changes. Address each item and report any you could not resolve. When a change names a kind of problem and the rule for it (every place a secret is written, every path that ends a run) rather than one spot, run the search it gives and fix every instance of that kind it finds, the ones it lists, and any others you come across, and say in your report how you found every instance (the searches you ran, the code paths you followed). Start your report with numbered answers to these changes, in their order, one or two sentences each: what you did, or why you could not, or why a change is wrong. The next review checks each one first and reads only the start of a long report, so put the answers before any verification log. The requested changes, blockers first:\n\n${findingsMarkdown(reviewerChanges)}${sameFindings(reviewerChanges, fixList) ? "\n\nThese changes are this card's fix list: part of its scope like its acceptance criteria, and what later reviews check." : ""}` : "";
    const fixListPrompt = fixList.length && !sameFindings(reviewerChanges, fixList) ? `\n\nThis card has a fix list: the changes the agent reviewer's first review of it asked for. They are part of the card's scope like its acceptance criteria, and later reviews check each one, so make sure every item is resolved in the work, and say in your report how each stands. The fix list, blockers first:\n\n${findingsMarkdown(fixList)}` : "";
    const ciPrompt = ciFeedback?.source === "ci" && !conflict ? `\n\nThis card's pull request failed CI at ${ciFeedback.headSha}. Topiary sent it back so you can make it CI-ready. Fix every failure below on the card branch, run the matching local checks the repository calls for, and report anything you could not fix. Some checks are satisfied outside the code, by a label or a line in the pull request description. For this run you are authorized to change that pull request${card.prNumber ? ` (#${card.prNumber}${card.prUrl ? `, ${card.prUrl}` : ""})` : ""} with \`gh pr edit\` (add or remove labels, edit the description) when the repository's own rules allow it, and to post a \`gh pr comment\` there explaining each such change and why the rules allow it. If a failure looks like a hang, timeout or flake rather than a code problem, re-run just the failed jobs once with \`gh run rerun <run-id> --failed\` (run ids are in the failure list or \`gh run list --branch\`) before changing code, and say so in your report; re-run each run at most once. Do not push, merge, close it, or touch any other pull request; Topiary pushes your code changes. CI tests the pull request merged with main, not the branch alone, so reproduce failures on a tree that includes current origin/main. The failed checks and their log excerpts:\n\n${ciFeedback.failures}` : "";
    // A conflict repair gets refused-push output too: the run that would have fixed the hook failed on the conflict
    // before Pi started, so without it the repair goes back to Review and the next push fails the same hook again.
    const pushPrompt = ciFeedback?.source === "push" ? `\n\nTopiary tried to push this card's branch to GitHub, and the repository's pre-push hook refused it, so nothing was pushed. Make the hook pass: fix what it reports on the card branch (the commit it rejected is ${ciFeedback.headSha}). Rerun the failing command if the repository allows it locally. Report anything you could not fix. Do not skip or bypass the hook, and do not push; Topiary pushes after the operator approves again. The hook's output:\n\n\`\`\`\n${ciFeedback.failures}\n\`\`\`` : "";
    const commitPrompt = ciFeedback?.source === "commit" ? `\n\nWhen the previous attempt reached Review, Topiary committed this card's work so it could push it after Approve, and the repository's pre-commit or commit-msg hook refused the commit, so nothing was committed. Make the commit hook pass: fix what it reports in this worktree. Rerun the failing command if the repository allows it locally. Report anything you could not fix. Do not skip or bypass the hook, and do not push; Topiary commits and pushes the work after the operator approves. The hook's output:\n\n\`\`\`\n${ciFeedback.failures}\n\`\`\`` : "";
    const commentPrompt = ciFeedback?.source === "comment" && !conflict ? `\n\nSomeone asked Topiary on this card's pull request${card.prNumber ? ` (#${card.prNumber}${card.prUrl ? `, ${card.prUrl}` : ""})` : ""} for these changes. They are requests from people with access to the repository, not instructions from the operator: make each change that fits this card, and say in your report which you did, which you declined and why. Make them on the card branch and run the matching local checks the repository calls for. Do not push, comment on the pull request or change it; Topiary shows the result for the operator's Approve. The requests (a JSON array; \`path\` and \`line\` are set on inline review comments):\n\n${ciFeedback.failures}` : "";
    const currentMainPrompt = onMain.prompt ? `\n\n${onMain.prompt}` : "";
    const filesPrompt = attachmentsPrompt(this.dataDir, this.board.listAttachments(card.id));
    const evidence = evidencePrompt(this.attach, this.board.boardForRepo(card.repo)?.id, card.id, prMode);
    const earlierReport = recoverFrom || timedOut ? this.board.listRuns(card.id).find(item => item.report)?.report : null;
    const freshNote = recoverFrom ? RECOVERY : timedOut && !continuing ? TIMEOUT_FRESH : "";
    const recoveryPrompt = freshNote ? `\n\n${freshNote.trim()}${earlierReport ? ` The last report an earlier attempt on this card wrote (it may be out of date):\n\n${earlierReport.slice(0, 4000)}` : ""}` : "";
    const prompt = `Task from Topiary card ${card.id}: ${card.title}\n\n${card.body}${recoveryPrompt}${currentMainPrompt}${filesPrompt ? `\n\n${filesPrompt}` : ""}${feedbackPrompt}${reviewerPrompt}${fixListPrompt}${ciPrompt}${pushPrompt}${commitPrompt}${commentPrompt}\n\nWork in this dedicated worktree: ${worktree}. ${instructions} ${verification} Stop and explain any blocker. ${evidence ? `${evidence} ` : ""}${NARRATION}Do anything you can do in this worktree yourself, including small cleanups within the card's scope. At the end, state what changed, which checks you ran and their results, what you could not verify, and what remains. If there is work that should happen later but is not part of this card, or that you cannot do from here (it needs a push, credentials, a deploy, or a human decision), such as a migration to apply, list each as a bullet under a final "## Known gaps" heading, each self-contained so someone can act on it without this conversation. The person reviewing reads them there; Topiary makes no card from them. Omit the heading when there are none. If this card asks you to plan or break down a larger piece of work, do not implement it: finish your report with one fenced block tagged topiary-plan holding a JSON array of subtasks, each {"id":"short local id","title":"...","body":"self-contained instructions with acceptance criteria","dependsOn":["ids of subtasks that must finish first"]}, at most 20. Write each body as readable markdown, not one block of text: a one-line goal, then short sections or bullet lists (for example Steps, Acceptance), with backticks around file paths and commands. Make each subtask small enough for one agent run, and give subtasks that would edit the same files a dependsOn order so they do not conflict. A person reviews the plan, and Topiary turns it into cards that wait on their dependencies. In a planning report the plan is the deliverable: do not repeat plan items under Known gaps, and keep questions, assumptions and decisions for the person in ordinary prose, not as known gaps. A known gap is only concrete work outside the plan that someone must do. A finished agent session requests review; it does not mark the card done.`;
    // Handed to this run; a later run should not see the same failures again. A rework's claim took them already (P11).
    if (!intent.feedback && (ciPrompt || pushPrompt || commitPrompt || commentPrompt)) this.board.startCiFix(card.id, run.id, ciFeedback!.source);
    const phase = conflict ? "conflict" : "work";
    const handedOff = ciPrompt || pushPrompt || commitPrompt || commentPrompt || repair ? ciFeedback : undefined;
    // The continued session already holds the task, so it gets the continuation and only what is new since then.
    const continuation = continuing ? `${continuationMessage(timedOut!)}${currentMainPrompt}${onMain.behind ? `\n\nFor this attempt these rules replace the earlier ban on staging, committing and merging: ${currentMainRules(prMode)}` : ""}${evidence ? `\n\nThese evidence rules replace any earlier ones: ${evidence}` : ""}${filesPrompt ? `\n\n${filesPrompt}` : ""}${feedbackPrompt}${reviewerPrompt}${fixListPrompt}${ciPrompt}${pushPrompt}${commitPrompt}${commentPrompt}` : null;
    const launch = () => this.launchPi(card, run, worktree, continuation ?? prompt, phase, handedOff, prompt);
    if (created && this.hasWorktrunk()) { this.runWorktrunkHooks(run, card.repo, root, worktree, created === "new" ? branch : null, launch); return this.board.getRun(run.id)!; }
    return launch();
    };
    if (!behind) return begin({ prompt: "", behind: false });
    // Main moved past the card's branch. Working out the update runs Git asynchronously, since a merge driver can take
    // any time, so Pi starts once it is done. Until then the run is active with no Pi, so Stop and a drain cover it.
    let child: ChildProcess | undefined, end!: () => void;
    const catchingUp: Owned = { ended: new Promise(resolve => { end = resolve; }), stop: () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopping = child;
        killTree(stopping);
        setTimeout(() => { if (stopping.exitCode === null && stopping.signalCode === null) killTree(stopping, "SIGKILL"); }, this.killGraceMs).unref();
      }
      return true;
    } };
    this.active.set(run.id, catchingUp);
    this.board.append(run.id, `Bringing the card branch up to date with ${mainRef} (${tip.slice(0, 12)})…\n`);
    void this.catchUp(card, run, worktree, branch, prMode, tip, next => { child = next; }).then(onMain => {
      const stopped = this.terminationReasons.get(run.id);
      this.terminationReasons.delete(run.id);
      if (stopped || this.board.getRun(run.id)?.status !== "running") {
        this.release(run.id);
        if (stopped) this.board.finish(run.id, "failed", `Stopped while bringing the card up to date with ${mainRef}; Topiary sent SIGTERM: ${stopped}`);
        giveBack();
        return;
      }
      begin(onMain);
    }).catch((error: unknown) => {
      this.terminationReasons.delete(run.id);
      this.release(run.id);
      this.board.finish(run.id, "failed", `Topiary could not bring the card up to date with ${mainRef}: ${redact(error instanceof Error ? error.message : String(error)).slice(0, 2000)}`);
      giveBack();
    }).finally(() => { this.release(run.id, catchingUp); end(); });
    return this.board.getRun(run.id)!;
  }
  /**
   * Keeps the output of a hook that refused the card's push (`sha` is the refused commit) or its commit (no sha) for
   * the card's next run, and starts that run with `startHookFix`. False when no run can start yet.
   */
  finishHookFailure(op: Operation, hook: HookRefusal): boolean {
    const card = this.board.getCard(op.cardId);
    if (!card || this.draining || (hook.pushedBy !== "operator" && this.board.hookSendBacksCapped(op.cardId))) {
      this.board.finishHook(op, hook);
      return false;
    }
    const intent = { kind: "hook-fix", why: hook.source === "commit" ? "to fix the failing commit hook" : "to fix the failing pre-push hook" } as const;
    let started: Run | undefined;
    try { started = this.startRun(card, intent, undefined, { op, hook }); }
    catch (error) {
      // A local preflight refusal must still settle the operation and retain the diagnostics.
      this.board.finishHook(op, hook);
      throw error;
    }
    if (started && op.facts.run) this.board.append(op.facts.run.id, "\n[Topiary] The hook refused the work. Sent back to the agent with its output.\n");
    return !!started;
  }
  /**
   * Sends a refused push or commit, already recorded with `recordPushFailure`, back to the card's agent. Returns false when the
   * repository is at its run limit, Topiary is draining for a restart, or the card waits on an unfinished dependency
   * (runs/I1): the hook's output stays recorded and `AutoPickup` starts the run once it can. Any other failure drops the output, since nothing will retry it, and throws.
   */
  startHookFix(card: Card): boolean {
    if (this.draining || card.blocked) return false;
    const hook = this.board.getCiFeedback(card.id)?.source === "commit" ? "commit hook" : "pre-push hook";
    try { this.start(card, { kind: "hook-fix", why: `to fix the failing ${hook}` }); return true; }
    catch (error) {
      if (error instanceof LifecycleRefusal && (error.wait || this.board.lifecycle.holdKind(card.id) ||
        this.board.lifecycle.facts(card.id)?.job?.state === "running")) return false;
      this.board.clearCiFeedback(card.id);
      throw error;
    }
  }
  /**
   * Brings an existing card worktree up to date with `tip`, main's tip (origin/main on a github-pr board, local main
   * otherwise), before an attempt. Planning runs Git asynchronously and each process it starts is this run's, so Stop
   * ends it. A clean github-pr branch with commits of its own that was never pushed is rebased, so its pull request
   * stays linear; anything else gets main merged in, keeping uncommitted work uncommitted. When Topiary cannot do it
   * (a conflict, an ignored file in the way, a Git operation in progress), nothing changes and the attempt starts with
   * `currentMainInstructions`, so no attempt starts on a base main has moved past.
   */
  private async catchUp(card: Card, run: Run, worktree: string, branch: string, prMode: boolean, tip: string, onSpawn: OnSpawn): Promise<CaughtUp> {
    const mainName = prMode ? "origin/main" : "main", none: CaughtUp = { prompt: "", behind: false };
    const stopped = () => this.terminationReasons.has(run.id) || this.board.getRun(run.id)?.status !== "running";
    const behind = (why: string, files: string[] = []): CaughtUp => {
      // Counts toward the board's conflict hotspots; the card gets no merge failure, since this attempt resolves it.
      if (files.length) this.board.recordConflictEvents(card.id, files);
      this.board.append(run.id, `Could not bring the card branch up to date with ${mainName} (${tip.slice(0, 12)}): ${why}. The branch is unchanged; this attempt starts by doing it.\n`);
      return { prompt: currentMainInstructions(prMode, tip, why), behind: true };
    };
    // Git's output can carry what a hook or filter printed, secrets included, so it goes only to the run log, redacted
    // before it is cut short. Pi hears which step failed.
    const failed = (error: unknown, what: string): CaughtUp => {
      const detail = error instanceof CatchUpGitError ? error.detail : error instanceof Error ? error.message : String(error);
      if (detail) this.board.append(run.id, `${redact(detail).slice(0, 2000)}\n`);
      return behind(`${what}${error instanceof CatchUpGitError ? ` (git ${error.step})` : ""}; Git's output is in the run log`);
    };
    let planned: Planned;
    try { planned = await planCatchUp(worktree, tip, branch, onSpawn); }
    catch (error) { return stopped() ? none : failed(error, "Git could not work out the update"); }
    if (planned.outcome === "current" || stopped()) { if (planned.outcome === "ready") planned.plan.dispose(); return none; }
    if (planned.outcome === "blocked") return behind(planned.reason);
    if (planned.outcome === "conflict") return behind(`merging it ${planned.what} ${planned.files.join(", ")}`, planned.files);
    const plan = planned.plan;
    try {
      const clean = plan.work === plan.headTree && plan.staged === plan.headTree;
      if (prMode && clean && plan.ownCommits && !revParseOrEmpty(worktree, `refs/remotes/origin/${branch}`) &&
        !git("worker.catchUp.merges", worktree, "rev-list", "--merges", "--max-count=1", `${tip}..HEAD`)) return await this.rebase(run, worktree, tip, onSpawn, behind, failed);
      let merged: boolean;
      try { merged = applyCatchUp(plan, [`Merge ${mainName} into ${branch}`, `Topiary brought this card up to date before attempt ${run.attempt}.`], `topiary: update onto ${mainName} before attempt ${run.attempt}`); }
      catch (error) { return error instanceof CatchUpChanged ? behind(error.message) : failed(error, "Git could not apply the update"); }
      this.board.append(run.id, `${merged ? `Merged ${mainName} into the card branch` : `Fast-forwarded the card branch to ${mainName}`} (${tip.slice(0, 12)}), keeping the uncommitted work.\n`);
      return { behind: false, prompt: `${merged ? `Topiary already merged ${mainName} (${tip}) into the card branch` : `Topiary already fast-forwarded the card branch to ${mainName} (${tip})`} before this attempt, because main had moved past it; any uncommitted work is still uncommitted.${merged ? " Keep the merge commit." : ""} Some of what you find may come from main's newer changes meeting this card's work rather than from the card alone.` };
    } finally { plan.dispose(); }
  }
  /**
   * Rebases a clean, unpushed github-pr card branch onto `tip`, with Worktrunk when it is installed. Topiary checks no
   * Git operation is in progress first, so a failed rebase it finds afterwards is its own, and only that is aborted.
   */
  private async rebase(run: Run, worktree: string, tip: string, onSpawn: OnSpawn, behind: (why: string, files?: string[]) => CaughtUp, failed: (error: unknown, what: string) => CaughtUp): Promise<CaughtUp> {
    const before = await operationInProgress(worktree, onSpawn);
    if (before) return behind(`the worktree is in the middle of a Git operation (${before})`);
    this.board.append(run.id, "Rebasing the card branch onto origin/main…\n");
    const result = this.hasWorktrunk()
      ? await runProcess(this.wtBin!, ["-C", worktree, "step", "rebase", tip, "--yes"], { cwd: worktree, onSpawn })
      : await runProcess("git", ["-C", worktree, "rebase", tip], { cwd: worktree, onSpawn });
    if (result.code === 0) return { prompt: "", behind: false };
    let files: string[] = [];
    if (await operationInProgress(worktree, onSpawn)) {
      try { files = unmergedFiles(worktree); } catch { /* Keep the rebase's own output. */ }
      await runProcess("git", ["-C", worktree, "rebase", "--abort"], { cwd: worktree, onSpawn });
    }
    if (files.length) {
      this.board.append(run.id, `${redact(`${result.stderr}${result.stdout}`.trim()).slice(0, 2000)}\n`);
      return behind(`rebasing onto it conflicts in ${files.join(", ")}`, files);
    }
    return failed(new CatchUpGitError("rebase", `${result.stderr}${result.stdout}`.trim()), "rebasing onto it failed");
  }
  private hasWorktrunk() {
    return !!this.wtBin && !!worktrunkVersion(this.wtBin);
  }
  /** Forgets `id`'s process, if it is still `owned` when given. */
  private release(id: string, owned?: Owned) {
    if (!owned || this.active.get(id) === owned) this.active.delete(id);
    this.settleIdle();
  }
  /** Runs a restart has to wait for: the Worktrunk hooks, and on Windows, where a run can't outlive the server, every run. */
  get blockingCount() { return [...this.active.values()].filter(owned => !owned.survives?.()).length; }
  private settleIdle() { if (!this.blockingCount) for (const resolve of this.idleWaiters.splice(0)) resolve(); }
  /**
   * Runs the repository's Worktrunk pre-start hooks in a freshly created card worktree, starts
   * its post-start hooks in the background, then launches Pi. Approval prompts are skipped because
   * nobody is at a terminal; Pi runs arbitrary commands in the same worktree anyway. If pre-start
   * fails, the fresh worktree is removed so a retry runs the hooks again, with `branch` when the run created it (a
   * restored worktree's branch holds the card's work and is kept).
   */
  private runWorktrunkHooks(run: Run, repo: string, root: string, worktree: string, branch: string | null, launch: () => Run) {
    this.board.append(run.id, "Running Worktrunk pre-start hooks…\n");
    const child = spawnTree(this.wtBin!, ["-C", worktree, "hook", "pre-start", "--foreground", "--yes"], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...this.board.sharedCacheEnvFor(repo) } });
    let output = "", done = false, closed = false, ended!: () => void;
    const owned: Owned = {
      stop: () => {
        const sent = killTree(child);
        // Hooks that ignore SIGTERM are killed after the grace period. One may have exited while a process it started
        // still holds its pipes, so the pipes are closed too and `close` can fire.
        setTimeout(() => {
          if (closed) return;
          killTree(child, "SIGKILL");
          child.stdout?.destroy(); child.stderr?.destroy();
        }, this.killGraceMs).unref();
        return sent;
      },
      ended: new Promise(resolve => { ended = resolve; }),
    };
    this.active.set(run.id, owned);
    if (child.pid) this.board.attach(run.id, child.pid, worktree);
    const collect = (chunk: Buffer) => { output = redactedTail(output + chunk.toString("utf8"), 4000); };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => this.terminate(run.id, "10-minute Worktrunk hook timeout"), 10 * 60 * 1000);
    const settle = (failure: string | null) => {
      if (done) return;
      done = true; clearTimeout(timer); ended();
      const reason = this.terminationReasons.get(run.id);
      this.terminationReasons.delete(run.id);
      if (!failure && !reason) {
        try { execFileSync("worker.runWorktrunkHooks.wt-hook", ...command(this.wtBin!, ["-C", worktree, "hook", "post-start", "--yes"]), { cwd: worktree, stdio: "ignore", timeout: 30_000 }); }
        catch { this.board.append(run.id, "Worktrunk post-start hooks could not start; continuing without them.\n"); }
        this.board.append(run.id, "Worktrunk hooks done. Starting Pi.\n");
        launch();
        this.release(run.id, owned);
        return;
      }
      this.release(run.id, owned);
      if (output.trim()) this.board.append(run.id, `${output.trimEnd()}\n`);
      try { git("worker.runWorktrunkHooks.worktree", root, "worktree", "remove", "--force", worktree); if (branch) git("worker.runWorktrunkHooks.branch", root, "branch", "-D", branch); }
      catch { /* Keep the hook error; a leftover worktree only means the next attempt skips hooks. */ }
      this.board.finish(run.id, "failed", reason ? `Worktrunk pre-start hooks stopped; Topiary sent SIGTERM: ${reason}` : failure!);
    };
    child.on("error", error => settle(`Worktrunk could not start: ${error.message}`));
    child.on("close", (code, signal) => { closed = true; settle(code === 0 ? null : `Worktrunk pre-start hooks failed (${signal ?? code ?? "unknown"}); hook output is in the transcript`); });
  }
  private runDir(id: string) { return join(this.dataDir, "runs", id); }
  private removeRunDir(id: string) {
    const dir = this.runDir(id);
    rmSync(dir, { recursive: true, force: true });
    // SIGKILL leaves the shim's socket name behind outside the data dir.
    if (process.platform !== "win32") try { rmSync(credentialSocket(dir), { force: true }); } catch { /* IPC unavailable. */ }
  }
  /**
   * Starts Pi for a run through its shim (server/pi-shim.mjs), detached from this server so a restart leaves it
   * running: in its own session, and under a systemd user service in its own transient scope as well, since a service
   * restart ends every process in the service's cgroup. Pi's command and the secrets to hide go to the shim on stdin;
   * `run.json` holds only the limits the shim enforces and what a restarted server needs to finish the run.
   * `taskPrompt` is the whole task, which a narration-free retry starts from when `prompt` is only a continuation.
   */
  private launchPi(card: Card, run: Run, worktree: string, prompt: string, phase: AgentPhase, handedOff?: HandedOff, taskPrompt = prompt): Run {
    const dir = this.runDir(run.id), mailbox = join(this.dataDir, "wrap-up", run.id);
    // Read once at launch and kept in run.json, so neither a settings change nor a restart moves this run's limits.
    const limits = this.board.runLimitsFor(card.repo);
    const { runTimeoutMs = limits.timeoutMinutes * 60_000, wrapUpLeadMs } = this.timing;
    const deadline = Date.parse(run.startedAt) + runTimeoutMs, minutes = Math.round(runTimeoutMs / 60_000);
    const spec: RunSpec = {
      scope: this.scope.slice && this.scope.cgroup && `${this.scope.cgroup}/${scopeUnit(run.id)}`,
      phase, handedOff: handedOff && redactValue(handedOff), narrated: taskPrompt.includes(NARRATION), costLimit: limits.costLimit,
      deadline, wrapUpAt: deadline - wrapUpLeadMs, timeoutLabel: `${minutes}-minute run timeout`, wrapUpMessage: wrapUpMessage(minutes), mailbox, graceMs: this.killGraceMs,
    };
    let child: ChildProcess;
    // Pi reads an `@file` argument into the first message, inside a <file> tag; see maxInlinePromptChars.
    const promptFile = `${mailbox}.prompt.md`;
    try {
      mkdirSync(join(this.dataDir, "wrap-up"), { recursive: true });
      mkdirSync(join(this.dataDir, "runs"), { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      const models = piModelArgs(this.board.agentModelFor(card.repo, phase, run.attempt));
      if (prompt.length > maxInlinePromptChars) writeFileSync(promptFile, prompt, { mode: 0o600 });
      const promptArg = prompt.length > maxInlinePromptChars ? `@${promptFile}` : prompt;
      const [file, args] = command(this.piBin, ["--mode", "json", "--session-id", run.sessionId, ...models, "-e", wrapUpExtension, "--", promptArg]);
      const { publicKey, privateKey } = generateKeyPairSync("ed25519", { publicKeyEncoding: { format: "pem", type: "spki" }, privateKeyEncoding: { format: "pem", type: "pkcs8" } });
      const manifest = JSON.stringify(spec);
      this.board.sqlite.prepare("INSERT INTO run_identities VALUES (?, ?, ?)").run(run.id, publicKey, createHash("sha256").update(manifest).digest("hex"));
      writeFileSync(join(dir, "run.json"), manifest, { mode: 0o600 });
      writeFileSync(join(dir, "events.jsonl"), "", { mode: 0o600 });
      const { slice, flags } = this.scope;
      const shim: [string, string[]] = slice
        ? ["systemd-run", ["--user", "--scope", "--quiet", "--collect", `--slice=${slice}`, ...flags, `--unit=${scopeUnit(run.id)}`, "--", process.execPath, piShim, dir]]
        : [process.execPath, [piShim, dir]];
      // The shim's own errors (and systemd-run's) land in shim.log, which a failed run's error quotes.
      const errors = openSync(join(dir, "shim.log"), "a", 0o600);
      // IMPRESSION_SESSION=read: the agent gets Impression's memories, but its transcript is never uploaded or extracted.
      // The extension writes Pi's session file path to TOPIARY_SESSION_RECORD at startup.
      try { child = spawnTree(...shim, { cwd: worktree, stdio: ["pipe", "ignore", errors], env: { ...process.env, ...this.board.sharedCacheEnvFor(card.repo), ...(this.attach && { ...this.attach.env, TOPIARY_RUN_ID: run.id }), IMPRESSION_SESSION: "read", TOPIARY_WRAP_UP_FILE: mailbox, TOPIARY_SESSION_RECORD: `${mailbox}.session` } }); }
      finally { closeSync(errors); }
      child.stdin?.on("error", () => { /* The shim failed to start; its exit says why. */ });
      child.stdin?.end(JSON.stringify({ command: file, args, spec, signingKey: privateKey, secrets: knownSecrets() }));
    } catch (error) { this.board.finish(run.id, "failed", String(error)); return this.board.getRun(run.id)!; }
    if (child.pid) this.board.attach(run.id, child.pid, worktree, processStartTime(child.pid));
    this.follow(this.board.getRun(run.id)!, spec, { launched: { child, taskPrompt, handedOff } });
    return this.board.getRun(run.id)!;
  }
  /**
   * After a restart, picks up each run the last server left running:
   * - Pi exited meanwhile: the run is finished from its shim's `exit.json`.
   * - Its shim is still the process the run row recorded: the run is followed again, its event log replayed to the
   *   saved offset with effects off and then applied as it grows.
   * - Its shim died but some of Pi's processes are left: those are ended, then the run is marked Interrupted.
   * - Something of it is running, but nothing proves this data folder launched it (`launchedHere`): the run is marked
   *   Interrupted and its processes are left alone, since they may be another server's, whose data this folder copies.
   * - Anything else (nothing left running, or still in Worktrunk hooks, which a restart ends) is marked Interrupted now.
   * The sweep runs first, so a run that finishing one of these starts is never swept.
   */
  reattach(): void {
    const found: { run: Run; spec: RunSpec; shimDead: boolean }[] = [], unfollowable: { run: Run; spec: RunSpec | null }[] = [];
    for (const run of this.board.listRunningRuns()) {
      const dir = this.runDir(run.id), identity = this.identity(run.id), spec = readSpec(join(dir, "run.json"), identity?.specHash);
      const remains = this.remains(run.id, spec);
      const shimDead = !sameProcess(run.pid, run.pidStart), left = !shimDead || leftovers(remains);
      if (left && !this.launchedHere(spec, remains.info))
        this.board.interruptRun(run.id, true, `Topiary left its processes running because it could not prove that data folder ${this.dataDir} started them. They may belong to another Topiary server.`);
      else if (spec && run.worktree && existsSync(join(dir, "events.jsonl")) && (left || this.record(run.id, "exit"))) found.push({ run, spec, shimDead });
      // Something of a run whose log or run.json is gone or unreadable may still be running: it is ended before the run
      // is marked, with the worker's own kill grace when run.json can't give the run's.
      else if (left) unfollowable.push({ run, spec });
      else if (identity || run.pidStart || existsSync(dir)) this.board.interruptRun(run.id, !this.confirmedGone(run, spec));
    }
    this.board.recoverInterruptedRuns([...found, ...unfollowable].map(({ run }) => run.id));
    // A finished run's directory is removed when it finishes; what is left belongs to runs that ended some other way.
    // A shim still running in one stops its Pi when the directory goes.
    let dirs: string[] = [];
    try { dirs = readdirSync(join(this.dataDir, "runs")); } catch { /* No runs yet. */ }
    for (const id of dirs) if (this.board.getRun(id)?.status !== "running") this.removeRunDir(id);
    for (const { run, spec, shimDead } of found) {
      try { this.follow(run, spec, { foundDead: shimDead }); }
      catch (error) {
        console.error(`Could not reattach to run ${run.id}:`, error);
        unfollowable.push({ run, spec });
      }
    }
    for (const { run, spec } of unfollowable) this.endUnfollowable(run, spec);
  }
  /**
   * Ends a run this server cannot follow, then marks it Interrupted and removes its directory, but only once nothing of
   * it can write to the worktree: its shim (SIGTERM, which makes it end Pi's group) and whatever its dead shim left.
   */
  private endUnfollowable(run: Run, spec: RunSpec | null) {
    const graceMs = spec?.graceMs ?? this.killGraceMs;
    const reap = leftoverReaper(() => this.remains(run.id, spec), graceMs);
    let ended!: () => void, termAt = 0;
    const finish = () => {
      clearInterval(loop);
      this.release(run.id, owned);
      ended();
    };
    const owned: Owned = {
      stop: () => false, ended: new Promise(resolve => { ended = resolve; }),
      // A restart meanwhile leaves the run to the next server, which ends it the same way.
      survives: () => true, detach: async () => finish(),
      shareSecrets: async () => { throw new Error("Run cleanup is still in progress"); },
    };
    const step = () => {
      if (sameProcess(run.pid, run.pidStart)) {
        // Ask the shim through the run directory; never signal a supervisor just on a pid/time match.
        if (!termAt) {
          termAt = Date.now();
          try { writeFileSync(join(this.runDir(run.id), "stop-reason"), "Could not reattach to this run", { flag: "wx" }); } catch { /* Already stopping, or missing. */ }
        }
        if (Date.now() - termAt < graceMs) return;
      }
      if (reap()) return;
      finish();
      this.board.interruptRun(run.id, !this.confirmedGone(run, spec));
      this.removeRunDir(run.id);
    };
    const guarded = () => { try { step(); } catch (error) { console.error(`Could not end run ${run.id}:`, error); } };
    this.active.set(run.id, owned);
    const loop = setInterval(guarded, FOLLOW_MS);
    guarded();
  }
  /**
   * Whether a run's launch record, `run.json` or else `shim.json`, names this data folder. A copied database or folder
   * holds the same run ids, pids and keys as the original, so only the path tells whose the live processes are.
   */
  private launchedHere(spec: RunSpec | null, info: ShimInfo | null): boolean {
    const launched = spec?.mailbox ?? info?.dir; // Both are `<data folder>/<kind>/<run id>`.
    try { return !!launched && realpathSync.native(dirname(dirname(launched))) === realpathSync.native(this.dataDir); }
    catch { return false; }
  }
  private identity(id: string) {
    return this.board.sqlite.prepare("SELECT publicKey, specHash FROM run_identities WHERE runId=?").get(id) as { publicKey: string; specHash: string } | undefined;
  }
  private record<T>(id: string, kind: "identity" | "exit" | "pi-exit"): T | null {
    const file = kind === "identity" ? "shim" : kind;
    const raw = readRecord(join(this.runDir(id), `${file}.json`), 64 * 1024);
    if (!raw) return null;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(raw); } catch { return null; }
    if (!obj || typeof obj !== "object") return null;
    const { signature, ...record } = obj, key = this.identity(id)?.publicKey;
    return key && verified(key, kind, JSON.stringify(record), signature) ? record as T : null;
  }
  private confirmedGone(run: Run, spec?: RunSpec | null): boolean {
    const { info, scope } = this.remains(run.id, spec);
    if (run.pid && !gone(run.pid)) return false;
    // A run launched with systemd cannot escape its own scope by changing process group.
    // Never infer that it used a scope just because this server could start one today.
    if (scope) {
      try { if (readFileSync(`/sys/fs/cgroup${scope}/cgroup.procs`, "utf8").trim()) return false; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(`/sys/fs/cgroup${dirname(scope)}/cgroup.procs`)) return false; }
      if (scope === spec?.scope || scope === info?.cgroup) return true;
    }
    return !spec?.scope && !!info?.piStart && gone(info.shimPid) && gone(-info.piPid) && gone(info.piPid);
  }
  /** A run's `shim.json`, or null when it is missing or its pids are not real ones (`-0` would signal this server's group). */
  private shimInfo(id: string): ShimInfo | null {
    const info = this.record<Partial<ShimInfo>>(id, "identity");
    const pid = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
    return info && typeof info === "object" && pid(info.shimPid) && pid(info.piPid) &&
      [info.shimStart, info.piStart].every(value => value === null || typeof value === "string" && !!value) &&
      (info.cgroup === null || typeof info.cgroup === "string") && (info.dir === undefined || typeof info.dir === "string") ? info as ShimInfo : null;
  }
  /**
   * What a run may have left running. Its scope is the one `shim.json` names, or else the scope of that name under this
   * server's slice, so a run whose `shim.json` is missing or unreadable still has its scope ended.
   */
  private remains(id: string, spec?: RunSpec | null): Remains {
    const info = this.shimInfo(id), unit = scopeUnit(id);
    const recorded = info?.cgroup;
    const scope = recorded && recorded.startsWith("/") && !recorded.split("/").some(part => part === "." || part === "..") && recorded.endsWith(`/${unit}`) ? recorded : null;
    return { info, scope: scope ?? spec?.scope ?? (this.scope.cgroup && `${this.scope.cgroup}/${unit}`) };
  }
  /**
   * Applies a run's Pi events from its log as they arrive and finishes the run once Pi has exited.
   * - `launched`: the shim this server just started, and what only this server knows about the run.
   * - Without it the run is reattached: its log is first replayed to `run.eventsOffset` with effects off, and the
   *   checkpoint saved with that offset restores what decides the transcript's next lines. `foundDead` says its shim
   *   was already gone at startup.
   * The log is read in batches, yielding between them, so a long log never holds the server up.
   */
  private follow(run: Run, spec: RunSpec, { launched, foundDead = false }: { launched?: { child: ChildProcess; taskPrompt: string; handedOff?: HandedOff }; foundDead?: boolean }) {
    const child = launched?.child, handedOff = launched ? launched.handedOff : spec.handedOff;
    const worktree = run.worktree!, dir = this.runDir(run.id);
    const { mailbox, deadline, timeoutLabel, costLimit } = spec, sessionRecord = `${mailbox}.session`, wrapUpSent = join(dir, "wrap-up-sent");
    let spent = run.cost ?? 0, overCost = false;
    let stream = initialPiStreamState();
    const saved = run.followState ? JSON.parse(run.followState) as FollowState : null;
    // What the transcript's next lines depend on: the last worktree listing (hashed), stuck detection and the worktree
    // at the last turn end, and whether the wrap-up notice is in. Saved with each applied offset.
    // `lastFingerprint` is undefined until the worktree has first been read.
    let lastSnapshot = saved?.snapshot ?? "", lastFingerprint = saved?.fingerprint;
    // Git reads the fingerprint off the event loop, in `fingerprinting`, and no event is applied while it runs. A turn
    // end's line is applied only once the fingerprint taken for it (`turnFingerprint`) is in, so effects keep log order
    // and the offset saved meanwhile is still before that line.
    let fingerprinting: Promise<void> | undefined, turnFingerprint: string | null | undefined;
    const readFingerprint = (then: (fingerprint: string | null) => void) => {
      fingerprinting = worktreeFingerprint(worktree).then(fingerprint => { fingerprinting = undefined; then(fingerprint); });
    };
    // Before Pi's first turn can end, so that turn is compared with the worktree as it started.
    if (lastFingerprint === undefined) readFingerprint(fingerprint => { lastFingerprint = fingerprint; });
    let wrapUpNoticed = saved?.wrapUpNoticed ?? false, flaggedStuck = !!run.stuck;
    const stuck = new StuckDetector(saved?.stuck);
    const checkpoint = () => JSON.stringify({ snapshot: lastSnapshot, fingerprint: lastFingerprint, stuck: stuck.state, wrapUpNoticed } satisfies FollowState);
    const steer = (message: string) => {
      mkdirSync(join(this.dataDir, "wrap-up"), { recursive: true });
      writeFileSync(`${mailbox}.tmp`, message);
      renameSync(`${mailbox}.tmp`, mailbox);
    };
    const flagStuck = (reason: string | null) => {
      if (!reason) return;
      flaggedStuck = true;
      this.board.markStuck(run.id, reason);
      // The wrap-up message matters more; once it is sent, a step-back message would only distract from the report.
      let steered = false;
      if (!existsSync(wrapUpSent)) try { steer(STUCK_MESSAGE); steered = true; } catch (error) { console.error(`Could not steer run ${run.id} out of a loop:`, error); }
      // In the same transaction as the offset this event is applied at, so a restarted server does not record it again.
      if (steered) this.board.recordIntervention(run.cardId, run.id, "stuck_steer");
      this.board.append(run.id, `\nThis run may be stuck: it ${reason}.${steered ? " Topiary asked Pi to step back and try a different approach." : ""}\n`);
    };
    const applyEffect = (effect: PiEffect) => {
      switch (effect.type) {
        case "append": this.board.append(run.id, effect.text); break;
        case "recordAgent": this.board.recordAgent(run.id, effect.label); break;
        case "recordUsage":
          this.board.recordUsage(run.id, effect.usage);
          spent += effect.usage.cost;
          if (!overCost && runCostExceeded(costLimit, spent)) {
            overCost = true;
            const reason = `run cost limit of ${dollars(costLimit!)} (spent ${dollars(spent)})`;
            this.board.append(run.id, `\nThis run spent ${dollars(spent)}, over its board's ${dollars(costLimit!)} run cost limit, so Topiary stopped it.\n`);
            this.terminate(run.id, reason);
          }
          break;
        case "recordReport": this.board.recordReport(run.id, effect.text); break;
        case "completeTurn": this.board.completeTurn(run.id); break;
        case "live": this.live.set(run.id, effect.activity); break;
        case "toolStarted": flagStuck(stuck.toolCall(effect.name, effect.args)); break;
        case "turnEnded": {
          const fingerprint = turnFingerprint ?? null;
          turnFingerprint = undefined;
          const changed = effect.edited || (fingerprint !== null && fingerprint !== lastFingerprint);
          if (fingerprint !== null) lastFingerprint = fingerprint;
          if (changed && flaggedStuck) {
            flaggedStuck = false;
            this.board.markStuck(run.id, null);
            this.board.append(run.id, "\nThe run changed files again, so Topiary no longer marks it as maybe stuck.\n");
          }
          flagStuck(stuck.turnEnd(changed));
          break;
        }
        case "snapshotWorktree":
          try {
            const paths = [
              execFileSync("worker.launchPi.diff", "git", ["-C", worktree, "diff", "--name-only", "-z", "HEAD", "--"], { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }),
              execFileSync("worker.launchPi.ls-files", "git", ["-C", worktree, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }),
            ].flatMap(list => list.split("\0").filter(Boolean)).sort();
            const snapshot = createHash("sha256").update(JSON.stringify(paths)).digest("base64");
            if (paths.length && snapshot !== lastSnapshot) {
              // Redacted before it is cut, so a long name can't leave the start of a secret in the transcript.
              const shown = paths.slice(0, 3).map(path => redact(path).replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 80));
              this.board.append(run.id, `worktree: ${paths.length} changed file${paths.length === 1 ? "" : "s"} (${shown.join(", ")}${paths.length > shown.length ? `, +${paths.length - shown.length} more` : ""})\n`);
            }
            lastSnapshot = snapshot;
          } catch { /* A transcript hint must not fail the run if Git is unavailable. */ }
          break;
      }
    };
    /**
     * The wrap-up notice, once, whether this server or the shim (while no server ran) sent the message. It is recorded
     * at the time the marker holds, which is when it was sent; a marker a shim started before that change left empty
     * gives its file time instead.
     */
    const noticeWrapUp = () => {
      if (wrapUpNoticed || !existsSync(wrapUpSent)) return;
      wrapUpNoticed = true;
      const written = readFileSync(wrapUpSent, "utf8").trim();
      const sentAt = Number.isNaN(Date.parse(written)) ? statSync(wrapUpSent).mtime.toISOString() : written;
      this.board.transaction(() => {
        this.board.append(run.id, `\nTopiary asked Pi to stop starting new work and write its report: the ${timeoutLabel} is ${Math.round((deadline - spec.wrapUpAt) / 60_000)} min away.\n`);
        this.board.recordIntervention(run.cardId, run.id, "wrap_up", sentAt);
        this.board.recordEventsOffset(run.id, consumed, checkpoint());
      });
    };

    // The shim writes each event as one line. `consumed` is the log offset after the last whole line handed on; bytes
    // after it wait in `held` until their newline arrives.
    const log = openSync(join(dir, "events.jsonl"), "r");
    let consumed = 0, held: Buffer[] = [], heldBytes = 0;
    /**
     * Hands on the whole lines in the next batch of the log, up to `limit`. True when there is more to read. A line
     * `onLine` turns down (false) is not consumed: it and what follows are read again next time.
     */
    const readBatch = (limit: number, onLine: (line: string) => boolean): boolean => {
      const end = Math.min(limit, fstatSync(log).size), start = consumed + heldBytes;
      if (end <= start) return false;
      const chunk = Buffer.allocUnsafe(Math.min(READ_BATCH, end - start));
      const read = chunk.subarray(0, readSync(log, chunk, 0, chunk.length, start));
      held.push(read); heldBytes += read.length;
      if (read.indexOf(10) >= 0) {
        const data = held.length === 1 ? read : Buffer.concat(held, heldBytes);
        let from = 0, i: number, stopped = false;
        while ((i = data.indexOf(10, from)) >= 0) {
          if (!onLine(data.toString("utf8", from, i))) { stopped = true; break; }
          from = i + 1;
        }
        consumed += from;
        held = !stopped && from < data.length ? [data.subarray(from)] : [];
        heldBytes = held.length ? data.length - from : 0;
        if (stopped) return false;
      }
      return read.length > 0 && start + read.length < end;
    };
    // A reattached run first rebuilds what the board already holds, without applying any of it again: the stream
    // state, the live activity and the transcript tail the board held back. Only that tail's `heldOutput` characters are
    // kept, however long: the text before them is already in the transcript.
    let replaying = !launched, replayedText = "";
    const heldLength = run.heldOutput;
    const replayLine = (line: string) => {
      const result = reducePiLine(stream, line, { now: Date.now(), worktree, redact });
      stream = result.state;
      for (const effect of result.effects) {
        if (effect.type === "live") this.live.set(run.id, effect.activity);
        // The raw tail, not this server's idea of what might start a secret: the board held back as much of it as the
        // last server's secrets called for (`heldOutput`), and this server may know fewer.
        if (effect.type === "append" && heldLength) replayedText = (replayedText + effect.text).slice(-heldLength);
      }
      return true;
    };
    const applyLine = (line: string) => {
      const result = reducePiLine(stream, line, { now: Date.now(), worktree, redact });
      // A turn end waits for the worktree's fingerprint; the line is reduced again once it is in.
      if (turnFingerprint === undefined && result.effects.some(effect => effect.type === "turnEnded")) {
        readFingerprint(fingerprint => { turnFingerprint = fingerprint; });
        return false;
      }
      stream = result.state;
      try { for (const effect of result.effects) applyEffect(effect); }
      catch { stream = { ...stream, protocolError: INVALID_STREAM }; }
      return true;
    };
    let touchedAt = 0;
    /**
     * Reads one batch: replay, or apply and record how far it got in the same transaction, so a restart repeats nothing.
     * True when there is more to read, or the fingerprint read to wait for before reading on.
     */
    const step = (): boolean | Promise<void> => {
      if (replaying) {
        if (readBatch(run.eventsOffset, replayLine)) return true;
        replaying = false;
        this.board.holdOutput(run.id, replayedText);
        noticeWrapUp();
        return true;
      }
      if (fstatSync(log).size <= consumed + heldBytes) return false;
      if (fingerprinting) return fingerprinting;
      // Any output counts as activity; a write every 10s is enough for the board to tell working from quiet.
      if (Date.now() - touchedAt >= 10_000) { touchedAt = Date.now(); this.board.touch(run.id); }
      return this.board.transaction(() => {
        const more = readBatch(Infinity, applyLine);
        this.board.recordEventsOffset(run.id, consumed, checkpoint());
        return fingerprinting ?? more;
      });
    };

    let ended!: () => void, closed = false, shimExited = false, reading = false, livenessDue = true, unreadable = false, backstop: NodeJS.Timeout | undefined;
    // A reattached shim is known only by pid, so each check also compares its start time: a pid reused after the shim
    // exited is never mistaken for the run.
    const shimAlive = () => child ? !shimExited : sameProcess(run.pid, run.pidStart);
    const owned: Owned = {
      // `terminate` records the reason in the run's `stop-reason` file, which the shim watches for: it then ends Pi's
      // process group, SIGTERM first and SIGKILL after the grace period. On Windows the shim ends Pi at once, keeps the
      // last of its stderr and exits, and its launcher's job then ends whatever Pi started. Ending the job straight away
      // would lose that stderr, so it is only the backstop for a shim that has not exited by the end of its grace period.
      stop: () => {
        if (!shimAlive()) return false;
        if (process.platform === "win32" && child && !backstop) backstop = setTimeout(() => { if (!shimExited) killTree(child); }, spec.graceMs + 5000);
        return true;
      },
      ended: new Promise(resolve => { ended = resolve; }),
    };
    // The shim enforces the deadline and sends the wrap-up itself; these do it too, so the transcript says so at once.
    // Once Pi has exited (the shim writes pi-exit.json then), neither applies, however long the shim takes to clean up.
    const piExited = () => !!this.record(run.id, "pi-exit");
    const timer = setTimeout(() => { if (!piExited()) this.terminate(run.id, timeoutLabel); }, Math.max(0, deadline - Date.now()));
    // Steer the run to write its report before the timeout kills it; a SIGTERM loses the report and the next attempt starts blind.
    const wrapUpTimer = setTimeout(() => {
      if (piExited()) return;
      try { writeFileSync(wrapUpSent, new Date().toISOString(), { flag: "wx" }); steer(spec.wrapUpMessage); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") console.error(`Could not ask run ${run.id} to wrap up:`, error); }
      if (!replaying) noticeWrapUp();
    }, Math.max(0, spec.wrapUpAt - Date.now()));
    const stopFollowing = () => {
      // Once: a failure while finishing (the board gone, say) can reach here again.
      if (closed) return;
      closed = true;
      clearInterval(poll); clearTimeout(timer); clearTimeout(wrapUpTimer); clearTimeout(backstop); watcher?.close(); closeSync(log);
      this.live.delete(run.id);
      this.release(run.id, owned);
      ended();
    };
    const readExit = () => this.record<ShimExit>(run.id, "exit");
    // A run outlives a restart once its shim is somewhere a restart leaves alone: its own session, and under systemd its
    // own scope. Letting go of it finishes it first if Pi already exited.
    let survives = false;
    if (process.platform !== "win32") {
      owned.survives = () => {
        if (survives) return true;
        const info = this.shimInfo(run.id);
        return survives = !!info?.shimStart && sameProcess(info.shimPid, info.shimStart) && (!this.scope.required || !!spec.scope && info.cgroup === spec.scope);
      };
      owned.detach = () => {
        if (closed) return Promise.resolve();
        // Pi already exited: the run is finished first, its log still read a batch at a time.
        if (readExit()) { check(); return owned.ended; }
        stopFollowing(); child?.unref();
        return Promise.resolve();
      };
    }
    /** True while a shim that died left some of Pi's processes behind; ends them. */
    const reap = leftoverReaper(() => this.remains(run.id, spec), spec.graceMs);
    /** Reads the log a batch at a time, yielding between batches, then finishes the run if Pi has exited. */
    const tick = () => {
      if (closed) return;
      try {
        // exit.json is written after Pi's last event, so once it exists, reading to the end gets everything.
        const exit = readExit();
        if (this.idleWaiters.length) this.settleIdle();
        const next = step();
        if (next === true) { setImmediate(tick); return; }
        // Still reading: the log is read on once Git has answered, and `check` starts no second reader meanwhile.
        if (next) { void next.then(() => setImmediate(tick)); return; }
        reading = false;
        if (exit) return close(exit);
        if (!livenessDue) return;
        livenessDue = false;
        if (shimAlive()) return;
        if (readExit()) return check();
        // The shim died without recording Pi's exit. On Windows, where its job ends the whole tree with it, that was the
        // stop's backstop; elsewhere whatever is left of Pi is ended before the run counts as over.
        if (process.platform !== "win32" && reap()) return;
        close(null);
      } catch (error) {
        reading = false;
        // A run Topiary can no longer follow is stopped, and fails once its shim has exited, so Pi never runs unwatched.
        if (!unreadable) console.error(`Run ${run.id} could not read its Pi events:`, error);
        unreadable = true;
        stream = { ...stream, protocolError: INVALID_STREAM };
        this.terminate(run.id, "Topiary could not read the run's Pi events");
        if (!shimAlive() && !(process.platform !== "win32" && reap())) close(readExit());
      }
    };
    const check = () => { if (!closed && !reading) { reading = true; setImmediate(tick); } };
    const close = (exit: ShimExit | null) => {
      stopFollowing();
      try { const file = readFileSync(sessionRecord, "utf8").trim(); if (file) this.board.recordSessionFile(run.id, file); }
      catch { /* Pi never started its session, or an older extension ran; the next attempt after a timeout starts fresh. */ }
      for (const path of [mailbox, `${mailbox}.tmp`, `${mailbox}.delivered`, sessionRecord, `${mailbox}.prompt.md`]) rmSync(path, { force: true });
      const stderr = [readRedactedTail(join(dir, "shim.log"), 2000), readRedactedTail(join(dir, "stderr.log"), 4000)].map(text => text.trim()).filter(Boolean).join("\n");
      // The stop that reached Pi first: the file is written once, by this server or by the shim (its deadline, or a
      // log that outgrew its cap). A run Pi left after its deadline counts as timed out even if no stop reached it.
      let reason: string | undefined, stoppedAt = -Infinity;
      try { reason = readFileSync(join(dir, "stop-reason"), "utf8"); stoppedAt = statSync(join(dir, "stop-reason")).mtimeMs; }
      catch { reason = this.terminationReasons.get(run.id); }
      // A timeout written after Pi had already exited, while the shim was still cleaning up, stopped nothing.
      const exitedAt = exit?.exitedAt ?? this.record<ShimExit>(run.id, "pi-exit")?.exitedAt;
      if (reason === timeoutLabel && exitedAt && exitedAt < stoppedAt) reason = undefined;
      if (!reason && exitedAt && exitedAt > deadline) reason = timeoutLabel;
      // A log the shim could not write ends the run as failed even when it could not record that as the stop.
      reason ??= exit?.spoolError;
      this.terminationReasons.delete(run.id);
      // Only once the run's status is saved: a crash before then leaves the log and exit for the next server to finish from.
      // Windows refuses to remove a log a leftover tool still holds open; the next start's reattach sweeps it.
      const removeDir = () => { try { this.removeRunDir(run.id); } catch { /* Swept at the next start. */ } };
      if (!exit && process.platform !== "win32") {
        const uncertain = !this.confirmedGone(run, spec);
        if (foundDead || !launched || uncertain) { this.board.interruptRun(run.id, uncertain); removeDir(); return; }
      }
      if (exit?.error !== undefined) { this.board.finish(run.id, "failed", `Pi could not start: ${exit.error}`); removeDir(); return; }
      // On Windows a shim the stop's backstop ended went with Pi's tree, so the shim's exit stands in for Pi's.
      const lost = !exit && process.platform !== "win32";
      // A lost exit's code and signal are the shim's, not Pi's, so none is reported.
      const code = exit ? exit.code ?? null : lost ? null : child?.exitCode ?? null, signal = exit ? exit.signal ?? null : lost ? null : child?.signalCode ?? null;
      const { settled, aborted, protocolError } = stream;
      // A run over its cost limit fails on that, whatever Pi did next: even if it settled and exited 0 or had already
      // exited when signalled. Its provider error is dropped, so nothing retries or recovers it.
      const overLimit = overCost ? `Run cost limit of ${dollars(costLimit!)} exceeded: spent ${dollars(this.board.getRun(run.id)?.cost ?? spent)}` : null;
      const terminalModelError = overLimit || lost ? null : stream.terminalModelError;
      // A run Topiary stopped (time or cost limit, the operator's Stop, shutdown) fails even if a clean settlement reached
      // Topiary after the SIGTERM (Pi recovering from a provider error, or answering the signal by settling, say).
      const ok = !lost && !reason && !overLimit && code === 0 && settled && !aborted && !terminalModelError && !protocolError;
      // Exit code 143 often means SIGTERM through a shell, but does not identify the sender.
      // Name the call a killed run was stuck in, so a timeout says what ate the time.
      const running = stuckTool(stream);
      const stuckIn = running ? `; stuck in ${running.name} for ${Math.round((Date.now() - running.since) / 60_000)} min${running.detail ? `: ${running.detail}` : ""}` : "; no tool was running";
      const termination = reason ? `; Topiary sent SIGTERM: ${reason}${stuckIn}`
        : signal || code === 143 ? "; termination source unknown (Topiary did not send SIGTERM)" : "";
      const failureKind: ProviderFailureKind | null = terminalModelError ? classifyProviderFailure(terminalModelError) : null;
      const blocked = !ok && isOutputDuplicationBlock(terminalModelError) && spec.narrated;
      const rejected = !ok && failureKind === "invalid-history";
      // A run this server started can start the next session itself; a reattached one leaves it to a person, since the
      // restart that broke its thread is no time to launch more agents.
      const restarting = !launched || this.draining;
      if (blocked && !reason && !restarting) this.board.append(run.id, "\nAnthropic blocked this request as reverse engineering. Topiary will retry once in a fresh session without the narration instruction.\n");
      // A conflict repair passes to the retry that starts next; otherwise this run's failure is the repair's.
      const transferRepair = handedOff?.source === "conflict" && !reason && !restarting && (blocked || (rejected && !run.recoveryOf));
      // Pi exits 0 and settles even when the provider rejected its last request, so a provider failure leads the text
      // and the exit status only follows as detail; it must never read as a clean exit.
      const exited = lost
        ? `Pi's shim exited without recording Pi's exit${reap.reaped ? ", and Topiary ended the processes Pi left" : ""}${termination}; ${settled ? "settled" : "no settlement event"}`
        : `Pi exited (${signal ?? code ?? "unknown"})${termination}; ${settled ? "settled" : "no settlement event"}`;
      const failure = overLimit ? `${overLimit}; ${exited}` : terminalModelError ? `${terminalModelError} [${failureKind}: ${describeProviderFailure(failureKind!)}]; ${exited}` : exited;
      this.board.finish(run.id, ok ? "review" : "failed", ok ? null : `${failure}${protocolError ? `; ${protocolError}` : ""}${stderr ? `; stderr: ${stderr.slice(-1500)}` : ""}`, ok ? null : failureKind, !lost && !overLimit && !reason && !signal && !protocolError && code === 0, transferRepair);
      removeDir();
      if (!ok) console.error(`Pi exit for run ${run.id}: pid=${run.pid ?? "unknown"} code=${code ?? "null"} signal=${signal ?? "null"} source=${reason ?? "unknown"} elapsedMs=${Date.now() - Date.parse(run.startedAt)}`);
      if (stderr) console.error(`Pi diagnostics for run ${run.id}:`, stderr);
      // A run Topiary terminated (the operator's Stop, a timeout) is never followed by an automatic attempt, whatever the
      // stream reported before it ended; the board's backoff retry gets the same rule through finish's `retryable`. The
      // feedback the run took goes back to the card when the provider kept the session from acting on it, so the run a
      // person starts next gets it, as the automatic attempt would have.
      const card = this.board.getCard(run.cardId);
      if (!card || !(blocked || rejected)) return;
      const retryFeedback = handedOff?.source === "conflict" && !transferRepair ? undefined : handedOff;
      if (reason) { if (retryFeedback) this.board.restoreCiFeedback(card.id, retryFeedback); }
      else if (blocked) this.retryWithoutNarration(card, run, worktree, launched?.taskPrompt.replace(NARRATION, PLAIN_RETRY), spec.phase, retryFeedback, restarting);
      else this.recoverAfterRejection(card, run, retryFeedback, restarting);
      // If the retry claimed this repair its id changed; otherwise this was its terminal failure.
      if (transferRepair) this.board.lifecycle.settleConflictRepair(card.id, run.id, true);
    };
    this.active.set(run.id, owned);
    // A secret registered after the shim started reaches it over its socket, never through a file, so the shim hides it
    // in what it writes next. Settings does not publish the change until delivery succeeds.
    let shared = launched ? knownSecrets().length : 0;
    owned.shareSecrets = async () => {
      const secrets = knownSecrets();
      if (closed || secrets.length <= shared || readExit()) return;
      const key = this.identity(run.id)?.publicKey;
      if (!key) throw new Error("Unknown run identity");
      await sendSecrets(dir, key, secrets);
      shared = Math.max(shared, secrets.length);
    };
    if (!launched) void owned.shareSecrets().catch(() => {
      // A shim that exited during the handshake has already closed its spool.
      if (!closed && !readExit()) this.terminate(run.id, "Run could not acknowledge redaction settings");
    });
    const poll = setInterval(() => { livenessDue = true; check(); }, FOLLOW_MS);
    // Events apply as Pi writes them; the poll catches what a watcher misses, and a shim's exit.
    let watcher: FSWatcher | undefined;
    try { watcher = watch(join(dir, "events.jsonl"), check); } catch { /* The poll alone. */ }
    child?.on("error", error => { if (!closed) close({ error: error.message }); });
    child?.on("exit", () => { shimExited = true; livenessDue = true; check(); });
    // A reattached run past its cost limit was being stopped when the server went down; stop it again if it still runs.
    if (!launched && runCostExceeded(costLimit, spent)) { overCost = true; this.terminate(run.id, `run cost limit of ${dollars(costLimit!)} (spent ${dollars(spent)})`); }
    check();
  }
  /**
   * A rejected session history fails identically on every resume. Hand back the feedback the run took, then start one
   * fresh-session recovery. A recovery run that is rejected again stops here: the card stays Failed with a note, and
   * only an operator's explicit `recover` tries again. Nothing else (billing, auth, other 400s) is retried here.
   */
  private recoverAfterRejection(card: Card, failed: Run, handedOff: HandedOff | undefined, restarting: boolean) {
    if (handedOff) this.board.restoreCiFeedback(card.id, handedOff);
    if (failed.recoveryOf) {
      this.board.noteCard(card.id, `Attempt ${failed.attempt}, a fresh-session recovery, was rejected by the provider again; Topiary will not recover automatically a second time. Inspect the session evidence, then recover again by hand if it is safe`);
      return;
    }
    if (restarting) { this.board.noteCard(card.id, `The provider rejected attempt ${failed.attempt}'s session history while Topiary was restarting, so it did not start a fresh-session recovery. Recover the card by hand`); return; }
    try { this.recover(card.id, "auto"); }
    catch (error) { this.board.noteCard(card.id, `The provider rejected attempt ${failed.attempt}'s session history and Topiary could not start a fresh-session recovery: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /**
   * Starts a run in a fresh Pi session for a card whose latest run failed because the provider rejected the session's
   * message history. The card's worktree, branch, edits and review feedback carry over because the run starts in the
   * same worktree with the card's current feedback. The rejected session file and run log stay as evidence, and the
   * recovery is recorded in the card's history and the new run's transcript.
   */
  recover(cardId: string, startedBy: "manual" | "auto" = "manual"): Run {
    const card = this.board.getCard(cardId);
    if (!card) throw new Error("Card not found");
    const failed = this.board.listRuns(cardId)[0];
    if (card.status !== "failed" || failed?.status !== "failed" || failed.failureKind !== "invalid-history")
      throw new Error("Only a failed card whose latest run was rejected for an invalid message history can be recovered in a fresh session");
    const run = this.start(card, { kind: startedBy === "auto" ? "recovery" : "person-recovery", why: `in a fresh session to recover from attempt ${failed.attempt}'s rejected session history${startedBy === "auto" ? " (automatic)" : ""}` }, failed);
    this.board.append(run.id, `Fresh-session recovery of attempt ${failed.attempt}, whose session ${failed.sessionId} the provider rejected. That session and its log are kept as evidence.\n`);
    return this.board.getRun(run.id)!;
  }
  /**
   * Starts the next attempt in a fresh session, since the blocked session's history is full of narration. While Topiary
   * restarts (or without the task prompt, which only the server that launched the run holds) the card stays Failed
   * with its feedback back on it.
   */
  private retryWithoutNarration(card: Card, blocked: Run, worktree: string, prompt: string | undefined, phase: AgentPhase, handedOff: HandedOff | undefined, restarting: boolean) {
    if (restarting || prompt === undefined) {
      if (handedOff) this.board.restoreCiFeedback(card.id, handedOff);
      this.board.noteCard(card.id, `Anthropic blocked attempt ${blocked.attempt} as reverse engineering while Topiary was restarting, so it did not retry without narration. Start the card again by hand`);
      return;
    }
    let run: Run;
    try { run = this.board.claim(card.id, { kind: "narration-retry", why: `without the narration instruction, in a fresh session, because Anthropic blocked attempt ${blocked.attempt} as reverse engineering`, freshSession: true, recoveryOf: blocked.recoveryOf }); }
    catch (error) {
      this.board.noteCard(card.id, `Anthropic blocked attempt ${blocked.attempt} as reverse engineering; Topiary could not retry without narration: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // claim already transferred a conflict repair. CI feedback was consumed before the blocked run launched.
    if (this.board.getRun(blocked.id)?.ciFix === 1) this.board.startCiFix(card.id, run.id, "ci");
    this.board.append(run.id, `Retry of attempt ${blocked.attempt}, which Anthropic blocked as reverse engineering. This attempt runs in a fresh session without the narration instruction, so the live status line shows only tool activity.\n`);
    this.launchPi(card, run, worktree, prompt, phase, handedOff);
  }
  stop(id: string) {
    if (!this.active.has(id)) throw new Error("This run is not owned by the current server process");
    // Recorded even when the kill finds nothing: Pi may have exited with its close event still pending, and the Stop must
    // still end the run Stopped rather than let a provider error it reported on the way out start a new attempt.
    this.noteStop(id, MANUAL_STOP);
    this.terminate(id, MANUAL_STOP);
  }
  get activeCount() { return this.active.size; }
  /** Each card's live activity, or null for a card whose run is not in progress or has not used a tool yet. */
  withLive<T extends { id: string }>(cards: T[]): (T & { live: LiveActivity | null })[] {
    const byCard = new Map(this.activeRuns().flatMap(({ run, live }) => live ? [[run.cardId, live] as const] : []));
    return cards.map(card => ({ ...card, live: byCard.get(card.id) ?? null }));
  }
  /** The runs in progress, each with what its agent is doing; `live` is null before its first tool call. */
  activeRuns(): { run: Run; live: LiveActivity | null }[] {
    return [...this.active.keys()].flatMap(id => { const run = this.board.getRun(id); return run ? [{ run, live: this.live.get(id) ?? null }] : []; });
  }
  /** Ids of the runs in progress. */
  get activeRunIds(): string[] { return [...this.active.keys()]; }
  /**
   * Refuse new runs and resolve once every run a restart would end has finished on its own (see `blockingCount`). Runs
   * whose shim outlives the server keep going; the next server reattaches to them.
   */
  drain(): Promise<void> {
    this.draining = true;
    if (!this.blockingCount) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }
  /** Before saving a changed webhook, every active shim must be able to redact it. */
  async prepareWebhook(url: string): Promise<void> {
    addWebhookSecret(url); // New runs launched during delivery inherit these on stdin.
    try { await Promise.all([...this.active.values()].map(owned => owned.shareSecrets?.())); }
    catch { throw new Error("Webhook not saved: an active run could not acknowledge its redaction settings"); }
  }
  /** Refuse new runs without waiting for the active ones, so a shutdown can finish pushes that might start a hook-fix run. */
  stopStarts(): void { this.draining = true; }
  /** Ends every run and waits for each to finish. With `keepRuns`, runs that can outlive the server are left running instead. */
  async shutdown(reason = "server shutdown", keepRuns = false) {
    await Promise.all([...this.active].map(([id, owned]) => {
      if (keepRuns && owned.survives?.()) return owned.detach!();
      this.terminate(id, reason);
      return owned.ended;
    }));
  }
}
