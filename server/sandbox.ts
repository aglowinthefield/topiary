import { execFile } from "node:child_process";
import type { SandboxJournal } from "../shared/api.js";
import { markdownToPlainText } from "../src/markdown.js";
import { rasterType } from "./chat-images.js";
import { safeGitOutput } from "./secrets.js";

// The Sandbox tab (docs/specs/sandbox.md): the journal agents keep in docs/lab/ on lab branches, read through Git
// objects only. Branch names, paths and files are untrusted. Git is given commit and blob ids it printed itself, never
// a name or path from a branch or a request.

const folder = "docs/lab/";
const maxFileBytes = 1024 * 1024;
const maxEntries = 200, maxBranches = 20, maxPathLength = 500;
/** Lab commits remembered over all repositories: two boards with every branch listed. */
const maxLabs = 2 * maxBranches;
const maxGitProcesses = 4;
const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path), isImage = (path: string) => /\.(png|jpe?g|gif|webp)$/i.test(path);

let running = 0;
const waiting: (() => void)[] = [];
/** Git off the event loop, a few at a time. Output is bytes, since images pass through it. A read never fetches, prompts or follows a replacement ref. */
async function git(repo: string, args: string[]): Promise<Buffer> {
  if (running < maxGitProcesses) running++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await new Promise((resolve, reject) => execFile("git", ["-C", repo, ...args], { encoding: "buffer", timeout: 30_000, maxBuffer: 8 * maxFileBytes, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]} failed: ${safeGitOutput(stderr.toString() || error.message).trim().slice(0, 500)}`)) : resolve(stdout)));
  } finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}
const isoTime = (seconds: string) => new Date(Math.min(Number(seconds) * 1000, 8.64e15)).toISOString();
const firstLine = (text: string) => text.slice(0, 500).split(/\r?\n/, 1)[0].replace(/\p{Cc}/gu, "").trim();

type Branch = { name: string; commit: string; committedAt: string; message: string };
/** Local branches `lab` and `lab/<name>`, latest commit first, and whether there are more than the tab lists. */
async function labBranches(repo: string): Promise<{ branches: Branch[]; more: boolean }> {
  const listed = (await git(repo, ["for-each-ref", "--sort=-committerdate", `--count=${maxBranches + 1}`, "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(contents:subject)", "refs/heads/lab"])).toString()
    .split("\n").filter(Boolean).map(line => line.split("\0")).map(([ref, commit, time, message]) => ({ name: ref.slice("refs/heads/".length), commit, committedAt: isoTime(time), message: message.slice(0, 300) }));
  return { branches: listed.slice(0, maxBranches), more: listed.length > maxBranches };
}

type LabFile = { path: string; mode: string; blob: string; size: number };
async function labFiles(repo: string, commit: string): Promise<LabFile[]> {
  return (await git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit, "--", folder])).toString().split("\0")
    .flatMap(line => { const match = /^(\d+) \w+ (\w+) +(\d+|-|BAD)\t([^]*)$/.exec(line); return match?.[4].startsWith(folder) ? [{ mode: match[1], blob: match[2], size: Number(match[3]), path: match[4] }] : []; });
}
/** A file's bytes, or why the tab leaves it out. */
async function readFile(repo: string, { path, mode, blob, size }: LabFile): Promise<Buffer | string> {
  if (path.length > maxPathLength) return "has too long a path";
  if (!mode.startsWith("100")) return "is a link, not a file";
  if (size > maxFileBytes) return "is over 1 MB";
  // Git prints BAD for the size of an object it doesn't have.
  if (Number.isNaN(size)) return unreadable;
  try { return await git(repo, ["cat-file", "blob", blob]); } catch { return unreadable; }
}
const unreadable = "couldn't be read";
function decode(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}

/** The first heading in the file's opening, outside code blocks, as plain text. */
function firstHeading(text: string): string {
  let fence = "";
  for (const line of text.slice(0, 16_384).split(/\r?\n/)) {
    const marker = /^ {0,3}(```|~~~)/.exec(line)?.[1] ?? "";
    if (marker && (!fence || marker === fence)) fence = fence ? "" : marker;
    else if (!fence && /^ {0,3}#{1,6}[ \t]/.test(line)) return markdownToPlainText(line.slice(0, 300));
  }
  return "";
}

/** A Markdown file. `skipped` says why it has no entry; `shared` that it reads the same on every branch, showing no image. */
type Item = { path: string; blob: string; changedAt: string; title: string; shared: boolean; skipped?: string };
type Lab = { hasFolder: boolean; items: Item[]; more: boolean; name: { text: string; changedAt: string } | null; open: string };

/** What docs/lab/ holds at one commit, without the texts, and whether every file Git was asked for came back. */
async function readLab(repo: string, { commit, committedAt }: Branch): Promise<{ lab: Lab; complete: boolean }> {
  const lab: Lab = { hasFolder: false, items: [], more: false, name: null, open: "" };
  const files = await labFiles(repo, commit);
  if (!files.length) return { lab, complete: true };
  lab.hasFolder = true;
  // Newest commit first, so the first time a path comes up is its latest change. `-c` names a file only a merge changed.
  const changed = new Map<string, string>();
  let time = "", complete = true;
  for (const token of (await git(repo, ["log", "--no-show-signature", "--no-renames", "-c", "--name-only", "-z", "--format=%x00%ct%x00", commit, "--", folder])).toString().split("\0")) {
    const value = token.replace(/^\n/, "");
    if (/^\d+$/.test(value)) time = isoTime(value);
    else if (value.startsWith(folder) && !changed.has(value)) changed.set(value, time);
  }
  const changedAt = (path: string) => changed.get(path) ?? committedAt;
  const text = async (path: string) => {
    const file = files.find(item => item.path === path), bytes = file && await readFile(repo, file);
    if (bytes === unreadable) complete = false;
    return bytes instanceof Buffer ? firstLine(decode(bytes) ?? "") : "";
  };
  lab.open = await text(`${folder}open.txt`);
  const name = [...await text(`${folder}name.txt`)].slice(0, 40).join("").trim();
  if (name) lab.name = { text: name, changedAt: changedAt(`${folder}name.txt`) };

  const entries = files.filter(file => isMarkdown(file.path)).map(file => ({ file, changedAt: changedAt(file.path) }))
    .sort((a, b) => b.changedAt.localeCompare(a.changedAt));
  lab.more = entries.length > maxEntries;
  // Many paths can name one blob, which is read once.
  const read = new Map<string, Pick<Item, "title" | "shared" | "skipped">>();
  for (const { file, changedAt } of entries.slice(0, maxEntries)) {
    const key = `${file.mode} ${file.blob} ${file.path.length > maxPathLength}`;
    let found = read.get(key);
    if (!found) {
      const bytes = await readFile(repo, file), content = typeof bytes === "string" ? undefined : decode(bytes);
      if (bytes === unreadable) complete = false;
      found = content === undefined ? { title: "", shared: false, skipped: typeof bytes === "string" ? bytes : "isn't UTF-8 text" }
        : { title: firstHeading(content), shared: !/!\[|\.(?:png|jpe?g|gif|webp)\b/i.test(content) };
      read.set(key, found);
    }
    lab.items.push({ ...found, path: file.path.slice(0, maxPathLength), blob: file.blob, changedAt, title: found.title || file.path.slice(folder.length) });
  }
  // A copy, so that a remembered title or path doesn't keep the whole text it was cut from in memory.
  return { lab: structuredClone(lab), complete };
}

/** `open.txt`'s first line, with the address it links to when that is http or https. */
function openLink(text: string) {
  if (!text) return null;
  const url = URL.parse(text);
  return { text, url: url && /^https?:$/.test(url.protocol) ? url.href : null };
}
const latestFirst = (a: { changedAt: string }, b: { changedAt: string }) => b.changedAt.localeCompare(a.changedAt);

export class Sandbox {
  /** What lab commits hold, the most recently used last. A commit never changes, so an unchanged branch is read once. */
  private labs = new Map<string, Promise<Lab>>();

  /** The entries of every lab branch, without their texts, or null when none has a docs/lab/ folder. */
  async journal(repo: string): Promise<SandboxJournal | null> {
    const { branches, more } = await labBranches(repo);
    const read = await Promise.all(branches.map(async branch => ({ branch, lab: await this.lab(repo, branch) })));
    if (!read.some(({ lab }) => lab.hasFolder)) return null;

    // The same text at the same path on several branches is one entry, on the branch that wrote it first. One that may
    // show an image is not the same entry, since each branch has its own image.
    const same = new Map<string, (Item & { branch: string })[]>();
    for (const { branch, lab } of read) for (const item of lab.items) {
      const key = item.shared ? `${item.blob} ${item.path}` : `${branch.name}:${item.path}`;
      same.set(key, [...same.get(key) ?? [], { ...item, branch: branch.name }]);
    }
    const items = [...same.values()].map(copies => {
      const [first, ...rest] = copies.sort((a, b) => latestFirst(b, a) || a.branch.localeCompare(b.branch));
      return { ...first, copies: rest.map(copy => copy.branch) };
    }).sort((a, b) => latestFirst(a, b) || a.branch.localeCompare(b.branch) || a.path.localeCompare(b.path));
    const listed = items.slice(0, maxEntries);
    return {
      name: read.flatMap(({ lab }) => lab.name ?? []).sort(latestFirst)[0]?.text ?? "Sandbox",
      branches: read.map(({ branch, lab }) => ({ name: branch.name, message: branch.message, committedAt: branch.committedAt, open: openLink(lab.open) })),
      moreBranches: more,
      entries: listed.filter(item => !item.skipped).map(({ title, branch, copies, path, changedAt }) => ({ title, branch, copies, path, changedAt })),
      moreEntries: items.length > maxEntries || read.some(({ lab }) => lab.more),
      skipped: listed.flatMap(({ branch, path, skipped }) => skipped ? [{ branch, path, reason: skipped }] : []),
    };
  }

  /** A Markdown file or image in docs/lab/ at a listed lab branch's tip right now; undefined for anything else. */
  async file(repo: string, branch: string, path: string): Promise<{ bytes: Buffer; type: string } | undefined> {
    if (!isMarkdown(path) && !isImage(path)) return undefined;
    const tip = (await labBranches(repo)).branches.find(item => item.name === branch);
    const file = tip && (await labFiles(repo, tip.commit)).find(item => item.path === path);
    const bytes = file && await readFile(repo, file);
    if (!(bytes instanceof Buffer)) return undefined;
    const type = isImage(path) ? rasterType(bytes) : decode(bytes) !== undefined && "text/plain; charset=utf-8";
    return type ? { bytes, type } : undefined;
  }

  private lab(repo: string, branch: Branch): Promise<Lab> {
    const key = `${branch.commit} ${repo}`;
    const forget = () => { if (this.labs.get(key) === lab) this.labs.delete(key); };
    const lab: Promise<Lab> = this.labs.get(key) ?? readLab(repo, branch).then(({ lab, complete }) => { if (!complete) forget(); return lab; }, error => { forget(); throw error; });
    this.labs.delete(key);
    this.labs.set(key, lab);
    if (this.labs.size > maxLabs) this.labs.delete(this.labs.keys().next().value!);
    return lab;
  }
}
