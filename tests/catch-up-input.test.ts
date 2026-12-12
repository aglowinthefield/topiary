// `runProcess` pipes input to a child (the dependent update's rollback path list goes to `git restore`). A child that
// exits before reading it all closes the pipe under the write; the caller must survive and report the child's failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../server/catch-up.js";

/**
 * Runs `body` in its own Node process with `runProcess` and `big` (1 MiB, well past a pipe's buffer) in scope, and
 * returns what it printed. An uncaught pipe error there kills that process, not the test runner.
 */
function caller(body: string): { status: number; stdout: string; stderr: string } {
  const module = JSON.stringify(new URL("../server/catch-up.ts", import.meta.url).href);
  const script = `import { runProcess } from ${module};\nconst big = "x".repeat(1 << 20);\n${body}\n`;
  try {
    return { status: 0, stdout: execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (error) {
    const failed = error as { status: number; stdout: string; stderr: string };
    return { status: failed.status, stdout: failed.stdout, stderr: failed.stderr };
  }
}

test("a child that exits without reading its input leaves the caller alive with the child's exit code and stderr", () => {
  const child = JSON.stringify(`process.stderr.write("refused before reading"); process.exit(3)`);
  const ran = caller(`const result = await runProcess(process.execPath, ["-e", ${child}], { cwd: process.cwd(), input: big });
console.log(JSON.stringify({ code: result.code, stderr: result.stderr }));`);
  assert.equal(ran.status, 0, `the caller died: ${ran.stderr}`);
  assert.deepEqual(JSON.parse(ran.stdout), { code: 3, stderr: "refused before reading" });
});

test("an input error other than a closed pipe rejects and ends the child it started", async () => {
  let child: ChildProcess | undefined;
  const failure = Object.assign(new Error("input failed"), { code: "EIO" });
  // The child reads nothing and never exits on its own, so only `runProcess` ending it lets it go.
  const ran = runProcess(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
    cwd: process.cwd(), input: "x".repeat(1 << 20),
    onSpawn: spawned => { child = spawned; queueMicrotask(() => spawned.stdin!.destroy(failure)); },
  });
  const exited = once(child!, "exit");
  await assert.rejects(ran, failure);
  // It exited, so it was ended: on Windows `taskkill` ends it with an exit code instead of a signal.
  const [, signal] = await exited;
  if (process.platform !== "win32") assert.equal(signal, "SIGKILL");
});

test("git restore rejecting its source while it is sent a large path list reports Git's failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-catch-up-input-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(join(dir, "file.txt"), "file\n");
    const args = JSON.stringify(["-C", dir, "restore", "--source=0000000000000000000000000000000000000001", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"]);
    const ran = caller(`const result = await runProcess("git", ${args}, { cwd: ${JSON.stringify(dir)}, input: big });
console.log(JSON.stringify({ code: result.code, stderr: result.stderr }));`);
    assert.equal(ran.status, 0, `the caller died: ${ran.stderr}`);
    const result = JSON.parse(ran.stdout) as { code: number; stderr: string };
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /0000000000000000000000000000000000000001|invalid|could not resolve/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
