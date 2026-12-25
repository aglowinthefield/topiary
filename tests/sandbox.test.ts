import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { SandboxJournal } from "../shared/api.js";
import { Sandbox } from "../server/sandbox.js";
import { parseMarkdown } from "../src/markdown.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A real repository. `commit` writes files on a branch (null deletes one), each commit a minute after the last. */
function fixture(remoteUrl = "") {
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
  let issue: string | null = null;
  const asked: string[][] = [];
  const clock = { now: 0 };
  const sandbox = new Sandbox(async (...args) => { asked.push(args); return issue; }, () => clock.now);
  const board = { id: "b1", repo, remoteUrl };
  const journal = async () => { const found = await sandbox.journal(board); assert.ok(found, "a journal"); return found; };
  return { root, repo, git, commit, on, sandbox, board, journal, asked, clock, setIssue: (url: string | null) => { issue = url; }, minuteOf: (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString(), done: async () => { await sandbox.settled(); rmSync(root, { recursive: true, force: true }); } };
}
type Fixture = ReturnType<typeof fixture>;
const withRepo = (name: string, run: (f: Fixture) => Promise<void>, remoteUrl?: string) => test(name, async () => {
  const f = fixture(remoteUrl);
  try { await run(f); } finally { await f.done(); }
});
const titles = (journal: SandboxJournal) => journal.entries.map(entry => entry.title);

withRepo("S1: a repository without a lab branch, or whose lab branches have no docs/lab/, has no journal", async f => {
  assert.equal(await f.sandbox.journal(f.board), null);
  // Names that only look like a lab branch.
  for (const name of ["laboratory", "topiary/lab"]) { f.on(name); f.commit("Not a lab", { "docs/lab/a.md": "# A\n" }); }
  f.on("lab/empty");
  f.commit("Thinking", { "notes.md": "# Not in the folder\n" });
  assert.equal(await f.sandbox.journal(f.board), null);
});

withRepo("S1: a branch named just lab counts", async f => {
  f.on("lab");
  f.commit("Start the lab", { "docs/lab/a.md": "# A\n" });
  assert.deepEqual((await f.journal()).entries.map(entry => [entry.id, entry.title]), [["lab:a.md", "A"]]);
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
  assert.equal(journal.entries[0].markdown, "# One\n\nfirst\n\nsecond\n");
  assert.equal(journal.entries[0].changedAt, f.minuteOf(5));
  f.commit("Drop it", { "docs/lab/one.md": null });
  assert.deepEqual(titles(await f.journal()), ["Three things", "deep/two.md"]);
});

withRepo("S2: an entry identical on two branches appears once, and one that differs appears twice", async f => {
  f.on("lab/a");
  f.commit("Shared", { "docs/lab/shared.md": "# Shared\n", "docs/lab/own.md": "# Own\n" });
  f.on("lab/b", "lab/a");
  f.commit("Change one", { "docs/lab/own.md": "# Own, revised\n" });
  assert.deepEqual((await f.journal()).entries.map(entry => entry.id), ["lab/b:own.md", "lab/a:own.md", "lab/a:shared.md"]);
});

withRepo("S2 and S5: an entry shows images from docs/lab/ on its own branch, and nothing else", async f => {
  f.on("lab/other");
  f.commit("Another branch's image", { "docs/lab/theirs.png": png });
  f.on("lab/a");
  const text = [
    "# Pictures", "<script>alert(1)</script>",
    "![in](img/in.png)", "![rooted](/docs/lab/img/in.png)",
    "![up](../../outside.png)", "![web](https://example.com/x.png)", "![theirs](theirs.png)", "![data](data:image/png;base64,AAAA)", "![fake](fake.png)",
    "[next](next.md)", "[page](page.html)", "[secret](../../secret.md)", "[js](javascript:alert(1))", "[proto](__proto__)",
  ].join("\n\n");
  f.commit("Pictures", { "docs/lab/pictures.md": text, "docs/lab/next.md": "# Next\n", "docs/lab/img/in.png": png, "docs/lab/alone.png": png, "docs/lab/fake.png": "<svg onload=alert(1)>", "docs/lab/page.html": "<p>" });
  const journal = await f.journal();
  const entry = journal.entries.find(item => item.id === "lab/a:pictures.md")!;
  const commit = f.git("rev-parse", "lab/a");
  const url = `/api/boards/b1/sandbox/images/${commit}?path=docs%2Flab%2Fimg%2Fin.png`;
  assert.deepEqual(entry.images, { "img/in.png": url, "/docs/lab/img/in.png": url });
  assert.deepEqual(entry.links, { ...entry.images, "next.md": "#lab/a:next.md" });
  // An image no entry shows is an entry itself; one that is part of an entry is not.
  assert.deepEqual(journal.entries.filter(item => item.image).map(item => item.title).sort(), ["alone.png", "theirs.png"]);
  assert.deepEqual(journal.skipped, [{ branch: "lab/a", path: "docs/lab/fake.png", reason: "isn't an image a browser can show" }]);

  // What the page renders: two images, one link to an entry, and the rest as text.
  const shown = JSON.stringify(parseMarkdown(entry.markdown!, entry));
  assert.deepEqual([...shown.matchAll(/"src":"([^"]*)"/g)].map(match => match[1]), [url, url]);
  assert.deepEqual([...shown.matchAll(/"href":"([^"]*)"/g)].map(match => match[1]), ["https://example.com/x.png", "#lab/a:next.md"]);
  assert.ok(shown.includes(`{"type":"text","text":"<script>alert(1)</script>"}`));

  const image = await f.sandbox.image(f.repo, commit, "docs/lab/img/in.png");
  assert.deepEqual(image, { bytes: png, type: "image/png" });
  for (const path of ["outside.png", "docs/lab/../../outside.png", "docs/lab/img/../img/in.png", "/docs/lab/img/in.png", "docs/lab/pictures.md", "docs/lab/fake.png", "docs/lab/theirs.png", "docs/lab/", ""])
    assert.equal(await f.sandbox.image(f.repo, commit, path), undefined, path);
  assert.equal(await f.sandbox.image(f.repo, f.git("rev-parse", "main"), "outside.png"), undefined);
  assert.equal(await f.sandbox.image(f.repo, "0".repeat(40), "docs/lab/img/in.png"), undefined);
});

withRepo("S7: a file over 1 MB, a symlink and a file that isn't text are named and skipped", async f => {
  f.on("lab/a");
  f.commit("Trouble", {
    "docs/lab/big.md": "x".repeat(1024 * 1024 + 1), "docs/lab/limit.md": "x".repeat(1024 * 1024),
    "docs/lab/link.md": { link: "../../secret.md" }, "docs/lab/passwd.png": { link: "/etc/passwd" }, "docs/lab/open.txt": { link: "/etc/hostname" },
    "docs/lab/bytes.md": Buffer.from([0xff, 0xfe, 0x00]),
  });
  const journal = await f.journal();
  assert.deepEqual(titles(journal), ["limit.md"]);
  assert.deepEqual(journal.skipped.map(({ path, reason }) => [path, reason]), [
    ["docs/lab/big.md", "is over 1 MB"],
    ["docs/lab/bytes.md", "isn't UTF-8 text"],
    ["docs/lab/link.md", "is a link, not a file"],
    ["docs/lab/passwd.png", "is a link, not a file"],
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
  await f.sandbox.settled();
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

withRepo("S6: Talk to the agents is the open issue labelled loop:log, looked up at most once a minute", async f => {
  f.on("lab/a");
  f.commit("One", { "docs/lab/a.md": "# A\n" });
  const talk = async () => { await f.sandbox.journal(f.board); await f.sandbox.settled(); return (await f.journal()).talkUrl; };
  assert.equal(await talk(), null);
  f.setIssue("https://github.com/o/r/issues/7");
  f.clock.now = 59_999;
  assert.equal(await talk(), null);
  f.clock.now = 60_000;
  assert.equal(await talk(), "https://github.com/o/r/issues/7");
  assert.deepEqual(f.asked, [["o/r", "loop:log"], ["o/r", "loop:log"]]);
}, "git@github.com:o/r.git");

withRepo("a remote named lab is fetched in the background at most once a minute, whatever its configured refspec", async f => {
  const remote = join(f.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  f.on("tmp");
  f.commit("From afar", { "docs/lab/far.md": "# Far\n" });
  f.git("push", "-q", remote, "tmp:night", "tmp:lab/a");
  f.git("checkout", "-q", "main");
  f.git("branch", "-q", "-D", "tmp");
  f.git("remote", "add", "lab", remote);
  f.git("config", "remote.lab.fetch", "+refs/heads/night:refs/heads/overwritten");
  const read = async () => { await f.sandbox.journal(f.board); await f.sandbox.settled(); return f.sandbox.journal(f.board); };
  const journal = (await read())!;
  assert.deepEqual(journal.branches.map(branch => branch.name).sort(), ["lab/lab/a", "lab/night"]);
  assert.equal(journal.entries.length, 1);
  assert.equal(f.git("for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
  // A minute later a deleted branch goes, and a local branch at the same commit as the remote's is one branch.
  execFileSync("git", ["-C", remote, "update-ref", "-d", "refs/heads/lab/a"]);
  assert.equal((await read())!.branches.length, 2);
  f.clock.now = 60_000;
  assert.equal((await read())!.branches.length, 1);
  f.git("branch", "-q", "lab/night", "refs/remotes/lab/night");
  assert.deepEqual((await f.journal()).branches.map(branch => branch.name), ["lab/night"]);
});
