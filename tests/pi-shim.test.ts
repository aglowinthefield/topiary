import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shim = join(import.meta.dirname, "..", "server", "pi-shim.mjs");
const token = "shim-test-token-7a1d93c5e2";

/** Starts the shim on a fresh run directory with `input` on stdin. */
function startShim(input: unknown, prepare?: (dir: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "topiary-shim-")), dir = join(root, "run");
  mkdirSync(dir);
  const now = Date.now();
  writeFileSync(join(dir, "run.json"), JSON.stringify({ deadline: now + 60_000, wrapUpAt: now + 50_000, timeoutLabel: "1-minute run timeout", wrapUpMessage: "wrap up", mailbox: join(root, "mailbox"), graceMs: 500, costLimit: null }));
  writeFileSync(join(dir, "events.jsonl"), "");
  prepare?.(dir);
  const errors = openSync(join(dir, "shim.log"), "a");
  const child = spawn(process.execPath, [shim, dir], { stdio: ["pipe", "ignore", errors] });
  closeSync(errors);
  child.stdin?.end(JSON.stringify({ ...input as object, spec: JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) }));
  const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
  return { root, dir, child, exited, files: () => readdirSync(dir).filter(name => statSync(join(dir, name)).isFile() && readFileSync(join(dir, name)).includes(token)) };
}
/** Runs the shim (see `startShim`) and resolves once it exits. */
async function runShim(input: unknown, prepare?: (dir: string) => void) {
  const shim = startShim(input, prepare);
  await shim.exited;
  return shim;
}
/** Polls a real process's effect, for at most about 10 seconds. */
async function until<T>(check: () => T, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 500; i++) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

test("the shim keeps known secrets out of exit.json and its own diagnostics", { skip: process.platform === "win32" && "POSIX shim paths" }, async () => {
  // Pi can't start from a path holding the token: the spawn error names the path.
  const missing = await runShim({ command: join(tmpdir(), `missing-${token}`, "pi"), args: [], secrets: [token] });
  try {
    assert.match(JSON.parse(readFileSync(join(missing.dir, "exit.json"), "utf8")).error, /\[redacted\]/);
    assert.deepEqual(missing.files(), []);
  } finally { rmSync(missing.root, { recursive: true, force: true }); }
  // A bad argument list throws with the value in the message (Node shortens longer ones); the shim's own crash report
  // goes to shim.log.
  const short = "tok-5e2a91c7";
  const crashed = await runShim({ command: process.execPath, args: short, secrets: [short] });
  try {
    const log = readFileSync(join(crashed.dir, "shim.log"), "utf8");
    assert.match(log, /ERR_INVALID_ARG_TYPE.*\[redacted\]/);
    assert.ok(!log.includes(short));
  } finally { rmSync(crashed.root, { recursive: true, force: true }); }
});

test("a spool write that fails stops Pi and is recorded as the run's failure", { skip: process.platform !== "linux" && "/dev/full is Linux only" }, async () => {
  const pi = `process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n"); setInterval(() => {}, 1000);`;
  const run = await runShim({ command: process.execPath, args: ["-e", pi], secrets: [] }, dir => { rmSync(join(dir, "events.jsonl")); symlinkSync("/dev/full", join(dir, "events.jsonl")); });
  try {
    const exit = JSON.parse(readFileSync(join(run.dir, "exit.json"), "utf8"));
    assert.match(exit.spoolError, /^Topiary could not write the run's event log: .*ENOSPC/);
    assert.equal(exit.signal, "SIGTERM", "Pi was stopped");
    assert.equal(readFileSync(join(run.dir, "stop-reason"), "utf8"), exit.spoolError);
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test("a shim that can't write shim.json keeps supervising Pi and writes it once it can", { skip: process.platform === "win32" && "POSIX shim paths" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "topiary-shim-gate-")), gate = join(root, "go");
  const pi = `const fs = require("node:fs"); process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(root)})) process.exit(0); if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n"); } }, 20);`;
  // A directory where the shim writes shim.json first makes that write fail.
  const shim = startShim({ command: process.execPath, args: ["-e", pi], secrets: [] }, dir => mkdirSync(join(dir, "shim.json.tmp")));
  let exited = false;
  void shim.exited.then(() => { exited = true; });
  try {
    await until(() => readFileSync(join(shim.dir, "events.jsonl"), "utf8").includes("turn_start"), "Pi's first event");
    await until(() => readFileSync(join(shim.dir, "shim.log"), "utf8").includes("Could not write shim.json"), "the write error");
    assert.equal(exited, false, "the shim still runs while Pi does");
    assert.equal(existsSync(join(shim.dir, "shim.json")), false);
    rmSync(join(shim.dir, "shim.json.tmp"), { recursive: true });
    const info = await until(() => existsSync(join(shim.dir, "shim.json")) && JSON.parse(readFileSync(join(shim.dir, "shim.json"), "utf8")), "shim.json");
    assert.equal(info.shimPid, shim.child.pid);
    writeFileSync(gate, "");
    assert.equal(await shim.exited, 0);
    assert.equal(JSON.parse(readFileSync(join(shim.dir, "exit.json"), "utf8")).code, 0);
  } finally {
    shim.child.kill("SIGKILL");
    rmSync(shim.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
});
