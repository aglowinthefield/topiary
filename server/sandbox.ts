import { execFile } from "node:child_process";
import { posix } from "node:path";
import type { SandboxJournal } from "../shared/api.js";
import { markdownToPlainText } from "../src/markdown.js";
import type { RepoBoard } from "./board.js";
import { rasterType } from "./chat-images.js";
import { githubRepo } from "./github-url.js";
import { safeGitOutput } from "./secrets.js";

// The Sandbox tab (docs/specs/sandbox.md): the journal agents keep in docs/lab/ on lab branches, read through Git
// objects only. Branch names, paths and files are untrusted. Git is given commit and blob ids it printed itself, never
// a name or path from a branch or a request.

const folder = "docs/lab/";
const maxFileBytes = 1024 * 1024;
const refreshMs = 60_000;
/** Superseded commits kept per repository, so a page that is a poll behind still gets its images. */
const spareCommits = 8;

/** Git off the event loop. Output is bytes, since images pass through it. */
function git(repo: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => execFile("git", ["-C", repo, ...args], { encoding: "buffer", timeout: 45_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]} failed: ${safeGitOutput(stderr.toString() || error.message).trim().slice(0, 500)}`)) : resolve(stdout)));
}
const isoTime = (seconds: string) => new Date(Math.min(Number(seconds) * 1000, 8.64e15)).toISOString();
const firstLine = (text: string) => text.split(/\r?\n/, 1)[0].replace(/\p{Cc}/gu, "").trim();

type Branch = { name: string; commit: string; committedAt: string; message: string };
/** Local branches `lab` and `lab/<name>`, and every branch fetched from a remote named `lab`; latest commit first. */
async function labBranches(repo: string): Promise<Branch[]> {
  const listed = (await git(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)%00%(objectname)%00%(symref)%00%(committerdate:unix)%00%(contents:subject)", "refs/heads/lab", "refs/remotes/lab"])).toString()
    .split("\n").filter(Boolean).map(line => line.split("\0")).filter(([, , symref]) => !symref);
  const local = new Map(listed.filter(([ref]) => ref.startsWith("refs/heads/")).map(([ref, commit]) => [ref.slice("refs/heads/".length), commit]));
  return listed.flatMap(([ref, commit, , time, message]) => {
    const branch = { commit, committedAt: isoTime(time), message };
    if (ref.startsWith("refs/heads/")) return [{ ...branch, name: ref.slice("refs/heads/".length) }];
    const name = ref.slice("refs/remotes/".length);
    // The remote's copy of a local branch is the same branch until they differ.
    return local.get(name) === commit ? [] : [{ ...branch, name: local.has(name) ? `remotes/${name}` : name }];
  });
}

/** `markdown` is null for an image. `targets` maps each link in the text to the path it names, whether or not that exists. */
type Entry = { path: string; blob: string; changedAt: string; title: string; markdown: string | null; targets: Map<string, string> };
type Lab = { hasFolder: boolean; entries: Map<string, Entry>; skipped: { path: string; reason: string }[]; name: { text: string; changedAt: string } | null; open: string };

/** The path a link in `entry` names, from the entry's folder or, with a leading slash, from the repository root. */
function linkedPath(entry: string, href: string): string | undefined {
  try {
    const path = decodeURIComponent(href.replace(/[?#].*$/, ""));
    return path ? posix.normalize(path.startsWith("/") ? path.slice(1) : posix.join(posix.dirname(entry), path)) : undefined;
  } catch { return undefined; }
}
/** Every link target in the text. A plain scan, not the Markdown parser, which can take minutes on a hostile megabyte. */
function linkTargets(path: string, markdown: string): Map<string, string> {
  const targets = new Map<string, string>();
  for (const [, target] of markdown.matchAll(/\]\(\s*(<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)/g)) {
    const href = target.replace(/^<|>$/g, ""), linked = linkedPath(path, href);
    if (linked) targets.set(href, linked);
  }
  return targets;
}

/** Everything docs/lab/ holds at one commit, and whether every file Git was asked for came back. */
async function readLab(repo: string, commit: string, committedAt: string): Promise<{ lab: Lab; complete: boolean }> {
  const lab: Lab = { hasFolder: false, entries: new Map(), skipped: [], name: null, open: "" };
  let complete = true;
  const files = (await git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit, "--", folder])).toString().split("\0")
    .flatMap(line => { const match = /^(\d+) \w+ (\w+) +(\d+|-|BAD)\t([^]*)$/.exec(line); return match?.[4].startsWith(folder) ? [{ mode: match[1], blob: match[2], size: Number(match[3]), path: match[4] }] : []; });
  if (!files.length) return { lab, complete };
  lab.hasFolder = true;
  // Newest commit first, so the first time a path comes up is its latest change. `-c` names a file only a merge changed.
  const changed = new Map<string, string>();
  let time = "";
  for (const token of (await git(repo, ["log", "--no-show-signature", "-c", "--name-only", "-z", "--format=%x00%ct%x00", commit, "--", folder])).toString().split("\0")) {
    const value = token.replace(/^\n/, "");
    if (/^\d+$/.test(value)) time = isoTime(value);
    else if (value.startsWith(folder) && !changed.has(value)) changed.set(value, time);
  }
  for (const { mode, blob, size, path } of files) {
    const isName = path === `${folder}name.txt`, isOpen = path === `${folder}open.txt`, isImage = /\.(png|jpe?g|gif|webp)$/i.test(path);
    const isEntry = isImage || /\.(md|markdown)$/i.test(path);
    if (!isEntry && !isName && !isOpen) continue;
    const skip = (reason: string) => { if (isEntry) lab.skipped.push({ path, reason }); };
    if (!mode.startsWith("100")) { skip("is a link, not a file"); continue; }
    if (size > maxFileBytes) { skip("is over 1 MB"); continue; }
    let bytes: Buffer;
    try { bytes = await git(repo, ["show", blob]); }
    catch { complete = false; skip("couldn't be read"); continue; }
    const changedAt = changed.get(path) ?? committedAt, short = path.slice(folder.length);
    if (isImage) {
      if (rasterType(bytes)) lab.entries.set(path, { path, blob, changedAt, title: short, markdown: null, targets: new Map() });
      else skip("isn't an image a browser can show");
      continue;
    }
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { skip("isn't UTF-8 text"); continue; }
    if (isOpen) lab.open = firstLine(text).slice(0, 500);
    else if (isName) { const name = [...firstLine(text)].slice(0, 40).join("").trim(); if (name) lab.name = { text: name, changedAt }; }
    else {
      // A `#` comment in a code block is not a heading.
      const prose = text.replace(/^ {0,3}(```|~~~)[^]*?^ {0,3}\1/gm, "");
      const heading = /^ {0,3}#{1,6}[ \t]+.*$/m.exec(prose)?.[0].slice(0, 300) ?? "";
      lab.entries.set(path, { path, blob, changedAt, title: markdownToPlainText(heading) || short, markdown: text, targets: linkTargets(path, text) });
    }
  }
  return { lab, complete };
}

/** `open.txt`'s first line, with the address it links to when that is http or https. */
function openLink(text: string) {
  if (!text) return null;
  const url = URL.parse(text);
  return { text, url: url && /^https?:$/.test(url.protocol) ? url.href : null };
}

export class Sandbox {
  /** What each lab commit holds, by repository and commit. A commit never changes, so an unchanged branch is read once. */
  private labs = new Map<string, Map<string, Promise<Lab>>>();
  private refreshes = new Map<string, { at: number; done: Promise<void> }>();
  private talkUrls = new Map<string, string | null>();
  /** `openIssue` finds a repository's open issue with a label (GitHub.openIssue). */
  constructor(private readonly openIssue: (repo: string, label: string) => Promise<string | null>, private readonly now: () => number = Date.now) {}

  /** The journal from every lab branch, or null when none has a docs/lab/ folder. */
  async journal({ id, repo, remoteUrl }: Pick<RepoBoard, "id" | "repo" | "remoteUrl">): Promise<SandboxJournal | null> {
    this.refresh(`fetch ${repo}`, () => fetchLabRemote(repo));
    const branches = await labBranches(repo);
    const read = await Promise.all(branches.map(async branch => ({ branch, lab: await this.lab(repo, branch) })));
    this.forget(repo, branches);
    if (!read.some(({ lab }) => lab.hasFolder)) return null;
    const github = githubRepo(remoteUrl);
    if (github) this.refresh(`talk ${github}`, async () => { this.talkUrls.set(github, await this.openIssue(github, "loop:log")); });

    // The same file with the same content on several branches is one entry, on the branch that wrote it first.
    const kept = new Map<string, { branch: Branch; lab: Lab; entry: Entry }>();
    const key = (entry: Entry) => `${entry.blob} ${entry.path}`;
    for (const { branch, lab } of read) {
      // An image that an entry shows or links to is part of that entry.
      const used = new Set([...lab.entries.values()].flatMap(entry => [...entry.targets.values()]));
      for (const entry of lab.entries.values()) {
        if (entry.markdown === null && used.has(entry.path)) continue;
        const other = kept.get(key(entry));
        const order = other && (entry.changedAt.localeCompare(other.entry.changedAt) || branch.name.localeCompare(other.branch.name));
        if (order === undefined || order < 0) kept.set(key(entry), { branch, lab, entry });
      }
    }
    const entryId = (branch: Branch, entry: Entry) => `${branch.name}:${entry.path.slice(folder.length)}`;
    const imageUrl = (branch: Branch, entry: Entry) => `/api/boards/${id}/sandbox/images/${branch.commit}?path=${encodeURIComponent(entry.path)}`;
    const entries = [...kept.values()].map(({ branch, lab, entry }) => {
      const images: Record<string, string> = {}, links: Record<string, string> = {};
      for (const [href, path] of entry.targets) {
        const target = lab.entries.get(path);
        if (!target) continue;
        if (target.markdown === null) images[href] = links[href] = imageUrl(branch, target);
        else { const shown = kept.get(key(target))!; links[href] = `#${encodeURI(entryId(shown.branch, shown.entry))}`; }
      }
      return { id: entryId(branch, entry), title: entry.title, branch: branch.name, path: entry.path, changedAt: entry.changedAt, markdown: entry.markdown, image: entry.markdown === null ? imageUrl(branch, entry) : null, images, links };
    }).sort((a, b) => b.changedAt.localeCompare(a.changedAt) || a.id.localeCompare(b.id));
    const named = read.flatMap(({ lab }) => lab.name ?? []).sort((a, b) => b.changedAt.localeCompare(a.changedAt));
    return {
      name: named[0]?.text ?? "Sandbox",
      talkUrl: (github && this.talkUrls.get(github)) || null,
      branches: read.map(({ branch, lab }) => ({ name: branch.name, message: branch.message, committedAt: branch.committedAt, open: openLink(lab.open) })),
      entries,
      skipped: read.flatMap(({ branch, lab }) => lab.skipped.map(file => ({ ...file, branch: branch.name }))),
    };
  }

  /** An image in docs/lab/ at a lab branch's commit; undefined for any other commit, path or file. */
  async image(repo: string, commit: string, path: string): Promise<{ bytes: Buffer; type: string } | undefined> {
    const branch = this.labs.get(repo)?.has(commit) ? undefined : (await labBranches(repo)).find(item => item.commit === commit);
    const lab = await (branch ? this.lab(repo, branch) : this.labs.get(repo)?.get(commit));
    const entry = lab?.entries.get(path);
    if (!entry || entry.markdown !== null) return undefined;
    const bytes = await git(repo, ["show", entry.blob]), type = rasterType(bytes);
    return type && { bytes, type };
  }

  /** Resolves once the background fetches and issue lookups started so far have ended. */
  async settled(): Promise<void> { await Promise.all([...this.refreshes.values()].map(item => item.done)); }

  private lab(repo: string, { commit, committedAt }: Branch): Promise<Lab> {
    const labs = this.labs.get(repo) ?? this.labs.set(repo, new Map()).get(repo)!;
    const known = labs.get(commit);
    if (known) return known;
    const reading = readLab(repo, commit, committedAt).then(({ lab, complete }) => { if (!complete) labs.delete(commit); return lab; });
    reading.catch(() => labs.delete(commit));
    labs.set(commit, reading);
    return reading;
  }
  private forget(repo: string, branches: Branch[]): void {
    const labs = this.labs.get(repo), current = new Set(branches.map(branch => branch.commit));
    const old = [...labs?.keys() ?? []].filter(commit => !current.has(commit));
    for (const commit of old.slice(0, Math.max(0, old.length - spareCommits))) labs!.delete(commit);
  }
  /** Runs `work` in the background, at most once a minute per key. The next read of the journal shows what it found. */
  private refresh(key: string, work: () => Promise<void>): void {
    const last = this.refreshes.get(key);
    if (last && this.now() - last.at < refreshMs) return;
    this.refreshes.set(key, { at: this.now(), done: work().catch(error => console.debug(`Sandbox ${key}: ${error instanceof Error ? error.message : String(error)}`)) });
  }
}

/**
 * Fetches a remote named `lab`, if there is one, into refs/remotes/lab/. The refspec is spelled out and the configured
 * one ignored, so no setting makes this write a local branch or a tag.
 */
async function fetchLabRemote(repo: string): Promise<void> {
  if (!(await git(repo, ["remote"])).toString().split("\n").includes("lab")) return;
  await git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--prune", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "lab", "+refs/heads/*:refs/remotes/lab/*"]);
}
