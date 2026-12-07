import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const service = await import(new URL("../scripts/service.mjs", import.meta.url).href);

/** A temporary home with fake systemctl, loginctl and journalctl that log their arguments. */
/** `systemctl` runs `extra` (sh `case` arms on its arguments) before logging and answering. */
function home(active: boolean, extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-service-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.log");
  for (const name of ["systemctl", "loginctl", "journalctl", "npx"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${name === "systemctl" && extra ? `case "$*" in ${extra} esac\n` : ""}echo "${name} $*" >> "${log}"\ncase "$*" in *is-active*) exit ${active ? 0 : 3};; *Linger*) echo no;; esac\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "service", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), TOPIARY_DATA_DIR: join(dir, "data"), PATH: `${bin}${delimiter}${process.env.PATH}` },
  });
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { dir, run, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("service install writes the units and env file, starts a stopped server, and keeps an existing env file", { skip: process.platform !== "linux" }, () => {
  const h = home(false);
  try {
    const first = h.run("install", "--host", "100.64.0.10");
    assert.equal(first.status, 0, first.stderr);
    const units = join(h.dir, "config", "systemd", "user");
    const unit = readFileSync(join(units, "topiary.service"), "utf8");
    assert.match(unit, new RegExp(`^ExecStart="${join(process.execPath, "..", "npm").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" start$`, "m"));
    assert.match(unit, /^EnvironmentFile=-.*\/config\/topiary\/topiary\.env$/m);
    assert.match(unit, /^Restart=always$/m);
    assert.match(unit, /^SuccessExitStatus=143$/m, "a stop by SIGTERM is not a failure");
    assert.doesNotMatch(unit, /KillMode/, "default control-group cleanup stays");
    assert.ok(existsSync(join(units, "topiary-update.timer")));
    const envFile = join(h.dir, "config", "topiary", "topiary.env");
    assert.match(readFileSync(envFile, "utf8"), /^TOPIARY_HOST=100\.64\.0\.10$/m);
    assert.deepEqual(h.calls().filter(line => line.startsWith("systemctl")), [
      "systemctl --user daemon-reload",
      "systemctl --user enable --now topiary-update.timer",
      "systemctl --user is-active --quiet topiary.service",
      "systemctl --user enable --now topiary.service",
    ]);
    assert.match(first.stdout, /loginctl enable-linger/);

    writeFileSync(envFile, "TOPIARY_HOST=10.0.0.1\n");
    const again = h.run("install", "--host", "127.0.0.1");
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(envFile, "utf8"), "TOPIARY_HOST=10.0.0.1\n");
    assert.match(again.stdout, /Kept .*topiary\.env; --host applies only when it is created/);
  } finally { h.cleanup(); }
});

test("service install and restart never end the runs of a running server", { skip: process.platform !== "linux" }, async () => {
  const h = home(true);
  // A stand-in server that records SIGUSR2 and says when its handler is in place.
  const drained = join(h.dir, "drained");
  const server = spawn(process.execPath, ["-e", `process.on("SIGUSR2", () => { require("fs").writeFileSync(${JSON.stringify(drained)}, ""); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    assert.equal(h.run("install").status, 0);
    const calls = h.calls();
    assert.ok(calls.includes("systemctl --user enable topiary.service"));
    assert.ok(!calls.some(line => /restart|enable --now topiary\.service/.test(line)));
    mkdirSync(join(h.dir, "data"));
    writeFileSync(join(h.dir, "data", "server.lock"), String(server.pid));
    await once(server.stdout!, "data");
    const restart = h.run("restart");
    assert.equal(restart.status, 0, restart.stderr);
    await once(server, "exit");
    assert.ok(existsSync(drained), "the server drains");
    // `systemctl kill` signals every process in the service, its Pi runs included.
    assert.ok(!h.calls().some(line => /kill/.test(line)), "nothing signals the whole service");
  } finally { server.kill(); h.cleanup(); }
});

test("service restart refuses when no live server holds the lock", { skip: process.platform !== "linux" }, () => {
  const h = home(true);
  try {
    const restart = h.run("restart");
    assert.notEqual(restart.status, 0);
    assert.match(restart.stderr, /No running Topiary server holds .*server\.lock/);
  } finally { h.cleanup(); }
});

for (const action of ["stop", "uninstall"]) test(`service ${action} stops the server, then ends the card runs it left, in the running service's data directory`, { skip: process.platform !== "linux" }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "topiary-service-runs-"));
  // The running service's data directory, from its main process's environment; the env file was edited since.
  const data = join(scratch, "data"), runs = join(data, "runs"), standIn = join(scratch, "shim.cjs");
  mkdirSync(join(runs, "live"), { recursive: true }); mkdirSync(join(runs, "done"));
  writeFileSync(join(runs, "done", "exit.json"), "{}");
  // A shim stand-in that records Pi's exit once told to stop, as server/pi-shim.mjs does.
  writeFileSync(standIn, `const fs = require("node:fs"), dir = process.argv[2]; setInterval(() => { if (fs.existsSync(dir + "/stop-reason")) { fs.writeFileSync(dir + "/exit.json", "{}"); process.exit(0); } }, 50);`);
  const main = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, TOPIARY_DATA_DIR: data } });
  const live = spawn(process.execPath, [standIn, join(runs, "live")], { stdio: "ignore" });
  // A run that starts just before the server stops is still ended: runs are collected only once it is down.
  const h = home(true, `*MainPID*) echo ${main.pid}; exit 0;; *"stop topiary.service"*|*"--now topiary.service"*) mkdir -p '${join(runs, "late")}'; '${process.execPath}' '${standIn}' '${join(runs, "late")}' >/dev/null 2>&1 & ;;`);
  try {
    assert.equal(h.run("install").status, 0);
    writeFileSync(join(h.dir, "config", "topiary", "topiary.env"), `TOPIARY_DATA_DIR="${join(scratch, "elsewhere")}"\n`);
    const result = h.run(action, "--yes");
    assert.equal(result.status, 0, result.stderr);
    for (const run of ["live", "late"]) {
      assert.equal(readFileSync(join(runs, run, "stop-reason"), "utf8"), "Topiary service stopped", run);
      assert.ok(existsSync(join(runs, run, "exit.json")), `the command waited for ${run} to end`);
    }
    assert.ok(!existsSync(join(runs, "done", "stop-reason")), "a run that already ended is left alone");
    assert.match(result.stdout, /Ending 2 card runs/);
  } finally { main.kill(); live.kill(); h.cleanup(); rmSync(scratch, { recursive: true, force: true }); }
});

test("service stop and uninstall need --yes; uninstall keeps the env file", { skip: process.platform !== "linux" }, () => {
  const h = home(true);
  try {
    assert.equal(h.run("install").status, 0);
    const refused = h.run("uninstall");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /ends any active runs\. Repeat with --yes/);
    assert.equal(h.run("uninstall", "--yes").status, 0);
    assert.ok(!existsSync(join(h.dir, "config", "systemd", "user", "topiary.service")));
    assert.ok(existsSync(join(h.dir, "config", "topiary", "topiary.env")));
  } finally { h.cleanup(); }
});

/**
 * A home whose every path holds spaces, a dollar and an ampersand (and a double quote, where the file system allows
 * one), laid out as `servicePaths` does with HOME and XDG_CONFIG_HOME from `env`, with an npm that records how it ran.
 */
function spacedHome(dataName = "data dir") {
  const dir = mkdtempSync(join(tmpdir(), process.platform === "win32" ? "topiary service $HOME & " : 'topiary service $HOME "q" & '));
  const config = join(dir, "config dir"), root = join(dir, "repo dir"), npm = join(dir, "node bin", "npm"), data = join(dir, dataName), ran = join(dir, "ran.json");
  const paths = { root, node: join(dir, "node bin", "node"), npm, envFile: join(config, "topiary", "topiary.env"), dataDirRecord: join(dir, "Library", "Application Support", "Topiary", "service-data-dir"), units: join(dir, "Library", "LaunchAgents"), logs: join(dir, "Library", "Logs", "topiary"), home: dir };
  for (const path of [root, dirname(npm), dirname(paths.envFile), dirname(paths.dataDirRecord)]) mkdirSync(path, { recursive: true });
  writeFileSync(npm, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(ran)}, JSON.stringify({ args: process.argv.slice(2), data: process.env.TOPIARY_DATA_DIR, cwd: process.cwd() }));\n`);
  chmodSync(npm, 0o755);
  writeFileSync(paths.envFile, `TOPIARY_DATA_DIR='${data}'\n`);
  const env = { HOME: dir, XDG_CONFIG_HOME: config };
  return { dir, env, paths, data, ran: () => JSON.parse(readFileSync(ran, "utf8")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const unxml = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const plistValue = (plist: string, key: string) => new RegExp(`<key>${key}</key><string>([^<]*)</string>`).exec(plist)?.[1];
const programArguments = (plist: string) => [.../<key>ProgramArguments<\/key>\s*<array>(.*?)<\/array>/s.exec(plist)![1].matchAll(/<string>([^<]*)<\/string>/g)].map(match => unxml(match[1]));
/** Starts the server agent's command as launchd would, in its working directory, with `env` added to this one. */
function startAgent(plist: string, env: NodeJS.ProcessEnv = {}) {
  const args = programArguments(plist), result = spawnSync(args[0], args.slice(1), { cwd: unxml(plistValue(plist, "WorkingDirectory")!), env: { ...process.env, ...env }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

test("launchd agents load the env file through a shell, keep paths with spaces whole, and keep the server alive", { skip: process.platform === "win32" }, () => {
  const h = spacedHome();
  try {
    const agents = service.launchdAgents(h.paths, "/n/bin:/usr/bin");
    const server = agents["dev.topiary.server.plist"];
    assert.deepEqual(programArguments(server).slice(3), [h.paths.envFile, h.paths.dataDirRecord, h.paths.npm, "start"], "each path is one argument, not script text");
    assert.deepEqual(programArguments(agents["dev.topiary.update.plist"]).slice(3), [h.paths.envFile, join(h.paths.root, "scripts", "update.sh")]);
    assert.equal(unxml(plistValue(server, "WorkingDirectory")!), h.paths.root);
    // The env file's data directory reaches npm and the record, and npm gets its arguments whole. The child sees its
    // working directory resolved, as a symlinked TMPDIR (macOS) shows.
    startAgent(server);
    assert.deepEqual(h.ran(), { args: ["start"], data: h.data, cwd: realpathSync(h.paths.root) });
    assert.equal(readFileSync(h.paths.dataDirRecord, "utf8"), h.data);
    assert.equal(unxml(plistValue(server, "StandardOutPath")!), join(h.paths.logs, "server.log"));
    assert.match(server, /<key>KeepAlive<\/key><true\/>/);
    assert.match(agents["dev.topiary.update.plist"], /<key>StartInterval<\/key><integer>120<\/integer>/);
  } finally { h.cleanup(); }
});

for (const platform of ["linux", "darwin"]) test(`doctor reads back a ${platform} service's npm path with spaces and dollars (and quotes off Windows)`, () => {
  const h = spacedHome();
  try {
    const paths = service.servicePaths(h.env, platform);
    const files = platform === "linux" ? service.systemdUnits(h.paths, "/usr/bin") : service.launchdAgents(h.paths, "/usr/bin");
    mkdirSync(paths.units, { recursive: true });
    writeFileSync(paths.unitFile, files[platform === "linux" ? "topiary.service" : "dev.topiary.server.plist"]);
    assert.equal(service.serviceCheck(h.env, platform).status, "pass");
    rmSync(h.paths.npm);
    const failure = service.serviceCheck(h.env, platform);
    assert.equal(failure.status, "fail");
    assert.ok(failure.detail.includes(` runs ${h.paths.npm}, which no longer exists`), failure.detail);
  } finally { h.cleanup(); }
});

test("systemd units quote paths with spaces and escape specifiers", () => {
  const unit = service.systemdUnits({ root: "/r 100%/topiary", npm: "/n $HOME 5%/npm", envFile: "/h/x y/topiary.env" }, '/a b:/"q"/bin')["topiary.service"];
  assert.match(unit, /^WorkingDirectory=\/r 100%%\/topiary$/m);
  assert.match(unit, /^Environment="PATH=\/a b:\/\\"q\\"\/bin"$/m);
  assert.match(unit, /^EnvironmentFile=-\/h\/x y\/topiary\.env$/m);
  assert.match(unit, /^ExecStart="\/n \$HOME 5%%\/npm" start$/m);
});

type SpacedHome = ReturnType<typeof spacedHome>;
/**
 * How the launchd server agent started, and how the caller of stop or uninstall differs: where its runs are, its env
 * file's TOPIARY_DATA_DIR, the agent's own environment, the caller's, and the env file as edited after the start.
 * ` release=1` in each directory looks like another variable in `ps eww`, which joins a process's environment with spaces.
 */
const launchdStarts: Record<string, (h: SpacedHome) => { data: string; setting: string; agentEnv?: NodeJS.ProcessEnv; callerEnv: Record<string, string>; edited?: string }> = {
  "its env file was edited since": h => ({ data: join(h.dir, "data release=1"), setting: `'${join(h.dir, "data release=1")}'`, callerEnv: h.env, edited: `'${join(h.dir, "elsewhere")}'` }),
  "it was installed with an XDG_CONFIG_HOME the caller lacks": h => ({ data: join(h.dir, "data release=1"), setting: `'${join(h.dir, "data release=1")}'`, callerEnv: { HOME: h.dir } }),
  "its TOPIARY_DATA_DIR is empty and its HOME is not the caller's": h => {
    const agentHome = join(h.dir, "agent home release=1");
    return { data: join(agentHome, ".local", "share", "topiary"), setting: "", agentEnv: { HOME: agentHome }, callerEnv: h.env };
  },
  "its TOPIARY_DATA_DIR is relative to the checkout": h => ({ data: join(h.paths.root, "data release=1"), setting: "'data release=1'", callerEnv: h.env }),
};

for (const action of ["stop", "uninstall"]) for (const [situation, start] of Object.entries(launchdStarts)) test(`service ${action} under launchd ends the card runs in the data directory the server started with, when ${situation}`, { skip: process.platform === "win32" }, () => {
  const h = spacedHome(), { data, setting, agentEnv, callerEnv, edited } = start(h);
  const live = join(data, "runs", "live"), bin = join(h.dir, "bin"), standIn = join(h.dir, "shim.cjs");
  mkdirSync(live, { recursive: true }); mkdirSync(bin);
  writeFileSync(standIn, `const fs = require("node:fs"), dir = process.argv[2]; setInterval(() => { if (fs.existsSync(dir + "/stop-reason")) { fs.writeFileSync(dir + "/exit.json", "{}"); process.exit(0); } }, 50);`);
  const shim = spawn(process.execPath, [standIn, live], { stdio: "ignore" });
  writeFileSync(join(bin, "launchctl"), `#!/bin/sh\ncase "$*" in print*) echo "pid = 2147483646";; esac\nexit 0\n`);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(`/n/node /n/npm start PATH=/usr/bin TOPIARY_DATA_DIR=${data} HOME=${h.dir}`)}\n`);
  for (const name of ["launchctl", "ps"]) chmodSync(join(bin, name), 0o755);
  const path = process.env.PATH, lines: string[] = [];
  try {
    writeFileSync(h.paths.envFile, `TOPIARY_DATA_DIR=${setting}\n`);
    startAgent(service.launchdAgents(h.paths, "/usr/bin")["dev.topiary.server.plist"], agentEnv);
    if (edited !== undefined) writeFileSync(h.paths.envFile, `TOPIARY_DATA_DIR=${edited}\n`);
    process.env.PATH = `${bin}${delimiter}${path}`;
    service.service(action, { yes: true, platform: "darwin", env: { ...callerEnv, PATH: process.env.PATH }, userHome: h.dir, log: (line: string) => lines.push(line) });
    assert.equal(readFileSync(join(live, "stop-reason"), "utf8"), "Topiary service stopped");
    assert.ok(existsSync(join(live, "exit.json")), "the command waited for the run to end");
    assert.ok(lines.includes("Ending 1 card run…"), lines.join("\n"));
    assert.equal(existsSync(h.paths.dataDirRecord), action === "stop", "uninstall removes the record");
  } finally { process.env.PATH = path; shim.kill(); h.cleanup(); }
});

test("doctor's service check fails when the unit's npm is gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-service-"));
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config") };
    assert.equal(service.serviceCheck(env, "linux").status, "info");
    const units = join(dir, "config", "systemd", "user");
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, "topiary.service"), "[Service]\nExecStart=/gone/npm start\n");
    const failure = service.serviceCheck(env, "linux");
    assert.equal(failure.status, "fail");
    assert.match(failure.detail, /topiary service stop --yes.*topiary service install/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
