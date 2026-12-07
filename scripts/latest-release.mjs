#!/usr/bin/env node
// The release channel follows the latest published GitHub release of this checkout's origin, as GitHub's
// releases/latest API names it. GitHub never names a draft or a pre-release there. Local tags, and tags on origin that
// no published release uses, play no part.
//   node scripts/latest-release.mjs            Records that release: fetches its tag from origin into
//                                              refs/topiary/release (local tags are left alone) and writes its tag,
//                                              commit and published notes to <git dir>/topiary-release.json, which
//                                              server/updates.ts reads. scripts/update.sh runs this on the release channel.
//   node scripts/latest-release.mjs checkout   Records it, then moves main to it. A fresh install runs this before
//                                              npm install, so the first server starts on the release.
// TOPIARY_GITHUB_API replaces https://api.github.com, so tests can stand in a fake GitHub.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fail = (message) => {
  console.error(`latest-release: ${message}`);
  process.exit(1);
};
const ref = "refs/topiary/release";

/** owner/repo of a GitHub remote: https://github.com/o/r(.git), git@github.com:o/r.git or ssh://git@github.com/o/r. */
function githubRepo(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

function hasRef() {
  try {
    git("rev-parse", "--verify", "-q", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** Forgets the recorded release, so the server offers none. */
function forget(file) {
  rmSync(file, { force: true });
  if (hasRef()) git("update-ref", "-d", ref);
}

/** The object origin's tag `tag` names now, or null when origin has no such tag. */
function remoteTag(tag) {
  try {
    return git("ls-remote", "--exit-code", "origin", `refs/tags/${tag}`).split("\t")[0];
  } catch (error) {
    if (error.status === 2) return null;
    throw error;
  }
}

/** Records the latest published release and returns it, or returns why there is none. */
async function record() {
  let url = "";
  try {
    url = git("config", "--get", "remote.origin.url");
  } catch {
    // No origin.
  }
  const repo = githubRepo(url);
  if (!repo) fail(`origin (${url || "not set"}) is not on GitHub, so it has no releases to follow. Set TOPIARY_UPDATE_CHANNEL=main to follow origin/main instead.`);
  const file = git("rev-parse", "--path-format=absolute", "--git-path", "topiary-release.json");
  const previous = existsSync(file) && hasRef() ? JSON.parse(readFileSync(file, "utf8")) : null;
  const api = process.env.TOPIARY_GITHUB_API || "https://api.github.com";
  // A 304 answer to the ETag does not count toward GitHub's 60 requests an hour without a token.
  const response = await fetch(`${api}/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "topiary-update", ...(previous?.etag ? { "If-None-Match": previous.etag } : {}) },
  });
  let release;
  if (response.status === 304 && previous) release = { tag: previous.tag, notes: previous.notes, etag: previous.etag };
  else if (response.status === 404) {
    forget(file);
    return "origin has no published release yet.";
  } else if (!response.ok) fail(`GitHub answered ${response.status} for the latest release of ${repo}: ${(await response.text()).slice(0, 300)}`);
  else {
    const body = await response.json();
    release = { tag: body.tag_name, notes: typeof body.body === "string" ? body.body.replace(/\r\n/g, "\n").trim() : "", etag: response.headers.get("etag") };
  }
  try {
    git("check-ref-format", `refs/tags/${release.tag}`);
  } catch {
    fail(`GitHub named a tag Git can't use: ${release.tag}`);
  }
  // The ETag only says the release's name and notes are unchanged. The commit comes from origin's tag on every check,
  // whatever a local tag of the same name says, so a tag that moved or went away never leaves the old commit on offer.
  const object = remoteTag(release.tag);
  if (!object) {
    forget(file);
    return `origin has no tag ${release.tag} for its latest published release.`;
  }
  if (!hasRef() || git("rev-parse", ref) !== object) {
    forget(file); // A failed fetch then leaves no release rather than the old one.
    git("fetch", "-q", "--no-tags", "origin", `+refs/tags/${release.tag}:${ref}`);
  }
  const state = { tag: release.tag, commit: git("rev-parse", `${ref}^{commit}`), notes: release.notes, etag: release.etag };
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

const command = process.argv[2] ?? "fetch";
if (command !== "fetch" && command !== "checkout") fail("usage: node scripts/latest-release.mjs [fetch|checkout]");
const release = await record();
if (typeof release === "string") {
  if (command === "checkout") fail(`${release} To run main instead, skip this step (see the README).`);
  console.log(release);
  process.exit(0);
}
const short = `${release.tag} (${release.commit.slice(0, 7)})`;
if (command === "fetch") {
  console.log(`Latest release: ${short}.`);
  process.exit(0);
}
if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") fail("check out main first: updates install only on main.");
// reset --keep can drop staged content even where the file is the same in both commits, so any change stops it.
if (git("status", "--porcelain", "--untracked-files=no")) fail("the checkout has uncommitted changes. Commit or stash them, then run this again.");
if (git("rev-list", "--count", "refs/remotes/origin/main..HEAD") !== "0") fail("main has commits origin/main lacks, so moving it to the release would leave them behind.");
git("reset", "-q", "--keep", release.commit);
console.log(`main is at the latest release, ${short}.`);
