import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastForwardMain } from "../server/github.js";
import { moveRootMain } from "../server/root-main.js";

function replacement(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "topiary-root-main-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  mkdirSync(join(repo, "place")); writeFileSync(join(repo, "place", "child"), "tracked\n");
  git("add", "."); git("commit", "-qm", "directory");
  const from = git("rev-parse", "HEAD");
  git("switch", "-qc", "target"); git("rm", "-qr", "place");
  writeFileSync(join(repo, "place"), "replacement\n");
  git("add", "."); git("commit", "-qm", "file");
  const to = git("rev-parse", "HEAD"); git("switch", "-q", "main");
  return { repo, git, from, to, move: () => moveRootMain(repo, from, to, "merge", () => {}) };
}

test("a tracked directory can become a file, but ignored contents must survive", async t => {
  const f = replacement(t);
  f.git("config", "core.excludesFile", join(f.repo, ".git", "info", "exclude"));
  writeFileSync(join(f.repo, ".git", "info", "exclude"), "private\n");
  const file = join(f.repo, "place", "private"); writeFileSync(file, "keep");
  await assert.rejects(f.move(), /overwrite/);
  assert.equal(readFileSync(file, "utf8"), "keep"); rmSync(file);
  await f.move(); assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(readFileSync(join(f.repo, "place"), "utf8"), "replacement\n");
});

test("an in-progress merge or a commit after the fast-forward decision leaves main alone", async t => {
  const f = replacement(t), marker = join(f.repo, ".git", "MERGE_HEAD");
  writeFileSync(marker, `${f.to}\n`);
  await assert.rejects(f.move(), /in progress/);
  assert.equal(f.git("rev-parse", "HEAD"), f.from); rmSync(marker);
  f.git("commit", "--allow-empty", "-qm", "new local work");
  const local = f.git("rev-parse", "HEAD");
  await assert.rejects(f.move(), /Main moved/);
  assert.equal(f.git("rev-parse", "HEAD"), local);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("PR sync retries the same interrupted fast-forward without undoing a later edit", async t => {
  const f = replacement(t), path = join(f.repo, "place");
  f.git("update-ref", "refs/remotes/origin/main", f.to);
  await assert.rejects(moveRootMain(f.repo, f.from, f.to, "merge", () => {
    if (statSync(path).isFile()) { writeFileSync(path, "edited after checkout\n"); throw new Error("interrupted"); }
  }, "pr-sync"), /interrupted/);
  await assert.rejects(fastForwardMain(f.repo), /differ from the interrupted update/);
  assert.equal(f.git("rev-parse", "main"), f.from);
  assert.equal(readFileSync(path, "utf8"), "edited after checkout\n");
  f.git("restore", "place");
  f.git("update-ref", "refs/remotes/origin/main", f.from);
  await assert.rejects(fastForwardMain(f.repo), /Another main update was interrupted/);
  f.git("update-ref", "refs/remotes/origin/main", f.to);
  assert.equal(await fastForwardMain(f.repo), true);
  assert.equal(f.git("rev-parse", "main"), f.to);
  assert.equal(f.git("status", "--porcelain"), "");
});
