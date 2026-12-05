import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Board, type Card } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { AutoReview, commandVerdict, reviewerOutput, reviewerVerdict, sendBackReason } from "../server/auto-review.js";
import { addSecret } from "../server/secrets.js";
import { taskState } from "../server/task-state.js";
import { Worker } from "../server/worker.js";
import { parseVerdict, readCriteria, readFindings } from "../shared/findings.js";
import { waitForRun } from "./github-pr-fixture.js";

// A board's reviewer command runs instead of the built-in Pi reviewer and prints a contract Verdict
// (docs/contract/verdict.schema.json), which Topiary acts on as it does the built-in reviewer's.

const realSetTimeout = setTimeout;
const contract = new URL("../docs/contract/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, contract), "utf8"));
const verdictFixtures = readdirSync(new URL("fixtures/", contract)).filter(file => file.startsWith("verdict."));
const validVerdict = new Ajv2020({ strict: false }).compile(json("verdict.schema.json"));
const assertVerdict = (value: unknown, where: string) => assert.ok(validVerdict(value), `${where}: ${JSON.stringify(validVerdict.errors)}\n${JSON.stringify(value)}`);
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
/** A path the reviewer command can name on every platform: Git's sh on Windows reads C:/... as well as /c/.... */
const shPath = (path: string) => path.replaceAll("\\", "/");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reviewer-command-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  // Only runs that finish after review was turned on are reviewed; backdated, so no test waits for the clock to move.
  board.sqlite.prepare("UPDATE boards SET autoReviewEnabledAt=? WHERE id=?").run("2000-01-01T00:00:00.000Z", repoBoard.id);
  const sentBack: Card[] = [];
  // The fake Pi path fails the test if the built-in reviewer runs instead of the command.
  const auto = (sendBack: (card: Card) => unknown = card => { sentBack.push(card); }) => new AutoReview(board, new Integration(board, data), join(dir, "no-pi"), sendBack);
  function reviewedCard(title: string) {
    const card = board.createCard({ repo, title, body: "Archive orders in bulk.\n\nAcceptance criteria:\n- AC1: at most 500 at once", idempotencyKey: title });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
    git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), `original\n${title}\n`);
    board.recordReport(run.id, "Archived orders in batches of 500.");
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    return { card, run, worktree };
  }
  return { dir, repo, data, board, repoBoard, auto, sentBack, reviewedCard, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a board's reviewer command defaults to the built-in reviewer, and is stored trimmed up to its limit", () => {
  const item = fixture();
  try {
    assert.equal(item.repoBoard.reviewerCommand, "", "a new board uses the built-in reviewer");
    assert.equal(item.board.setReviewerCommand(item.repoBoard.id, "  shadow --json  ").reviewerCommand, "shadow --json");
    assert.throws(() => item.board.setReviewerCommand(item.repoBoard.id, "x".repeat(2001)), /at most 2000 characters/);
    assert.equal(item.board.setReviewerCommand(item.repoBoard.id, " ").reviewerCommand, "", "blank goes back to the built-in reviewer");
  } finally { item.close(); }
});

test("a reviewer command gets the worktree, base and a Task file, and its Verdict is acted on like the built-in reviewer's", async () => {
  const item = fixture();
  try {
    const capture = join(item.dir, "capture"), verdictFile = join(item.dir, "verdict.json"), auto = item.auto();
    mkdirSync(capture);
    item.board.setReviewerCommand(item.repoBoard.id, `cat "$TOPIARY_TASK" > '${shPath(capture)}/task.json' && printf '%s\\n%s\\n%s' "$TOPIARY_WORKTREE" "$TOPIARY_BASE" "$TOPIARY_TASK" > '${shPath(capture)}/env' && cat '${shPath(verdictFile)}'`);
    const sendsBack = json("fixtures/verdict.valid.request-changes.json");

    // request_changes with findings sends the card back with them, as the built-in reviewer's changes are.
    writeFileSync(verdictFile, JSON.stringify(sendsBack));
    const sent = item.reviewedCard("Bulk archive");
    await auto.tick();
    const task = JSON.parse(readFileSync(join(capture, "task.json"), "utf8"));
    const [worktree, base, taskFile] = readFileSync(join(capture, "env"), "utf8").split("\n");
    assert.equal(worktree, sent.worktree);
    assert.equal(base, git(item.repo, "rev-parse", "main"), "the base is the main the work merges onto");
    assert.equal(existsSync(taskFile), false, "the Task file is removed after the review");
    assert.deepEqual({ ...task, worktree: undefined }, {
      cardId: sent.card.id, key: "Bulk archive", title: "Bulk archive", body: sent.card.body, criteria: "- AC1: at most 500 at once", worktree: undefined, base,
      main: { name: "main", sha: base }, changedFiles: ["README.md"], report: "Archived orders in batches of 500.", attachments: [], previousFindings: [],
    });
    assert.deepEqual(item.sentBack.map(card => card.id), [sent.card.id]);
    const sentJob = item.board.getAutoReviewJob(sent.run.id)!;
    assert.equal(sentJob.details, "Sent back to the implementer: Archiving skips the audit hook, which orders/I1 forbids.");
    assert.deepEqual(item.board.getReviewerChanges(sent.run.id), sendsBack.findings);
    assert.deepEqual(item.board.getReviewerCriteria(sent.run.id), sendsBack.criteria, "the criteria and their evidence are kept with the verdict");
    assert.equal(sentJob.agent, "reviewer command");
    // The card's TaskState reports the Verdict the command gave, criteria included.
    const state = taskState(item.board, item.repo, "Bulk archive")!;
    assertVerdict(state.verdict, "TaskState verdict");
    assert.deepEqual(state.verdict, sendsBack);

    // A needs-run criterion is a check for a person, and the pull request hand-off lists the criteria.
    writeFileSync(verdictFile, JSON.stringify(json("fixtures/verdict.valid.needs-run.json")));
    const handed = item.reviewedCard("Archive from the list");
    await auto.tick();
    const handedJob = item.board.getAutoReviewJob(handed.run.id)!;
    assert.equal(handedJob.state, "needs_human");
    assert.deepEqual(JSON.parse(handedJob.humanChecks), ["AC1: Seed 50 orders, archive 30 from the list, and check that 20 rows remain."]);
    assert.match(handedJob.handoff, /left this for a person:\n\nAC1 can only be settled by running the list\.\n\n- AC1 needs-run: Seed 50 orders/);
    assert.deepEqual(readCriteria(handedJob.criteria), json("fixtures/verdict.valid.needs-run.json").criteria);

    // request_changes with no findings gives the implementer nothing to fix, so it goes to a person.
    writeFileSync(verdictFile, JSON.stringify({ ...sendsBack, findings: [] }));
    const empty = item.reviewedCard("Archive audit");
    await auto.tick();
    assert.equal(item.sentBack.length, 1, "not sent back");
    assert.match(item.board.getAutoReviewJob(empty.run.id)!.handoff, /^The reviewer asked for changes but listed no findings for the implementer to fix:\n\n.*\n\n- AC2 met: .*\n- orders\/I1 unmet: /s);

    // An approval's details are its reason; its criteria and findings are kept in their own fields, shown once.
    const approves = json("fixtures/verdict.valid.approve.json");
    writeFileSync(verdictFile, JSON.stringify(approves));
    const approved = item.reviewedCard("Archive limit");
    await auto.tick();
    const approvedJob = item.board.getAutoReviewJob(approved.run.id)!;
    assert.equal(approvedJob.state, "approved");
    assert.equal(approvedJob.details, approves.reason);
    assert.deepEqual(readCriteria(approvedJob.criteria), approves.criteria);
    assert.deepEqual(readFindings(approvedJob.requests), approves.findings);
  } finally { item.close(); }
});

test("a send-back gives the implementer the criteria the command found unmet, with its evidence", async () => {
  const item = fixture();
  try {
    const verdictFile = join(item.dir, "verdict.json"), promptFile = join(item.dir, "prompt"), pi = join(item.dir, "recording-pi");
    // The implementer records its prompt and settles without changing anything.
    writeFileSync(pi, `#!/bin/sh\nprintf '%s\\n' "$@" > '${shPath(promptFile)}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`); chmodSync(pi, 0o755);
    writeFileSync(verdictFile, JSON.stringify(json("fixtures/verdict.valid.request-changes.json")));
    item.board.setReviewerCommand(item.repoBoard.id, `cat '${shPath(verdictFile)}'`);
    const worker = new Worker(item.board, item.data, pi);
    const { card } = item.reviewedCard("Bulk archive");
    await item.auto(latest => worker.start(latest, "manual", sendBackReason)).tick();
    const retry = item.board.listRuns(card.id)[0];
    assert.equal(retry.attempt, 2, "the send-back started a new attempt");
    await waitForRun(item.board, retry.id);
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /blockers first:\n\n1\. Blocker · Bug: Bulk archive writes no audit rows/);
    assert.match(prompt, /unmet, with its evidence\. Meet each one, and answer each in your report after the changes:\n\n- orders\/I1 unmet: src\/orders\/archive\.ts:22 updates rows in one statement and never calls audit\(\)\.\n/);
    assert.doesNotMatch(prompt, /AC2 met/, "met criteria are not work for the implementer");
  } finally { item.close(); }
});

test("output that is not a contract Verdict fails the review and shows its first 300 characters, redacted", async () => {
  const item = fixture();
  try {
    const output = join(item.dir, "output"), auto = item.auto();
    // Quotes, a backslash and a slash: JSON escapes them, so the output never holds the secret as written.
    const secret = 'reviewer"secret\\with/slash-1234';
    addSecret(secret);
    // Go's encoding/json writes <, > and & as \u003c, \u003e and \u0026; a secret may also end in a newline.
    const goSecret = "go<reviewer>&secret-1234", goEscaped = "go\\u003creviewer\\u003e\\u0026secret-1234", newlineSecret = "newline-reviewer-secret-1234\n";
    addSecret(goSecret); addSecret(newlineSecret);
    const stderrFile = join(item.dir, "stderr");
    writeFileSync(stderrFile, `${"e".repeat(5000)} failed with ${goEscaped}\n`);
    const cases: [string, string, string, RegExp][] = [
      ["prose", `cat '${shPath(output)}'`, `${"A".repeat(300)}${"Z".repeat(50)}`, /^Reviewer command output is not a contract Verdict: it is not one JSON object\. Its output starts: A{300}$/],
      ["an approval with a blocker", `cat '${shPath(output)}'`, JSON.stringify(json("fixtures/verdict.invalid.approve-with-blocker.json")),
        /^Reviewer command output is not a contract Verdict: a blocker finding rules out approve\. Its output starts: \{"contract":1,"verdict":"approve"/],
      ["no output", `cat '${shPath(output)}'`, "", /^Reviewer command output is not a contract Verdict: it is not one JSON object\. Its output starts: \(nothing\)$/],
      ["a secret escaped in JSON", `cat '${shPath(output)}'`, JSON.stringify({ verdict: "approve", reason: `token ${secret}` }),
        /^Reviewer command output is not a contract Verdict: contract must be 1\. Its output starts: \{"verdict":"approve","reason":"token \[redacted\]"\}$/],
      ["a Go-escaped secret on stdout and stderr, on a nonzero exit", `cat '${shPath(output)}'; cat '${shPath(stderrFile)}' >&2; exit 2`, `{"reason":"${goEscaped}"`,
        /^Reviewer command exited with 2; its stderr ends: e+ failed with \[redacted\]\. Its output starts: \{"reason":"\[redacted\]"$/],
      ["a secret ending in a newline", `cat '${shPath(output)}'`, `not json ${newlineSecret}`,
        /^Reviewer command output is not a contract Verdict: it is not one JSON object\. Its output starts: not json \[redacted\]$/],
      ["malformed output on a nonzero exit", `cat '${shPath(output)}'; echo 'crashed reading the diff' >&2; exit 3`, `half a verdict ${JSON.stringify(secret)}`,
        /^Reviewer command exited with 3; its stderr ends: crashed reading the diff\. Its output starts: half a verdict "\[redacted\]"$/],
    ];
    for (const [name, command, text, details] of cases) {
      item.board.setReviewerCommand(item.repoBoard.id, command);
      writeFileSync(output, text);
      const { run } = item.reviewedCard(name);
      await auto.tick();
      const job = item.board.getAutoReviewJob(run.id)!;
      assert.equal(job.state, "needs_human", name);
      assert.match(job.details, details, name);
      for (const spelling of [secret, JSON.stringify(secret).slice(1, -1), goSecret, goEscaped, newlineSecret.trim()])
        assert.ok(!job.details.includes(spelling), `${name}: no spelling of a secret is kept`);
      assert.equal(job.verdict, "", `${name}: no verdict is recorded`);
      assert.equal(job.noVerdict, 1, `${name}: Review again is offered`);
      assert.equal(job.handoff, "The agent review stopped before a verdict: the agent reviewer failed or gave no usable verdict", `${name}: the output stays local`);
    }
    assert.deepEqual(item.sentBack, []);
  } finally { item.close(); }
});

test("a reviewer command runs for its board's run time limit, then is stopped", async () => {
  const item = fixture();
  try {
    const started = join(item.dir, "started");
    item.board.setRunLimits(item.repoBoard.id, { timeoutMinutes: 30 });
    item.board.setReviewerCommand(item.repoBoard.id, `echo > '${shPath(started)}'; sleep 600`);
    const { run } = item.reviewedCard("Slow review");
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const reviewed = item.auto().tick();
      // The command is a real process, so wait for it on its own effect; the time limit itself is mocked.
      for (let i = 0; i < 150 && !existsSync(started); i++) await new Promise(resolve => realSetTimeout(resolve, 100));
      mock.timers.tick(29 * 60_000);
      assert.equal(item.board.getAutoReviewJob(run.id)?.state, "running", "still reviewing inside the limit");
      mock.timers.tick(60_000);
      await reviewed;
    } finally { mock.timers.reset(); }
    const job = item.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "needs_human");
    assert.equal(job.details, "Reviewer command timed out after 30 min, the board's run time limit");
    assert.equal(job.noVerdict, 1);
  } finally { item.close(); }
});

test("a character split between two chunks of reviewer output arrives whole", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const reading = reviewerOutput(child as unknown as ChildProcess, "Reviewer command", 60);
  const evidence = "Prüfung von café ✓ 日本 passes";
  const bytes = Buffer.from(JSON.stringify({ ...json("fixtures/verdict.valid.needs-run.json"), criteria: [{ id: "AC1", verdict: "needs-run", evidence }] }));
  const inside = (text: string) => bytes.indexOf(Buffer.from(text)) + 1;
  // Cut inside "ü" (2 bytes) and inside "日" (3 bytes); stderr gets "é" cut in two as well.
  for (const piece of [bytes.subarray(0, inside("ü")), bytes.subarray(inside("ü"), inside("日")), bytes.subarray(inside("日"))]) child.stdout.write(piece);
  const accent = Buffer.from("é");
  child.stderr.write(accent.subarray(0, 1)); child.stderr.write(accent.subarray(1));
  child.stdout.end(); child.stderr.end();
  await Promise.all([once(child.stdout, "end"), once(child.stderr, "end")]);
  child.emit("close", 0);
  const output = await reading;
  assert.equal(output.stderr, "é");
  assert.equal(commandVerdict(output).verdict.criteria[0].evidence, evidence);
});

test("both reviewers return a schema-valid Verdict, with checks and follow-ups kept beside it", () => {
  const settle = (text: string) => [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }), "",
  ].join("\n");
  const followUp = { title: "Audit the other routes", body: "Check every route's schema." };
  const change = { severity: "major", category: "testing", title: "No test", why: "Nothing covers it.", fix: "Add one", path: "a.ts" };
  for (const reply of [
    { verdict: "approve", reason: "AC1 met", humanChecks: ["Open it on a phone"], followUps: [followUp] },
    { verdict: "needs_human", reason: "Needs a product call", humanChecks: ["Ask product"] },
    { verdict: "request_changes", reason: "AC2 unmet", changes: [change], followUps: [followUp] },
  ]) {
    const outcome = reviewerVerdict(settle(JSON.stringify(reply)));
    assertVerdict(outcome.verdict, reply.verdict);
    assert.deepEqual(outcome.humanChecks, reply.humanChecks);
    assert.deepEqual(outcome.followUps, reply.followUps);
  }
  const command = commandVerdict({ code: 0, stdout: JSON.stringify(json("fixtures/verdict.valid.needs-run.json")), stderr: "" });
  assertVerdict(command.verdict, "a reviewer command's");
  assert.deepEqual(command.verdict, json("fixtures/verdict.valid.needs-run.json"), "the command's Verdict passes through unchanged");
  assert.equal(command.humanChecks?.length, 1);
});

test("parseVerdict accepts exactly what the vendored Verdict schema accepts", () => {
  const accepts = (value: unknown) => { try { parseVerdict(value); return true; } catch { return false; } };
  const base = json("fixtures/verdict.valid.request-changes.json");
  const criterion = base.criteria[0], finding = base.findings[0];
  const { reason: _reason, ...noReason } = base;
  const { evidence: _evidence, ...noEvidence } = criterion;
  const cases: unknown[] = [
    ...verdictFixtures.map(file => json(`fixtures/${file}`)),
    noReason, { ...base, extra: 1 }, { ...base, contract: 2 }, { ...base, verdict: "approved" }, { ...base, reason: "" }, { ...base, reason: " " },
    { ...base, criteria: {} }, { ...base, findings: null }, { ...base, criteria: [], findings: [] }, null, [], "approve",
    { ...base, criteria: [{ ...criterion, id: "" }] }, { ...base, criteria: [noEvidence] }, { ...base, criteria: [{ ...criterion, extra: 1 }] },
    { ...base, criteria: [{ ...criterion, evidence: "" }] }, { ...base, criteria: [{ ...criterion, verdict: "after-deploy", evidence: "" }] },
    { ...base, criteria: [{ ...criterion, verdict: "skipped" }] }, { ...base, criteria: [null] },
    { ...base, verdict: "approve", criteria: [], findings: [{ ...finding, severity: "major" }] }, { ...base, verdict: "approve", criteria: [], findings: [finding] },
    { ...base, verdict: "approve", findings: [] }, { ...base, verdict: "needs_human" }, { ...base, criteria: [{ ...criterion, verdict: "needs-run" }] },
    { ...base, verdict: "needs_human", criteria: [{ ...criterion, verdict: "needs-run" }] }, { ...base, findings: [{ ...finding, line: 0 }] }, { ...base, findings: [{ ...finding, comment: "x" }] },
    { ...base, humanChecks: ["x"] }, { ...base, followUps: [] },
  ];
  for (const value of cases) assert.equal(accepts(value), validVerdict(value), JSON.stringify(value));
  assert.ok(verdictFixtures.some(file => file.includes(".invalid.")) && verdictFixtures.some(file => file.includes(".valid.")));
});
