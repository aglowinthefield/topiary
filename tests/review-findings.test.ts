import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { reviewerVerdict } from "../server/auto-review.js";
import { addSecret } from "../server/secrets.js";
import { findingsMarkdown, parseFinding, readFindings } from "../shared/findings.js";

const settle = (verdict: object) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const sendBack = (changes: unknown[]) => reviewerVerdict(settle({ verdict: "request_changes", reason: "Not yet", changes }));

const minor = { severity: "minor", category: "testing", title: "No test for empty input", why: "Nothing covers an empty list.", fix: "Add a test that passes []", path: "src/a.test.ts" };
const blocker = { severity: "blocker", category: "bug", title: "Off by one", why: "The loop reads past the end.", fix: "Use < not <=", path: "src/a.ts", line: 12 };
const major = { severity: "major", category: "security", title: "Token in logs", why: "The retry path logs the token.", fix: "Redact it", path: "src/b.ts" };

test("a send-back's findings carry the contract's fields and come back blockers first, in the reviewer's order within a severity", () => {
  const second = { ...minor, title: "No test for null", path: "src/b.test.ts" };
  assert.deepEqual(sendBack([minor, major, second, blocker]).verdict.findings, [blocker, major, minor, second]);
  assert.equal("line" in sendBack([minor]).verdict.findings[0], false, "line is optional and not invented");
});

test("a finding with a missing, empty, unknown or malformed field rejects the whole verdict", () => {
  const bad: [string, object][] = [
    ...["severity", "category", "title", "why", "fix", "path"].map((key): [string, object] => {
      const { [key as keyof typeof blocker]: _dropped, ...rest } = blocker;
      return [`no ${key}`, rest];
    }),
    ...["title", "why", "fix", "path"].map((key): [string, object] => [`empty ${key}`, { ...blocker, [key]: "" }]),
    ["severity outside the contract", { ...blocker, severity: "critical" }],
    ["severity in another case", { ...blocker, severity: "Blocker" }],
    ["category outside the contract", { ...blocker, category: "style" }],
    ["title not a string", { ...blocker, title: 3 }],
    ["line zero", { ...blocker, line: 0 }],
    ["line not an integer", { ...blocker, line: 1.5 }],
    ["line as a string", { ...blocker, line: "12" }],
    ["an unknown field", { ...blocker, comment: "Use < not <=" }],
    ["the old shape", { path: "src/a.ts", line: 12, comment: "Use < not <=" }],
    ["not an object", ["src/a.ts"]],
  ];
  for (const [name, finding] of bad) assert.throws(() => sendBack([minor, finding]), /invalid or ambiguous/, name);
});

const contract = new URL("../docs/contract/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, contract), "utf8"));

test("the parser accepts and rejects findings exactly as the vendored contract's Verdict findings item does", () => {
  const item = json("verdict.schema.json").properties.findings.items;
  // A keyword this test does not turn into cases fails it, so a new constraint in the contract cannot pass unchecked.
  assert.deepEqual(Object.keys(item).sort(), ["additionalProperties", "properties", "required", "type"]);
  assert.equal(item.additionalProperties, false);
  const valid = json("fixtures/verdict.valid.request-changes.json").findings[0];
  const accepts = (value: object, name: string) => assert.notEqual(parseFinding(value), null, name);
  const rejects = (value: object, name: string) => assert.equal(parseFinding(value), null, name);
  accepts(valid, "the valid fixture");
  rejects({ ...valid, extra: "x" }, "a field the schema does not name");
  for (const [key, rule] of Object.entries(item.properties) as [string, Record<string, unknown>][]) {
    const { [key]: _dropped, ...without } = valid;
    (item.required.includes(key) ? rejects : accepts)(without, `without ${key}`);
    if (rule.enum) {
      assert.deepEqual(Object.keys(rule), ["enum"], key);
      for (const value of rule.enum as string[]) accepts({ ...valid, [key]: value }, `${key} ${value}`);
      rejects({ ...valid, [key]: "other" }, `${key} outside the enum`);
    } else if (rule.type === "string") {
      assert.deepEqual(rule, { type: "string", minLength: 1 }, key);
      rejects({ ...valid, [key]: "" }, `empty ${key}`);
      accepts({ ...valid, [key]: " " }, `${key} of one space meets minLength 1`);
      rejects({ ...valid, [key]: 3 }, `${key} not a string`);
    } else {
      assert.deepEqual(rule, { type: "integer", minimum: 1 }, key);
      accepts({ ...valid, [key]: 1 }, `${key} at the minimum`);
      accepts({ ...valid, [key]: 2 ** 60 }, `${key} past Number.MAX_SAFE_INTEGER`);
      rejects({ ...valid, [key]: 0 }, `${key} below the minimum`);
      rejects({ ...valid, [key]: 1.5 }, `${key} not an integer`);
      rejects({ ...valid, [key]: "12" }, `${key} as a string`);
    }
  }
  // Every finding in a valid fixture parses; the fixture that is invalid for its finding's category does not.
  for (const name of readdirSync(new URL("fixtures/", contract)).filter(file => file.startsWith("verdict.valid.")))
    for (const finding of json(`fixtures/${name}`).findings) accepts(finding, name);
  rejects(json("fixtures/verdict.invalid.unknown-category.json").findings[0], "unknown category fixture");
});

test("findings stored before severity read back with the old comment as why", () => {
  const old = JSON.stringify([{ path: "src/a.ts", line: 3, comment: "fix this\ncontinued" }, { path: "src/b.ts", comment: "and this" }]);
  assert.deepEqual(readFindings(old), [{ path: "src/a.ts", line: 3, why: "fix this\ncontinued" }, { path: "src/b.ts", why: "and this" }]);
  assert.deepEqual(readFindings(JSON.stringify([minor, blocker])), [blocker, minor], "new rows read blockers first");
  for (const unreadable of ["", "not json", "{}", JSON.stringify([{ path: 1, comment: "x" }, "x", null])]) assert.deepEqual(readFindings(unreadable), [], unreadable);
});

test("findings as text lead with severity, category and title, then why and the fix, blockers first", () => {
  assert.equal(findingsMarkdown(readFindings(JSON.stringify([minor, blocker]))), [
    "1. Blocker · Bug: Off by one (`src/a.ts:12`)",
    "   The loop reads past the end.",
    "   Fix: Use < not <=",
    "2. Minor · Testing: No test for empty input (`src/a.test.ts`)",
    "   Nothing covers an empty list.",
    "   Fix: Add a test that passes []",
  ].join("\n"));
  assert.equal(findingsMarkdown(readFindings(JSON.stringify([{ path: "src/a.ts", line: 3, comment: "fix this\ncontinued" }]))), "1. `src/a.ts:3`: fix this\n   continued");
});

test("a send-back stored before severity still reaches the implementer and a person", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-findings-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    const card = board.createCard({ repo: dir, title: "Old send-back", body: "" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "review");
    board.beginAutoReview(card.id, run.id);
    board.finishAutoReview(run.id, "needs_human", "Sent back to the implementer: off by one", "");
    board.sqlite.prepare("UPDATE auto_review_jobs SET changes=? WHERE runId=?").run(JSON.stringify([{ path: "src/a.ts", line: 12, comment: "Use < not <=" }]), run.id);
    assert.deepEqual(board.getReviewerChanges(run.id), [{ path: "src/a.ts", line: 12, why: "Use < not <=" }]);
    board.handOffSendBack(run.id, "the card was closed");
    assert.equal(board.getAutoReviewJob(run.id)!.handoff,
      "The agent reviewer asked for changes, but Topiary could not start the rerun (the card was closed):\n\noff by one\n\n1. `src/a.ts:12`: Use < not <=");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a secret JSON-escaped in an old stored finding is redacted wherever it is read again", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-findings-secret-"));
  const board = new Board(join(dir, "board.sqlite"));
  const first = "stored-finding-secret-first-line", second = "stored-finding-secret-second-line";
  try {
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    const card = board.createCard({ repo: dir, title: "Old send-back", body: "" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "review");
    board.beginAutoReview(card.id, run.id);
    board.finishAutoReview(run.id, "needs_human", "Sent back to the implementer: it leaks", "");
    // Stored before findings were redacted field by field, or before the secret was registered: JSON keeps its newline as \n.
    const old = JSON.stringify([{ path: "src/a.ts", comment: `Stop logging ${first}\n${second}` }]);
    board.sqlite.prepare("UPDATE auto_review_jobs SET changes=?, requests=? WHERE runId=?").run(old, old, run.id);
    addSecret(`${first}\n${second}`);
    const sentBack = board.getReviewerChanges(run.id);
    assert.deepEqual(sentBack, [{ path: "src/a.ts", why: "Stop logging [redacted]" }], "what the worker and a re-review are given");
    const [listed] = board.listAutoReviewJobs(card.id);
    board.handOffSendBack(run.id, "the card was closed");
    const handoff = board.getAutoReviewJob(run.id)!.handoff;
    assert.match(handoff, /1\. `src\/a\.ts`: Stop logging \[redacted\]$/);
    for (const [name, text] of Object.entries({ sentBack: JSON.stringify(sentBack), listed: JSON.stringify(listed), handoff, prompt: findingsMarkdown(sentBack) }))
      for (const part of [first, second]) assert.ok(!text.includes(part), `${name} holds ${part}`);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
