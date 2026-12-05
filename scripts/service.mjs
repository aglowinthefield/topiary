// `topiary service`: runs this checkout as a background service that starts at login (or boot, with lingering),
// restarts on failure, and checks for updates every 2 minutes. systemd user units on Linux, launchd agents on macOS.
// Settings live in one env file both service managers read, so reinstalling never loses them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "../server/data-dir.ts";
import { isCheckout } from "./version.mjs";

export const ACTIONS = ["install", "uninstall", "start", "stop", "restart", "status", "logs"];
const LABEL = "dev.topiary.server", UPDATE_LABEL = "dev.topiary.update";
const NAMES = { service: "topiary.service", update: "topiary-update.service", timer: "topiary-update.timer", label: LABEL, updateLabel: UPDATE_LABEL, logs: "topiary" };

/**
 * Every path the service uses, from the environment, so tests can point them at a temporary home. `userHome` is the
 * account's home in the user database, which no caller's HOME or XDG_CONFIG_HOME changes.
 */
export function servicePaths(env = process.env, platform = process.platform, userHome = userInfo().homedir) {
  const home = env.HOME || homedir();
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const node = process.execPath;
  const units = platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(config, "systemd", "user");
  return {
    root, node, npm: join(dirname(node), "npm"),
    envFile: join(config, "topiary", "topiary.env"),
    // Written by the launchd server agent at each start; see LOAD_ENV_RECORD.
    dataDirRecord: join(userHome, "Library", "Application Support", "Topiary", "service-data-dir"),
    units, unitFile: join(units, platform === "darwin" ? `${LABEL}.plist` : NAMES.service), names: NAMES,
    logs: join(home, "Library", "Logs", NAMES.logs),
    home,
  };
}

/**
 * The PATH the service runs with. A service manager starts with a bare PATH, so keep the directories that hold node
 * and the tools Topiary runs, as they resolve now. Moving any of them means running install again; doctor says so.
 */
export function servicePath(paths, env = process.env) {
  const found = ["pi", "wt", "gh", "git"].map(bin => env[`TOPIARY_${bin.toUpperCase()}_BIN`] || bin).map(bin => {
    if (bin.includes("/")) return dirname(bin);
    const result = spawnSync("sh", ["-c", 'command -v "$0"', bin], { encoding: "utf8", env });
    return result.status === 0 ? dirname(result.stdout.trim()) : null;
  });
  const dirs = [dirname(paths.node), ...found, join(paths.home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs.filter(Boolean))].join(delimiter);
}

export function envFileText(host) {
  return `# Topiary server settings. The service reads this file when it starts; restart it after a change.
# Every variable is described in docs/server.md.
TOPIARY_HOST=${host}
# TOPIARY_PORT=4317
# Hostnames other than the bind address that may reach the server, comma-separated (for example a tailnet name).
# TOPIARY_ALLOWED_HOSTS=
`;
}

// Unit values expand `%` specifiers, and ExecStart= and Environment= split on spaces outside quotes. systemd takes a
// `$` in the executable path literally, and refuses one holding a quote however it is escaped.
const unitText = text => text.replace(/%/g, "%%");
const unitWord = text => `"${unitText(text).replace(/[\\"]/g, "\\$&")}"`;

/** systemd user units: the server, and a timer that fetches updates every 2 minutes. */
export function systemdUnits(paths, path) {
  const service = `# Written by topiary service install; it rewrites this file. Put your own changes in topiary.service.d/.
[Unit]
Description=Topiary
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=${unitText(paths.root)}
Environment=${unitWord(`PATH=${path}`)}
EnvironmentFile=-${unitText(paths.envFile)}
ExecStart=${unitWord(paths.npm)} start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
  const update = `# Written by topiary service install.
[Unit]
Description=Check for Topiary updates

[Service]
Type=oneshot
WorkingDirectory=${unitText(paths.root)}
Environment=${unitWord(`PATH=${path}`)}
EnvironmentFile=-${unitText(paths.envFile)}
ExecStart=${unitWord(join(paths.root, "scripts", "update.sh"))}
`;
  const timer = `# Written by topiary service install.
[Unit]
Description=Check for Topiary updates every 2 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
`;
  return { "topiary.service": service, "topiary-update.service": update, "topiary-update.timer": timer };
}

const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// launchd has no EnvironmentFile, so a shell loads the env file ($0) and then becomes the command ("$@"). Both are
// arguments rather than script text, so a path keeps its spaces, quotes and dollars.
const LOAD_ENV = 'set -a; [ -f "$0" ] && . "$0"; set +a; exec "$@"';
// The server's shell also records the data directory the server will use (server/data-dir.ts: TOPIARY_DATA_DIR from its
// working directory, else under its HOME) in the file named by $1, since `ps` shows a process's environment only joined
// by spaces. Stop and uninstall end that directory's runs (serviceDataDir).
const LOAD_ENV_RECORD = 'set -a; [ -f "$0" ] && . "$0"; set +a; d=${TOPIARY_DATA_DIR:-$HOME/.local/share/topiary}; case $d in /*) ;; *) d=$PWD/$d ;; esac; printf %s "$d" > "$1" || rm -f "$1"; shift; exec "$@"';

/** `command` is what follows `/bin/sh -c`: the script, then its arguments. */
function plist(label, paths, path, command, extra) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>${["/bin/sh", "-c", ...command].map(arg => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${xml(paths.root)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
${extra}
  <key>StandardOutPath</key><string>${xml(join(paths.logs, `${label === LABEL ? "server" : "update"}.log`))}</string>
  <key>StandardErrorPath</key><string>${xml(join(paths.logs, `${label === LABEL ? "server" : "update"}.log`))}</string>
</dict>
</plist>
`;
}

/** launchd agents: the server, kept alive, and the update check every 2 minutes. */
export function launchdAgents(paths, path) {
  return {
    [`${LABEL}.plist`]: plist(LABEL, paths, path, [LOAD_ENV_RECORD, paths.envFile, paths.dataDirRecord, paths.npm, "start"], "  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>"),
    [`${UPDATE_LABEL}.plist`]: plist(UPDATE_LABEL, paths, path, [LOAD_ENV, paths.envFile, join(paths.root, "scripts", "update.sh")], "  <key>StartInterval</key><integer>120</integer>"),
  };
}

function exec(bin, args, { inherit = false, allowFail = false } = {}) {
  const result = spawnSync(bin, args, { encoding: "utf8", stdio: inherit ? "inherit" : "pipe" });
  if (result.error) throw new Error(`${bin} could not run: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) throw new Error(`${bin} ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  return result;
}

function writeFiles(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return Object.keys(files).map(name => join(dir, name));
}

function ensureEnvFile(paths, host, log) {
  if (existsSync(paths.envFile)) {
    if (host) log(`Kept ${paths.envFile}; --host applies only when it is created. Edit TOPIARY_HOST there.`);
    else log(`Kept ${paths.envFile}.`);
    return;
  }
  mkdirSync(dirname(paths.envFile), { recursive: true });
  writeFileSync(paths.envFile, envFileText(host || "127.0.0.1"));
  log(`Wrote ${paths.envFile}.`);
}

// The service serves dist/, and later updates build it themselves, so only a fresh checkout needs this.
function buildUi(paths, log) {
  if (existsSync(join(paths.root, "dist", "index.html"))) return;
  log("Building the UI into dist/…");
  const result = spawnSync("npx", ["vite", "build"], { cwd: paths.root, stdio: "inherit" });
  if (result.status !== 0) throw new Error("The UI build failed; fix it, then run install again");
}

const ACTIVE_RUNS = "This stops the server at once and ends any active runs.";
const RESTARTING = "Topiary restarts once agent reviews, chats and pull request work in progress finish; card runs keep going through the restart. The board shows it draining until then.";

/**
 * The data directory of the service as it last started, which the env file may no longer say: on Linux from the
 * environment of its main process `pid`, on macOS from the record its shell wrote (`LOAD_ENV_RECORD`). Else what the
 * env file says now, else the default under the home directory. Relative to the checkout, where the server runs.
 */
function serviceDataDir(paths, platform, pid) {
  const fallback = home => join(home, ".local", "share", "topiary");
  let found;
  if (platform === "linux") {
    let env = {};
    try { env = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map(entry => /^(TOPIARY_DATA_DIR|HOME)=(.*)$/s.exec(entry)?.slice(1)).filter(Boolean)); } catch { /* Not running. */ }
    if (env.TOPIARY_DATA_DIR || env.HOME) found = env.TOPIARY_DATA_DIR || fallback(env.HOME);
  } else try { found = readFileSync(paths.dataDirRecord, "utf8"); } catch { /* Installed before the record, or never started. */ }
  if (!found) try { found = /^TOPIARY_DATA_DIR=(.*)$/m.exec(readFileSync(paths.envFile, "utf8"))?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2"); } catch { /* No env file. */ }
  return resolve(paths.root, found || fallback(paths.home));
}

/**
 * Ends the card runs a stopped server leaves running in their shims. Called once the server is down, so no run can
 * start meanwhile. A `stop-reason` file in a run's directory makes its shim stop Pi; this then waits up to `waitMs` for
 * each shim to record Pi's exit. The next server to start records those runs as stopped.
 */
function endCardRuns(dataDir, log, waitMs = 30_000) {
  const runs = join(dataDir, "runs");
  const pending = ids => ids.filter(id => existsSync(join(runs, id)) && !existsSync(join(runs, id, "exit.json")));
  let ids;
  try { ids = pending(readdirSync(runs)); } catch { return; }
  if (!ids.length) return;
  for (const id of ids) try { writeFileSync(join(runs, id, "stop-reason"), "Topiary service stopped", { flag: "wx" }); } catch { /* Already stopping, or finished. */ }
  log(`Ending ${ids.length} card run${ids.length === 1 ? "" : "s"}…`);
  const end = Date.now() + waitMs;
  while (pending(ids).length && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const left = pending(ids).length;
  if (left) log(`${left} card run${left === 1 ? "" : "s"} had not ended after ${waitMs / 1000} seconds; ${left === 1 ? "it ends" : "they end"} on ${left === 1 ? "its" : "their"} own shortly.`);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** The PID in the data directory's `server.lock`, and whether that process is running. Null when there is no lock. */
export function serverLock(env = process.env) {
  const path = join(dataDir(env), "server.lock");
  if (!existsSync(path)) return null;
  const pid = Number(/^\s*(\d+)\s*$/.exec(readFileSync(path, "utf8"))?.[1]) || 0;
  return { path, pid, alive: pid > 0 && alive(pid) };
}

/**
 * Sends SIGUSR2 to the server process alone: it stops picking up cards, waits for the work a restart would end, then
 * exits. Not `systemctl kill`: that signals the whole control group, npm and every chat's Pi included.
 */
function drain(env, log) {
  const lock = serverLock(env);
  if (!lock?.alive) throw new Error(`No running Topiary server holds ${lock?.path ?? join(dataDir(env), "server.lock")}, so there is nothing to drain. Set TOPIARY_DATA_DIR if the service uses another data directory.`);
  process.kill(lock.pid, "SIGUSR2");
  log(RESTARTING);
}

/** Runs one `topiary service` action. `log` prints one line; `userHome` stands in for the account's home in tests. */
export function service(action, { host, yes = false, env = process.env, platform = process.platform, log = console.log, userHome } = {}) {
  if (platform !== "linux" && platform !== "darwin") throw new Error("topiary service supports Linux (systemd) and macOS (launchd). On Windows, start `npm start` from Task Scheduler at logon; see docs/server.md.");
  if ((action === "stop" || action === "uninstall") && !yes) throw new Error(`${ACTIVE_RUNS} Repeat with --yes to confirm.`);
  const paths = servicePaths(env, platform, userHome);
  // The service runs npm start and updates with git, which the npm package has neither of.
  if (action === "install" && !isCheckout(paths.root)) throw new Error("topiary service install runs a Git checkout of Topiary. The npm package runs in a terminal with topiary serve; for a background service, clone the repository as the README describes.");
  return platform === "linux" ? systemd(action, paths, { host, env, log }) : launchd(action, paths, { host, env, log });
}

function systemd(action, paths, { host, env, log }) {
  const ctl = (...args) => exec("systemctl", ["--user", ...args]);
  const { service, update, timer } = paths.names;
  const active = () => exec("systemctl", ["--user", "is-active", "--quiet", service], { allowFail: true }).status === 0;
  const mainPid = () => Number(exec("systemctl", ["--user", "show", service, "-p", "MainPID", "--value"], { allowFail: true }).stdout?.trim()) || null;
  if (action === "install") {
    ensureEnvFile(paths, host, log);
    buildUi(paths, log);
    for (const file of writeFiles(paths.units, systemdUnits(paths, servicePath(paths, env)))) log(`Wrote ${file}.`);
    ctl("daemon-reload");
    ctl("enable", "--now", timer);
    // Restarting a running server here would end its runs, so the new unit waits for the next update or restart.
    if (active()) { ctl("enable", service); log("Topiary is already running; the new unit applies at its next restart (topiary service restart waits for agent reviews, chats and pushes in progress)."); }
    else { ctl("enable", "--now", service); log("Started Topiary."); }
    const linger = exec("loginctl", ["show-user", userInfo().username, "-p", "Linger", "--value"], { allowFail: true });
    if (linger.stdout?.trim() === "no") log("Topiary starts when you log in. To start it at boot and keep it running after logout, run: loginctl enable-linger");
  } else if (action === "uninstall") {
    const dataDir = serviceDataDir(paths, "linux", mainPid());
    exec("systemctl", ["--user", "disable", "--now", service, timer], { allowFail: true });
    endCardRuns(dataDir, log);
    for (const name of [service, update, timer]) rmSync(join(paths.units, name), { force: true });
    ctl("daemon-reload");
    log(`Removed the Topiary units. Settings stay in ${paths.envFile}, and data in the data directory.`);
  } else if (action === "start") { ctl("start", service); log("Started Topiary."); }
  else if (action === "stop") {
    const dataDir = serviceDataDir(paths, "linux", mainPid());
    ctl("stop", service);
    endCardRuns(dataDir, log);
    log("Stopped Topiary. It starts again at your next login unless you uninstall it.");
  }
  // Restart=always brings the server back after the drain ends.
  else if (action === "restart") {
    if (!active()) { ctl("start", service); log("Topiary was not running; started it."); }
    else drain(env, log);
  } else if (action === "status") exec("systemctl", ["--user", "status", "--no-pager", service, timer], { inherit: true, allowFail: true });
  else if (action === "logs") exec("journalctl", ["--user", "-u", service, "-n", "200", "--no-pager"], { inherit: true });
}

function launchd(action, paths, { host, env, log }) {
  const { label: serverLabel, updateLabel } = paths.names;
  const domain = `gui/${process.getuid?.() ?? userInfo().uid}`;
  const loaded = label => exec("launchctl", ["print", `${domain}/${label}`], { allowFail: true }).status === 0;
  const agents = launchdAgents(paths, servicePath(paths, env));
  const plistPath = label => join(paths.units, `${label}.plist`);
  if (action === "install") {
    ensureEnvFile(paths, host, log);
    buildUi(paths, log);
    for (const dir of [paths.logs, dirname(paths.dataDirRecord)]) mkdirSync(dir, { recursive: true });
    for (const file of writeFiles(paths.units, agents)) log(`Wrote ${file}.`);
    exec("launchctl", ["bootout", `${domain}/${updateLabel}`], { allowFail: true });
    exec("launchctl", ["bootstrap", domain, plistPath(updateLabel)]);
    if (loaded(serverLabel)) log("Topiary is already running. To load the new plist, wait for active runs to finish, then run topiary service stop --yes and topiary service start.");
    else { exec("launchctl", ["bootstrap", domain, plistPath(serverLabel)]); log("Started Topiary."); }
  } else if (action === "uninstall") {
    const dataDir = serviceDataDir(paths, "darwin");
    for (const label of [serverLabel, updateLabel]) { exec("launchctl", ["bootout", `${domain}/${label}`], { allowFail: true }); rmSync(plistPath(label), { force: true }); }
    endCardRuns(dataDir, log);
    rmSync(paths.dataDirRecord, { force: true });
    log(`Removed the Topiary agents. Settings stay in ${paths.envFile}, and data in the data directory.`);
  } else if (action === "start") {
    if (loaded(serverLabel)) exec("launchctl", ["kickstart", `${domain}/${serverLabel}`]);
    else exec("launchctl", ["bootstrap", domain, plistPath(serverLabel)]);
    log("Started Topiary.");
  } else if (action === "stop") {
    const dataDir = serviceDataDir(paths, "darwin");
    exec("launchctl", ["bootout", `${domain}/${serverLabel}`]);
    endCardRuns(dataDir, log);
    log("Stopped Topiary. It starts again at your next login unless you uninstall it.");
  }
  // KeepAlive brings the server back after the drain ends.
  else if (action === "restart") drain(env, log);
  else if (action === "status") {
    for (const label of [serverLabel, updateLabel]) log(`${label}\t${loaded(label) ? "loaded" : "not loaded"}`);
  } else if (action === "logs") {
    const file = join(paths.logs, "server.log");
    if (!existsSync(file)) throw new Error(`No log yet at ${file}`);
    log(readFileSync(file, "utf8").split("\n").slice(-200).join("\n"));
  }
}

/** doctor's row for the service: installed or not, and whether its node and npm still exist. */
export function serviceCheck(env = process.env, platform = process.platform) {
  if (platform !== "linux" && platform !== "darwin") return null;
  const paths = servicePaths(env, platform);
  const file = paths.unitFile;
  if (!existsSync(file)) return { status: "info", name: "service", detail: isCheckout(paths.root) ? "not installed; topiary service install keeps the server running and up to date" : "not available from the npm package; topiary serve runs the server in a terminal" };
  const text = readFileSync(file, "utf8");
  // Units and plists from before paths were quoted or passed as arguments hold the older forms.
  let npm;
  if (platform === "linux") {
    const [, quoted, old] = /^ExecStart=(?:"((?:[^"\\]|\\.)*)"|(\S+)) start$/m.exec(text) ?? [];
    npm = old ?? quoted?.replace(/\\(.)|%(%)/g, "$1$2");
  } else {
    const [, argument, old] = /<string>([^<]*)<\/string><string>start<\/string>|exec "([^"]+)" start/.exec(text) ?? [];
    npm = old ?? argument?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  }
  if (npm && !existsSync(npm)) return { status: "fail", name: "service", detail: `${file} runs ${npm}, which no longer exists; wait for active runs to finish, then run topiary service stop --yes followed by topiary service install` };
  return { status: "pass", name: "service", detail: file };
}
