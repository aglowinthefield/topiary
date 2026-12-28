import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, killTree, posixShell, spawnTree, windowsCommandLine, windowsTerminalAlias, worktrunkVersion } from "../server/platform.js";

async function withDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-platform-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("commands are untouched off Windows", () => {
  assert.deepEqual(command("pi", ["-x"], "linux"), ["pi", ["-x"]]);
});

test("on Windows an npm .cmd shim runs its script under node", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "node_modules", "pi", "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pi", "dist", "cli.js"), "");
    // Named in PATHEXT case: Windows matches extensions case-insensitively, but this test may run on a case-sensitive disk.
    writeFileSync(
      join(dir, "pi.CMD"),
      '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pi\\dist\\cli.js" %*\r\n',
    );
    const [file, args] = command(
      "pi",
      ["--print", 'a "quoted"\nprompt'],
      "win32",
      { PATH: dir, PATHEXT: ".EXE;.CMD" },
    );
    assert.equal(file, process.execPath);
    assert.deepEqual(args, [
      join(dir, "node_modules", "pi", "dist", "cli.js"),
      "--print",
      'a "quoted"\nprompt',
    ]);
  }));

test("on Windows an npm shim wins over the extensionless sh script npm installs beside it", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "node_modules", "pi", "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pi", "dist", "cli.js"), "");
    writeFileSync(
      join(dir, "pi"),
      '#!/bin/sh\nexec node "$basedir/node_modules/pi/dist/cli.js" "$@"\n',
    );
    writeFileSync(
      join(dir, "pi.CMD"),
      '@ECHO off\r\n"%dp0%\\node_modules\\pi\\dist\\cli.js" %*\r\n',
    );
    assert.equal(
      command("pi", [], "win32", { PATH: dir, PATHEXT: ".EXE;.CMD" })[0],
      process.execPath,
    );
    assert.equal(
      command(join(dir, "pi"), [], "win32", {
        PATH: "",
        PATHEXT: ".EXE;.CMD",
      })[0],
      process.execPath,
    );
  }));

test("on Windows an .exe on PATH is resolved and an unknown name is left alone", () =>
  withDir((dir) => {
    writeFileSync(join(dir, "wt.EXE"), "");
    assert.deepEqual(
      command("wt", ["--version"], "win32", { PATH: dir, PATHEXT: ".EXE" }),
      [join(dir, "wt.EXE"), ["--version"]],
    );
    assert.deepEqual(
      command("nope", [], "win32", { PATH: dir, PATHEXT: ".EXE" }),
      ["nope", []],
    );
  }));

// The real alias is a link Node can't follow, so existsSync says it isn't there. A link to nothing behaves the same.
test("on Windows the Windows Terminal alias is recognised though Node cannot follow it", () =>
  withDir((dir) => {
    const apps = join(dir, "WindowsApps"), alias = join(apps, "wt.EXE");
    mkdirSync(apps);
    symlinkSync(join(dir, "missing"), alias, "junction");
    assert.equal(existsSync(alias), false);
    assert.equal(windowsTerminalAlias("wt", "win32", { PATH: apps, PATHEXT: ".EXE" }), true);
  }));

// Windows Terminal's `wt.exe` app alias opens a dialog for `--version`, so Topiary must not run it to ask.
// The fake is a shell script, which only runs off Windows.
test("on Windows a wt under WindowsApps is never run to check for Worktrunk", { skip: process.platform === "win32" && "needs a shebang script" }, () =>
  withDir((dir) => {
    const marker = join(dir, "ran");
    for (const sub of ["WindowsApps", "bin"]) {
      mkdirSync(join(dir, sub));
      writeFileSync(join(dir, sub, "wt.EXE"), `#!/bin/sh\necho ${sub} >> '${marker}'\necho 'wt v0.9.0'\n`);
      chmodSync(join(dir, sub, "wt.EXE"), 0o755);
    }
    assert.equal(worktrunkVersion("wt", "win32", { PATH: join(dir, "WindowsApps"), PATHEXT: ".EXE" }), undefined);
    assert.ok(!existsSync(marker));
    assert.equal(worktrunkVersion("wt", "win32", { PATH: join(dir, "bin"), PATHEXT: ".EXE" }), "wt v0.9.0");
  }));

test("on Windows sh.exe is found beside a git.exe that PATH resolves, wherever Git is installed", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "Git", "cmd"), { recursive: true });
    mkdirSync(join(dir, "Git", "usr", "bin"), { recursive: true });
    writeFileSync(join(dir, "Git", "cmd", "git.EXE"), "");
    writeFileSync(join(dir, "Git", "usr", "bin", "sh.exe"), "");
    const env = { PATH: join(dir, "Git", "cmd"), PATHEXT: ".EXE;.CMD" };
    assert.equal(
      posixShell("win32", env),
      join(dir, "Git", "usr", "bin", "sh.exe"),
    );
    assert.equal(posixShell("linux", env), "/bin/sh");
    assert.equal(
      posixShell("win32", { PATH: join(dir, "nowhere"), PATHEXT: ".EXE" }),
      undefined,
    );
  }));

test(
  "killTree ends a detached child's whole process group, even after the child exited and a descendant holds its pipe",
  { skip: process.platform === "win32" && "process groups are POSIX-only" },
  async () => {
    // The descendant ignores SIGTERM and inherits the child's stdout, so `close` waits for it. It prints its pid once
    // its handler is in place.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require("child_process").spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});console.log(process.pid);setInterval(()=>{},1000)"],{stdio:"inherit"});setInterval(()=>{},1000)`,
      ],
      { stdio: ["ignore", "pipe", "inherit"], detached: true },
    );
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const descendant = await new Promise<number>((resolve) =>
      child.stdout!.once("data", (chunk) =>
        resolve(Number(String(chunk).trim())),
      ),
    );
    child.stdout!.resume();
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const closed = new Promise((resolve) => child.once("close", resolve));
    try {
      assert.equal(killTree(child), true);
      await exited;
      assert.ok(alive(descendant), "the descendant ignored SIGTERM");
      assert.equal(killTree(child, "SIGKILL"), true, "the group is still signalled after the child exited");
      await closed;
      // A killed process lingers until its new parent reaps it, which takes a moment on a busy machine.
      for (let i = 0; i < 50 && alive(descendant); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(alive(descendant), false, "descendant is gone");
      assert.equal(killTree(child, "SIGKILL"), false, "a closed child's group is left alone");
    } finally {
      try {
        process.kill(descendant, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  },
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Node code that starts a long-lived descendant on the same stdout, which prints `descendant <pid>` once running.
 * On Windows the descendant is detached, which takes it out of the job libuv gives each child, as one started through
 * a shell would be; only Topiary's own job still holds it. Off Windows it stays in the process group.
 */
const startDescendant = (ignoreSigterm = false) =>
  `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(`${ignoreSigterm ? 'process.on("SIGTERM",()=>{});' : ""}console.log("descendant "+process.pid);setInterval(()=>{},1000)`)}],{stdio:["ignore","inherit","inherit"],detached:process.platform==="win32"});`;

/** Runs `code` under node (or `bin`) through `spawnTree`, with `close` awaited from spawn and stdout collected as lines. */
function tree(code: string, bin = process.execPath, cwd?: string) {
  const child = spawnTree(bin, ["-e", code], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  const line = async (pattern: RegExp) => {
    for (let i = 0; i < 300; i++) {
      const found = out.split(/\r?\n/).find((text) => pattern.test(text));
      if (found) return found;
      await sleep(100);
    }
    throw new Error(`no line matching ${pattern} in: ${out}`);
  };
  const descendant = async () => Number((await line(/^descendant \d+$/)).split(" ")[1]);
  return { child, closed, line, descendant };
}

/** Kills the tree, then waits for `close` and for `pid` to be gone, failing after `ms`. */
async function killsDescendant(run: ReturnType<typeof tree>, pid: number, ms = 5_000) {
  try {
    assert.ok(alive(pid), "descendant is running");
    assert.equal(killTree(run.child), true);
    const timeout = sleep(ms).then(() => "timeout");
    assert.notEqual(await Promise.race([run.closed, timeout]), "timeout", "close fired");
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
    assert.equal(alive(pid), false, "descendant is gone");
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

test("killTree ends a spawnTree child and a long-lived descendant", async () => {
  const run = tree(`${startDescendant()}setInterval(()=>{},1000)`);
  await killsDescendant(run, await run.descendant());
});

// The orphan's own parent is gone, so only the process group or the job still ties it to the run.
test("killTree ends an orphan whose parent exited while the launched process keeps running", async () => {
  const intermediate = `${startDescendant()}setTimeout(()=>process.exit(0),200)`;
  const run = tree(
    `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(intermediate)}],{stdio:["ignore","inherit","inherit"]}).on("exit",()=>console.log("intermediate exited"));setInterval(()=>{},1000)`,
  );
  const pid = await run.descendant();
  await run.line(/^intermediate exited$/);
  assert.equal(run.child.exitCode, null, "the launched process is still running");
  await killsDescendant(run, pid);
});

// The child dies on SIGTERM, but the descendant ignores it and holds stdout, so `close` waits for the SIGKILL.
test("killTree ends a descendant that ignores SIGTERM and holds the output pipe, after the child has exited", async () => {
  const run = tree(`${startDescendant(true)}setInterval(()=>{},1000)`);
  await killsDescendant(run, await run.descendant(), 15_000);
});

// Node's spawn finds a bare name in the spawn's cwd on Windows, so the launcher must find and run the same file.
test(
  "spawnTree on Windows runs an executable found only in the spawn's cwd, inside the job",
  { skip: process.platform !== "win32" && "only Windows looks up a bare name in the spawn's cwd" },
  () =>
    withDir(async (dir) => {
      copyFileSync(process.execPath, join(dir, "tree-node.exe"));
      const run = tree(`${startDescendant()}setInterval(()=>{},1000)`, "tree-node", dir);
      await killsDescendant(run, await run.descendant());
    }),
);

test("spawnTree reports a binary it cannot find as Node's spawn does: error ENOENT, then close", async () => {
  const child = spawnTree("topiary-no-such-binary", [], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
  const events: string[] = [];
  await new Promise<void>((resolve) => {
    child.once("error", (error) => events.push(`error ${(error as NodeJS.ErrnoException).code}`));
    child.once("close", () => {
      events.push("close");
      resolve();
    });
  });
  assert.deepEqual(events, ["error ENOENT", "close"]);
});

test("spawnTree passes arguments through unchanged and returns the exit code", async () => {
  const args = ["plain", "", "two words", 'say "hi"', "trailing\\", 'back\\"slash', "line\nbreak", "C:\\Program Files\\"];
  const child = spawnTree(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)));process.exit(7)", ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.deepEqual(JSON.parse(out), args);
  assert.equal(code, 7);
});

test("Windows command lines quote only what the C runtime would split", () => {
  assert.equal(
    windowsCommandLine(["a", "", "b c", 'q"t', "end\\", 'x\\"y']),
    'a "" "b c" "q\\"t" end\\ "x\\\\\\"y"',
  );
});
