import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { backupDatabase, restoreDatabase } from "../server/backup.js";
import { Board } from "../server/board.js";
import { processStartTime } from "../server/platform.js";
import { Worker } from "../server/worker.js";
import { startServer } from "./server.js";

// A second server on a copy of a data folder finds the first one's runs in its records. It must not touch them.
const skip = process.platform === "win32" && "a run outlives the server only off Windows";
const LEFT_RUNNING = /^Server restarted while this run was active\. Topiary left its processes running because it could not prove that data folder .+ started them/;

/** Waits for a condition with no deadline of its own: one that never holds fails on the test runner's timeout. */
async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  for (;;) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
/** The run as the database in `dataDir` holds it, read beside whatever server is using it. */
function runIn(dataDir: string, id: string) {
  const db = new DatabaseSync(join(dataDir, "topiary.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT runs.status, runs.error, runs.output, cards.status AS card FROM runs JOIN cards ON cards.id=runs.cardId WHERE runs.id=?").get(id) as { status: string; error: string | null; output: string; card: string }; }
  finally { db.close(); }
}

/** A data folder with a card, and a fake Pi that says "before", waits for `go`, then says "after" and settles. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "topiary-copied-")), repo = join(home, "repo"), dataDir = join(home, "data");
  const go = join(home, "go"), fakePi = join(home, "pi-fake");
  mkdirSync(repo); mkdirSync(dataDir);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
  writeFileSync(`${fakePi}.cjs`, `const fs = require("node:fs");
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
const say = text => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
process.stdout.on("error", () => {});
emit({ type: "agent_start" }); say("before\\n");
setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(home)})) process.exit(0);
  if (!fs.existsSync(${JSON.stringify(go)})) return;
  say("after\\n");
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
  emit({ type: "agent_settled", aborted: false });
  process.exit(0);
}, 20);
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${fakePi}.cjs"\n`);
  chmodSync(fakePi, 0o755);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const board = new Board(join(dataDir, "topiary.sqlite"));
  const card = board.createCard({ title: "Long run", body: "", repo });
  board.setStatus(card.id, "ready");
  const env = (dir: string) => ({ HOME: home, TOPIARY_DATA_DIR: dir, TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: "" });
  return {
    home, dataDir, board, card, env, go: () => writeFileSync(go, ""),
    /** Starts a run as a server on the data folder would, then lets go of it as a server restart does. */
    async startRun() {
      const worker = new Worker(board, dataDir, fakePi), run = worker.start(board.getCard(card.id)!);
      const shim = await until(() => readJson(join(dataDir, "runs", run.id, "shim.json"))) as { shimPid: number; piPid: number };
      await until(() => board.getRun(run.id)!.output.includes("before"));
      await worker.shutdown("server received SIGTERM", true);
      board.close();
      return { id: run.id, ...shim };
    },
    /** Starts the real server on `dir`; the returned function stops it as a restart does. */
    async serve(dir: string) {
      const { child } = await startServer(env(dir));
      return async () => { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; };
    },
  };
}

test("a server on a copied data folder leaves a live run alone, and the run's own server picks it up again after a restored backup", { skip }, async t => {
  const f = setup(t), run = await f.startRun(), copy = join(f.home, "copy");
  const backup = backupDatabase(join(f.dataDir, "topiary.sqlite"));
  cpSync(f.dataDir, copy, { recursive: true });

  const stopCopy = await f.serve(copy);
  // Recovery runs before the server listens, so its verdict is already in.
  const copied = runIn(copy, run.id);
  assert.equal(copied.status, "interrupted");
  assert.match(copied.error ?? "", LEFT_RUNNING);
  assert.equal(copied.card, "interrupted", "the copy queues no retry of a run that is still going");
  await stopCopy();
  assert.ok(processStartTime(run.shimPid), "the run's shim survives");
  assert.ok(processStartTime(run.piPid), "and so does its Pi");

  await restoreDatabase(backup, join(f.dataDir, "topiary.sqlite"));
  const stop = await f.serve(f.dataDir);
  assert.equal(runIn(f.dataDir, run.id).status, "running", "the run's own server follows it");
  f.go();
  const finished = await until(() => { const item = runIn(f.dataDir, run.id); return item.status !== "running" && item; });
  assert.equal(finished.status, "review", finished.error ?? "");
  assert.match(finished.output, /before\nafter/);
  await stop();
});

// Without run.json, the server goes by the run directory in shim.json.
for (const lost of [null, "run.json"]) test(`a dead shim's Pi is left alone by a server on a copy${lost ? ` without ${lost}` : ""}`, { skip }, async t => {
  const f = setup(t), run = await f.startRun(), copy = join(f.home, "copy");
  t.after(() => { try { process.kill(-run.piPid, "SIGKILL"); } catch { /* Ended with its run. */ } });
  process.kill(run.shimPid, "SIGKILL");
  await until(() => !processStartTime(run.shimPid));
  cpSync(f.dataDir, copy, { recursive: true });
  if (lost) rmSync(join(copy, "runs", run.id, lost));

  const stopCopy = await f.serve(copy);
  const copied = await until(() => { const item = runIn(copy, run.id); return item.status !== "running" && item; });
  assert.ok(processStartTime(run.piPid), "Pi survives");
  assert.equal(copied.status, "interrupted");
  assert.match(copied.error ?? "", LEFT_RUNNING);
  await stopCopy();

  if (lost) rmSync(join(f.dataDir, "runs", run.id, lost));
  const stop = await f.serve(f.dataDir);
  await until(() => runIn(f.dataDir, run.id).status !== "running");
  assert.equal(processStartTime(run.piPid), null, "the run's own server still ends what its dead shim left");
  await stop();
});

// Real systemd, where a user manager answers (not in CI): the scope's name is all a bare database copy gives away.
const systemd = (...args: string[]) => spawnSync("systemd-run", ["--user", "--quiet", "--collect", ...args], { stdio: "ignore", timeout: 10_000 }).status === 0;
const noSystemd = process.platform !== "linux" ? "systemd is Linux only" : !systemd("--scope", "--", "true") && "no systemd user manager";

test("a server on a copied database leaves a live process in the run's systemd scope alone", { skip: noSystemd }, async t => {
  const f = setup(t), run = f.board.claim(f.card.id), slice = "topiary-test.slice";
  f.board.close();
  const scoped = spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--slice=${slice}`, `--unit=topiary-run-${run.id}.scope`, "--", "sleep", "300"], { stdio: "ignore" });
  const ended = once(scoped, "exit");
  t.after(async () => { scoped.kill("SIGKILL"); await ended; });
  await until(() => { try { return readFileSync(`/proc/${scoped.pid}/cgroup`, "utf8").includes(run.id); } catch { return false; } });

  // Only a systemd service looks for runs' scopes, so the server runs as one.
  const unit = `topiary-test-${randomUUID()}.service`;
  t.after(() => { spawnSync("systemctl", ["--user", "stop", unit], { stdio: "ignore" }); });
  const env = Object.entries({ ...f.env(f.dataDir), PATH: process.env.PATH!, TOPIARY_PORT: "0" }).map(([name, value]) => `--setenv=${name}=${value}`);
  assert.ok(systemd(`--unit=${unit}`, `--slice=${slice}`, `--working-directory=${process.cwd()}`, ...env, "--", process.execPath, "--import", "tsx", "server/index.ts"));
  const copied = await until(() => { const item = runIn(f.dataDir, run.id); return item.status !== "running" && item; });
  assert.equal(scoped.exitCode ?? scoped.signalCode, null, "the process in the scope survives");
  assert.ok(existsSync(`/proc/${scoped.pid}`));
  assert.equal(copied.status, "interrupted");
  assert.match(copied.error ?? "", LEFT_RUNNING);
  assert.equal(copied.card, "interrupted");
});
