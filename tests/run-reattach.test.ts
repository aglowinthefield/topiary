import { generateKeyPairSync } from "node:crypto";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { buildStats } from "../server/stats.js";
import { detectRunScope, processStartTime, type RunScope } from "../server/platform.js";
import { credentialSocket } from "../server/run-identity.js";
import { addSecret } from "../server/secrets.js";

// A run's Pi lives in a detached shim, so restarting the server leaves it running and the next server reattaches.
// Windows can't keep a run past the server, so its server ends runs on shutdown as before.
const skip = process.platform === "win32" && "a run outlives the server only off Windows";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

// The real clock, which `until` keeps using while a test mocks the worker's.
const realNow = Date.now, realSetTimeout = setTimeout;
async function until<T>(read: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, timeoutMs = 20_000): Promise<T> {
  const end = realNow() + timeoutMs;
  while (true) {
    const value = await read();
    if (value) return value;
    if (realNow() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => realSetTimeout(resolve, 50));
  }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };

/** Files under `dir` whose bytes contain `text`. */
function filesContaining(dir: string, text: string): string[] {
  const found: string[] = [];
  const walk = (path: string) => {
    let stat;
    try { stat = statSync(path); } catch { return; }
    if (stat.isDirectory()) { for (const name of readdirSync(path)) walk(join(path, name)); return; }
    try { if (readFileSync(path).includes(text)) found.push(path); } catch { /* Removed meanwhile. */ }
  };
  walk(dir);
  return found;
}

function gitRepo(repo: string) {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
}

/** What every fake Pi script starts with: `emit`, `say` and `wait`, which resolves once the named gate file exists. */
const fakeHeader = (gates: string) => `const fs = require("node:fs");
const gate = name => fs.existsSync(${JSON.stringify(gates)} + "/" + name);
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
// A fake whose shim the test killed keeps running, as Pi would until its next write.
process.stdout.on("error", () => {});
const say = text => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
const settle = text => { emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }); emit({ type: "agent_settled", aborted: false }); };
// Exits once the test's directory is gone, so a fake whose shim the test killed doesn't wait forever.
const wait = name => new Promise(resolve => { const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(gates)})) process.exit(0); if (gate(name)) { clearInterval(timer); resolve(); } }, 20); });
`;

/**
 * A board, a repository and a fake Pi running `body` (after `fakeHeader`), with workers that play successive servers
 * on one data directory.
 */
function fixture(body: string, data = "data", repoName = "repo") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reattach-"));
  const repo = join(dir, repoName), gates = join(dir, "gates"), fakePi = join(dir, "pi-fake"), script = join(dir, "pi-fake.cjs");
  gitRepo(repo); mkdirSync(gates);
  writeFileSync(script, `${fakeHeader(gates)}(async () => {\n${body}\n})();\n`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
  chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite"));
  const card = board.createCard({ title: "Long run", body: "", repo });
  board.setStatus(card.id, "ready");
  const dataDir = join(dir, data);
  const worker = (timing?: { runTimeoutMs?: number; wrapUpLeadMs: number }, scope?: RunScope, graceMs = 1000) => {
    const item = new Worker(board, dataDir, fakePi);
    item.killGraceMs = graceMs;
    if (timing) item.timing = timing;
    if (scope) item.scope = scope;
    return item;
  };
  const runDir = (runId: string) => join(dataDir, "runs", runId);
  const finished = (runId: string) => until(() => { const run = board.getRun(runId)!; return run.status !== "running" && run; }, "the run to finish");
  return {
    dir, repo, board, card, worker, runDir, finished, gate: (name: string) => writeFileSync(join(gates, name), ""),
    start: (item: Worker) => item.start(board.getCard(card.id)!),
    /** Waits for the shim to start Pi, and returns what it recorded. */
    shim: (runId: string) => until(() => readJson(join(runDir(runId), "shim.json")), "the shim to start Pi"),
    cleanup: () => { board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/**
 * A server on a temporary data dir and a fake Pi that writes "line 1" to "line 5", waits for the `go` file, writes
 * lines 6 to 8, waits for `go2`, then writes 9 and 10 and settles. With a `crash` file it exits 1 after line 8 instead.
 * `script` replaces that fake's body.
 */
async function withServer(check: (f: {
  /** Starts a server; `cwd` is the checkout it serves and updates (this one by default, which isn't on main). */
  launch: (env?: NodeJS.ProcessEnv, cwd?: string) => Promise<ChildProcess>;
  savedWebhook: () => Promise<string>;
  settings: (url: string) => Promise<number>;
  stopServer: (child: ChildProcess) => Promise<void>;
  startRun: () => Promise<{ cardId: string; runId: string; run: () => Promise<any>; card: () => Promise<any> }>;
  gate: (name: "go" | "go2" | "crash") => void;
  runDir: (runId: string) => string;
  dataDir: string;
}) => Promise<void>, script?: string) {
  const home = mkdtempSync(join(tmpdir(), "topiary-reattach-"));
  const repo = join(home, "repo"), dataDir = join(home, "data"), gates = join(home, "gates"), fakePi = join(home, "pi-fake"), file = join(home, "pi-fake.cjs");
  const children: ChildProcess[] = [];
  const gate = (name: string) => writeFileSync(join(gates, name), "");
  try {
    gitRepo(repo); mkdirSync(gates);
    writeFileSync(file, `${fakeHeader(gates)}(async () => {\n${script ?? `
  emit({ type: "agent_start" }); emit({ type: "turn_start" });
  for (let i = 1; i <= 5; i++) say("line " + i + "\\n");
  await wait("go");
  for (let i = 6; i <= 8; i++) say("line " + i + "\\n");
  if (gate("crash")) process.exit(1);
  await wait("go2");
  for (let i = 9; i <= 10; i++) say("line " + i + "\\n");
  emit({ type: "turn_end" });
  settle("Done.");`}\n})();\n`);
    writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${file}"\n`);
    chmodSync(fakePi, 0o755);
    const port = await freePort(), url = `http://127.0.0.1:${port}`;
    const launch = async (env: NodeJS.ProcessEnv = {}, cwd = process.cwd()) => {
      const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "..", "server", "index.ts")], {
        cwd,
        env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PORT: String(port), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let output = "";
      child.stderr?.on("data", chunk => { output += chunk.toString(); });
      await until(async () => {
        if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
        try { await fetch(`${url}/api/boards`); return true; } catch { return false; }
      }, "the server to listen");
      return child;
    };
    // SIGTERM is what systemd and the update path send: the server shuts down and leaves card runs going.
    const stopServer = async (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    };
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    };
    const startRun = async () => {
      const boardId = (await request("/boards", "POST", { repo })).data.id;
      const cardId = (await request(`/boards/${boardId}/cards`, "POST", { title: "Long run", body: "" })).data.id;
      assert.equal((await request(`/boards/${boardId}/cards/${cardId}/status`, "POST", { status: "ready" })).status, 200);
      const started = await request(`/boards/${boardId}/cards/${cardId}/start`, "POST");
      assert.equal(started.status, 202);
      const runId: string = started.data.id;
      const run = async () => (await request(`/boards/${boardId}/cards/${cardId}/runs`)).data.find((item: { id: string }) => item.id === runId);
      const card = async () => (await request(`/boards/${boardId}/cards`)).data.find((item: { id: string }) => item.id === cardId);
      return { cardId, runId, run, card };
    };
    await check({ launch, savedWebhook: async () => (await request("/settings")).data.webhookUrl, settings: async url => (await request("/settings", "PATCH", { webhookUrl: url })).status, stopServer, startRun, gate, runDir: runId => join(dataDir, "runs", runId), dataDir });
  } finally {
    // Let any fake Pi still waiting run to its end, then stop the servers.
    gate("go"); gate("go2");
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
}

const lines = (output: string) => output.match(/line \d+/g)?.map(line => Number(line.slice(5))) ?? [];
const range = (to: number) => Array.from({ length: to }, (_, i) => i + 1);
const count = (text: string, part: string) => text.split(part).length - 1;

test("a run keeps going through a server restart and reaches Review with every transcript line once", { skip }, async () => {
  await withServer(async ({ launch, stopServer, startRun, gate, runDir }) => {
    const first = await launch();
    const { runId, run, card } = await startRun();
    await until(async () => lines((await run()).output).length === 5, "lines 1 to 5");
    const shim = (await run()).pid;
    await stopServer(first);
    assert.ok(alive(shim), "the run's shim outlives the server");
    // Pi writes while no server is reading; the next server applies it from the saved offset, once.
    gate("go");
    await launch();
    await until(async () => lines((await run()).output).length === 8, "lines 6 to 8 after the restart");
    assert.equal((await card()).status, "running");
    gate("go2");
    const finished = await until(async () => { const item = await run(); return item.status !== "running" && item; }, "the run to finish");
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.deepEqual(lines(finished.output), range(10));
    assert.equal(finished.report, "Done.");
    assert.equal((await card()).status, "review");
    assert.equal(existsSync(runDir(runId)), false, "the finished run's log is removed");
  });
});

for (const [outcome, crash] of [["Review", false], ["Failed", true]] as const)
  test(`a run that finished while the server was down is finished from its exit record as ${outcome}`, { skip }, async () => {
    await withServer(async ({ launch, stopServer, startRun, gate, runDir }) => {
      const first = await launch();
      const { runId, run, card } = await startRun();
      await until(async () => lines((await run()).output).length === 5, "lines 1 to 5");
      await stopServer(first);
      if (crash) gate("crash");
      gate("go"); gate("go2");
      await until(() => existsSync(join(runDir(runId), "exit.json")), "Pi to exit while the server is down");
      await launch();
      const finished = await until(async () => { const item = await run(); return item.status !== "running" && item; }, "the run to finish");
      if (crash) {
        assert.equal(finished.status, "failed");
        assert.match(finished.error ?? "", /^Pi exited \(1\); no settlement event/);
        assert.deepEqual(lines(finished.output), range(8));
      } else {
        assert.equal(finished.status, "review", finished.error ?? "");
        assert.deepEqual(lines(finished.output), range(10));
      }
      assert.equal((await card()).status, crash ? "failed" : "review");
    });
  });

test("a run whose shim died while the server was down ends only once its Pi is ended, and its card is released to try once more", { skip }, async () => {
  await withServer(async ({ launch, stopServer, startRun, runDir, dataDir }) => {
    const first = await launch();
    const { cardId, runId, run, card } = await startRun();
    await until(async () => lines((await run()).output).length === 5, "lines 1 to 5");
    const { shimPid, piPid } = readJson(join(runDir(runId), "shim.json"));
    await stopServer(first);
    process.kill(shimPid, "SIGKILL");
    await until(() => !alive(shimPid), "the shim to die");
    assert.ok(alive(piPid), "Pi outlives its shim");
    await launch();
    await until(async () => (await card()).attempts === 2, "the interrupted attempt's retry to start");
    const interrupted = await run();
    assert.equal(interrupted.id, runId, "check the interrupted run, not its running retry");
    assert.equal(processStartTime(piPid), null, "Pi was ended before the run counted as over");
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.error, "Server restarted while this run was active");
    // Its Pi is confirmed gone, so runs/I4 releases the card to Failed and queues one retry instead of leaving it Interrupted.
    assert.notEqual((await card()).status, "interrupted");
    const board = new Board(join(dataDir, "topiary.sqlite"));
    try { assert.ok(board.listCardEvents(cardId).some(event => /its process is gone, so the card was released and will start again/.test(event.reason))); }
    finally { board.close(); }
    assert.equal(existsSync(runDir(runId)), false);
  });
});

test("a live server whose run's shim dies ends what is left of Pi before failing the run", { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); say("working\\n"); setInterval(() => {}, 1000);`);
  try {
    const run = f.start(f.worker());
    const { shimPid, piPid } = await f.shim(run.id);
    process.kill(shimPid, "SIGKILL");
    const finished = await f.finished(run.id);
    assert.equal(processStartTime(piPid), null, "Pi was ended before the run counted as over");
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /^Pi's shim exited without recording Pi's exit, and Topiary ended the processes Pi left; no settlement event/);
    assert.equal(finished.retryScheduled, 0);
    assert.equal(existsSync(f.runDir(run.id)), false);
  } finally { f.cleanup(); }
});

for (const exitRecord of [true, false]) test(`a reattached run whose shim's start time was never recorded is ${exitRecord ? "finished from its exit record" : "interrupted once its shim is gone"}`, { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); say("one\\n"); await wait("go"); settle("Done.");`);
  try {
    const first = f.worker(), run = f.start(first);
    await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    f.gate("go");
    await until(() => existsSync(join(f.runDir(run.id), "exit.json")), "Pi to exit while no server runs");
    // An unknown start time never matches, so a gone shim (whose pid has no start time either) is never taken as alive.
    if (!exitRecord) rmSync(join(f.runDir(run.id), "exit.json"));
    const row = f.board.getRun(run.id)!;
    f.board.attach(run.id, row.pid!, row.worktree!, null);
    f.worker().reattach();
    const finished = await f.finished(run.id);
    assert.equal(finished.status, exitRecord ? "review" : "interrupted", finished.error ?? "");
  } finally { f.cleanup(); }
});

test("a run whose data and repository paths hold spaces gets its run directory as one shim argument, and outlives a restart", { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); say("one\\n"); await wait("go"); settle("Done.");`, "data dir", "repo dir");
  try {
    const first = f.worker(), run = f.start(first);
    await f.shim(run.id);
    const shim = f.board.getRun(run.id)!.pid!;
    if (process.platform === "linux") assert.deepEqual(readFileSync(`/proc/${shim}/cmdline`, "utf8").split("\0").slice(1, 3), [join(import.meta.dirname, "..", "server", "pi-shim.mjs"), f.runDir(run.id)]);
    await until(() => f.board.getRun(run.id)!.output.includes("one"), "Pi's first line");
    await first.shutdown("server received SIGTERM", true);
    assert.ok(alive(shim), "the run's shim outlives the server");
    f.worker().reattach();
    f.gate("go");
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.equal(finished.report, "Done.");
    assert.equal(count(finished.output, "one\n"), 1, finished.output);
  } finally { f.cleanup(); }
});

test("a relative data directory with a space and a relative pi are taken from where the server started, and the shim gets one absolute run directory", { skip }, async () => {
  await withServer(async ({ launch, stopServer, startRun, gate, dataDir }) => {
    // Started in a directory of its own, so the relative settings resolve there and not in this checkout. Pi then runs
    // in the card's worktree, where `./pi-fake` would not exist.
    const home = dirname(dataDir), relative = { TOPIARY_DATA_DIR: "data dir", TOPIARY_PI_BIN: "./pi-fake" };
    const first = await launch(relative, home);
    const { runId, run } = await startRun();
    await until(async () => lines((await run()).output).length === 5, "lines 1 to 5");
    // The server resolves the setting from its working directory, which is a real path.
    const runDir = join(realpathSync(home), "data dir", "runs", runId), shim = (await run()).pid;
    assert.ok(existsSync(join(runDir, "events.jsonl")), "the run's log is under the server's starting directory");
    if (process.platform === "linux") assert.deepEqual(readFileSync(`/proc/${shim}/cmdline`, "utf8").split("\0").slice(1, 3), [join(import.meta.dirname, "..", "server", "pi-shim.mjs"), runDir]);
    await stopServer(first);
    gate("go");
    await launch(relative, home);
    gate("go2");
    const finished = await until(async () => { const item = await run(); return item.status !== "running" && item; }, "the run to finish");
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.deepEqual(lines(finished.output), range(10));
  });
});

test("with no server running, the shim sends the wrap-up and stops the run at its deadline, and the next server fails it as timed out and records the wrap-up when it was sent", { skip }, async () => {
  const got = "wrap-up-received";
  // Pi takes the wrap-up message from its mailbox as the extension would, and answers SIGTERM by settling cleanly.
  const f = fixture(`
  emit({ type: "agent_start" }); emit({ type: "turn_start" }); say("working\\n");
  const mailbox = process.env.TOPIARY_WRAP_UP_FILE;
  setInterval(() => { try { const text = fs.readFileSync(mailbox, "utf8"); fs.rmSync(mailbox); fs.appendFileSync(__dirname + "/${got}", text + "\\n"); } catch {} }, 20);
  process.on("SIGTERM", () => { settle("Report."); process.exit(0); });`);
  try {
    const clock = join(f.dir, "shim-clock.mjs");
    writeFileSync(clock, `import { mock } from "node:test";
import { readFileSync, existsSync } from "node:fs";
if (process.argv[1]?.endsWith("/pi-shim.mjs")) {
  const { deadline, wrapUpAt } = JSON.parse(readFileSync(process.argv[2] + "/run.json", "utf8"));
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: deadline - 600000 });
  setInterval(() => {
    for (const [gate, time] of [["wrap", wrapUpAt], ["deadline", deadline]])
      if (time > Date.now() && existsSync(${JSON.stringify(f.dir)} + "/gates/" + gate)) mock.timers.tick(time - Date.now());
  }, 20).unref();
}`);
    const first = f.worker({ runTimeoutMs: 600_000, wrapUpLeadMs: 60_000 });
    const oldOptions = process.env.NODE_OPTIONS;
    let run;
    // The run starts two days ago, so the shim sends the wrap-up then; the next server notices it today.
    mock.timers.enable({ apis: ["Date"], now: Date.now() - 2 * 86_400_000 });
    try { process.env.NODE_OPTIONS = `--import="${clock}"`; run = f.start(first); }
    finally { mock.timers.reset(); if (oldOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldOptions; }
    await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    const spec = readJson(join(f.runDir(run.id), "run.json"));
    f.gate("wrap");
    await until(() => existsSync(join(f.dir, got)), "fake Pi to receive the wrap-up");
    f.gate("deadline");
    const exit = await until(() => readJson(join(f.runDir(run.id), "exit.json")), "the shim to stop Pi at its deadline");
    assert.ok(exit.exitedAt >= spec.deadline, "Pi ran until its deadline and no longer");
    assert.match(readFileSync(join(f.dir, got), "utf8"), /^Topiary: this run is stopped in/, "the wrap-up reached Pi with no server running");
    // The shim's mocked clock cannot date the files it writes: its stop came at the deadline, two days ago.
    utimesSync(join(f.runDir(run.id), "stop-reason"), new Date(spec.deadline), new Date(spec.deadline));
    // The next server has a longer limit, which this run does not get.
    f.worker({ runTimeoutMs: 60 * 60_000, wrapUpLeadMs: 10 * 60_000 }).reattach();
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /^Pi exited \(0\); Topiary sent SIGTERM: 10-minute run timeout/);
    assert.equal(count(finished.output, "Topiary asked Pi to stop starting new work"), 1, finished.output);
    assert.equal(finished.retryScheduled, 0);
    const wrapUps = (days: number) => buildStats(f.board.statsInput({ churn: true }), { days, repo: null }).interventions.find(item => item.kind === "wrap_up")?.count;
    assert.deepEqual(f.board.statsInput({ churn: true }).interventions!.filter(item => item.kind === "wrap_up").map(item => item.at), [new Date(spec.wrapUpAt).toISOString()], "recorded once, at the time the shim sent it");
    assert.deepEqual([wrapUps(1), wrapUps(7)], [0, 1], "so the last day leaves it out, though the server noticed it today");
  } finally { f.cleanup(); }
});

const providerError = (message: string) => `emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: ${JSON.stringify(message)} } }); emit({ type: "agent_settled", aborted: false });`;
for (const [kind, message, failureKind] of [
  ["a rejected history", `400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.105: role 'system' must precede an 'assistant' message"}}`, "invalid-history"],
  ["an output-duplication block", "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs.", "output-blocked"],
] as const) test(`a run with ${kind} found finished at startup stays Failed with its CI feedback and starts no new session`, { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); ${providerError(message)}`);
  try {
    f.board.recordCiFailure(f.card.id, "abc1234", "FAILED unit tests: SENTINEL_CI_FAILURE");
    const first = f.worker(), run = f.start(first);
    assert.ok(!f.board.getCiFeedback(f.card.id), "the run took the feedback");
    await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    f.gate("go");
    await until(() => existsSync(join(f.runDir(run.id), "exit.json")), "Pi to exit while no server runs");
    f.worker().reattach();
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "failed");
    assert.equal(finished.failureKind, failureKind);
    assert.equal(f.board.listRuns(f.card.id).length, 1, "no new session");
    assert.equal(f.board.getCard(f.card.id)!.status, "failed");
    assert.match(f.board.getCiFeedback(f.card.id)?.failures ?? "", /SENTINEL_CI_FAILURE/);
    assert.ok(f.board.listCardEvents(f.card.id).some(event => /while Topiary was restarting/.test(event.reason ?? "")));
  } finally { f.cleanup(); }
});

test("a restart between two turns that leave the same files changed lists the worktree once", { skip }, async () => {
  const f = fixture(`
  emit({ type: "agent_start" }); emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolCallId: "a", toolName: "write", args: { path: "new.txt" } });
  fs.writeFileSync("new.txt", "hello\\n");
  emit({ type: "tool_execution_end", toolCallId: "a", isError: false });
  emit({ type: "turn_end" });
  await wait("go");
  emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolCallId: "b", toolName: "read", args: { path: "new.txt" } });
  emit({ type: "tool_execution_end", toolCallId: "b", isError: false });
  emit({ type: "turn_end" });
  settle("Done.");`);
  try {
    const first = f.worker(), run = f.start(first);
    await until(() => f.board.getRun(run.id)!.output.includes("worktree: 1 changed file (new.txt)"), "turn 1's worktree line");
    await first.shutdown("server received SIGTERM", true);
    f.worker().reattach();
    f.gate("go");
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.match(finished.output, /Turn 2: read ×1/);
    assert.equal(count(finished.output, "worktree: "), 1, finished.output);
  } finally { f.cleanup(); }
});

test("a held transcript tail that a Topiary notice flushed is not written again after a restart", { skip }, async () => {
  // A secret Topiary learns after the run started (a webhook set in Settings, say): the shim doesn't know it, so the
  // board holds back text that could start it.
  const secret = "late-secret-0123456789abcdef", start = secret.slice(0, 9);
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); say("before " + ${JSON.stringify(start)}); await wait("go2"); say(" after\\n"); settle("Done.");`);
  try {
    mock.timers.enable({ apis: ["setTimeout"] });
    const first = f.worker({ runTimeoutMs: 600_000, wrapUpLeadMs: 60_000 }), run = f.start(first);
    await f.shim(run.id);
    addSecret(secret);
    f.gate("go");
    await until(() => f.board.getRun(run.id)!.output.includes("before "), "the text before the held tail");
    assert.ok(!f.board.getRun(run.id)!.output.includes(start), "the tail is held back");
    mock.timers.tick(541_000);
    await until(() => f.board.getRun(run.id)!.output.includes("Topiary asked Pi to stop"), "the wrap-up notice, which flushes the tail");
    await first.shutdown("server received SIGTERM", true);
    mock.timers.reset();
    f.worker().reattach();
    f.gate("go2");
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.equal(count(finished.output, start), 1, finished.output);
    assert.match(finished.output, / after\n/);
  } finally { mock.timers.reset(); f.cleanup(); }
});

test("a held transcript tail over 10,000 characters is kept whole through a restart", { skip }, async () => {
  // A long secret (a private key, say) the shim doesn't know: the board holds back all of its first 11,000 characters.
  const secret = "long-secret-" + "0123456789abcdef".repeat(750), start = secret.slice(0, 11_000);
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); say("before " + ${JSON.stringify(start)}); await wait("go2"); say(" after\\n"); settle("Done.");`);
  try {
    const first = f.worker(), run = f.start(first);
    await f.shim(run.id);
    addSecret(secret);
    f.gate("go");
    await until(() => f.board.getRun(run.id)!.output.includes("before "), "the text before the held tail");
    assert.equal(f.board.getRun(run.id)!.heldOutput, start.length, "the whole start is held back");
    await first.shutdown("server received SIGTERM", true);
    f.worker().reattach();
    f.gate("go2");
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.ok(finished.output.includes(`before ${start} after\n`), "the held text is in the transcript once, whole");
    assert.equal(count(finished.output, start), 1);
  } finally { f.cleanup(); }
});

test("a run's log and replay keep out a token the restarted server no longer knows", { skip }, async () => {
  const token = "rotated-token-5f1c8a9e2b7d4c6a", half = token.slice(0, token.length / 2);
  // The token reaches Pi through its environment and comes back in split text, a tool call, the report and stderr.
  await withServer(async ({ launch, stopServer, startRun, gate, dataDir }) => {
    const first = await launch({ TOPIARY_TEST_TOKEN: token });
    const { run } = await startRun();
    await until(async () => (await run()).output.includes("token: "), "the first half of the token");
    assert.match((await run()).output, /worktree: 1 changed file \(notes-\[redacted\]\.txt\)/);
    assert.deepEqual(filesContaining(dataDir, half), [], "no file holds any part of the token mid-stream");
    await stopServer(first);
    await launch();
    gate("go"); gate("go2");
    const finished = await until(async () => { const item = await run(); return item.status !== "running" && item; }, "the run to finish");
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.match(finished.output, /token: \[redacted\]\n/);
    assert.deepEqual(filesContaining(dataDir, half), [], "no file holds any part of the token after the replay");
    assert.ok(!JSON.stringify(finished).includes(half));
  }, `
  const token = process.env.TOPIARY_TEST_TOKEN, half = token.length / 2;
  emit({ type: "agent_start" }); emit({ type: "turn_start" });
  process.stderr.write("using " + token + "\\n");
  emit({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "curl -H 'Authorization: " + token + "'", [token]: "as a key" } });
  // A file named after the token lands in the worktree listing and its fingerprint.
  emit({ type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "notes-" + token + ".txt" } });
  fs.writeFileSync("notes-" + token + ".txt", "notes");
  emit({ type: "tool_execution_end", toolCallId: "w", isError: false });
  emit({ type: "tool_execution_end", toolCallId: "a", isError: false, result: { content: [{ type: "text", text: token }] } });
  // The first server, which knows the token, lists the worktree and saves its checkpoint.
  emit({ type: "turn_end" });
  say("token: " + token.slice(0, half));
  await wait("go");
  say(token.slice(half) + "\\n");
  await wait("go2");
  settle("Used " + token);`);
});

test("under a systemd service without working scopes, a run is one a restart waits for", { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); settle("Done.");`);
  try {
    const worker = f.worker(undefined, { required: true, slice: null, cgroup: null, flags: [] }), run = f.start(worker);
    await f.shim(run.id);
    assert.equal(worker.blockingCount, 1);
    let drained = false;
    const drain = worker.drain().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    f.gate("go");
    await drain;
    assert.equal(f.board.getRun(run.id)!.status, "review");
  } finally { f.cleanup(); }
});

test("detectRunScope gives card runs a scope only under a systemd user service where systemd-run works", () => {
  const userService = () => "0::/user.slice/user-1000.slice/user@1000.service/agents.slice/topiary.service\n";
  const calls: string[][] = [];
  const probe = (accepts: (args: string[]) => boolean) => (args: string[]) => { calls.push(args); return accepts(args); };
  assert.deepEqual(detectRunScope({}, userService, probe(() => true), "linux"), { required: false, slice: null, cgroup: null, flags: [] });
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, userService, probe(() => true), "darwin"), { required: false, slice: null, cgroup: null, flags: [] });
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-1.scope\n", probe(() => true), "linux"), { required: false, slice: null, cgroup: null, flags: [] });
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, userService, probe(() => true), "linux"), { required: true, slice: "agents.slice", cgroup: "/user.slice/user-1000.slice/user@1000.service/agents.slice", flags: ["--expand-environment=no"] });
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, userService, probe(args => !args.includes("--expand-environment=no")), "linux"), { required: true, slice: "agents.slice", cgroup: "/user.slice/user-1000.slice/user@1000.service/agents.slice", flags: [] });
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, userService, probe(() => false), "linux"), { required: true, slice: null, cgroup: "/user.slice/user-1000.slice/user@1000.service/agents.slice", flags: [] });
  calls.length = 0;
  assert.deepEqual(detectRunScope({ INVOCATION_ID: "x" }, () => "0::/system.slice/topiary.service\n", probe(() => true), "linux"), { required: true, slice: null, cgroup: null, flags: [] });
  assert.deepEqual(calls, [], "a system service gets no user scope");
});

// Real systemd-run, where a user manager answers (not in CI).
const systemdRun = (args: string[]) => spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", ...args], { stdio: "ignore", timeout: 10_000 }).status === 0;
const noSystemd = process.platform !== "linux" ? "systemd is Linux only" : !systemdRun(["--", "true"]) && "no systemd user manager";
/** The scopes a server running as `topiary.service` in `topiary-test.slice` under this user's manager gives its runs. */
const testScope = () => {
  const uid = process.getuid!();
  return detectRunScope({ INVOCATION_ID: "x" }, () => `0::/user.slice/user-${uid}.slice/user@${uid}.service/topiary.slice/topiary-test.slice/topiary.service\n`, args => systemdRun(args.slice(4)));
};

test("under systemd a run's shim gets its own scope, with a literal dollar and a space in the data path, and only then outlives a restart", { skip: noSystemd }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); say("done\\n"); settle("Done.");`, "data $HOME", "repo dir");
  try {
    const scope = testScope();
    assert.equal(scope.slice, "topiary-test.slice");
    const worker = f.worker(undefined, scope), run = f.start(worker);
    const info = await f.shim(run.id);
    assert.ok(info.cgroup.endsWith(`/topiary-test.slice/topiary-run-${run.id}.scope`), info.cgroup);
    await until(() => worker.blockingCount === 0, "the run to count as one a restart leaves running");
    f.gate("go");
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
  } finally { f.cleanup(); }
});

test("a run whose systemd scope cannot be set up fails visibly and never counts as surviving a restart", { skip: noSystemd }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); settle("Done.");`);
  try {
    const worker = f.worker(undefined, { required: true, slice: "foo.service", cgroup: testScope().cgroup, flags: [] }), run = f.start(worker);
    assert.equal(worker.blockingCount, 1);
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /stderr: Failed to start transient scope unit: Unit name 'foo\.service' is not a slice/);
  } finally { f.cleanup(); }
});

test("a run stopped just before a restart still fails as stopped when Pi then exits cleanly", { skip }, async () => {
  // Pi answers SIGTERM by settling and exiting 0 a moment later, after the first server is gone.
  const f = fixture(`process.on("SIGTERM", async () => { await wait("release"); settle("Stopped."); process.exit(0); });
  emit({ type: "agent_start" }); emit({ type: "turn_start" });
  setInterval(() => {}, 1000);`);
  try {
    const first = f.worker(), run = f.start(first);
    await until(() => f.board.getRun(run.id)!.eventsOffset > 0, "Pi to start");
    first.stop(run.id);
    await first.shutdown("server received SIGTERM", true);
    assert.equal(f.board.getRun(run.id)!.status, "running", "the first server let go of the run");
    f.gate("release");
    f.worker().reattach();
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /^Pi exited \(0\); Topiary sent SIGTERM: manual stop/);
    assert.equal(f.board.getCard(f.card.id)!.status, "failed");
  } finally { f.cleanup(); }
});

test("a Pi that exited on time is not failed as timed out while its shim is still ending a leftover tool past the deadline", { skip }, async () => {
  // Pi exits at once, minutes before its wrap-up and deadline. A tool it leaves in its group ignores SIGTERM and lasts
  // until the test opens `cleanup`, so the shim is still ending it when the next server's clock is past the deadline.
  const f = fixture(`emit({ type: "agent_start" }); await wait("go");
  const cleanup = require("node:path").join(__dirname, "gates", "cleanup"), gates = require("node:path").join(__dirname, "gates");
  require("node:child_process").spawn("sh", ["-c", "trap '' TERM; touch \\"$0/ready\\"; while [ -d \\"$0\\" ] && [ ! -f \\"$1\\" ]; do sleep 0.05; done", gates, cleanup], { stdio: "ignore" });
  await wait("ready"); say("done\\n"); settle("Done."); process.exit(0);`);
  const timing = { runTimeoutMs: 10 * 60_000, wrapUpLeadMs: 60_000 };
  try {
    const first = f.worker(timing, undefined, 60_000), run = f.start(first);
    await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    f.gate("go");
    const exited = await until(() => existsSync(join(f.runDir(run.id), "pi-exit.json")) && readJson(join(f.runDir(run.id), "pi-exit.json")), "Pi to exit");
    const { deadline, wrapUpAt } = readJson(join(f.runDir(run.id), "run.json"));
    assert.ok(exited.exitedAt < wrapUpAt, "Pi exited before its wrap-up was due");
    // The next server starts with its clock past the deadline while the shim is still ending the tool, so its timeout
    // and wrap-up timers fire at once.
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: deadline + 60_000 });
    try {
      f.worker(timing, undefined, 60_000).reattach();
      mock.timers.tick(1);
      await until(async () => { await new Promise(resolve => setImmediate(resolve)); return true; }, "the timers' effects");
      assert.equal(existsSync(join(f.runDir(run.id), "stop-reason")), false, "no timeout reached the run");
      assert.equal(existsSync(join(f.runDir(run.id), "wrap-up-sent")), false, "and no wrap-up");
      assert.equal(existsSync(join(f.runDir(run.id), "exit.json")), false, "the shim is still ending the tool");
      assert.equal(f.board.getRun(run.id)!.status, "running");
      f.gate("cleanup");
      const finished = await f.finished(run.id);
      assert.equal(finished.status, "review", finished.error ?? "");
      assert.doesNotMatch(finished.output, /wrap up|Topiary asked Pi to stop/i);
    } finally { mock.timers.reset(); }
  } finally { f.cleanup(); }
});

test("a run whose shim died and whose log is gone is marked Interrupted only once its Pi is ended", { skip }, async () => {
  const f = fixture(`emit({ type: "agent_start" }); say("working\\n"); setInterval(() => {}, 1000);`);
  try {
    const first = f.worker(), run = f.start(first);
    const { shimPid, piPid } = await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    process.kill(shimPid, "SIGKILL");
    await until(() => !alive(shimPid), "the shim to die");
    rmSync(join(f.runDir(run.id), "events.jsonl"));
    f.worker().reattach();
    assert.equal(f.board.getRun(run.id)!.status, "running", "not over while Pi still runs");
    const finished = await f.finished(run.id);
    assert.equal(processStartTime(piPid), null, "Pi was ended first");
    assert.equal(finished.status, "interrupted");
    assert.equal(existsSync(f.runDir(run.id)), false);
  } finally { f.cleanup(); }
});

test("with no server running, the shim stops a run at its first cost over the board's limit", { skip }, async () => {
  const usage = (cost: number) => `emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, cost: { total: ${cost} } }, content: [] } });`;
  const f = fixture(`emit({ type: "agent_start" }); await wait("go"); ${usage(2)} await wait("never"); ${usage(10)} settle("Done.");`);
  try {
    const repoBoard = f.board.addRepo(f.repo);
    f.board.setLimitsEnabled(repoBoard.id, true);
    f.board.setRunLimits(repoBoard.id, { costLimit: 1 });
    const first = f.worker(), run = f.start(first);
    await f.shim(run.id);
    await first.shutdown("server received SIGTERM", true);
    f.gate("go");
    await until(() => existsSync(join(f.runDir(run.id), "exit.json")), "the shim to stop Pi");
    assert.equal(readFileSync(join(f.runDir(run.id), "stop-reason"), "utf8"), "run cost limit of $1.00 (spent $2.00)");
    f.worker().reattach();
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "failed");
    assert.equal(finished.cost, 2, "each reported cost counted once");
    assert.match(finished.error ?? "", /^Run cost limit of \$1\.00 exceeded: spent \$2\.00; Pi exited/);
  } finally { f.cleanup(); }
});

test("a transcript tail one server held back is restored by a server that doesn't know the secret it might have started", { skip }, async () => {
  const secret = "sample-token-xyz98765";
  await withServer(async ({ launch, stopServer, startRun, gate, runDir }) => {
    // The run starts under a server without the secret, so its shim doesn't hold anything back for it.
    const first = await launch();
    const { run, runId } = await startRun();
    await until(async () => (await run()).output.includes("hello "), "the first text");
    await stopServer(first);
    gate("go");
    await until(() => readFileSync(join(runDir(runId), "events.jsonl"), "utf8").includes("sample"), "the shim to spool the partial text before the second server starts");
    const second = await launch({ TOPIARY_TEST_TOKEN: secret });
    await until(async () => (await run()).heldOutput === 6, "the second server to hold back \"sample\"");
    await stopServer(second);
    await launch();
    gate("go2");
    const finished = await until(async () => { const item = await run(); return item.status !== "running" && item; }, "the run to finish");
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.match(finished.output, /hello sample world\n/);
  }, `emit({ type: "agent_start" }); say("hello "); await wait("go"); say("sample"); await wait("go2"); say(" world\\n"); settle("Done.");`);
});

test("a hosted server installs a restart update by itself while only card runs in their shims are going", { skip }, async () => {
  await withServer(async ({ launch, stopServer, startRun }) => {
    // A checkout on main whose fetched origin/main changes a server file, so installing it restarts the server on the
    // main channel. Its update script only records that it ran.
    const checkout = mkdtempSync(join(tmpdir(), "topiary-update-")), installed = join(checkout, "installed");
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      mkdirSync(join(checkout, "scripts"));
      writeFileSync(join(checkout, "scripts", "update.sh"), `[ "$1" = install ] && touch '${installed}'\n`);
      git("add", "."); git("commit", "-qm", "initial");
      mkdirSync(join(checkout, "server"));
      writeFileSync(join(checkout, "server", "next.ts"), "export {};\n");
      git("add", "."); git("commit", "-qm", "server change");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("reset", "-q", "--hard", "HEAD~1");

      // The run starts under a server that has no updates, then outlives it.
      const first = await launch();
      const { run } = await startRun();
      await until(async () => lines((await run()).output).length === 5, "lines 1 to 5");
      await stopServer(first);
      // The next server follows the run again, and its first update check finds only that run going.
      await launch({ TOPIARY_UPDATE_CHANNEL: "main" }, checkout);
      await until(() => existsSync(installed), "the restart update to install");
      assert.equal((await run()).status, "running", "the card run keeps going");
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });
});

for (const [what, breakSpec] of [["missing", (path: string) => rmSync(path)], ["invalid", (path: string) => writeFileSync(path, JSON.stringify({ deadline: "soon" }))]] as const) {
  test(`a run whose shim died and whose run.json is ${what} is marked Interrupted only once its Pi is ended`, { skip }, async () => {
    const f = fixture(`emit({ type: "agent_start" }); say("working\\n"); setInterval(() => {}, 1000);`);
    try {
      const first = f.worker(), run = f.start(first);
      const { shimPid, piPid } = await f.shim(run.id);
      await first.shutdown("server received SIGTERM", true);
      process.kill(shimPid, "SIGKILL");
      await until(() => !alive(shimPid), "the shim to die");
      breakSpec(join(f.runDir(run.id), "run.json"));
      f.worker().reattach();
      assert.equal(f.board.getRun(run.id)!.status, "running", "not over while Pi still runs");
      assert.ok(existsSync(f.runDir(run.id)), "its records are kept while Pi still runs");
      const finished = await f.finished(run.id);
      assert.equal(processStartTime(piPid), null, "Pi was ended first");
      assert.equal(finished.status, "interrupted");
      assert.equal(existsSync(f.runDir(run.id)), false);
    } finally { f.cleanup(); }
  });
}

/** Whether `pid` is a live process, not gone or a zombie. */
const running = (pid: number) => { try { return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };

test("under systemd a run ends only once a tool that left Pi's process group is gone from the run's scope", { skip: noSystemd }, async () => {
  // The tool starts its own session, so only the scope still holds it, and it ignores SIGTERM to outlast Pi's exit.
  const f = fixture(`emit({ type: "agent_start" });
  const tool = require("node:child_process").spawn("sh", ["-c", "trap '' TERM; touch ready; exec sleep 60"], { detached: true, stdio: "ignore" });
  fs.writeFileSync(require("node:path").join(__dirname, "tool.pid"), String(tool.pid)); tool.unref();
    while (!fs.existsSync("ready")) await new Promise(resolve => setImmediate(resolve));
  say("done\\n"); settle("Done.");`);
  try {
    const toolPidFile = join(f.dir, "tool.pid");
    const scope = testScope();
    const run = f.start(f.worker(undefined, scope));
    const toolPid = Number(await until(() => existsSync(toolPidFile) && readFileSync(toolPidFile, "utf8"), "the tool to start"));
    await until(() => existsSync(join(f.runDir(run.id), "pi-exit.json")), "Pi to exit");
    assert.ok(!existsSync(join(f.runDir(run.id), "exit.json")), "no exit recorded while the tool can still write");
    const finished = await f.finished(run.id);
    assert.equal(running(toolPid), false, "the tool was ended before the run finished");
    assert.equal(finished.status, "review", finished.error ?? "");
  } finally { f.cleanup(); }
});

for (const [what, breakInfo] of [["missing", (path: string) => rmSync(path)], ["invalid", (path: string) => writeFileSync(path, JSON.stringify({ shimPid: 0, piPid: "x" }))]] as const) {
  test(`under systemd a run whose shim died and whose shim.json is ${what} ends only once its scope is empty`, { skip: noSystemd }, async () => {
    // Pi and a tool that left Pi's group and ignores SIGTERM: with shim.json gone, only the run's scope still finds them.
    const f = fixture(`emit({ type: "agent_start" }); say("working\\n");
    const tool = require("node:child_process").spawn("sh", ["-c", "trap '' TERM; touch ready; exec sleep 60"], { detached: true, stdio: "ignore" });
    fs.writeFileSync(require("node:path").join(__dirname, "tool.pid"), String(tool.pid)); tool.unref();
    while (!fs.existsSync("ready")) await new Promise(resolve => setImmediate(resolve));
    await wait("never");`);
    try {
      const scope = testScope(), toolPidFile = join(f.dir, "tool.pid");
      const first = f.worker(undefined, scope), run = f.start(first);
      const { shimPid, piPid } = await f.shim(run.id);
      const toolPid = Number(await until(() => existsSync(toolPidFile) && readFileSync(toolPidFile, "utf8"), "the tool to start"));
      await first.shutdown("server received SIGTERM", true);
      process.kill(shimPid, "SIGKILL");
      await until(() => !alive(shimPid), "the shim to die");
      breakInfo(join(f.runDir(run.id), "shim.json"));
      f.worker(undefined, { ...scope, slice: null }).reattach();
      assert.equal(f.board.getRun(run.id)!.status, "running", "not over while its scope holds Pi and the tool");
      const finished = await f.finished(run.id);
      assert.equal(running(piPid), false, "Pi was ended first");
      assert.equal(running(toolPid), false, "and so was the tool");
      assert.notEqual(finished.status, "running");
    } finally { f.cleanup(); }
  });
}

test("a status read that sees a detachable shim releases an already pending drain", { skip }, async () => {
  const f = fixture(`await wait("go"); settle("Done.");`);
  try {
    const worker = f.worker(), run = f.start(worker);
    const drain = worker.drain();
    await until(() => worker.blockingCount === 0, "status to see the detachable shim");
    await drain;
    assert.equal(f.board.getRun(run.id)?.status, "running");
    f.gate("go"); await f.finished(run.id);
  } finally { f.cleanup(); }
});

for (const metadata of ["missing", "malformed"]) test(`recovery without verified process ownership (${metadata}) leaves the card Interrupted without a retry`, { skip }, async () => {
  const f = fixture(`await wait("go"); settle("Done.");`);
  try {
    const first = f.worker(), run = f.start(first);
    await f.shim(run.id);
    await first.shutdown("restart", true);
    f.gate("go");
    const dir = f.runDir(run.id);
    await until(() => existsSync(join(dir, "exit.json")), "fixture to finish");
    await until(() => !alive(run.pid!), "fixture shim to exit");
    rmSync(join(dir, "exit.json"));
    const path = join(dir, "shim.json");
    if (metadata === "missing") rmSync(path); else writeFileSync(path, JSON.stringify({ ...readJson(path), cgroup: 1 }));
    f.worker().reattach();
    assert.equal(f.board.getCard(f.card.id)?.status, "interrupted");
    assert.equal(f.board.isStartQueued(f.card.id), false);
  } finally { f.cleanup(); }
});

test("Settings waits for the shim to hide a new webhook even without its process record", { skip }, async () => {
  const token = "settings-fixture-token-47183", url = `http://127.0.0.1:1/${token}`;
  await withServer(async ({ launch, startRun, runDir, settings, savedWebhook, gate, dataDir }) => {
    await launch();
    const { runId, run } = await startRun(), dir = runDir(runId);
    await until(async () => (await run()).output.includes("ready"), "fake Pi waiting");
    rmSync(join(dir, "shim.json"));
    const socket = credentialSocket(dir);
    assert.equal(statSync(join(socket, "..")).mode & 0o077, 0);
    assert.equal(statSync(socket).mode & 0o077, 0);
    // A valid socket without the expected launch identity is not enough to register a credential.
    const board = new Board(join(dataDir, "topiary.sqlite"));
    try {
      const { publicKey } = board.sqlite.prepare("SELECT publicKey FROM run_identities WHERE runId=?").get(runId)!;
      const pin = board.sqlite.prepare("UPDATE run_identities SET publicKey=? WHERE runId=?");
      pin.run(generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }), runId);
      assert.notEqual(await settings(url), 200);
      assert.equal(await savedWebhook(), "");
      pin.run(publicKey, runId);
    } finally { board.close(); }
    assert.equal(await settings(url), 200);
    gate("go");
    await until(async () => (await run()).output.includes("[redacted]"), "redacted output");
    assert.ok(!readFileSync(join(dir, "events.jsonl"), "utf8").includes(token));
    rmSync(socket);
    assert.notEqual(await settings(url + "-changed"), 200);
    assert.equal(await savedWebhook(), url);
    await settings(""); gate("go2");
    await until(async () => (await run()).status === "review", "run to finish");
  }, `say("ready\\n"); await wait("go"); say(${JSON.stringify(token)} + "\\n"); await wait("go2"); settle("Done.");`);
});

test("a secret registered after a run started stays out of its event log and its stored Stop error", { skip }, async () => {
  // Quoted, so it only matches before JSON escapes it.
  const late = 'lateQ"secret-6d2b91e4a7c3';
  const f = fixture(`emit({ type: "agent_start" }); emit({ type: "turn_start" });
  await wait("go");
  const late = ${JSON.stringify(late)};
  say("using " + late + "\\n");
  emit({ type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: { command: "curl -H 'Authorization: " + late + "' https://example.invalid", env: { [late]: late } } });
  await wait("never");`);
  try {
    const worker = f.worker(), run = f.start(worker);
    await f.shim(run.id);
    await worker.prepareWebhook(late);
    f.gate("go");
    const log = join(f.runDir(run.id), "events.jsonl");
    await until(() => readFileSync(log, "utf8").includes("tool_execution_start"), "the tool call");
    await until(() => f.board.getRun(run.id)!.output.includes("using"), "the server to apply it");
    const events = readFileSync(log, "utf8");
    worker.stop(run.id);
    const finished = await f.finished(run.id);
    assert.match(finished.error ?? "", /stuck in bash/);
    for (const text of [events, finished.error ?? "", finished.output]) assert.ok(!text.includes("lateQ"), text.slice(-400));
  } finally { f.cleanup(); }
});

test("the worktree listing in a run's transcript keeps no part of a secret in a long file name", { skip }, async () => {
  const token = "listing-secret-93be1c47a2d05f68";
  addSecret(token);
  // The name passes the listing's 80-character cut partway through the secret.
  const name = `${"n".repeat(75)}${token}.txt`;
  const f = fixture(`emit({ type: "agent_start" }); emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolCallId: "w", toolName: "write", args: {} });
  fs.writeFileSync(${JSON.stringify(name)}, "notes");
  emit({ type: "tool_execution_end", toolCallId: "w", isError: false });
  emit({ type: "turn_end" }); settle("Done.");`);
  try {
    const run = f.start(f.worker());
    const finished = await f.finished(run.id);
    assert.equal(finished.status, "review", finished.error ?? "");
    assert.match(finished.output, /worktree: 1 changed file \(n+\[reda\)/);
    assert.ok(!finished.output.includes(token.slice(0, 5)), finished.output);
  } finally { f.cleanup(); }
});
