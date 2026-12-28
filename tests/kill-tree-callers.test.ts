import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { writeTopic } from "../server/chat.js";
import { discuss } from "../server/discuss.js";
import { draftPullRequest } from "../server/pr-draft.js";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { AutoReview } from "../server/auto-review.js";
import { Integration } from "../server/integration.js";
import { startServer } from "./server.js";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const realSetTimeout = setTimeout;
const realSleep = (ms: number) => new Promise(resolve => realSetTimeout(resolve, ms));
const until = async (done: () => boolean) => { for (let i = 0; i < 150 && !done(); i++) await realSleep(100); };

/**
 * A Pi stand-in that starts a long-lived descendant, prints `flood` characters, then hangs. The descendant records its
 * own pid once running. On Windows it is detached, which takes it out of the job libuv gives each child, as a tool
 * started through a shell would be; only Topiary's own job still holds it. A `stubborn` descendant ignores SIGTERM and
 * holds Pi's stdout, so the run cannot finish until Topiary force-kills it.
 */
function hangingPi(dir: string, flood: number, stubborn = false, readyUrl?: string) {
  const path = join(dir, "pi-hang");
  const ready = readyUrl ? `fetch(${JSON.stringify(readyUrl)}).catch(()=>{});` : "";
  const descendant = `${stubborn ? 'process.on("SIGTERM",()=>{});' : ""}require("fs").writeFileSync(${JSON.stringify(join(dir, "descendant.pid"))},String(process.pid));${ready}setInterval(()=>{},1000)`;
  writeFileSync(path, `#!/usr/bin/env node
require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: ["ignore", ${stubborn ? '"inherit"' : '"ignore"'}, "ignore"], detached: process.platform === "win32" });
// Output comes only once the descendant runs, so a caller that stops Pi on it never races the pid file.
const ready = () => require("fs").existsSync(${JSON.stringify(join(dir, "descendant.pid"))}) ? process.stdout.write("x".repeat(${flood}) + "\\n") : setTimeout(ready, 20);
ready();
setInterval(() => {}, 1000);
`);
  chmodSync(path, 0o755);
  return { path, descendant: () => Number(readFileSync(join(dir, "descendant.pid"), "utf8")) };
}

/** Stopping Pi must end the descendant too: `child.kill()` alone would leave it running. */
async function checkDescendant(pi: ReturnType<typeof hangingPi>) {
  const pid = pi.descendant();
  try {
    await until(() => !alive(pid));
    assert.equal(alive(pid), false, "descendant is gone");
  } finally { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
}
const descendantRecorded = (dir: string) => existsSync(join(dir, "descendant.pid")) && readFileSync(join(dir, "descendant.pid"), "utf8") !== "";

/** A committed repository, a board with one Ready card in it, and a worker whose Pi is `hangingPi`. */
function cardRun(dir: string, stubborn = false, readyUrl?: string) {
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const pi = hangingPi(dir, 0, stubborn, readyUrl);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), pi.path);
  const card = board.createCard({ title: "Hang", body: "", repo });
  board.setStatus(card.id, "ready");
  return { pi, board, worker, card: board.getCard(card.id)! };
}

const withDir = async (fn: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-kill-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("a chat topic that exceeds its output limit stops Pi and what Pi started", () => withDir(async dir => {
  const pi = hangingPi(dir, 250_000);
  await assert.rejects(writeTopic(pi.path, dir, [], "hello"), /Pi failed|topic/);
  await checkDescendant(pi);
}));

test("a pull request draft that exceeds its output limit stops Pi and what Pi started", () => withDir(async dir => {
  mkdirSync(join(dir, ".github"), { recursive: true });
  writeFileSync(join(dir, ".github", "pull_request_template.md"), "## Summary\n");
  const pi = hangingPi(dir, 1_100_000);
  const draft = await draftPullRequest({ card: { id: "c", title: "t", body: "" } as never, run: { output: "" } as never, worktree: dir, diff: async () => ({ files: [], patch: "", truncated: false }), owner: undefined, folderFiles: async () => null, piBin: pi.path, models: [] });
  assert.match(draft.problem, /output limit/);
  await checkDescendant(pi);
}));

test("a discussion that runs past ten minutes stops Pi and what Pi started", () => withDir(async dir => {
  const pi = hangingPi(dir, 10);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = discuss({ prompt: "hi", cwd: dir, piBin: pi.path, models: [] });
    const settled = result.then(() => undefined, error => error as Error);
    // The fake records its descendant before the timer fires; real time passes while waiting for the file.
    await until(() => existsSync(join(dir, "descendant.pid")) && readFileSync(join(dir, "descendant.pid"), "utf8") !== "");
    mock.timers.tick(10 * 60_000);
    assert.match((await settled)!.message, /timed out or exceeded/);
  } finally { mock.timers.reset(); }
  await checkDescendant(pi);
}));

test("an agent review runs for its board's run time limit, then stops Pi and what Pi started", () => withDir(async dir => {
  let ready!: () => void;
  const reviewerReady = new Promise<void>(resolve => { ready = resolve; });
  const control = createServer((request, response) => {
    response.end();
    if (request.url === "/ready") ready();
  });
  await new Promise<void>(resolve => control.listen(0, "127.0.0.1", resolve));
  const readyUrl = `http://127.0.0.1:${(control.address() as AddressInfo).port}/ready`;
  const { pi, board, card } = cardRun(dir, false, readyUrl);
  const repoBoard = board.boardForRepo(card.repo)!, data = join(dir, "data");
  board.setRunLimits(repoBoard.id, { timeoutMinutes: 30 });
  const auto = new AutoReview(board, new Integration(board, data), pi.path);
  const stopRequests: number[] = [];
  const processKill = process.kill;
  mock.method(process, "kill", ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === "SIGTERM") stopRequests.push(pid);
    return processKill(pid, signal);
  }) as typeof process.kill);
  const childKill = ChildProcess.prototype.kill;
  mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals | number) {
    if (signal === "SIGTERM" || signal === undefined) stopRequests.push(this.pid ?? 0);
    return childKill.call(this, signal);
  });
  // Date is mocked too, so the run can finish after auto-review was turned on without a real wait.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    board.setAutoReview(repoBoard.id, true);
    mock.timers.tick(1);
    // The card's run reached Review with one changed file, which the agent reviewer picks up on its next tick.
    const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
    execFileSync("git", ["-C", card.repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD"]);
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), "changed\n");
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    const reviewed = auto.tick();
    await reviewerReady;
    mock.timers.tick(20 * 60_000);
    assert.deepEqual(stopRequests, [], "the old fixed 20-minute limit did not request termination");
    assert.equal(board.getAutoReviewJob(run.id)?.state, "running", "still reviewing after the old fixed 20 minutes");
    mock.timers.tick(10 * 60_000);
    assert.equal(stopRequests.length, 1, "the board's 30-minute limit requested termination");
    await reviewed;
    const job = board.getAutoReviewJob(run.id);
    assert.equal(job?.state, "needs_human");
    assert.equal(job?.details, "Agent review timed out after 30 min, the board's run time limit");
  } finally {
    mock.reset();
    board.close();
    await new Promise<void>(resolve => { control.close(() => resolve()); control.closeAllConnections(); });
  }
  await checkDescendant(pi);
}));

test("Stop ends a card run's whole process tree, force-killing what ignores SIGTERM", () => withDir(async dir => {
  const { pi, board, worker, card } = cardRun(dir, true);
  try {
    const run = worker.start(card);
    await until(() => descendantRecorded(dir));
    worker.stop(run.id);
    await until(() => board.getRun(run.id)?.status === "failed");
    assert.match(board.getRun(run.id)?.error ?? "", /Topiary sent SIGTERM: manual stop/);
    await checkDescendant(pi);
  } finally { board.close(); }
}));

test("the run timeout ends a card run's whole process tree, force-killing what ignores SIGTERM", () => withDir(async dir => {
  const { pi, board, worker, card } = cardRun(dir, true);
  // Runs take their board's time limit unless a test sets one.
  const runTimeoutMs = 60_000;
  worker.timing = { ...worker.timing, runTimeoutMs };
  // The run's shim sends the SIGKILL in its own process once this grace has passed, so it is real time, kept short.
  worker.killGraceMs = 2_000;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const run = worker.start(card);
    const shimJson = join(dir, "data", "runs", run.id, "shim.json");
    await until(() => descendantRecorded(dir) && existsSync(shimJson));
    // The run row records the shim; Pi is the process the shim started.
    const piPid = (JSON.parse(readFileSync(shimJson, "utf8")) as { piPid: number }).piPid;
    mock.timers.tick(runTimeoutMs);
    if (process.platform === "win32") {
      // Ending the launcher closes the job, which ends every process in it at once, with no grace period.
      await until(() => board.getRun(run.id)?.status === "failed");
      assert.equal(alive(pi.descendant()), false, "the descendant ended with the job");
    } else {
      // Pi ends on SIGTERM; its descendant ignores it and holds the pipe until the SIGKILL that follows.
      await until(() => !alive(piPid));
      assert.equal(alive(piPid), false, "Pi exited on SIGTERM");
      assert.equal(board.getRun(run.id)?.status, "running", "the run waits for its stubborn descendant");
      await until(() => board.getRun(run.id)?.status === "failed");
    }
    assert.equal(board.getRun(run.id)?.status, "failed");
    assert.match(board.getRun(run.id)?.error ?? "", /Topiary sent SIGTERM: \d+-minute run timeout/);
  } finally { mock.timers.reset(); board.close(); }
  await checkDescendant(pi);
}));

// The run's Pi ends on SIGTERM, but a descendant ignores it and holds no pipe the server waits on, so the run closes at
// once. Without waiting for the pending SIGKILL the server would exit inside the grace period and leave it running.
// Only on Windows does a shutdown end card runs; elsewhere they outlive it (tests/run-reattach.test.ts).
test("a shutdown during a run's grace period still force-kills a descendant that ignores SIGTERM", { skip: process.platform !== "win32" && "card runs outlive a shutdown here" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-shutdown-"));
  const repo = join(home, "code", "alpha"), dataDir = join(home, "data"), fakePi = join(home, "pi-fake"), pidFile = join(home, "descendant.pid");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  // Detached on Windows to leave the job libuv gives each child; only Topiary's own job still holds it there.
  const descendant = `process.on("SIGTERM",()=>{});require("fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`;
  writeFileSync(fakePi, `#!/usr/bin/env node\nrequire("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "ignore", detached: process.platform === "win32" });\nsetInterval(() => {}, 1000);\n`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  let pid = 0;
  try {
    const post = async (path: string, input?: unknown) => (await fetch(`${url}/api${path}`, { method: "POST", headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined })).json();
    const boardId = (await post("/boards", { repo })).id;
    const card = await post(`/boards/${boardId}/cards`, { title: "Hang", body: "" });
    await post(`/boards/${boardId}/cards/${card.id}/status`, { status: "ready" });
    await post(`/boards/${boardId}/cards/${card.id}/start`);
    for (let i = 0; i < 200 && !(existsSync(pidFile) && readFileSync(pidFile, "utf8")); i++) await new Promise(resolve => setTimeout(resolve, 50));
    pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(alive(pid), "the descendant is running");

    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    if (process.platform === "win32") child.send({ type: "shutdown" }); else child.kill("SIGTERM");
    const result = await Promise.race([exited, new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 20_000))]);
    assert.equal(result, 0, `server exited with ${result}: ${output()}`);
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(alive(pid), false, "the descendant is gone once the server has exited");
  } finally {
    child.kill("SIGKILL");
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ }
    rmSync(home, { recursive: true, force: true });
  }
});

test("a replaced pull request draft settles once its grace period ends, even when a helper Pi started holds its output open", { skip: process.platform === "win32" && "ending the job stops the whole tree at once" }, () => withDir(async dir => {
  mkdirSync(join(dir, ".github"), { recursive: true });
  writeFileSync(join(dir, ".github", "pull_request_template.md"), "## Summary\n");
  // Pi exits on SIGTERM, but leaves a helper that ignores SIGTERM and shares its stdout, so `close` waits on the helper.
  const pidFile = join(dir, "helper.pid"), piPidFile = join(dir, "pi.pid"), pi = join(dir, "pi-helper");
  writeFileSync(pi, `#!/usr/bin/env node
require("fs").writeFileSync(${JSON.stringify(piPidFile)}, String(process.pid));
require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`)}], { stdio: ["ignore", "inherit", "inherit"] });
setInterval(() => {}, 1000);
`);
  chmodSync(pi, 0o755);
  const helper = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0);
  const abort = new AbortController();
  mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  try {
    const draft = draftPullRequest({ card: { id: "c", title: "t", body: "" } as never, run: { output: "" } as never, worktree: dir, diff: async () => ({ files: [], patch: "", truncated: false }), owner: undefined, folderFiles: async () => null, piBin: pi, models: [], signal: abort.signal });
    void draft.finally(() => { settled = true; });
    await until(() => helper() > 0);
    abort.abort();
    // Pi exits on SIGTERM; the draft must still be open, because the helper holds its output.
    const piPid = Number(readFileSync(piPidFile, "utf8"));
    await until(() => !alive(piPid));
    assert.equal(alive(piPid), false, "Pi exited on SIGTERM");
    assert.equal(settled, false);
    mock.timers.tick(5_000);
    await until(() => settled);
    assert.equal(settled, true, "the draft settled after the grace period");
    assert.match((await draft).problem, /newer attempt replaced/);
    await until(() => !alive(helper()));
    assert.equal(alive(helper()), false, "the helper is gone");
  } finally {
    mock.timers.reset();
    try { process.kill(helper(), "SIGKILL"); } catch { /* Already gone. */ }
  }
}));
