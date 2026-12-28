import { ChildProcess, spawn, type SpawnOptions } from "node:child_process";
// A .ts specifier: scripts/doctor.mjs and scripts/cli-tui.mjs load this file with Node's type stripping, which keeps specifiers as written.
import { execFileSync } from "./blocking.ts";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve, win32 } from "node:path";

/**
 * Why Node `version` (as in `process.versions.node`) can't run Topiary, or null when it can. Migrations need
 * `DatabaseSync.setAuthorizer`, which Node added in 24.10.
 */
export function nodeTooOld(version: string): string | null {
  const [major, minor] = version.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 10) ? null : `Topiary needs Node 24.10 or newer, not v${version}`;
}

/**
 * Finds `bin` the way Windows would: each PATH entry, trying every PATHEXT extension.
 * Node can't spawn a bare name like `pi` there, because npm installs `pi.cmd`.
 */
function findOnWindows(
  bin: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const pathExt = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  // The bare name counts only when it already carries an executable extension. npm also installs an extensionless
  // `pi` sh script beside `pi.cmd`, and Windows cannot spawn it.
  const exts = pathExt.some(
    (ext) => ext.toLowerCase() === extname(bin).toLowerCase(),
  )
    ? ["", ...pathExt]
    : pathExt;
  const dirs =
    /[\\/]/.test(bin) || isAbsolute(bin)
      ? [""]
      : (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  for (const dir of dirs)
    for (const ext of exts) {
      const candidate = dir ? join(dir, bin + ext) : bin + ext;
      // Not existsSync: it follows links, and Node cannot follow a Windows app alias such as Windows Terminal's wt.exe.
      try {
        lstatSync(candidate);
        return candidate;
      } catch {
        // Not here; try the next name.
      }
    }
  return undefined;
}

/** The JavaScript file an npm `.cmd` shim runs, e.g. `"%dp0%\node_modules\pkg\dist\cli.js"`. */
function shimScript(shim: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const relative = /"%(?:~dp0|dp0%)[\\/]?([^"%]+?\.[cm]?js)"/i.exec(text)?.[1];
  if (!relative) return undefined;
  const script = resolve(dirname(shim), relative.replaceAll("\\", "/"));
  return existsSync(script) ? script : undefined;
}

/**
 * Command and arguments to pass to spawn/execFile for `bin`. Unchanged off Windows.
 * On Windows an npm `.cmd` shim becomes `node script.js ...`, because Node refuses to spawn
 * `.cmd` files without a shell and a shell would mangle prompts containing quotes and newlines.
 */
export function command(
  bin: string,
  args: string[],
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  if (platform !== "win32") return [bin, args];
  const file = findOnWindows(bin, env);
  if (!file) return [bin, args];
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args];
  const script = shimScript(file);
  return script ? [process.execPath, [script, ...args]] : [file, args];
}

/** Whether `wtBin` is the Windows Terminal app alias, which must never be run: it answers `--version` with a popup. */
export function windowsTerminalAlias(wtBin: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === "win32" && /^WindowsApps$/i.test(basename(dirname(findOnWindows(wtBin, env) ?? "")));
}

/**
 * Worktrunk's version line (`wt v0.9.0`) when `wtBin` is Worktrunk, undefined for any other binary with that name
 * (wiredtiger ships one). On Windows, `wt` is usually the Windows Terminal app alias, which answers `--version` with
 * a popup dialog, so a `wt` under a WindowsApps directory is never run.
 */
export function worktrunkVersion(
  wtBin: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!wtBin || windowsTerminalAlias(wtBin, platform, env)) return undefined;
  try {
    const out = execFileSync("platform.worktrunkVersion.wt", ...command(wtBin, ["--version"], platform, env), { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return /^wt v\d/.test(out) ? out.split("\n")[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The POSIX shell for Git hooks: `/bin/sh` off
 * Windows, the `sh.exe` that ships with Git for Windows there. Undefined on Windows when none is found.
 */
export function posixShell(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (platform !== "win32") return "/bin/sh";
  const onPath = findOnWindows("sh", env);
  if (onPath) return onPath;
  // Git for Windows often puts only `<root>\\cmd` on PATH. Look beside the git.exe that PATH resolves, wherever it was installed.
  const roots: string[] = [];
  const git = findOnWindows("git", env);
  if (git) {
    let dir = dirname(git);
    for (let i = 0; i < 3; i++, dir = dirname(dir)) roots.push(dir);
  }
  for (const root of [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LocalAppData && join(env.LocalAppData, "Programs"),
  ])
    if (root) roots.push(join(root, "Git"));
  for (const root of roots)
    for (const rel of ["bin", join("usr", "bin")])
      if (existsSync(join(root, rel, "sh.exe")))
        return join(root, rel, "sh.exe");
  return undefined;
}

/**
 * When process `pid` started, as an opaque string, or null when it is gone, a zombie, or the platform can't say. Two
 * processes with the same pid never share a start time, so this tells a run's shim from a later process reusing its pid.
 */
export function processStartTime(pid: number, platform: string = process.platform): string | null {
  try {
    if (platform === "linux") {
      // Fields after the command name, which may hold spaces, start at the state (field 3); field 22 is the start time.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" ? null : fields[19] ?? null;
    }
    if (platform === "darwin") return execFileSync("platform.processStartTime.ps", "ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
  } catch { /* Gone. */ }
  return null;
}

/**
 * Whether card runs need their own systemd scope to outlive a server restart, and how to make one.
 * - `required`: this server runs as a systemd service, whose restart ends every process left in its cgroup.
 * - `slice`: the user service's slice, when `systemd-run --user --scope` works here; null when it doesn't, and then a
 *   restart ends runs, so they count as runs a restart has to wait for.
 * - `flags`: `--expand-environment=no` where systemd-run knows it (systemd 254 and later, which expand `$` in the
 *   command line), so paths reach the shim literally.
 */
/**
 * How card runs' shims start under systemd: `slice` (with `cgroup`, that slice's cgroup path, under which each run's
 * `topiary-run-<id>.scope` is found). The slice cgroup remains available for recovery even when creating new scopes fails.
 */
export type RunScope = { required: boolean; slice: string | null; cgroup: string | null; flags: string[] };

/** `probe` runs systemd-run with the given arguments and says whether it succeeded. */
export function detectRunScope(env: NodeJS.ProcessEnv, cgroup: () => string, probe: (args: string[]) => boolean, platform: string = process.platform): RunScope {
  const none: RunScope = { required: false, slice: null, cgroup: null, flags: [] };
  if (platform !== "linux" || !env.INVOCATION_ID) return none;
  let parts: string[];
  try { parts = (/^0::(.*)$/m.exec(cgroup())?.[1] ?? "").split("/"); } catch { return none; }
  if (!parts.at(-1)?.endsWith(".service")) return none;
  const slice = parts.at(-2) ?? "";
  // A system service would need root for its scopes; only a service under the user's manager gets one.
  const unscoped: RunScope = { required: true, slice: null, cgroup: null, flags: [] };
  if (!slice.endsWith(".slice") || !parts.some(part => /^user@\d+\.service$/.test(part))) return unscoped;
  const base = ["--user", "--scope", "--quiet", "--collect", `--slice=${slice}`];
  for (const flags of [["--expand-environment=no"], []]) if (probe([...base, ...flags, "--", "true"])) return { required: true, slice, cgroup: parts.slice(0, -1).join("/"), flags };
  return { ...unscoped, cgroup: parts.slice(0, -1).join("/") };
}

let scope: RunScope | undefined;
/** `detectRunScope` for this process, checked once. */
export function runScope(): RunScope {
  if (scope) return scope;
  scope = detectRunScope(process.env, () => readFileSync("/proc/self/cgroup", "utf8"), args => {
    try { execFileSync("platform.runScope.probe", "systemd-run", args, { stdio: "ignore", timeout: 10_000 }); return true; } catch { return false; }
  });
  if (scope.required && !scope.slice) console.warn("systemd-run --user --scope does not work for this service, so a restart ends card runs and waits for them first.");
  return scope;
}

/**
 * The Windows launcher behind `spawnTree`, run by PowerShell. It creates a job object, joins it, then starts the command
 * and waits for it, so the command is in the job before its first instruction and so is everything it starts, detached
 * children included. The job has KILL_ON_JOB_CLOSE and the launcher holds its only handle: when the launcher dies
 * (killed, or its own parent's libuv job closing) Windows ends every process in the job, even ones whose own parent
 * has already exited. The job allows no breakaway, so nothing Pi starts can opt out; a program that asks to leave the
 * job fails to start instead. libuv's own jobs nest inside it, and a silent breakaway from one stops at this job.
 */
const JOB_LAUNCHER = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class TopiaryJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long A; public long B; public uint Flags; public UIntPtr C; public UIntPtr D; public uint E; public UIntPtr F; public uint G; public uint H; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr A, B, C, D; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static int Run(string file, string args) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Extended info = new Extended();
    info.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info))) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
    // No redirection: the command inherits the launcher's standard handles, which are the pipes Topiary reads.
    using (Process child = Process.Start(new ProcessStartInfo(file, args) { UseShellExecute = false })) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
'@
$file = $env:TOPIARY_JOB_FILE; $arguments = $env:TOPIARY_JOB_ARGS
Remove-Item Env:TOPIARY_JOB_FILE, Env:TOPIARY_JOB_ARGS -ErrorAction SilentlyContinue
exit ([TopiaryJob]::Run($file, $arguments))
`;

/**
 * Windows PowerShell, by its System32 path. Node looks for a bare name in the spawn's `cwd` first, which for Pi is the
 * card's worktree, so a `powershell.exe` there would run instead.
 */
function windowsPowerShell(): string {
  return win32.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * The file Node's spawn would run for `file` on Windows with this `cwd` and `env`, as libuv looks it up: a name with a
 * directory resolves against `cwd`, and a bare name is looked for in `cwd` and then each `PATH` entry. Each place
 * tries the name as given when it has an extension, then with `.com` and `.exe`.
 */
function windowsExecutable(file: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const dirs = /[\\/:]/.test(file) ? [""] : [cwd, ...path.split(";").filter(Boolean)];
  const exts = [...(extname(file) ? [""] : []), ".com", ".exe"];
  for (const dir of dirs)
    for (const ext of exts) {
      const candidate = win32.resolve(cwd, dir, file + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* Not here. */
      }
    }
  return undefined;
}

/** Joins arguments into a Windows command line that the C runtime (and Node) split back into the same arguments. */
export function windowsCommandLine(args: string[]): string {
  return args
    .map((arg) => {
      if (arg && !/[\s"]/.test(arg)) return arg;
      // Backslashes are literal unless they precede a quote, so only those runs (and a trailing one) are doubled.
      return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    })
    .join(" ");
}

/**
 * Spawns `bin` so that `killTree` can end it and everything it starts: in its own process group off Windows, and in
 * its own job object on Windows, through a PowerShell launcher that waits for it and passes on its exit code. Without
 * this, Stop on Windows ends only the one process, and a test runner or dev server the agent started outlives the run.
 * A process that leaves the group on purpose (`setsid`, a daemon) is out of reach off Windows. On Windows a binary
 * that cannot be found fails the way Node's spawn does: no process, an `error` event (ENOENT), then `close`.
 */
export function spawnTree(
  bin: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess {
  const [found, fileArgs] = command(bin, args);
  if (process.platform !== "win32")
    return spawn(found, fileArgs, { ...options, detached: true });
  const env = options.env ?? process.env;
  const file = windowsExecutable(found, String(options.cwd ?? process.cwd()), env);
  if (!file) {
    const missing = new ChildProcess();
    const error = Object.assign(new Error(`spawn ${found} ENOENT`), { code: "ENOENT", errno: -4058, syscall: `spawn ${found}`, path: found, spawnargs: fileArgs });
    process.nextTick(() => {
      missing.emit("error", error);
      missing.emit("close", error.errno, null);
    });
    return missing;
  }
  const encoded = Buffer.from(JOB_LAUNCHER, "utf16le").toString("base64");
  return spawn(
    windowsPowerShell(),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      ...options,
      windowsHide: true,
      env: {
        ...env,
        TOPIARY_JOB_FILE: file,
        TOPIARY_JOB_ARGS: windowsCommandLine(fileArgs),
      },
    },
  );
}

/** Children of `spawnHelper` on Windows, which `killTree` ends with `taskkill /T` since they have no job. */
const helpers = new WeakSet<ChildProcess>();

/**
 * Spawns a short-lived helper, such as one Git step whose merge driver or filter may start processes of its own, so
 * `killTree` can end it and what it started. Off Windows this is `spawnTree`. On Windows it skips `spawnTree`'s job
 * launcher, which costs about a second per process (PowerShell starting and compiling its job type), so a catch-up
 * of a dozen Git steps no longer takes ten seconds there. `killTree` then ends the helper's live descendants with
 * `taskkill /T`; one whose own parent already exited is out of reach, as a process that left the group is elsewhere.
 */
export function spawnHelper(bin: string, args: string[], options: SpawnOptions): ChildProcess {
  if (process.platform !== "win32") return spawnTree(bin, args, options);
  const child = spawn(...command(bin, args, process.platform, options.env ?? process.env), { ...options, windowsHide: true });
  helpers.add(child);
  return child;
}

/** Ends a `spawnHelper` child and its live descendants on Windows, by the System32 `taskkill` (never one in `cwd`). */
function taskkillTree(child: ChildProcess): boolean {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
  const taskkill = win32.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "taskkill.exe");
  spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill("SIGKILL"));
  return true;
}

/** How long a process group has to exit after SIGTERM before `killTree` sends SIGKILL. Tests that hold a stopped Pi open lengthen it. */
const KILL_AFTER_MS = Number(process.env.TOPIARY_KILL_AFTER_MS) || 5_000;

/** Process groups `killTree` signalled that get SIGKILL when their grace period ends, and when that has happened. */
const pendingGroups = new Map<number, { timer: NodeJS.Timeout; done: Promise<void> }>();

function groupAlive(group: number): boolean {
  try {
    process.kill(group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Stops a child from `spawnTree` or `spawnHelper` and everything it started, and reports whether there was anything to stop: its
 * process group, or on Windows its job, so it also reaches processes whose own parent has already exited. On Windows
 * this ends the launcher through its own process handle, never a pid that may have been reused, and Windows then ends
 * every process in the job at once. Off Windows the group gets SIGKILL `KILL_AFTER_MS` after any other signal, even
 * if the child itself has exited by then, so a process that ignores SIGTERM cannot keep the run's pipes open.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): boolean {
  if (process.platform === "win32" && helpers.has(child)) return taskkillTree(child);
  if (!child.pid || process.platform === "win32") return child.kill(signal);
  // Once the child and its pipes have closed its pid may be reused, so the group is left alone then.
  const live = (child.exitCode === null && child.signalCode === null) || [child.stdout, child.stderr].some((stream) => stream && !stream.closed);
  if (!live) return child.kill(signal);
  const group = -child.pid;
  try {
    process.kill(group, signal);
  } catch {
    return child.kill(signal);
  }
  if (signal !== "SIGKILL" && !pendingGroups.has(group)) {
    let fired!: () => void;
    const done = new Promise<void>((resolve) => (fired = resolve));
    // Unref'd so a pending SIGKILL never keeps a finished process alive; `finishTreeKills` waits for it at shutdown.
    const timer = setTimeout(() => {
      pendingGroups.delete(group);
      try {
        process.kill(group, "SIGKILL");
      } catch {
        /* The whole group has exited. */
      }
      fired();
    }, KILL_AFTER_MS).unref();
    pendingGroups.set(group, { timer, done });
  }
  return true;
}

/**
 * Resolves once every process group `killTree` is still waiting on has gone or had its SIGKILL. The server awaits this
 * before it exits, so a descendant that ignores SIGTERM and holds no pipe Topiary waits on cannot outlive a shutdown
 * that starts during its grace period.
 */
export function finishTreeKills(): Promise<void> {
  const waits: Promise<void>[] = [];
  for (const [group, { timer, done }] of pendingGroups) {
    if (groupAlive(group)) {
      timer.ref();
      waits.push(done);
    } else {
      clearTimeout(timer);
      pendingGroups.delete(group);
    }
  }
  return Promise.all(waits).then(() => undefined);
}
