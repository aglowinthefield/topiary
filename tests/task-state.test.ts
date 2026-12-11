import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Board, type VerdictContext } from "../server/board.js";
import { taskState } from "../server/task-state.js";
import { startServer } from "./server.js";

// `topiary show --key KEY --json` and `GET /api/boards/:board/cards?key=KEY` answer a card's state as UD's contract
// TaskState, checked here against the vendored schema (docs/contract/) with a validator a client would use.

const contract = new URL("../docs/contract/", import.meta.url);
const json = (file: string) => JSON.parse(readFileSync(new URL(file, contract), "utf8"));
// Ajv knows no formats unless told; this is RFC 3339's date-time, as the UD side checks it.
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const ajv = new Ajv2020({ strict: false, formats: { "date-time": { validate: (value: string) => dateTime.test(value) && !Number.isNaN(Date.parse(value)) } } });
ajv.addSchema(json("verdict.schema.json"));
const validTaskState = ajv.compile(json("task-state.schema.json"));
function assertTaskState(value: unknown, where: string) {
  assert.ok(validTaskState(value), `${where} is not a contract TaskState: ${ajv.errorsText(validTaskState.errors)}\n${JSON.stringify(value)}`);
}

test("the validator accepts the contract's valid TaskState fixtures and refuses its invalid ones", () => {
  const fixtures = readdirSync(new URL("fixtures/", contract)).filter(file => file.startsWith("task-state."));
  assert.ok(fixtures.some(file => file.includes(".invalid.")) && fixtures.some(file => file.includes(".valid.")));
  for (const file of fixtures) assert.equal(validTaskState(json(`fixtures/${file}`)), file.includes(".valid."), file);
});

test("after the upgrade, reviews from before it report the verdict their row proves, and no verdict when it is unclear", () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-task-state-upgrade-")), path = join(home, "topiary.sqlite"), repo = join(home, "repo");
  try {
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    let board = new Board(path);
    board.addRepo(repo, false);
    // Each review as the release before this one wrote it, with no verdict saved: its state and details, and the
    // marks its path left (approved tree, hand-off, requested changes, the hand-off's change list, a stop).
    type Marks = { approvedTree?: string; handoff?: string; changes?: { path: string; comment: string }[]; requests?: string; noVerdict?: boolean };
    const expected: Record<string, { verdict: string; reason: string } | null> = {};
    const review = (key: string, state: "needs_human" | "approved" | "pull_request", details: string, marks: Marks, verdict: { verdict: string; reason: string } | null) => {
      const card = board.createCard({ title: key, body: key, repo, idempotencyKey: key, source: "test" });
      const run = board.claim(card.id);
      board.finish(run.id, "review");
      board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, startedAt) VALUES (?, ?, 'running', ?)").run(card.id, run.id, new Date().toISOString());
      board.finishAutoReview(run.id, state, details, "", undefined, marks.handoff ?? "", { approvedTree: marks.approvedTree ?? "", noVerdict: marks.noVerdict });
      // The old `{path, comment}` shape, which finishAutoReview no longer writes.
      if (marks.changes) board.sqlite.prepare("UPDATE auto_review_jobs SET changes=? WHERE runId=?").run(JSON.stringify(marks.changes), run.id);
      if (marks.requests) board.sqlite.prepare("UPDATE auto_review_jobs SET requests=? WHERE runId=?").run(marks.requests, run.id);
      expected[key] = verdict;
      return run.id;
    };
    const approve = { verdict: "approve", reason: "AC1 met" };
    const opened = "AC1 met\n\nOpened https://github.com/o/r/pull/4", change = [{ path: "a.ts", comment: "Fix it" }];
    const outOfReruns = "The agent reviewer asked for changes, and the card is out of reruns:\n\nAC2 unmet";
    const leftForPerson = "The agent reviewer left this for a person:\n\nneeds a product call";
    const stopped = "The agent review stopped before a verdict: Topiary hit an error; see the card's auto-review details";
    // Approvals: approved and merged rows mean the agent approved, with or without the tree later releases keep.
    review("approved", "approved", "AC1 met", { approvedTree: "tree" }, approve);
    review("approved-untracked", "approved", "AC1 met", {}, approve);
    board.markAutoReviewMerged(review("merged-untracked", "approved", "AC1 met", {}, approve));
    review("deferred", "approved", "AC1 met\n\nA card this one depends on merged during the review, so Topiary brings it up to date with main and reviews it again before opening the pull request.", {}, approve);
    review("opened", "pull_request", opened, { approvedTree: "tree" }, approve);
    // Without the tree, a pull_request row is an approval only with the note naming the pull request it opened and no hand-off.
    review("opened-untracked", "pull_request", opened, {}, approve);
    review("pull-request-unclear", "pull_request", "AC1 met", {}, null);
    review("push-failed", "needs_human", "Agent approved, but the push did not reach a pull request (the pre-push hook may have sent it back to the implementer): AC1 met", {}, approve);
    // Send-backs, with the changes they saved.
    review("sent-back", "needs_human", "Sent back to the implementer: AC2 unmet", { changes: change }, { verdict: "request_changes", reason: "AC2 unmet" });
    review("sent-back-no-changes", "needs_human", "Sent back to the implementer: AC2 unmet", {}, null);
    // Hand-offs: only the exact change list appended after the reason is cut, never JSON the reason quotes.
    review("out-of-reruns", "needs_human", 'Agent requested changes: keep [{"path":"x"}] as is [{"path":"a.ts","comment":"Fix it"}]', { handoff: outOfReruns, requests: '[{"path":"a.ts","comment":"Fix it"}]' }, { verdict: "request_changes", reason: 'keep [{"path":"x"}] as is' });
    review("quoted-json", "needs_human", 'Agent requested changes: write [{"path":"a.ts","comment":"Fix it"}] verbatim', { handoff: outOfReruns }, { verdict: "request_changes", reason: 'write [{"path":"a.ts","comment":"Fix it"}] verbatim' });
    // A person approved the pull request for this hand-off: pull_request now, but the agent's verdict was needs_human.
    board.resolveHandoff(review("handed-off", "needs_human", "Agent requested human review: needs a product call", { handoff: leftForPerson }, { verdict: "needs_human", reason: "needs a product call" }));
    // Stopped reviews say nothing about a verdict, whatever their error text reads like.
    review("stopped-approved-text", "needs_human", "Agent approved, but the pull request draft needs a person", { handoff: stopped }, null);
    review("stopped-hand-off-text", "needs_human", "Agent requested human review: needs a product call", { handoff: stopped }, null);
    review("stopped-send-back-text", "needs_human", "Sent back to the implementer: AC2 unmet", { changes: change, noVerdict: true }, null);
    review("failed", "needs_human", "git push failed: remote rejected", {}, null);
    // Back to the release before: the columns and the ledger entry this migration adds are gone.
    board.sqlite.exec("ALTER TABLE auto_review_jobs DROP COLUMN verdict; ALTER TABLE auto_review_jobs DROP COLUMN verdictReason; DELETE FROM migrations WHERE name='20261205T0038-review-verdict'");
    board.close();
    board = new Board(path);
    const verdicts = Object.fromEntries(Object.keys(expected).map(key => {
      const state = taskState(board, repo, key);
      assertTaskState(state, key);
      return [key, state?.verdict ? { verdict: state.verdict.verdict, reason: state.verdict.reason } : null];
    }));
    board.close();
    assert.deepEqual(verdicts, expected);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("show --key and ?key= answer the same contract TaskState for Review, Done local and Done PR cards", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-task-state-")), data = join(home, "data");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const repo = (name: string) => {
      const path = join(home, name);
      mkdirSync(path);
      execFileSync("git", ["init", "-q", "-b", "main", path]);
      return path;
    };
    mkdirSync(data);
    const board = new Board(join(data, "topiary.sqlite"));
    const local = board.addRepo(repo("local"), false), pr = board.addRepo(repo("pr"), false);
    board.setRemoteUrl(pr.id, "https://github.com/example/task-state");
    board.setIntegration(pr.id, "github-pr");
    const reviewed = (repoPath: string, key: string) => {
      const card = board.createCard({ title: key, body: `${key} body`, repo: repoPath, idempotencyKey: key, source: "test" });
      const run = board.claim(card.id);
      board.finish(run.id, "review");
      return { cardId: card.id, runId: run.id };
    };
    // An agent review that reached a verdict, written as the reviewer writes it.
    const verdict = (runId: string, cardId: string, state: "needs_human" | "approved" | "pull_request", context: Omit<VerdictContext, "reviewed">) => {
      board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId, runId, state, startedAt) VALUES (?, ?, 'running', ?)").run(cardId, runId, new Date().toISOString());
      board.finishAutoReview(runId, state, context.reason, "", undefined, "", { verdict: { ...context, reviewed: { base: "b", tree: "t" } } });
    };

    // In Review, sent back: one requested change is a contract finding, and one is the reviewer's older shape, left out.
    const finding = { severity: "major", category: "bug", title: "Drops the line", why: "Line numbers are lost.", fix: "Keep them.", path: "src/a.ts", line: 3 };
    const inReview = reviewed(local.repo, "gh-1/t1");
    const criteria = [{ id: "AC1", verdict: "met" as const, evidence: "Every route has a schema." }, { id: "AC2", verdict: "unmet" as const, evidence: "No contract test." }];
    verdict(inReview.runId, inReview.cardId, "needs_human", { verdict: "request_changes", reason: "AC2 unmet", requests: [finding, { path: "src/b.ts", comment: "Rename it" }] as VerdictContext["requests"], criteria });
    // Done on the local board: approved by the agent, then merged by Topiary.
    const merged = "a".repeat(40), doneLocal = reviewed(local.repo, "gh-1/t2");
    verdict(doneLocal.runId, doneLocal.cardId, "approved", { verdict: "approve", reason: "AC1 met" });
    board.recordApproval(doneLocal.cardId, doneLocal.runId, "candidate");
    board.recordPreparedMerge(doneLocal.cardId, doneLocal.runId, "candidate", merged);
    board.completeApproval(doneLocal.cardId, doneLocal.runId, "candidate");
    // Done on the pull-request board: the agent approved, Topiary opened the pull request, and it merged on GitHub.
    const prUrl = "https://github.com/example/task-state/pull/9", mergeCommit = "b".repeat(40), donePr = reviewed(pr.repo, "gh-1/t3");
    board.recordPullRequest(donePr.cardId, { number: 9, url: prUrl, state: "OPEN" });
    verdict(donePr.runId, donePr.cardId, "pull_request", { verdict: "approve", reason: "AC1 met" });
    board.recordPullRequest(donePr.cardId, { number: 9, url: prUrl, state: "MERGED" });
    const merge = { read: board.lifecycle.linkRead(donePr.cardId)!, pr: { number: 9, url: prUrl }, mergeCommit, head: "candidate", proof: "content" as const };
    board.lifecycle.end(board.lifecycle.begin(donePr.cardId, "cleanup", { merge }));
    board.close();

    server = await startServer({ HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: "/bin/false", TOPIARY_GH_BIN: "/bin/false", TOPIARY_WT_BIN: "" });
    const { url } = server;
    const cli = async (...args: string[]) => {
      const child = spawn(process.execPath, ["scripts/topiary.mjs", ...args], { env: { ...process.env, HOME: home, TOPIARY_URL: url, NO_COLOR: "1" } });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      const [code] = await once(child, "close");
      return { code, stdout, stderr };
    };
    const show = async (boardId: string, key: string) => {
      const response = await fetch(`${url}/api/boards/${boardId}/cards?key=${encodeURIComponent(key)}`);
      assert.equal(response.status, 200);
      const api = await response.json();
      assertTaskState(api, `The API's answer for ${key}`);
      const printed = await cli("show", "--key", key, "--board", boardId, "--json");
      assert.equal(printed.code, 0, printed.stderr);
      assert.deepEqual(JSON.parse(printed.stdout), api, `show --key ${key} --json prints what the API answers`);
      return api;
    };

    const review1 = await show(local.id, "gh-1/t1");
    assert.deepEqual(review1, {
      updatedAt: review1.updatedAt,
      contract: 1, key: "gh-1/t1", cardId: inReview.cardId, status: "review", mergedSha: null, prUrl: null,
      verdict: { contract: 1, verdict: "request_changes", reason: "AC2 unmet", criteria, findings: [finding] },
    });
    const local2 = await show(local.id, "gh-1/t2");
    assert.equal(local2.status, "done");
    assert.equal(local2.mergedSha, merged);
    assert.equal(local2.prUrl, null);
    assert.equal(local2.verdict.verdict, "approve");
    const pr3 = await show(pr.id, "gh-1/t3");
    assert.equal(pr3.status, "done");
    assert.equal(pr3.prUrl, prUrl);
    assert.equal(pr3.mergedSha, mergeCommit);
    assert.equal(pr3.verdict.verdict, "approve");
    // Keys belong to one board.
    assert.equal((await fetch(`${url}/api/boards/${pr.id}/cards?key=gh-1%2Ft1`)).status, 404);

    // Without --json, one line per field.
    const text = await cli("show", "--key", "gh-1/t1", "--board", local.id);
    assert.match(text.stdout, /^status\treview$/m);
    assert.match(text.stdout, /^verdict\trequest_changes\tAC2 unmet$/m);

    const missing = await cli("show", "--key", "gh-1/t9", "--board", local.id, "--json");
    assert.notEqual(missing.code, 0);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /No card on this board has the key "gh-1\/t9"/);
    const api = await fetch(`${url}/api/boards/${local.id}/cards?key=gh-1%2Ft9`);
    assert.equal(api.status, 404);
    assert.match((await api.json()).error, /No card on this board has the key "gh-1\/t9"/);
    // A card ID and a key together are a usage mistake.
    assert.match((await cli("show", inReview.cardId, "--key", "gh-1/t1", "--board", local.id)).stderr, /Invalid arguments for show/);
  } finally {
    if (server) {
      const closed = once(server.child, "close");
      server.child.kill();
      await closed;
    }
    rmSync(home, { recursive: true, force: true });
  }
});
