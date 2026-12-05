import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockingStats } from "../server/blocking.js";
import { Integration } from "../server/integration.js";
import { parseDiff } from "../src/diff-lines.js";
import { patchSections } from "../src/review-patch.js";
import { fixture, reviewedCard } from "./github-pr-fixture.js";
import { startServer } from "./server.js";

/** 250 files of about 10 KB: past the old 200-file cap and, together, past the 2 MB display budget. */
function writeLargeChange(dir: string): string[] {
  const paths = Array.from({ length: 250 }, (_, i) => `gen-${String(i).padStart(3, "0")}.txt`);
  paths.forEach((path, i) => writeFileSync(join(dir, path), `line ${i} of generated text\n`.repeat(400)));
  return paths;
}
const gitCalls = () => blockingStats().calls.filter(row => row.site.startsWith("integration.")).reduce((sum, row) => sum + row.count, 0);

test("a review past the display budget lists every file, with patches for those that fit", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const paths = writeLargeChange(join(f.data, "worktrees", card.id));
    const integration = new Integration(f.board, f.data), before = gitCalls();
    const review = integration.review(card);
    const calls = gitCalls() - before;
    assert.deepEqual(review.files.map(file => file.path), ["feature.txt", ...paths]);
    assert.equal(review.fingerprint, integration.reviewFingerprint(card));
    const shown = review.files.filter(file => file.patch !== null);
    assert.ok(shown.length > 100 && shown.length < review.files.length, `${shown.length} patches shown`);
    assert.deepEqual(review.files.slice(0, shown.length), shown, "the patches shown are the first files'");
    for (const file of shown) assert.ok(file.patch!.startsWith(`diff --git a/${file.path} b/${file.path}\n`), `${file.path} has its own patch`);
    assert.ok(shown.reduce((size, file) => size + file.patch!.length, 0) <= 2_000_000);
    assert.ok(calls < 15, `one git diff for every patch, not one per file: ${calls} git calls`);
  } finally { f.cleanup(); }
});

test("a single file too big to show is listed without a patch, whether or not Git's output fits the buffer", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    for (const megabytes of [3, 9]) {
      writeFileSync(join(worktree, "big.txt"), "line of generated text\n".repeat(megabytes * 1024 * 1024 / 23));
      const review = new Integration(f.board, f.data).review(card);
      assert.deepEqual(review.files.map(file => [file.path, file.patch]), [["big.txt", null], ["feature.txt", null]], `${megabytes} MB`);
      assert.ok(review.fingerprint);
    }
  } finally { f.cleanup(); }
});

/** Git in `dir` with a fixed identity. */
const gitIn = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" });

test("an inline submodule diff and a later oversized patch leave every patch on its own file", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id), sub = join(worktree, "sub");
    // `diff.submodule=diff` makes porcelain `git diff` print the submodule's own files as more `diff --git` patches.
    gitIn(f.repo, "config", "diff.submodule", "diff");
    mkdirSync(sub);
    gitIn(sub, "init", "-q");
    writeFileSync(join(sub, "inner.txt"), "one\n");
    gitIn(sub, "add", "."); gitIn(sub, "commit", "-qm", "one");
    writeFileSync(join(sub, "inner.txt"), "two\n");
    gitIn(sub, "commit", "-qam", "two");
    writeFileSync(join(worktree, "zz-big.txt"), "line of generated text\n".repeat(3 * 1024 * 1024 / 23));
    const review = new Integration(f.board, f.data).review(card);
    assert.deepEqual(review.files.map(file => file.path), ["feature.txt", "sub", "zz-big.txt"]);
    assert.match(review.files[0].patch!, /^diff --git a\/feature\.txt b\/feature\.txt\n[^]*\+feature from/);
    assert.doesNotMatch(review.files[0].patch!, /Submodule|inner\.txt/);
    assert.match(review.files[1].patch!, /^diff --git a\/sub b\/sub\n[^]*\+Subproject commit [0-9a-f]{40}$/);
    assert.equal(review.files[2].patch, null);
  } finally { f.cleanup(); }
});

test("the display budget counts bytes, so multibyte patches stay within 2 MB", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    // Three bytes a character: about 3.4 MB of patches but only 1.2 million characters.
    for (let i = 0; i < 100; i++) writeFileSync(join(worktree, `wide-${String(i).padStart(3, "0")}.txt`), "日本語のテキスト\n".repeat(1500));
    const review = new Integration(f.board, f.data).review(card);
    const shown = review.files.filter(file => file.patch !== null);
    assert.equal(review.files.length, 101);
    assert.ok(shown.length > 10 && shown.length < 101, `${shown.length} patches shown`);
    assert.ok(shown.reduce((size, file) => size + Buffer.byteLength(file.patch!), 0) <= 2_000_000);
  } finally { f.cleanup(); }
});

test("paths Git quotes in patch headers keep their own patches", { skip: process.platform === "win32" && "Windows refuses these names" }, async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const names = ["back\\slash", "quo\"te", "tab\there", "ünïcode"];
    for (const name of names) writeFileSync(join(worktree, name), `${name}\n`);
    const review = new Integration(f.board, f.data).review(card);
    for (const name of names) assert.match(review.files.find(file => file.path === name)?.patch ?? "", /\n\+/, name);
  } finally { f.cleanup(); }
});

test("a file whose type changed keeps both its sections, and the next file keeps its own patch", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, async () => {
  const f = fixture(undefined, "default");
  try {
    symlinkSync("feature.txt", join(f.repo, "link"));
    gitIn(f.repo, "add", "link"); gitIn(f.repo, "commit", "-qm", "add a symlink");
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    unlinkSync(join(worktree, "link"));
    writeFileSync(join(worktree, "link"), "now a regular file\n");
    writeFileSync(join(worktree, "next.txt"), "next\n");
    const review = new Integration(f.board, f.data).review(card);
    assert.deepEqual(review.files.map(file => file.path), ["feature.txt", "link", "next.txt"]);
    const link = review.files[1].patch!;
    assert.equal(link.split("\n").filter(line => line === "diff --git a/link b/link").length, 2, link);
    assert.match(link, /deleted file mode 120000[^]*-feature\.txt[^]*new file mode 100644[^]*\+now a regular file$/);
    assert.match(review.files[2].patch!, /^diff --git a\/next\.txt b\/next\.txt\n[^]*\+next$/);
    // The renderer shows each section; a comment row in the second maps back to the file's own row.
    const sections = patchSections(link);
    assert.equal(sections.length, 2);
    assert.equal(sections.map(section => section.patch).join("\n"), link);
    const added = parseDiff(link).findIndex(line => line.kind === "add");
    assert.ok(added + 1 > sections[1].offset);
  } finally { f.cleanup(); }
});

test("a type change cut off past the budget shows no patch, not just its deletion", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, async () => {
  const f = fixture(undefined, "default");
  try {
    symlinkSync("feature.txt", join(f.repo, "link"));
    gitIn(f.repo, "add", "link"); gitIn(f.repo, "commit", "-qm", "add a symlink");
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    unlinkSync(join(worktree, "link"));
    writeFileSync(join(worktree, "link"), "line of generated text\n".repeat(3 * 1024 * 1024 / 23));
    const review = new Integration(f.board, f.data).review(card);
    assert.deepEqual(review.files.map(file => [file.path, file.patch === null]), [["feature.txt", false], ["link", true]]);
  } finally { f.cleanup(); }
});

test("a line holding U+2028 before `diff --git` stays inside its hunk", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "sep.txt"), "one\u2028diff --git a/x b/x\ntwo\n");
    writeFileSync(join(worktree, "zz.txt"), "last\n");
    const review = new Integration(f.board, f.data).review(card);
    assert.deepEqual(review.files.map(file => file.path), ["feature.txt", "sep.txt", "zz.txt"]);
    assert.match(review.files[1].patch!, /\n\+one\u2028diff --git a\/x b\/x\n\+two$/);
    assert.match(review.files[2].patch!, /^diff --git a\/zz\.txt b\/zz\.txt\n[^]*\+last$/);
  } finally { f.cleanup(); }
});

test("Accept findings closes a diff past the display budget without merging it", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const paths = writeLargeChange(worktree);
    const integration = new Integration(f.board, f.data), mainBefore = gitIn(f.repo, "rev-parse", "main");
    const { fingerprint, files } = integration.review(card);
    assert.ok(files.some(file => file.patch === null));
    writeFileSync(join(worktree, "late.txt"), "after review\n");
    assert.throws(() => integration.acceptFindings(card, fingerprint), /changed since review/);
    const done = integration.acceptFindings(card, integration.review(card).fingerprint);
    assert.equal(done.status, "done");
    assert.match(f.board.listCardEvents(card.id).at(-1)?.reason ?? "", /^Findings accepted without merging; the run's 252 changed files stay unmerged/);
    assert.equal(gitIn(f.repo, "rev-parse", "main"), mainBefore);
    assert.ok(paths.every(path => existsSync(join(worktree, path)) && !existsSync(join(f.repo, path))), "the work stays in the worktree only");
  } finally { f.cleanup(); }
});

test("review and Approve read path lists of any size", { skip: process.platform === "win32" && "Windows caps path length" }, async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    // About 800-byte paths, short of macOS's 1,024-byte limit: 8.8 MB as a raw list and four times that as Git quotes
    // them, each past the 8 MB the path lists were once read into.
    const dir = join(worktree, ..."ab".split("").concat("c").map(letter => letter + "é".repeat(119)));
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 11_000; i++) writeFileSync(join(dir, `${"é".repeat(30)}-${i}.txt`), "");
    const integration = new Integration(f.board, f.data);
    const review = integration.review(card);
    assert.equal(review.files.length, 11_001);
    assert.equal((await integration.approve(card, review.fingerprint)).status, "done");
    assert.equal(readdirSync(join(f.repo, ...dir.slice(worktree.length + 1).split("/"))).length, 11_000);
  } finally { f.cleanup(); }
});

test("comments, Request changes and Approve work on a diff past the display budget", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-large-review-"));
  const repo = join(home, "code", "alpha"), payload = join(home, "payload");
  mkdirSync(repo, { recursive: true }); mkdirSync(payload);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const paths = writeLargeChange(payload);
  const fakePi = join(home, "fake-pi");
  writeFileSync(fakePi, `#!/bin/sh\ncp -R '${payload}/.' .\necho '${JSON.stringify({ type: "agent_settled", aborted: false })}'\n`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    // A new board starts with the agent reviewer on. Its review of each attempt holds Approve, and this test plays the person.
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { autoReviewEnabled: false })).status, 200);
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Generate files", body: "" })).data;
    const base = `/boards/${board.id}/cards/${card.id}`;
    await request(`${base}/status`, "POST", { status: "ready" });
    assert.equal((await request(`${base}/start`, "POST")).status, 202);
    const wait = async (attempts: number) => {
      // Past this, fail with the server output, before the runner's 120 s timeout would end the test without it.
      const until = Date.now() + 90_000;
      while (Date.now() < until) {
        const runs = (await request(`${base}/runs`)).data as { status: string }[];
        if (runs.length === attempts && runs[0].status === "review") return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Expected ${attempts} attempts in review: ${output()}`);
    };
    await wait(1);
    const review = await request(`${base}/review`);
    assert.equal(review.status, 200, JSON.stringify(review.data));
    const files = review.data.files as { path: string; patch: string | null }[], fingerprint = review.data.fingerprint as string;
    assert.deepEqual(files.map(file => file.path), paths);
    assert.equal(fingerprint, (await request(`${base}/review?fingerprint=1`)).data.fingerprint);
    const shown = files.find(file => file.patch !== null)!, omitted = files.find(file => file.patch === null)!;
    assert.ok(shown && omitted);

    const comment = (path: string, line: number, body: string) => request(`${base}/comments`, "POST", { fingerprint, path, line, body });
    assert.equal((await comment("", 0, "split the generator output")).status, 201);
    const codeLine = parseDiff(shown.patch!).findIndex(line => line.kind !== "meta") + 1;
    assert.equal((await comment(shown.path, codeLine, "this line")).status, 201);
    const refused = await comment(omitted.path, 2, "a line nobody was shown");
    assert.equal(refused.status, 400);
    assert.equal(refused.data.error, "Comment on a code line in the current diff");

    assert.equal((await request(`${base}/request-changes`, "POST", { fingerprint })).status, 200);
    await wait(2);
    const again = (await request(`${base}/review`)).data.fingerprint;
    const approved = await request(`${base}/approve`, "POST", { fingerprint: again });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal(approved.data.status, "done");
    assert.ok(paths.every(path => existsSync(join(repo, path))), "every file merged into main");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});
