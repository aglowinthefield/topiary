import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import type { SandboxJournal } from "../shared/api.js";
import { Sandbox } from "../server/sandbox.js";
import { parseMarkdown } from "../src/markdown.js";
import { entryId, sandboxFileUrl, sandboxMarkdownFile } from "../src/sandbox-files.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A real repository. `commit` writes files on a branch (null deletes one), each commit a minute after the last. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "topiary-sandbox-"));
  const repo = join(root, "repo");
  let minute = 0;
  const git = (...args: string[]) => {
    const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    return execFileSync("git", ["-C", repo, "-c", "user.name=Lab", "-c", "user.email=lab@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }).trim();
  };
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  const commit = (message: string, files: Record<string, string | Buffer | null | { link: string }>) => {
    minute++;
    for (const [path, content] of Object.entries(files)) {
      const file = join(repo, path);
      rmSync(file, { force: true });
      if (content === null) continue;
      mkdirSync(dirname(file), { recursive: true });
      if (typeof content === "object" && "link" in content) symlinkSync(content.link, file);
      else writeFileSync(file, content);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
  };
  const on = (branch: string, from = "main") => { git("checkout", "-q", "-B", branch, from); };
  commit("Start", { "secret.md": "# Outside the lab\n", "outside.png": png });
  const sandbox = new Sandbox();
  const journal = async () => { const found = await sandbox.journal(repo); assert.ok(found, "a journal"); return found; };
  const read = async (branch: string, path: string) => (await sandbox.file(repo, branch, path))?.bytes.toString();
  return { root, repo, git, commit, on, sandbox, journal, read, minuteOf: (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString(), done: () => rmSync(root, { recursive: true, force: true }) };
}
type Fixture = ReturnType<typeof fixture>;
const withRepo = (name: string, run: (f: Fixture) => Promise<void>) => test(name, async () => {
  const f = fixture();
  try { await run(f); } finally { f.done(); }
});
const ids = (journal: SandboxJournal) => journal.entries.map(entryId);
const titles = (journal: SandboxJournal) => journal.entries.map(entry => entry.title);

withRepo("S1: a repository without a lab branch, or whose lab branches have no docs/lab/, has no journal", async f => {
  assert.equal(await f.sandbox.journal(f.repo), null);
  // Names that only look like a lab branch.
  for (const name of ["laboratory", "topiary/lab"]) { f.on(name); f.commit("Not a lab", { "docs/lab/a.md": "# A\n" }); }
  f.git("update-ref", "refs/remotes/lab/night", "HEAD");
  f.on("lab/empty");
  f.commit("Thinking", { "notes.md": "# Not in the folder\n" });
  assert.equal(await f.sandbox.journal(f.repo), null);
});

withRepo("S1: a branch named just lab counts", async f => {
  f.on("lab");
  f.commit("Start the lab", { "docs/lab/a.md": "# A\n" });
  assert.deepEqual((await f.journal()).entries.map(entry => [entryId(entry), entry.title]), [["lab:a.md", "A"]]);
});

withRepo("S3 and S8: a lab branch without entries shows only its latest commit", async f => {
  f.on("lab/a");
  f.commit("Set up\n\nA body the tab leaves out", { "docs/lab/run.sh": "echo hi\n" });
  f.on("lab/b");
  f.commit("No folder yet", {});
  const journal = await f.journal();
  assert.deepEqual(journal.entries, []);
  assert.deepEqual(journal.branches, [
    { name: "lab/b", message: "No folder yet", committedAt: f.minuteOf(3), open: null },
    { name: "lab/a", message: "Set up", committedAt: f.minuteOf(2), open: null },
  ]);
});

withRepo("S2: entries from every lab branch come latest change first, and a changed one moves up", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/one.md": "# One\n\nfirst\n", "docs/lab/deep/two.md": "no heading\n" });
  f.on("lab/b");
  f.commit("Three", { "docs/lab/three.md": "```sh\n# a comment\n```\n\n## Three *things*\n", "docs/lab/page.html": "<script>1</script>" });
  let journal = await f.journal();
  assert.deepEqual(titles(journal), ["Three things", "deep/two.md", "One"]);
  assert.deepEqual(journal.entries.map(entry => entry.changedAt), [f.minuteOf(3), f.minuteOf(2), f.minuteOf(2)]);
  f.git("checkout", "-q", "lab/a");
  f.commit("Unrelated", { "docs/lab/x.txt": "x" });
  f.commit("Say more", { "docs/lab/one.md": "# One\n\nfirst\n\nsecond\n" });
  journal = await f.journal();
  assert.deepEqual(titles(journal), ["One", "Three things", "deep/two.md"]);
  assert.equal(await f.read("lab/a", "docs/lab/one.md"), "# One\n\nfirst\n\nsecond\n");
  assert.equal(journal.entries[0].changedAt, f.minuteOf(5));
  f.commit("Drop it", { "docs/lab/one.md": null });
  assert.deepEqual(titles(await f.journal()), ["Three things", "deep/two.md"]);
});

withRepo("S2: an entry identical on two branches appears once, and one that differs appears twice", async f => {
  f.on("lab/a");
  f.commit("Shared", { "docs/lab/shared.md": "# Shared\n", "docs/lab/own.md": "# Own\n" });
  f.on("lab/b", "lab/a");
  f.commit("Change one", { "docs/lab/own.md": "# Own, revised\n" });
  const journal = await f.journal();
  assert.deepEqual(ids(journal), ["lab/b:own.md", "lab/a:own.md", "lab/a:shared.md"]);
  assert.deepEqual(journal.entries.map(entry => entry.copies), [[], [], ["lab/b"]]);
  // A link on lab/b to the entry they share opens the one that is listed.
  assert.equal(sandboxMarkdownFile("b1", journal.entries[0], journal.entries).link("shared.md"), "#lab%2Fa%3Ashared.md");
});

withRepo("S2: identical text that shows an image appears once per branch, each with its own image", async f => {
  const other = Buffer.concat([png, Buffer.from("other")]);
  f.on("lab/a");
  f.commit("Result", { "docs/lab/report.md": "# Report\n\n![result](result.png)\n", "docs/lab/result.png": png });
  f.on("lab/b", "lab/a");
  f.commit("Another result", { "docs/lab/result.png": other });
  // Images are part of the entries that show them, never entries themselves.
  assert.deepEqual(ids(await f.journal()), ["lab/a:report.md", "lab/b:report.md"]);
  assert.deepEqual((await f.sandbox.file(f.repo, "lab/a", "docs/lab/result.png")), { bytes: png, type: "image/png" });
  assert.deepEqual((await f.sandbox.file(f.repo, "lab/b", "docs/lab/result.png")), { bytes: other, type: "image/png" });
});

test("S2 and S5: an entry shows images from docs/lab/ on its own branch and links to listed entries, and nothing else", () => {
  const entry = (branch: string, path: string) => ({ title: path, branch, copies: [], path, changedAt: "" });
  const pictures = entry("lab/a", "docs/lab/deep #1/pictures.md");
  const entries = [pictures, entry("lab/a", "docs/lab/next.md"), entry("lab/b", "docs/lab/theirs.md")];
  const text = [
    "<script>alert(1)</script>",
    "![in](img/in.png)", "![rooted](/docs/lab/img/in.png)", "![spaced](<my%20pic.png>)",
    "![up](../../../outside.png)", "![escaped](..%2F..%2F..%2Foutside.png)", "![web](https://example.com/x.png)", "![host](//example.com/x.png)", "![data](data:image/png;base64,AAAA)", "![page](page.html)",
    "`![code](img/in.png)`",
    "[next](../next.md#part)", "[theirs](../theirs.md)", "[page](page.html)", "[secret](../../../secret.md)", "[js](javascript:alert(1))", "[proto](__proto__)", "[anchor](#part)",
  ].join("\n\n");
  const shown = JSON.stringify(parseMarkdown(text, sandboxMarkdownFile("b1", pictures, entries)));
  const url = (path: string) => sandboxFileUrl("b1", "lab/a", path);
  assert.equal(url("docs/lab/a b.png"), "/api/boards/b1/sandbox/file?branch=lab%2Fa&path=docs%2Flab%2Fa+b.png");
  assert.deepEqual([...shown.matchAll(/"src":"([^"]*)"/g)].map(match => match[1]), [url("docs/lab/deep #1/img/in.png"), url("docs/lab/img/in.png"), url("docs/lab/deep #1/my pic.png")]);
  assert.deepEqual([...shown.matchAll(/"href":"([^"]*)"/g)].map(match => match[1]), ["https://example.com/x.png", "#lab%2Fa%3Anext.md"]);
  assert.ok(shown.includes(`{"type":"text","text":"<script>alert(1)</script>"}`));
});

withRepo("S5: only Markdown and images in docs/lab/ at the tip of a lab branch are served", async f => {
  // The same path on a branch that is not a lab.
  f.commit("Not a lab", { "docs/lab/a.png": png, "docs/lab/a.md": "# A\n" });
  f.git("tag", "lab/tag");
  f.on("lab/a");
  f.commit("Files", { "docs/lab/fake.png": "<svg onload=alert(1)>", "docs/lab/page.html": "<p>", "docs/lab/link.png": { link: "../../outside.png" } });
  assert.deepEqual(await f.sandbox.file(f.repo, "lab/a", "docs/lab/a.png"), { bytes: png, type: "image/png" });
  assert.equal((await f.sandbox.file(f.repo, "lab/a", "docs/lab/a.md"))?.type, "text/plain; charset=utf-8");
  for (const branch of ["main", "lab/tag", "refs/heads/lab/a", "lab/a~0", f.git("rev-parse", "lab/a"), "--all", ""])
    assert.equal(await f.sandbox.file(f.repo, branch, "docs/lab/a.png"), undefined, branch);
  for (const path of ["outside.png", "secret.md", "docs/lab/../../outside.png", "docs/lab/./a.png", "/docs/lab/a.png", "docs/lab/fake.png", "docs/lab/page.html", "docs/lab/link.png", "docs/lab/", ""])
    assert.equal(await f.sandbox.file(f.repo, "lab/a", path), undefined, path);
});

withRepo("S5: a file is no longer served once its branch drops it or is deleted, though it was read before", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/a.md": "# A\n", "docs/lab/a.png": png });
  f.on("lab/b");
  f.commit("Two", { "docs/lab/b.md": "# B\n" });
  assert.deepEqual(titles(await f.journal()), ["B", "A"]);
  assert.ok(await f.sandbox.file(f.repo, "lab/a", "docs/lab/a.png"));
  f.git("update-ref", "refs/heads/lab/a", "main");
  assert.equal(await f.sandbox.file(f.repo, "lab/a", "docs/lab/a.png"), undefined);
  f.git("branch", "-q", "-D", "lab/a");
  assert.equal(await f.sandbox.file(f.repo, "lab/a", "docs/lab/a.md"), undefined);
  assert.deepEqual(titles(await f.journal()), ["B"]);
});

withRepo("the newest 200 entries are listed, and many paths to one large file make a small answer", async f => {
  f.on("lab/a");
  const nul = "\0".repeat(1024 * 1024);
  f.commit("Old", Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`docs/lab/old-${i}.md`, nul])));
  f.commit("New", { "docs/lab/new.md": "# New\n" });
  let journal = await f.journal();
  assert.deepEqual([journal.entries.length, journal.moreEntries], [151, false]);
  assert.ok(JSON.stringify(journal).length < 100_000);
  // Over the limit within one branch, then only across two.
  f.commit("Newer", Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`docs/lab/newer-${i}.md`, `# ${i}\n`])));
  journal = await f.journal();
  assert.deepEqual([journal.entries.length, journal.moreEntries, journal.entries[100].title], [200, true, "New"]);
  f.on("lab/b");
  f.commit("Latest", { "docs/lab/latest.md": "# Latest\n", ...Object.fromEntries(Array.from({ length: 199 }, (_, i) => [`docs/lab/b-${i}.md`, `# b ${i}\n`])) });
  f.git("branch", "-q", "-D", "lab/a");
  assert.equal((await f.journal()).moreEntries, false);
  f.on("lab/c");
  f.commit("One more", { "docs/lab/c.md": "# C\n" });
  journal = await f.journal();
  assert.deepEqual([journal.entries.length, journal.moreEntries, journal.entries[0].title], [200, true, "C"]);
});

withRepo("the latest 20 lab branches are listed", async f => {
  for (let i = 0; i < 20; i++) { f.on(`lab/${i}`); f.commit(`Night ${i}`, { "docs/lab/a.md": `# ${i}\n` }); }
  let journal = await f.journal();
  assert.deepEqual([journal.branches.length, journal.moreBranches], [20, false]);
  f.on("lab/late");
  f.commit("Late", {});
  journal = await f.journal();
  assert.deepEqual([journal.branches.length, journal.moreBranches, journal.branches[0].name], [20, true, "lab/late"]);
  assert.ok(!titles(journal).includes("0"));
  assert.equal(await f.sandbox.file(f.repo, "lab/0", "docs/lab/a.md"), undefined);
});

test("Git runs at most four at a time, is never given a name from a branch or a request, and reads a remembered commit once", { skip: process.platform === "win32" }, async () => {
  const f = fixture(), path = process.env.PATH;
  try {
    for (let i = 0; i < 12; i++) { f.on(`lab/${i}`); f.commit("Night", { [`docs/lab/${i}.md`]: `# ${i}\n` }); }
    // A git first on the PATH that notes when each call starts and ends.
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), log = join(f.root, "log"), bin = join(f.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "start $*" >> '${log}'\n'${real}' "$@"\ncode=$?\necho end >> '${log}'\nexit $code\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;
    const calls = () => { const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []; rmSync(log, { force: true }); return lines; };
    await Promise.all([f.journal(), f.journal(), f.sandbox.file(f.repo, "lab/3", "docs/lab/3.md")]);
    const lines = calls();
    let now = 0, most = 0;
    for (const line of lines) most = Math.max(most, now += line === "end" ? -1 : 1);
    assert.ok(most <= 4, `${most} at once`);
    assert.ok(!lines.some(line => /lab\/3|3\.md/.test(line)));
    assert.equal(lines.filter(line => line.includes(" log ")).length, 12);
    await f.journal();
    assert.deepEqual(calls().filter(line => line !== "end").map(line => line.split(" ")[3]), ["for-each-ref"]);
    // Another repository's labs push the oldest out, so memory has a fixed size.
    for (let round = 0; round < 3; round++) { for (let i = 0; i < 12; i++) { f.git("checkout", "-q", `lab/${i}`); f.commit("Again", {}); } await f.journal(); }
    for (let i = 0; i < 12; i++) f.git("update-ref", `refs/heads/lab/${i}`, `refs/heads/lab/${i}~3`);
    calls();
    await f.journal();
    assert.ok(calls().some(line => line.includes(" log ")));
  } finally { process.env.PATH = path; f.done(); }
});

withRepo("S7: a replacement ref can't swap in a file from outside the lab", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/a.md": "# In the lab\n" });
  f.git("replace", f.git("rev-parse", "lab/a:docs/lab/a.md"), f.git("rev-parse", "main:secret.md"));
  assert.deepEqual(titles(await f.journal()), ["In the lab"]);
  assert.equal(await f.read("lab/a", "docs/lab/a.md"), "# In the lab\n");
});

withRepo("S7: a partial clone's missing entry is skipped, not fetched", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/a.md": "# A\n" });
  f.commit("Two", { "docs/lab/b.md": "# B\n" });
  f.git("config", "uploadpack.allowFilter", "true");
  const partial = join(f.root, "partial");
  execFileSync("git", ["clone", "-q", "--no-checkout", "--filter=blob:none", "-b", "lab/a", `file://${f.repo}`, partial], { stdio: "pipe" });
  const blob = f.git("rev-parse", "lab/a:docs/lab/a.md");
  const missing = () => execFileSync("git", ["-C", partial, "rev-list", "--objects", "--missing=print", "lab/a"], { encoding: "utf8" }).includes(`?${blob}`);
  assert.equal(missing(), true);
  const journal = (await f.sandbox.journal(partial))!;
  assert.deepEqual(journal.entries, []);
  assert.deepEqual(journal.skipped.map(file => file.reason), ["couldn't be read", "couldn't be read"]);
  assert.equal(await f.sandbox.file(partial, "lab/a", "docs/lab/a.md"), undefined);
  assert.equal(missing(), true);
});

withRepo("S7: a file over 1 MB, a symlink and a file that isn't text are named and skipped", async f => {
  f.on("lab/a");
  f.commit("Trouble", {
    "docs/lab/big.md": "x".repeat(1024 * 1024 + 1), "docs/lab/limit.md": "x".repeat(1024 * 1024),
    "docs/lab/link.md": { link: "../../secret.md" }, "docs/lab/passwd.md": { link: "/etc/passwd" }, "docs/lab/open.txt": { link: "/etc/hostname" },
    "docs/lab/bytes.md": Buffer.from([0xff, 0xfe, 0x00]),
  });
  const journal = await f.journal();
  assert.deepEqual(titles(journal), ["limit.md"]);
  assert.deepEqual(journal.skipped.map(({ path, reason }) => [path, reason]), [
    ["docs/lab/big.md", "is over 1 MB"],
    ["docs/lab/bytes.md", "isn't UTF-8 text"],
    ["docs/lab/link.md", "is a link, not a file"],
    ["docs/lab/passwd.md", "is a link, not a file"],
  ]);
  assert.equal(journal.branches[0].open, null);
});

withRepo("S7: an entry whose object is missing is skipped, and read again once it is back", async f => {
  f.on("lab/a");
  f.commit("Two", { "docs/lab/a.md": "# A\n", "docs/lab/b.md": "# B\n" });
  const blob = f.git("rev-parse", "lab/a:docs/lab/a.md");
  const file = join(f.repo, ".git/objects", blob.slice(0, 2), blob.slice(2));
  const saved = readFileSync(file);
  rmSync(file);
  const journal = await f.journal();
  assert.deepEqual(titles(journal), ["B"]);
  assert.deepEqual(journal.skipped, [{ branch: "lab/a", path: "docs/lab/a.md", reason: "couldn't be read" }]);
  writeFileSync(file, saved);
  assert.deepEqual(titles(await f.journal()).sort(), ["A", "B"]);
});

withRepo("S7: reading leaves the checkout, the index and every ref as they were", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/a.md": "# A\n" });
  f.git("checkout", "-q", "main");
  writeFileSync(join(f.repo, "secret.md"), "uncommitted\n");
  const state = () => [f.git("for-each-ref"), f.git("symbolic-ref", "HEAD"), readFileSync(join(f.repo, "secret.md"), "utf8"), readFileSync(join(f.repo, ".git/index")).toString("hex"), statSync(join(f.repo, ".git/index")).mtimeMs];
  const before = state();
  await f.journal();
  await f.read("lab/a", "docs/lab/a.md");
  assert.deepEqual(state(), before);
});

withRepo("S4: open.txt links only to http and https addresses", async f => {
  f.on("lab/a");
  const open = async (text: string) => { f.commit("Open", { "docs/lab/a.md": "# A\n", "docs/lab/open.txt": text }); return (await f.journal()).branches[0].open; };
  assert.deepEqual(await open("http://127.0.0.1:8080/lab\nsecond line\n"), { text: "http://127.0.0.1:8080/lab", url: "http://127.0.0.1:8080/lab" });
  assert.deepEqual(await open("https://example.com\r\n"), { text: "https://example.com", url: "https://example.com/" });
  for (const text of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "run pnpm dev"]) assert.deepEqual(await open(text), { text, url: null });
  assert.equal(await open("\n"), null);
});

withRepo("S9: name.txt names the tab in plain text of at most 40 characters, the latest changed winning", async f => {
  f.on("lab/a");
  f.commit("No name", { "docs/lab/a.md": "# A\n" });
  assert.equal((await f.journal()).name, "Sandbox");
  const name = async (text: string) => { f.commit("Name", { "docs/lab/name.txt": text }); return (await f.journal()).name; };
  assert.equal(await name("  \nsecond"), "Sandbox");
  assert.equal(await name("\u{1F331}".repeat(41)), "\u{1F331}".repeat(40));
  assert.equal(await name("<b>Shed</b>\nmore"), "<b>Shed</b>");
  f.on("lab/b");
  f.commit("Rename", { "docs/lab/name.txt": "The potting shed" });
  assert.equal((await f.journal()).name, "The potting shed");
  // A newer commit that leaves the name alone doesn't win it back.
  f.git("checkout", "-q", "lab/a");
  f.commit("Later work", { "docs/lab/a.md": "# A again\n" });
  assert.equal((await f.journal()).name, "The potting shed");
});
