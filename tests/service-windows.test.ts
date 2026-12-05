import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const service = await import(new URL("../scripts/service.mjs", import.meta.url).href);

test("the Windows task starts the wrapper at the user's logon, never times out, and restarts on failure", () => {
  const paths = { root: "C:\\Users\\a&b\\topiary", npm: "C:\\Program Files\\nodejs\\npm.cmd", envFile: "C:\\Users\\a&b\\.config\\topiary\\topiary.env" };
  const task = service.windowsTask(paths, "DESK\\ana");
  assert.match(task, /<LogonTrigger><Enabled>true<\/Enabled><UserId>DESK\\ana<\/UserId><\/LogonTrigger>/);
  assert.match(task, /<LogonType>InteractiveToken<\/LogonType>/, "runs in the user's session, with their PATH and credentials");
  assert.match(task, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, "the default 72-hour limit would end the server");
  assert.match(task, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count><\/RestartOnFailure>/);
  assert.match(task, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(task, /<Command>powershell\.exe<\/Command>/);
  assert.ok(task.includes(`-File "C:\\Users\\a&amp;b\\topiary\\scripts\\service.ps1" -EnvFile "C:\\Users\\a&amp;b\\.config\\topiary\\topiary.env" -Npm "C:\\Program Files\\nodejs\\npm.cmd"`), task);
  assert.match(task, /<WorkingDirectory>C:\\Users\\a&amp;b\\topiary<\/WorkingDirectory>/);
});

// The fakes below are shell scripts, so these tests skip Windows itself, where the real schtasks would register a task.
const posix = { skip: process.platform === "win32" };

/** A temporary home with fake schtasks, taskkill and npx on PATH that log their arguments, for the win32 actions. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-service-windows-"));
  const bin = join(dir, "bin"), log = join(dir, "calls.log"), data = join(dir, "data");
  mkdirSync(bin);
  for (const name of ["schtasks", "taskkill", "npx"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), USERDOMAIN: "DESK", USERNAME: "ana" };
  const lines: string[] = [];
  const run = (action: string, options: { yes?: boolean } = {}) => {
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path}`;
    try { service.service(action, { ...options, env, platform: "win32", log: (line: string) => lines.push(line) }); }
    finally { process.env.PATH = path; }
  };
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const lock = (pid: number) => { mkdirSync(data, { recursive: true }); writeFileSync(join(data, "server.lock"), String(pid)); };
  // The service finds its data directory through the env file, as the task's wrapper does.
  const envFile = join(dir, "config", "topiary", "topiary.env");
  return { dir, data, envFile, run, calls, lines, lock, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("service install on Windows registers the task from a UTF-16 file and starts it", posix, () => {
  const h = home();
  try {
    h.run("install", {});
    const file = join(h.dir, "config", "topiary", "topiary-task.xml");
    const bytes = readFileSync(file);
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], "UTF-16LE byte order mark");
    assert.match(bytes.toString("utf16le"), /<UserId>DESK\\ana<\/UserId>/);
    assert.match(readFileSync(h.envFile, "utf8"), /^TOPIARY_HOST=127\.0\.0\.1$/m);
    assert.deepEqual(h.calls().filter(line => line.startsWith("schtasks")), [`schtasks /Create /TN Topiary /XML ${file} /F`, "schtasks /Run /TN Topiary"]);
    assert.equal(service.serviceCheck({ HOME: h.dir, XDG_CONFIG_HOME: join(h.dir, "config") }, "win32").status, "fail", "the test's npm.cmd does not exist");
  } finally { h.cleanup(); }
});

test("service install on Windows leaves a running server alone", posix, () => {
  const h = home();
  try {
    mkdirSync(join(h.dir, "config", "topiary"), { recursive: true });
    writeFileSync(h.envFile, `TOPIARY_DATA_DIR="${h.data}"\n`);
    h.lock(process.pid);
    h.run("install");
    assert.ok(!h.calls().some(line => /\/Run|taskkill/.test(line)), h.calls().join("\n"));
    assert.match(h.lines.join("\n"), /already running/);
  } finally { h.cleanup(); }
});

test("service restart on Windows needs --yes, then ends the server for the task to start again", posix, () => {
  const h = home();
  try {
    mkdirSync(join(h.dir, "config", "topiary"), { recursive: true });
    writeFileSync(h.envFile, `TOPIARY_DATA_DIR=${h.data}\n`);
    h.lock(process.pid);
    assert.throws(() => h.run("restart"), /ends any active runs at once.*--yes/);
    assert.deepEqual(h.calls(), []);
    h.run("restart", { yes: true });
    assert.deepEqual(h.calls(), [`taskkill /PID ${process.pid} /T /F`], "the task's loop is left running to start it again");
  } finally { h.cleanup(); }
});

test("service stop and uninstall on Windows end the task's loop before the server, and uninstall keeps the env file", posix, () => {
  const h = home();
  try {
    h.run("install");
    mkdirSync(h.data, { recursive: true });
    writeFileSync(h.envFile, `TOPIARY_DATA_DIR=${h.data}\n`);
    h.lock(process.pid);
    const before = h.calls().length;
    h.run("stop", { yes: true });
    assert.deepEqual(h.calls().slice(before), ["schtasks /End /TN Topiary", `taskkill /PID ${process.pid} /T /F`]);
    h.run("uninstall", { yes: true });
    assert.deepEqual(h.calls().slice(before + 2), ["schtasks /End /TN Topiary", `taskkill /PID ${process.pid} /T /F`, "schtasks /Delete /TN Topiary /F"]);
    assert.ok(!existsSync(join(h.dir, "config", "topiary", "topiary-task.xml")));
    assert.ok(existsSync(h.envFile));
  } finally { h.cleanup(); }
});
