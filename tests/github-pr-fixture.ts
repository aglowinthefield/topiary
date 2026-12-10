import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { GitHub, GitHubSync, type PullRequest } from "../server/github.js";

// Shared by the github-pr*.test.ts files, which are split by topic so CI's shards can run them in parallel.
//
// A local bare repository plays origin and a fake `gh` on PATH plays GitHub. The fake keeps its pull requests
// in prs.json, logs each call to calls.log, and fails every call but --version while auth-fail exists. `gh pr list` keeps
// gh's --limit (30 by default). `gh api graphql` answers the sync's pull request query from prs.json, where a PR with a
// `repo` belongs to that repository alone, and gives checks 100 to a page as GitHub does and every PR the thread in
// pr-comments.json. Per PR, `reviewsError` gets GitHub's error for its reviews, `checksPageFail` fails its later pages of
// checks, and `commentsTimeout` times out any query asking for its comments. The query fails with GitHub's 504 when it
// asks for more than one PR while query-fail exists, and graphql-body.json replaces any answer with raw output.
// `gh pr edit` fails while edit-error exists. `gh api` answers main's rulesets from rules.json (none by default) and its branch protection from protection.json
// (unprotected by default).
export const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.FAKE_GH_DIR, args = process.argv.slice(2), file = path.join(dir, "prs.json");
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(args) + "\\n");
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const flag = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
// Like gh, return only the fields asked for with --json.
const pick = pr => flag("--json") ? Object.fromEntries(flag("--json").split(",").filter(key => key in pr).map(key => [key, pr[key]])) : pr;
if (args[0] === "--version") { console.log("gh version 2.99.0 (fake)"); process.exit(0); }
if (fs.existsSync(path.join(dir, "auth-fail"))) { console.error("You are not logged into any GitHub hosts. To log in, run: gh auth login"); process.exit(1); }
if (args[0] === "auth" && args[1] === "status") { console.log("Logged in to github.com"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  const head = flag("--head");
  if (!head && fs.existsSync(path.join(dir, "list-fail"))) { console.error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"); process.exit(1); }
  console.log(JSON.stringify(prs.filter(pr => (!pr.repo || pr.repo === flag("--repo")) && (!head || pr.headRefName === head) && (flag("--state") !== "open" || pr.state === "OPEN")).reverse().slice(0, Number(flag("--limit") ?? 30)).map(pick)));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  const pr = prs.find(item => item.number === Number(args[2]) && (!item.repo || item.repo === flag("--repo")));
  if (!pr) { console.error("GraphQL: Could not resolve to a PullRequest with the number of " + args[2] + "."); process.exit(1); }
  console.log(JSON.stringify(pick(pr))); process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  if (fs.existsSync(path.join(dir, "create-error"))) { process.stderr.write(fs.readFileSync(path.join(dir, "create-error"), "utf8")); process.exit(1); }
  const number = 100 + prs.length, url = "https://github.com/" + flag("--repo") + "/pull/" + number;
  prs.push({ number, url, state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: flag("--head"), headRefOid: "", statusCheckRollup: [],
    title: flag("--title"), body: flag("--body"), base: flag("--base"), isDraft: args.includes("--draft") });
  fs.writeFileSync(file, JSON.stringify(prs));
  console.log(url); process.exit(0);
}
if (args[0] === "pr" && args[1] === "edit") {
  if (fs.existsSync(path.join(dir, "edit-error"))) { console.error("GraphQL: edit failed"); process.exit(1); }
  const pr = prs.find(item => item.number === Number(args[2]) && (!item.repo || item.repo === flag("--repo")));
  if (pr && flag("--body") !== undefined) pr.body = flag("--body");
  fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
if (args[0] === "pr" && args[1] === "ready") {
  if (fs.existsSync(path.join(dir, "ready-error"))) { console.error("GraphQL: ready failed"); process.exit(1); }
  const pr = prs.find(item => item.number === Number(args[2]));
  if (pr) pr.isDraft = args.includes("--undo");
  fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
// pr merge refuses with merge-error's text while it exists, and when --match-head-commit is not the PR's head, as GitHub does.
// Otherwise it squash-merges as the signed-in "topiary-bot", unless merge-outcome says "queue" (exit 0, queued instead),
// "noop" (exit 0, nothing happens), "other" (exit 0, someone else had already merged it) or "already" (the same account
// squash-merged it first: gh only warns that it was already merged, and exits 0).
if (args[0] === "pr" && args[1] === "merge") {
  if (fs.existsSync(path.join(dir, "merge-error"))) { process.stderr.write(fs.readFileSync(path.join(dir, "merge-error"), "utf8")); process.exit(1); }
  const pr = prs.find(item => item.number === Number(args[2]));
  if (!pr || !flag("--match-head-commit") || flag("--match-head-commit") !== pr.headRefOid) { console.error("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)"); process.exit(1); }
  const outcome = fs.existsSync(path.join(dir, "merge-outcome")) ? fs.readFileSync(path.join(dir, "merge-outcome"), "utf8").trim() : "";
  if (outcome === "queue") pr.isInMergeQueue = true;
  else if (outcome === "already") { Object.assign(pr, { state: "MERGED", mergedAt: new Date().toISOString(), mergedBy: { login: "topiary-bot" }, mergeCommit: { oid: "e".repeat(40) } }); console.error("! Pull request acme/widgets#" + pr.number + " was already merged"); }
  else if (outcome !== "noop") Object.assign(pr, { state: "MERGED", mergedAt: new Date().toISOString(), mergedBy: { login: outcome === "other" ? "someone-else" : "topiary-bot" }, mergeCommit: { oid: "f".repeat(40) } });
  fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
if (args[0] === "pr" && args[1] === "comment") {
  if (fs.existsSync(path.join(dir, "comment-error"))) { console.error("comment failed"); process.exit(1); }
  fs.appendFileSync(path.join(dir, "comments.log"), JSON.stringify({ number: Number(args[2]), body: flag("--body") }) + "\\n");
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  const log = path.join(dir, "job-" + flag("--job") + ".log");
  if (!fs.existsSync(log)) { console.error("job not found"); process.exit(1); }
  process.stdout.write(fs.readFileSync(log, "utf8")); process.exit(0);
}
// A commit's combined checks come from commit-checks.json, a map of sha to state; a commit not in it has no checks.
const rollup = sha => { const store = path.join(dir, "commit-checks.json"), state = (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : {})[sha]; return state ? { state } : null; };
// main's merge queue config: each object(expression: "refs/heads/main:<path>") the query asks for, read from origin's main
// (FAKE_GH_ORIGIN); an expression naming any other ref finds nothing. config-fail fails the read, and config-override.json
// replaces fields of the answer, as GitHub would for a binary or truncated blob.
function readConfig() {
  const query = args.find(arg => arg.startsWith("query=")), repository = { ref: { name: "main" } };
  for (const [, alias, expression] of query.matchAll(/(\\w+): object\\(expression: "([^"]+)"\\)/g)) {
    const file = expression.startsWith("refs/heads/main:") ? expression.slice("refs/heads/main:".length) : null;
    let text = null;
    try { if (file && process.env.FAKE_GH_ORIGIN) text = require("node:child_process").execFileSync("git", ["-C", process.env.FAKE_GH_ORIGIN, "show", "main:" + file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch {}
    repository[alias] = text === null ? null : { oid: "blob", text, isTruncated: false };
  }
  const override = path.join(dir, "config-override.json");
  if (fs.existsSync(override)) Object.assign(repository, JSON.parse(fs.readFileSync(override, "utf8")));
  return repository;
}
if (args.some(arg => arg.includes("mergify0")) && !args.some(arg => arg.includes("fragment CardPr"))) {
  if (fs.existsSync(path.join(dir, "config-fail"))) { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
  console.log(JSON.stringify({ data: { repository: readConfig() } }));
  process.exit(0);
}
// main's tip is origin's (FAKE_GH_ORIGIN), as GitHub would report it.
if (args[0] === "api" && args[1] === "graphql" && args.some(arg => arg.includes("qualifiedName")) && !args.some(arg => arg.includes("fragment CardPr"))) {
  const oid = require("node:child_process").execFileSync("git", ["-C", process.env.FAKE_GH_ORIGIN, "rev-parse", "main"], { encoding: "utf8" }).trim();
  console.log(JSON.stringify({ data: { repository: { ref: { target: { oid, statusCheckRollup: rollup(oid) } } } } }));
  process.exit(0);
}
// One PR's live merge state, from prs.json. baseRefName falls back to the --base it was created with.
if (args[0] === "api" && args[1] === "graphql" && args.some(arg => arg.includes("isMergeQueueEnabled"))) {
  const repo = args.find(arg => arg.startsWith("owner=")).slice(6) + "/" + args.find(arg => arg.startsWith("name=")).slice(5);
  const pr = prs.find(item => (!item.repo || item.repo === repo) && item.number === Number((args.find(arg => arg.startsWith("number=")) ?? "").slice(7)));
  console.log(JSON.stringify({ data: { viewer: { login: "topiary-bot" }, repository: { pullRequest: pr && {
    headRepository: { nameWithOwner: pr.headRepo ?? repo }, headRefName: pr.headRefName, state: pr.state, isDraft: !!pr.isDraft, baseRefName: pr.baseRefName ?? pr.base ?? "main", headRefOid: pr.headRefOid, mergeable: pr.mergeable ?? "UNKNOWN",
    isMergeQueueEnabled: !!pr.isMergeQueueEnabled, isInMergeQueue: !!pr.isInMergeQueue, autoMergeRequest: pr.autoMergeRequest ?? null, mergedBy: pr.mergedBy ?? null,
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit.oid, parents: { totalCount: pr.mergeParents ?? 1 } } : null,
    commits: { nodes: [{ commit: { oid: pr.headRefOid, statusCheckRollup: rollup(pr.headRefOid) } }] },
  } } } }));
  process.exit(0);
}
// Review threads: one per inline review comment in review-comments.log, with its replies from review-replies.log, and
// resolved once its id is in resolved-threads.log; the sync's query gets its first page too, with the PR's
// mergeStateStatus (CLEAN by default) and reviewDecision from prs.json. Pages hold 100 threads, or the number in
// thread-page-size. review-threads-error fails the thread query, and resolve-error the mutation.
const reviewLog = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8").trim().split("\\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const threadPage = (number, after) => {
  const resolved = reviewLog("resolved-threads.log"), replies = reviewLog("review-replies.log");
  const size = fs.existsSync(path.join(dir, "thread-page-size")) ? Number(fs.readFileSync(path.join(dir, "thread-page-size"), "utf8")) : 100;
  const all = reviewLog("review-comments.log").filter(item => item.number === number), from = after ? Number(after) : 0;
  const nodes = all.slice(from, from + size).map(item => ({ id: "T_" + item.id, isResolved: resolved.includes("T_" + item.id),
    root: { nodes: [{ databaseId: item.id, body: item.body }] }, latest: { nodes: [{ body: [item, ...replies.filter(reply => reply.in_reply_to === item.id)].at(-1).body }] } }));
  return { pageInfo: { hasNextPage: from + size < all.length, endCursor: from + size < all.length ? String(from + size) : null }, nodes };
};
if (args[0] === "api" && args[1] === "graphql" && args.some(arg => arg.includes("resolveReviewThread"))) {
  if (fs.existsSync(path.join(dir, "resolve-error"))) { console.error("gh: Resource not accessible by integration"); process.exit(1); }
  fs.appendFileSync(path.join(dir, "resolved-threads.log"), JSON.stringify(args.find(arg => arg.startsWith("id=")).slice(3)) + "\\n");
  console.log(JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql" && args.some(arg => arg.includes("root: comments(first: 1)"))) {
  if (fs.existsSync(path.join(dir, "review-threads-error"))) { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
  const number = Number(args.find(arg => arg.startsWith("number=")).slice(7)), after = args.find(arg => arg.startsWith("after="))?.slice(6);
  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: threadPage(number, after) } } } }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  if (args.some(arg => arg.startsWith("query=mutation"))) { console.log("{}"); process.exit(0); }
  // graphql-body.json replaces the answer with { body, repeat, exit }: raw output, as a broken or oversized response.
  const raw = path.join(dir, "graphql-body.json");
  if (fs.existsSync(raw)) { const { body, repeat, exit } = JSON.parse(fs.readFileSync(raw, "utf8")); process.exitCode = exit; process.stdout.write(body.repeat(repeat)); return; }
  const query = args.find(arg => arg.startsWith("query=")) ?? "", variable = name => args.find(arg => arg.startsWith(name + "="))?.slice(name.length + 1);
  const named = pattern => args.flatMap((arg, i) => /^-[fF]$/.test(args[i - 1] ?? "") && pattern.test(arg) ? [arg.slice(0, arg.indexOf("="))] : []);
  const check = item => item.context ? { __typename: "StatusContext", context: item.context, state: item.state, targetUrl: item.targetUrl, createdAt: item.startedAt }
    : { __typename: "CheckRun", name: item.name, status: item.status, conclusion: item.conclusion, startedAt: item.startedAt, completedAt: item.completedAt, detailsUrl: item.detailsUrl,
      checkSuite: { workflowRun: item.workflowName ? { workflow: { name: item.workflowName } } : null } };
  // A page's cursor is the index of its first check; a PR's head commit is C_<number>.
  const page = (pr, from) => { const all = pr.statusCheckRollup ?? []; return { pageInfo: { hasNextPage: all.length > from + 100, endCursor: String(from + 100) }, nodes: all.slice(from, from + 100).map(check) }; };
  const errors = [], reply = data => {
    // Like gh, print the partial data and fail when GraphQL reports errors.
    console.log(JSON.stringify({ data, ...(errors.length ? { errors } : {}) }));
    if (errors.length) { console.error("gh: " + errors.map(error => error.message).join("\\n")); process.exit(1); }
    process.exit(0);
  };
  // Later pages of checks: c0, c1, ... a commit each, a0, a1, ... its cursor. A PR with checksPageFail fails them.
  const commits = named(/^c\\d+=/);
  if (commits.length) {
    const data = {};
    for (const alias of commits) {
      const pr = prs.find(item => "C_" + item.number === variable(alias));
      data[alias] = pr && !pr.checksPageFail ? { statusCheckRollup: { contexts: page(pr, Number(variable("a" + alias.slice(1)))) } } : null;
      if (pr?.checksPageFail) errors.push({ path: [alias], message: "Something went wrong while executing your query." });
    }
    reply(data);
  }
  // The lookups are the p0, p1, ... variables: -F for a PR number, -f for a head branch. A PR with a repo field belongs
  // to that repository only.
  const lookups = named(/^p\\d+=/).map(alias => [alias, args[args.indexOf(alias + "=" + variable(alias)) - 1] === "-F" ? Number(variable(alias)) : variable(alias)]);
  if (lookups.length > 1 && fs.existsSync(path.join(dir, "query-fail"))) { console.error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"); process.exit(1); }
  const repo = variable("owner") + "/" + variable("name"), here = prs.filter(pr => !pr.repo || pr.repo === repo);
  const found = lookups.map(([alias, lookup]) => [alias, lookup, typeof lookup === "string" ? here.filter(pr => pr.headRefName === lookup).reverse()[0] : here.find(pr => pr.number === lookup)]);
  // A PR with commentsTimeout times out any query that asks for its comments.
  if (query.includes("comments(last") && found.some(([, , pr]) => pr?.commentsTimeout)) { console.error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"); process.exit(1); }
  const thread = fs.existsSync(path.join(dir, "pr-comments.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "pr-comments.json"), "utf8")).data.repository.pullRequest : { comments: { nodes: [] }, reviews: { nodes: [] } };
  const node = (pr, at) => {
    if (pr.reviewsError) errors.push({ path: [...at, "reviews"], message: "Something went wrong while executing your query." });
    return { number: pr.number, url: pr.url, state: pr.state, mergedAt: pr.mergedAt ?? null, mergeCommit: pr.mergeCommit ?? null, headRefName: pr.headRefName,
      headRefOid: pr.headRefOid ?? "", isDraft: !!pr.isDraft, mergeable: pr.mergeable ?? "UNKNOWN", mergeStateStatus: pr.mergeStateStatus ?? "CLEAN", reviewDecision: pr.reviewDecision ?? null,
      reviewThreads: (({ pageInfo, nodes }) => ({ pageInfo: { hasNextPage: pageInfo.hasNextPage }, nodes: nodes.map(item => ({ isResolved: item.isResolved })) }))(threadPage(pr.number)),
      commits: { nodes: [{ commit: { id: "C_" + pr.number, statusCheckRollup: { contexts: page(pr, 0) } } }] },
      ...(query.includes("comments(last") ? { ...thread, ...(pr.reviewsError ? { reviews: null } : {}) } : {}) };
  };
  const repository = {};
  for (const [alias, lookup, pr] of found) {
    if (typeof lookup === "string") { repository[alias] = { nodes: pr ? [node(pr, ["repository", alias, "nodes", 0])] : [] }; continue; }
    repository[alias] = pr ? node(pr, ["repository", alias]) : null;
    if (!pr) errors.push({ path: ["repository", alias], message: "Could not resolve to a PullRequest with the number of " + lookup + "." });
  }
  const config = query.includes("mergify0") ? readConfig() : undefined;
  if (config && fs.existsSync(path.join(dir, "config-fail"))) errors.push({ path: ["config"], message: "HTTP 502: Bad Gateway" });
  reply({ repository, config });
}
// Issue comments made through the REST API (Topiary's status comment) live in issue-comments.json; comment-error fails them too.
if (args[0] === "api" && /\\/issues\\/(\\d+\\/comments|comments\\/\\d+)$/.test(args.find(arg => arg.startsWith("repos/")) ?? "")) {
  if (fs.existsSync(path.join(dir, "comment-error"))) { console.error("comment failed"); process.exit(1); }
  const store = path.join(dir, "issue-comments.json"), comments = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : [];
  const endpoint = args.find(arg => arg.startsWith("repos/")), method = flag("-X") ?? "GET", body = (flag("-f") ?? "").replace(/^body=/, "");
  const created = endpoint.match(/\\/issues\\/(\\d+)\\/comments$/), found = comments.find(item => endpoint.endsWith("/issues/comments/" + item.id));
  if (created && method === "POST") { const id = 9000 + comments.length; comments.push({ id: String(id), number: Number(created[1]), body }); fs.writeFileSync(store, JSON.stringify(comments)); console.log(id); process.exit(0); }
  if (!found) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
  if (method === "PATCH") { found.body = body; fs.writeFileSync(store, JSON.stringify(comments)); console.log("{}"); process.exit(0); }
  console.log(found.body); process.exit(0);
}
// Inline review comments go to review-comments.log as their fields, numbered from 5000, and replies to review-replies.log
// with the comment they answer (in_reply_to). review-comment-error fails every comment, review-line-error refuses a
// comment on a line, as GitHub does for a line outside the diff, and review-reply-error fails every reply.
if (args[0] === "api" && /\\/pulls\\/\\d+\\/comments(\\/\\d+\\/replies)?$/.test(args.find(arg => arg.startsWith("repos/")) ?? "")) {
  const endpoint = args.find(arg => arg.startsWith("repos/")), replyTo = endpoint.match(/comments\\/(\\d+)\\/replies$/);
  const fields = Object.fromEntries(args.flatMap((arg, i) => /^-[fF]$/.test(args[i - 1] ?? "") ? [[arg.slice(0, arg.indexOf("=")), args[i - 1] === "-F" ? Number(arg.slice(arg.indexOf("=") + 1)) : arg.slice(arg.indexOf("=") + 1)]] : []));
  if (replyTo) {
    if (fs.existsSync(path.join(dir, "review-reply-error"))) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
    const id = 7000 + reviewLog("review-replies.log").length;
    fs.appendFileSync(path.join(dir, "review-replies.log"), JSON.stringify({ id, in_reply_to: Number(replyTo[1]), body: fields.body }) + "\\n");
    console.log(id); process.exit(0);
  }
  if (fs.existsSync(path.join(dir, "review-comment-error")) || (fields.line && fs.existsSync(path.join(dir, "review-line-error")))) { console.error("gh: Validation Failed: line could not be resolved (HTTP 422)"); process.exit(1); }
  const id = 5000 + reviewLog("review-comments.log").length;
  fs.appendFileSync(path.join(dir, "review-comments.log"), JSON.stringify({ id, number: Number(endpoint.match(/pulls\\/(\\d+)/)[1]), ...fields }) + "\\n");
  console.log(id); process.exit(0);
}
if (args[0] === "api") {
  const read = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : undefined;
  if (args[1].endsWith("/rules/branches/main")) { console.log(read("rules.json") ?? "[]"); process.exit(0); }
  if (args[1].endsWith("/branches/main/protection")) {
    const protection = read("protection.json");
    if (protection) { console.log(protection); process.exit(0); }
    console.log(JSON.stringify({ message: "Branch not protected", status: "404" })); console.error("gh: Branch not protected (HTTP 404)"); process.exit(1);
  }
}
console.error("fake gh: unsupported " + args.join(" ")); process.exit(2);
`;

export const commitArgs = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm"];
export const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function fixture(wtBin?: string, integration: "github-pr" | "default" = "github-pr") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-github-"));
  const bin = join(dir, "bin"), ghDir = join(dir, "gh"), origin = join(dir, "origin.git"), repo = join(dir, "repo"), upstream = join(dir, "upstream"), data = join(dir, "data");
  mkdirSync(bin); mkdirSync(ghDir);
  writeFileSync(join(bin, "gh"), fakeGh); chmodSync(join(bin, "gh"), 0o755);
  const fakePi = join(dir, "pi-fake");
  writeFileSync(fakePi, `#!/bin/sh\necho "feature from $(basename "$PWD")" > feature.txt\nprintf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Added feature.txt"}}' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fakePi, 0o755);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  // Fixture files use LF, including when Git checks them out in a linked worktree on Windows.
  execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=false", origin, upstream], { stdio: "ignore" });
  git(upstream, "checkout", "-q", "-b", "main");
  writeFileSync(join(upstream, "README.md"), "fixture\n");
  git(upstream, "add", "README.md"); git(upstream, ...commitArgs, "initial"); git(upstream, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=false", origin, repo], { stdio: "ignore" });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath}`;
  process.env.FAKE_GH_DIR = ghDir;
  process.env.FAKE_GH_ORIGIN = origin;
  const board = new Board(join(dir, "board.sqlite"));
  const repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, false);
  board.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
  if (integration === "github-pr") board.setIntegration(repoBoard.id, "github-pr");
  const github = new GitHub("gh");
  const sync = new GitHubSync(board, data, github, wtBin);
  const prs = () => (existsSync(join(ghDir, "prs.json")) ? JSON.parse(readFileSync(join(ghDir, "prs.json"), "utf8")) : []) as (PullRequest & { title: string; body: string; base: string })[];
  const setPrs = (value: unknown[]) => writeFileSync(join(ghDir, "prs.json"), JSON.stringify(value));
  const comments = () => existsSync(join(ghDir, "comments.log")) ? readFileSync(join(ghDir, "comments.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { number: number; body: string }) : [];
  /** Comments posted through the REST API: Topiary's status comments and the review record's summary. */
  const statusComments = () => (existsSync(join(ghDir, "issue-comments.json")) ? JSON.parse(readFileSync(join(ghDir, "issue-comments.json"), "utf8")) : []) as { id: string; number: number; body: string }[];
  /** The timeline lines of the PR's one status comment, without their timestamps. */
  const status = (number = 100) => {
    const found = statusComments().filter(item => item.number === number && item.body.includes("<!-- topiary-status "));
    assert.ok(found.length <= 1, `one status comment on #${number}, not ${found.length}`);
    return (found[0]?.body ?? "").split("\n").filter(line => line.startsWith("- ")).map(line => line.replace(/^- \d{4}-\d\d-\d\d \d\d:\d\d UTC: /, ""));
  };
  /** Inline review comments posted on pull requests, with the fields Topiary sent. */
  const reviewComments = () => existsSync(join(ghDir, "review-comments.log")) ? readFileSync(join(ghDir, "review-comments.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { id: number; number: number; body: string; commit_id: string; path: string; line?: number; side?: string; subject_type?: string }) : [];
  /** Replies in review threads, with the id of the comment that opened the thread. */
  const reviewReplies = () => existsSync(join(ghDir, "review-replies.log")) ? readFileSync(join(ghDir, "review-replies.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { id: number; in_reply_to: number; body: string }) : [];
  /** The GraphQL ids of the review threads Topiary resolved, "T_" and the id of the thread's first comment. */
  const resolvedThreads = () => existsSync(join(ghDir, "resolved-threads.log")) ? readFileSync(join(ghDir, "resolved-threads.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string) : [];
  const calls = () => existsSync(join(ghDir, "calls.log")) ? readFileSync(join(ghDir, "calls.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) : [];
  /** Lands a commit on origin/main from another clone, as other merged work would. */
  const landUpstream = (name: string) => {
    git(upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(upstream, name), `${name}\n`); git(upstream, "add", name); git(upstream, ...commitArgs, `land ${name}`); git(upstream, "push", "-q", "origin", "main");
    return git(upstream, "rev-parse", "HEAD");
  };
  /** Squash-merges a pushed branch on "GitHub": one new commit on origin/main, not a descendant of the branch. */
  const squashMerge = (branch: string) => {
    git(upstream, "pull", "-q", "--ff-only", "origin", "main");
    git(upstream, "fetch", "-q", "origin", branch);
    git(upstream, "merge", "-q", "--squash", "FETCH_HEAD"); git(upstream, ...commitArgs, `squash ${branch}`); git(upstream, "push", "-q", "origin", "main");
    return git(upstream, "rev-parse", "HEAD");
  };
  const cleanup = () => { board.close(); process.env.PATH = previousPath; delete process.env.FAKE_GH_DIR; delete process.env.FAKE_GH_ORIGIN; rmSync(dir, { recursive: true, force: true }); };
  return { dir, ghDir, origin, repo, upstream, data, fakePi, board, repoBoard, github, sync, prs, setPrs, calls, comments, reviewComments, reviewReplies, resolvedThreads, statusComments, status, landUpstream, squashMerge, cleanup };
}
export type Fixture = ReturnType<typeof fixture>;

export async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** A run finishing is a board event, not a property of how fast the host runs its Git and Pi child processes. */
export async function waitForRun(board: Board, runId: string) {
  if (board.getRun(runId)?.status !== "running") return;
  await new Promise<void>((resolve, reject) => {
    // A missing event is itself a failure; this is not a wait for a fixed duration.
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for run ${runId}: ${JSON.stringify(board.getRun(runId))}`)), 30_000);
    timeout.unref();
    board.onRun((event, run) => {
      if (event === "finished" && run.id === runId) { clearTimeout(timeout); resolve(); }
    });
  });
}

/** Runs the fake Pi on a new card so it reaches Review with an uncommitted feature.txt. */
export async function reviewedCard(f: Fixture, title = "Add feature") {
  const card = f.board.createCard({ title, body: "Card body text.", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
  await waitForRun(f.board, run.id);
  assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
  return f.board.getCard(card.id)!;
}

export async function approve(f: Fixture, cardId: string) {
  const card = f.board.getCard(cardId)!;
  const integration = new Integration(f.board, f.data);
  const opened = await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
  // The review record is posted in the background; tests read what GitHub got once it has settled.
  await integration.reviewRecordsPosted();
  return opened;
}

export const externalRow = (f: Fixture, cardId: string) => {
  const db = new DatabaseSync(join(f.dir, "board.sqlite"));
  try { return db.prepare("SELECT runId, candidate, mergeCommit, integratedAt FROM external_integrations WHERE cardId=?").get(cardId) as { mergeCommit: string; candidate: string } | undefined; }
  finally { db.close(); }
};

/** Sets card columns the board has no method for, as an older Topiary would have left them. */
export function setCardColumns(f: Fixture, cardId: string, values: Record<string, string | number>) {
  const db = new DatabaseSync(join(f.dir, "board.sqlite"));
  try { db.prepare(`UPDATE cards SET ${Object.keys(values).map(name => `${name}=?`).join(", ")} WHERE id=?`).run(...Object.values(values), cardId); }
  finally { db.close(); }
}

/** Lands a commit on origin/main that rewrites `file`, as another merged pull request would. */
export function mainEdits(f: Fixture, file: string, text: string) {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(dirname(join(f.upstream, file)), { recursive: true });
  writeFileSync(join(f.upstream, file), text); git(f.upstream, "add", file); git(f.upstream, ...commitArgs, "main edits it"); git(f.upstream, "push", "-q", "origin", "main");
}

/** A card whose PR is open and pushed, with main then changing `file` so the PR conflicts. */
export async function conflictingPr(f: Fixture, file: string, mainText: string) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const [pr] = f.prs();
  const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
  mainEdits(f, file, mainText);
  f.setPrs([{ ...pr, headRefOid: pushed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
  return { card, pr, pushed };
}
