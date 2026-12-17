import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import history from "../server/migrations/20261202T1700-review-verdict-history.js";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { AutoReview, acceptanceCriteria, reviewerPrompt, reviewerVerdict } from "../server/auto-review.js";
import { readFindings } from "../shared/findings.js";
import { addSecret } from "../server/secrets.js";
import { pullRequestBody } from "../server/pr-draft.js";

const settle = (verdict: string) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop", content: [{ type: "text", text: verdict }] } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const verdict = (value: object) => reviewerVerdict(settle(JSON.stringify(value)));

const criteriaCard = {
  title: "Response schemas and a contract test",
  body: "Add response schemas.\n\nAcceptance criteria:\n- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI\n\n## Context\nThe OpenAPI document is generated at build time.",
};
const openCard = { title: "Make the button blue", body: "It should look nice." };

test("a verdict may carry known gaps with any verdict, as contract findings, blockers first", () => {
  const gap = { severity: "minor", category: "testing", title: "No enum audit", why: "Enums may drift.", fix: "Audit every enum", path: "a.ts" };
  const blocker = { ...gap, severity: "blocker", title: "Leaks a token" };
  assert.deepEqual(verdict({ verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [gap] }), { verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [gap] });
  assert.deepEqual(verdict({ verdict: "needs_human", reason: "x", humanChecks: ["Look"], knownGaps: [gap, blocker] }).knownGaps, [blocker, gap]);
  const change = { severity: "blocker", category: "testing", title: "No test", why: "AC2 asks for one.", fix: "Add the test", path: "a.ts" };
  const sendBack = verdict({ verdict: "request_changes", reason: "AC2 not met", changes: [change], knownGaps: [gap] });
  assert.deepEqual([sendBack.changes, sendBack.knownGaps], [[change], [gap]], "known gaps never become changes");
  assert.deepEqual(verdict({ verdict: "approve", reason: "x", knownGaps: [] }), { verdict: "approve", reason: "x" }, "an empty list means none");
  assert.equal(verdict({ verdict: "approve", reason: "x", knownGaps: Array.from({ length: 25 }, (_, i) => ({ ...gap, title: `t${i}` })) }).knownGaps?.length, 20, "no more than 20");
});

test("a malformed known gap keeps the verdict and is recorded as text with no path, or dropped when it has no text; follow-ups are refused", () => {
  const gap = { severity: "minor", category: "testing", title: "No enum audit", why: "Enums may drift.", fix: "Audit every enum", path: "a.ts" };
  const { path: _path, ...pathless } = gap;
  assert.deepEqual(verdict({ verdict: "approve", reason: "AC1 met", knownGaps: [pathless, gap, " Audit the enums ", { title: "t", body: "b", line: 3 }, null, {}, [""]] }), {
    verdict: "approve", reason: "AC1 met", knownGaps: [
      gap,
      { path: "", why: "severity: minor\ncategory: testing\ntitle: No enum audit\nwhy: Enums may drift.\nfix: Audit every enum" },
      { path: "", why: "Audit the enums" },
      { path: "", why: "title: t\nbody: b" },
    ],
  });
  for (const bad of ["\"x\"", "{}"])
    assert.throws(() => reviewerVerdict(settle(`{"verdict":"approve","reason":"x","knownGaps":${bad}}`)), /invalid or ambiguous: knownGaps must be a list/, bad);
  assert.throws(() => reviewerVerdict(settle('{"verdict":"approve","reason":"x","followUps":[{"title":"t","body":"b"}]}')), /may not carry/, "follow-ups are gone");
});

test("a verdict may list the criteria it checked as contract criteria, in its own order; a malformed one is rejected", () => {
  const criteria = [{ id: "Fix 1", verdict: "unmet", evidence: "The test is still missing." }, { id: "AC1", verdict: "met", evidence: "Every route has a schema." }, { id: "AC2", verdict: "after-deploy", evidence: "" }];
  assert.deepEqual(verdict({ verdict: "needs_human", reason: "x", criteria }), { verdict: "needs_human", reason: "x", criteria });
  assert.deepEqual(verdict({ verdict: "approve", reason: "x", criteria: [] }), { verdict: "approve", reason: "x" }, "an empty list means none");
  for (const bad of ["{}", "[\"AC1 met\"]", "[{\"id\":\"AC1\",\"verdict\":\"done\",\"evidence\":\"e\"}]", "[{\"id\":\"AC1\",\"verdict\":\"met\",\"evidence\":\"\"}]", "[{\"id\":\"\",\"verdict\":\"met\",\"evidence\":\"e\"}]", "[{\"id\":\"AC1\",\"verdict\":\"met\",\"evidence\":\"e\",\"note\":\"n\"}]"])
    assert.throws(() => reviewerVerdict(settle(`{"verdict":"approve","reason":"x","criteria":${bad}}`)), /invalid or ambiguous: criteri/, bad);
});

test("a card's acceptance criteria are its whole criteria section and every numbered AC line", () => {
  assert.equal(acceptanceCriteria(criteriaCard.body), "- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n- one\n- two\n## Out of scope\n- three"), "- one\n- two");
  assert.equal(acceptanceCriteria("**Done when:** the build passes"), "the build passes");
  assert.equal(acceptanceCriteria("Do it.\n\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them\n  even when long\n\nNotes follow."),
    "AC1: the parser keeps line numbers\nAC2: the prompt quotes them\n  even when long", "standalone AC lines with no heading");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n### API\n- returns 404\n### UI\n- shows an error\n## Context\n- none"),
    "### API\n- returns 404\n### UI\n- shows an error", "nested headings stay in the section");
  assert.equal(acceptanceCriteria("### Acceptance\n1. first\n\nTests:\n- unit\n## Next"), "1. first\n\nTests:\n- unit", "a label under a heading stays in its section");
  assert.equal(acceptanceCriteria("## Goal\nFix it.\n\n- AC3: the retry is capped\n\n## Acceptance criteria\n- AC1: done"), "- AC3: the retry is capped\n\n- AC1: done",
    "an AC line outside the section counts too");
  assert.equal(acceptanceCriteria("Write the template:\n\n```md\n## Acceptance criteria\n- AC1: example\n```\n"), null, "a heading or AC line inside fenced code is an example");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n- returns:\n```json\n{\"ok\": true}\n## not a heading\n```\n- logs it\n## Context"),
    "- returns:\n```json\n{\"ok\": true}\n## not a heading\n```\n- logs it", "a fence inside the section is kept and never ends it");
  assert.equal(acceptanceCriteria("Example:\n````md\n```js\nx\n```\n## Acceptance criteria\nAC1: example only\n````\nThe end."), null,
    "a fence closes only on its own marker, so a four-backtick example may hold a three-backtick one");
  assert.equal(acceptanceCriteria("AC1: returns the error body\n  ```json\n  {\"error\": \"nope\"}\n  ```\nAC2: logs it"),
    "AC1: returns the error body\n  ```json\n  {\"error\": \"nope\"}\n  ```\nAC2: logs it", "an indented fence continues its criterion");
  assert.equal(acceptanceCriteria("AC1: returns\n```json\n{\"a\": 1}\n```\n\nMore prose."), "AC1: returns\n```json\n{\"a\": 1}\n```", "so does a fence right below it");
  assert.equal(acceptanceCriteria("Do the thing.\n\n**Done when** the lane shows the count."), "the lane shows the count.");
  assert.equal(acceptanceCriteria("Do the thing.\n\n- [ ] The count updates\n- [x] The badge hides at zero\n\nNotes."), "- [ ] The count updates\n- [x] The badge hides at zero",
    "an outcome checklist");
  assert.equal(acceptanceCriteria("## Criteria\n- AC1: the badge hides at zero."), "- AC1: the badge hides at zero.");
  const long = Array.from({ length: 300 }, (_, i) => `- AC${i + 1}: route ${i} returns its schema`).join("\n");
  assert.equal(acceptanceCriteria(`## Acceptance criteria\n${long}`), long, "a long section is kept whole");
  assert.equal(acceptanceCriteria(openCard.body), null);
  assert.equal(acceptanceCriteria("Acceptance of this change depends on design."), null, "prose that starts with the word is not a heading");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n\n## Notes\n- n"), null, "an empty section is no criteria");
});

test("criteria sections can repeat, start inline, and end before unrelated labels or checklists", () => {
  assert.equal(acceptanceCriteria("## **Acceptance criteria:** the badge hides"), "the badge hides");
  const body = "    ```md\n    ## Acceptance criteria: example\n## Acceptance criteria (API): Return 404\n## Out of scope\n- [ ] replace auth\nAcceptance criteria (UI):\n- show error\nOut of scope: rewrite UI\nFollow-ups:\n- [ ] audit colors";
  assert.equal(acceptanceCriteria(body), "Return 404\n\n- show error");
  assert.ok(reviewerPrompt({ title: "t", body }, "diff").includes("Acceptance criteria, from the card body:\nReturn 404\n\n- show error\n"));
  assert.equal(acceptanceCriteria("## Out of scope\n- [ ] replace auth\n## Follow-ups\n- [ ] audit colors"), null);
});

test("with acceptance criteria the prompt carries them and sets the bar for request_changes and approve", () => {
  const prompt = reviewerPrompt(criteriaCard, "DIFF");
  assert.match(prompt, /Acceptance criteria, from the card body:\n- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI/);
  // AC1: judge against them and report each.
  assert.match(prompt, /Check each one against the work itself, not only the implementer's report, and record each in "criteria"/);
  assert.match(prompt, /"criteria" has one item for each acceptance criterion/);
  assert.match(prompt, /give the cause of the verdict in one or two sentences, under 300 characters/);
  // AC2: request_changes only for these, approve otherwise.
  assert.match(prompt, /Use request_changes only for one of these, when the implementing agent can fix it without a human decision: an acceptance criterion that is not met, a regression, a broken persona invariant, a failing check, or a bug the diff introduces\. Your requested changes become this card's fix list/);
  assert.match(prompt, /When every acceptance criterion is met and none of those apply, the verdict is approve/);
  // AC3: everything else is a known gap.
  assert.match(prompt, /goes in "knownGaps", a list of findings in the same shape as changes, at most 10 items, never in "changes"/);
  assert.match(prompt, /Each known gap needs severity, category, title, why, fix and path, with an optional line; when a gap is not about one file, its path is the file closest to it\./);
  assert.match(prompt, /Your requested changes become this card's fix list/);
  assert.doesNotMatch(prompt, /missing tests, and changes unrelated to the card/, "a missing test the criteria do not ask for is not a send-back");
  assert.doesNotMatch(prompt, /This is a re-review/, "a first review is not a re-review");

  const standalone = reviewerPrompt({ title: "t", body: "Do it.\n\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them" }, "DIFF");
  assert.match(standalone, /Acceptance criteria, from the card body:\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them/);
  assert.match(standalone, /Use request_changes only for one of these/);
  const fenced = reviewerPrompt({ title: "t", body: "Example:\n```\n## Acceptance criteria\n- AC1: x\n```" }, "DIFF");
  assert.doesNotMatch(fenced, /Acceptance criteria, from the card body|Use request_changes only/, "an example in fenced code does not set the bar");
  const nested = reviewerPrompt({ title: "t", body: "Template:\n````md\n```md\n## Acceptance criteria\n```\n- AC1: x\n````" }, "DIFF");

  assert.doesNotMatch(nested, /Use request_changes only/, "nor does one nested in a longer fence");
  assert.match(reviewerPrompt({ title: "t", body: "**Done when** the lane shows the count." }, "DIFF"), /Acceptance criteria, from the card body:\nthe lane shows the count\./);
  assert.match(reviewerPrompt({ title: "t", body: "- [ ] The count updates" }, "DIFF"), /Acceptance criteria, from the card body:\n- \[ \] The count updates/);
});

test("a re-review checks the frozen fix list, the criteria and reproduced regressions, and nothing else", () => {
  const fixList = [{ path: "a.ts", why: "Add the contract test AC2 requires" }];
  const prompt = reviewerPrompt(criteriaCard, "DIFF", { fixList, previous: { changes: fixList, since: "run `git diff aaa bbb`" } });
  assert.match(prompt, /This is a re-review: the agent reviewer already reviewed an earlier version of this card's work\. That first review's requested changes are the card's fix list, frozen/);
  assert.match(prompt, /The fix list, numbered:\n1\. `a\.ts`: Add the contract test AC2 requires/);
  assert.doesNotMatch(prompt, /The last review sent back these changes too/, "a send-back of the fix list itself is not listed twice");
  assert.match(prompt, /what changed since the last review: run `git diff aaa bbb`\./);
  assert.match(prompt, /judges three things only: the acceptance criteria, the fix list below, and regressions you reproduced/);
  assert.match(prompt, /Use request_changes only for an unmet criterion, an unresolved fix-list item, a regression you reproduced, or a blocker: data loss, or a security or privacy exposure/);
  assert.match(prompt, /"criterion"\|"fixItem"\|"regression": what the change rests on/);
  assert.match(prompt, /Topiary moves any other change to the known gaps, and approves a request_changes left with no changes/);
  assert.match(prompt, /including unchanged code/);
  assert.doesNotMatch(prompt, /a failing check, or a bug the diff introduces|Your requested changes become this card's fix list|followUps/, "neither the first-review bar nor follow-ups apply");

  const latest = reviewerPrompt(criteriaCard, "DIFF", { fixList, previous: { changes: [{ path: "b.ts", why: "Leaks the token" }] } });
  assert.match(latest, /The last review sent back these changes too\. Check whether each is resolved before anything else:\n1\. `b\.ts`: Leaks the token/);
  assert.match(latest, /start from the paths the fix list names and the implementer's report, since the previous review's tree was not recorded/);
  const empty = reviewerPrompt(criteriaCard, "DIFF", { fixList: [], previous: { changes: [], since: "run `git diff aaa bbb`" } });
  assert.match(empty, /The first review requested no changes, so the fix list is empty\./, "an earlier approval still makes it a re-review");
});

test("without acceptance criteria the reviewer keeps main's bar until the fix list is frozen", () => {
  const first = reviewerPrompt(openCard, "DIFF");
  assert.match(first, /Look for correctness regressions, security issues, missing tests, and changes unrelated to the card\./);
  assert.match(first, /Use request_changes for a concrete problem in the code that the implementing agent can fix without a human decision \(a bug, a failing check, a missing test, an unrelated change to drop\)/);
  assert.match(first, /"knownGaps"/, "known gaps need no criteria");
  assert.doesNotMatch(first, /Acceptance criteria, from the card body|re-review/);
  const again = reviewerPrompt(openCard, "DIFF", { fixList: [{ path: "a.ts", why: "fix" }], previous: { changes: [] } });
  assert.match(again, /the acceptance criteria \(the card's stated goal, as it has no explicit acceptance criteria\), the fix list below/);
  assert.match(again, /This is a re-review/);
  assert.doesNotMatch(again, /Use request_changes for a concrete problem/);
});
/** A local board with one reviewed card whose fake reviewer answers with `answer.jsonl` and records each prompt it reads. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reviewer-bar-")), repo = join(dir, "repo"), data = join(dir, "data");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const piBin = join(dir, "fake-pi"), prompts = join(dir, "prompts"), answer = join(dir, "answer.jsonl");
  writeFileSync(piBin, `#!/bin/sh\ncat >> '${prompts}'\nprintf '\\n<<END>>\\n' >> '${prompts}'\ncat '${answer}'\n`); chmodSync(piBin, 0o755);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  // A run is reviewed only when it finishes after auto-review was turned on.
  mock.timers.tick(1000);
  // No send-back hook, so a request_changes verdict is handed to a person, as when a card is out of reruns.
  const integration = new Integration(board, data), auto = new AutoReview(board, integration, piBin);
  const card = board.createCard({ repo, title: criteriaCard.title, body: criteriaCard.body });
  const worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  /** Runs one more attempt of the card to Review, with `text` as its change. */
  const attempt = (text: string) => {
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), `original\n${text}\n`);
    board.recordReport(run.id, "Done.\n\n## Follow-ups\n- Write the changelog entry");
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    return board.getRun(run.id)!;
  };
  const run = attempt("schemas");
  return {
    board, integration, auto, card, run, attempt,
    answer: (value: object | string) => writeFileSync(answer, settle(typeof value === "string" ? value : JSON.stringify(value))),
    prompts: () => readFileSync(prompts, "utf8").split("\n<<END>>\n").filter(Boolean),
    /** The card's known gaps, by title. */
    gaps: () => readFindings(board.getCard(card.id)!.knownGaps).map(item => item.title),
    /** Main moved, say: the review no longer counts and the run waits for another. */
    requeue: (runId = run.id) => { mock.timers.tick(1000); assert.equal(board.requeueAutoReview(card.id, runId), true); },
    close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Runs `body` on a fresh fixture with the clock mocked, and cleans up after. */
async function withFixture(body: (item: ReturnType<typeof fixture>) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00:00.000Z") });
  const item = fixture();
  try { await body(item); }
  finally { item.close(); mock.timers.reset(); }
}

test("requeueing an approved attempt re-reviews it against the empty fix list its approval froze, and known gaps add up", () => withFixture(async item => {
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [{ severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }] });
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(item.run.id)!.state, "approved");
  assert.match(item.prompts()[0], /Acceptance criteria, from the card body:/);
  assert.doesNotMatch(item.prompts()[0], /This is a re-review/);
  assert.deepEqual(item.board.fixList(item.card.id), [], "an approval freezes an empty fix list");
  assert.deepEqual(item.gaps(), ["Audit enums"]);
  const job = item.board.getAutoReviewJob(item.run.id)!;
  assert.ok(job.reviewedBase && job.reviewedTree, "an approval records the work it saw");
  assert.equal(job.approvedTree, job.reviewedTree, "known gaps leave the approved tree intact");

  // Main moves and the approval no longer counts.
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [{ severity: "minor", category: "maintainability", title: "Something new", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }, { severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }] });
  await item.auto.tick();
  const second = item.prompts()[1];
  assert.match(second, /This is a re-review: [^\n]*The first review requested no changes, so the fix list is empty\./);
  assert.match(second, new RegExp(`what changed since the last review: run \`git diff ${job.reviewedTree} ${job.reviewedTree}\``), "it diffs from the tree the approval saw");
  assert.deepEqual(item.gaps(), ["Audit enums", "Something new"], "a repeated gap is recorded once");
}));

test("a request_changes hand-off freezes the fix list and is re-reviewed against it, without counting as a send-back", () => withFixture(async item => {
  const asked = [{ severity: "blocker", category: "testing", title: "No contract test", why: "AC2 asks for one.", fix: "Add the contract test AC2 requires", path: "README.md" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked, knownGaps: [{ severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }] });
  await item.auto.tick();
  const job = item.board.getAutoReviewJob(item.run.id)!;
  assert.equal(job.state, "needs_human");
  assert.equal(job.changes, "", "a hand-off is not a send-back");
  assert.equal(job.approvedTree, "", "saving the reviewed tree does not authorize a merge");
  assert.equal(item.board.reviewerSendBacks(item.card.id), 0, "runs/I2: only send-backs count toward the limit");
  assert.deepEqual(JSON.parse(job.requests), asked);
  assert.deepEqual(item.board.fixList(item.card.id), asked);
  item.requeue();
  item.answer({ verdict: "approve", reason: "Fix list: 1 done. AC1 met; AC2 met" });
  await item.auto.tick();
  const second = item.prompts()[1];
  assert.match(second, /The fix list, numbered:\n1\. Blocker · Testing: No contract test \(`README\.md`\)/);
  assert.doesNotMatch(second, /The last review sent back these changes too/);
  assert.match(second, new RegExp(`git diff ${job.reviewedTree} `));
}));

test("an earlier request stored with a JSON-escaped secret reaches the re-review redacted", () => withFixture(async item => {
  const first = "re-review-secret-first-line", second = "re-review-secret-second-line";
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: [{ severity: "blocker", category: "testing", title: "No contract test", why: "AC2 asks for one.", fix: "Add it", path: "README.md" }] });
  await item.auto.tick();
  // A request and fix list stored before findings were redacted field by field, or before the secret was registered.
  const stored = JSON.stringify([{ path: "README.md", comment: `Stop logging ${first}\n${second}` }]);
  item.board.sqlite.prepare("UPDATE auto_review_jobs SET requests=? WHERE runId=?").run(stored, item.run.id);
  item.board.sqlite.prepare("UPDATE cards SET fixList=? WHERE id=?").run(stored, item.card.id);
  addSecret(`${first}\n${second}`);
  item.requeue();
  item.answer({ verdict: "approve", reason: "Fix list: 1 done. AC1 met; AC2 met" });
  await item.auto.tick();
  const prompt = item.prompts()[1];
  assert.ok(prompt.includes("1. `README.md`: Stop logging [redacted]"), prompt);
  for (const part of [first, second]) assert.ok(!prompt.includes(part), `the prompt holds ${part}`);
  assert.ok(!item.board.getCard(item.card.id)!.fixList.includes(first), "the card shows it redacted too");
}));

test("a failed re-review leaves the last verdict for the next one", () => withFixture(async item => {
  const asked = [{ severity: "blocker", category: "testing", title: "No contract test", why: "AC2 asks for one.", fix: "Add the contract test AC2 requires", path: "README.md" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked, knownGaps: [{ severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }] });
  await item.auto.tick();
  const verdict = item.board.getAutoReviewJob(item.run.id)!;
  item.requeue();
  item.answer("not a verdict");
  await item.auto.tick();
  const failed = item.board.getAutoReviewJob(item.run.id)!;
  assert.match(failed.handoff, /stopped before a verdict/);
  assert.deepEqual([failed.reviewedBase, failed.reviewedTree, failed.requests], [verdict.reviewedBase, verdict.reviewedTree, verdict.requests]);
  assert.deepEqual(item.gaps(), ["Audit enums"], "its known gaps still show");
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met" });
  await item.auto.tick();
  const third = item.prompts()[2];
  assert.match(third, /The fix list, numbered:\n1\. Blocker · Testing: No contract test/);
  assert.match(third, new RegExp(`git diff ${verdict.reviewedTree} `));
}));

test("Review again after an upgrade uses the earlier verdict, not the stopped review's tree", () => withFixture(async item => {
  const asked = [{ severity: "blocker", category: "testing", title: "No contract test", why: "AC2 asks for one.", fix: "Add the contract test AC2 requires", path: "README.md" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked });
  await item.auto.tick();
  const earlier = item.board.getAutoReviewJob(item.run.id)!;
  const next = item.attempt("added the test");
  item.answer("no verdict");
  await item.auto.tick();
  // Before verdict history, even this failure stored the base and tree it inspected.
  const current = item.board.getCard(item.card.id)!;
  const diff = item.integration.reviewSummary(current, false);
  item.board.sqlite.prepare("UPDATE auto_review_jobs SET reviewedBase=?, reviewedTree=? WHERE runId=?").run(diff.base, diff.tree, next.id);
  history(item.board.sqlite);
  await item.integration.reviewAgain(current);
  item.answer({ verdict: "approve", reason: "AC1 and AC2 met" });
  await item.auto.tick();
  const prompt = item.prompts().at(-1)!;
  assert.match(prompt, /The fix list, numbered:\n1\. Blocker · Testing: No contract test/);
  assert.ok(prompt.includes(`git diff ${earlier.reviewedTree} ${diff.tree}`));
  assert.equal(item.board.getAutoReviewJob(next.id)!.approvedTree, diff.tree);
}));

test("an approval whose known gap has no path still approves, and the gap reaches the card as text", () => withFixture(async item => {
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [{ severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum" }] });
  await item.auto.tick();
  const job = item.board.getAutoReviewJob(item.run.id)!;
  assert.equal(job.state, "approved");
  assert.ok(job.approvedTree);
  assert.deepEqual(readFindings(item.board.getCard(item.card.id)!.knownGaps), [
    { path: "", why: "severity: minor\ncategory: maintainability\ntitle: Audit enums\nwhy: Enums may drift.\nfix: Check every enum" },
  ]);
}));

test("a secret with edge whitespace in a malformed known gap is redacted before the gap is trimmed", () => withFixture(async item => {
  const material = "MIIEunparsedGapKeyMaterial0123", secret = `-----BEGIN PRIVATE KEY-----\n${material}\n-----END PRIVATE KEY-----\n`;
  addSecret(secret);
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", knownGaps: [
    { severity: "minor", category: "security", title: "Key in a fixture", why: "The fixture holds a key.", fix: secret },
    secret,
  ] });
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(item.run.id)!.state, "approved");
  const stored = (item.board.sqlite.prepare("SELECT knownGaps FROM cards WHERE id=?").get(item.card.id) as { knownGaps: string }).knownGaps;
  assert.deepEqual(readFindings(stored).map(gap => gap.why), [
    "severity: minor\ncategory: security\ntitle: Key in a fixture\nwhy: The fixture holds a key.\nfix: [redacted]",
    "[redacted]",
  ]);
  const body = pullRequestBody("Body", { id: item.card.id, idempotencyKey: null, knownGaps: stored }, { output: "" });
  assert.match(body, /\[redacted\]/);
  for (const text of [stored, item.board.getCard(item.card.id)!.knownGaps, body]) assert.ok(!text.includes(material), text);
}));

test("human checks and a reproduced regression's check are redacted before they are trimmed", () => {
  const material = "MIIEhumanCheckKeyMaterial0123", secret = `-----BEGIN PRIVATE KEY-----\n${material}\n-----END PRIVATE KEY-----\n`;
  addSecret(secret);
  const change = { severity: "major", category: "bug", title: "Regressed", why: "It broke.", fix: "Fix it", path: "a.ts", regression: { check: secret, onCard: "fail", onMain: "pass" } };
  const result = verdict({ verdict: "request_changes", reason: "x", humanChecks: [secret], changes: [change] });
  assert.deepEqual(result.humanChecks, ["[redacted]"]);
  assert.match(result.changes![0].why, /Reproduced: `\[redacted\]` fails/);
  assert.ok(!JSON.stringify(result).includes(material));
});

test("without criteria a reviewer may record known gaps too", () => withFixture(async item => {
  item.board.updateCard(item.card.id, { repo: item.card.repo, ...openCard });
  item.answer({ verdict: "approve", reason: "done", knownGaps: [{ severity: "minor", category: "maintainability", title: "Audit enums", why: "Enums may drift.", fix: "Check every enum", path: "README.md" }] });
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(item.run.id)!.state, "approved");
  assert.deepEqual(item.gaps(), ["Audit enums"]);
}));

test("a failed re-review and separate human requests do not erase a legacy send-back", () => withFixture(async item => {
  // A send-back stored before findings had a severity: its comment reaches the re-review as why.
  item.board.beginAutoReview(item.card.id, item.run.id);
  item.board.finishAutoReview(item.run.id, "needs_human", "Sent back to the implementer: bug", "");
  const legacy = JSON.stringify([{ path: "README.md", comment: "Check the contract" }]);
  item.board.sqlite.prepare("UPDATE auto_review_jobs SET changes=? WHERE runId=?").run(legacy, item.run.id);
  history(item.board.sqlite);
  // The fix-list migration freezes an older card's earliest send-back as its fix list.
  item.board.sqlite.prepare("UPDATE cards SET fixList=? WHERE id=?").run(legacy, item.card.id);
  item.requeue();
  item.answer("not a verdict");
  await item.auto.tick();
  assert.equal(item.board.reviewerSendBacks(item.card.id), 1);
  item.board.addReviewComment(item.card.id, item.run.id, "fp", "", 0, "context", "", "Separate human feedback");
  item.board.requestChanges(item.card.id, item.run.id, "fp");
  mock.timers.tick(1000);
  item.attempt("fix");
  item.answer({ verdict: "approve", reason: "done" });
  await item.auto.tick();
  assert.ok(item.prompts().at(-1)!.includes("The fix list, numbered:\n1. `README.md`: Check the contract"));
}));

test("a legacy card's earliest send-back is its fix list, and a later approval adds nothing to check", () => withFixture(async item => {
  item.board.beginAutoReview(item.card.id, item.run.id);
  item.board.finishAutoReview(item.run.id, "needs_human", "Sent back", "");
  const legacy = JSON.stringify([{ path: "a", comment: "old request" }]);
  item.board.sqlite.prepare("UPDATE auto_review_jobs SET changes=? WHERE runId=?").run(legacy, item.run.id);
  const second = item.attempt("fix");
  item.board.beginAutoReview(item.card.id, second.id);
  item.board.finishAutoReview(second.id, "approved", "done", "", undefined, "", { work: `${second.id}:tree:base` });
  history(item.board.sqlite);
  item.board.sqlite.prepare("UPDATE cards SET fixList=? WHERE id=?").run(legacy, item.card.id);
  const saved = item.board.getAutoReviewJob(second.id)!;
  assert.deepEqual([saved.reviewedTree, saved.reviewedBase, saved.requests], ["tree", "base", "[]"]);
  item.board.sqlite.prepare("UPDATE auto_review_jobs SET reviewedTree='',reviewedBase='' WHERE runId=?").run(second.id);
  item.requeue(second.id);
  item.answer({ verdict: "approve", reason: "done" });
  await item.auto.tick();
  assert.match(item.prompts()[0], /The fix list, numbered:\n1\. `a`: old request/);
  assert.doesNotMatch(item.prompts()[0], /The last review sent back/, "the approval asked for nothing");
}));

test("the legacy hand-off keeps its snapshot and full requests even when details were truncated", () => withFixture(async item => {
  item.board.beginAutoReview(item.card.id, item.run.id);
  item.board.finishAutoReview(item.run.id, "needs_human", "Agent requested changes: reason [{", "", undefined,
    "The agent reviewer asked for changes, and the card is out of reruns:\n\nreason\n\n- `one.ts:3`: fix this\ncontinued\n- `two.ts`: and this", { reviewedWork: JSON.stringify({ base: "b", tree: "t", text: "description" }) });
  history(item.board.sqlite);
  const saved = item.board.getAutoReviewJob(item.run.id)!;
  assert.deepEqual([saved.reviewedBase, saved.reviewedTree, saved.changes], ["b", "t", ""]);
  assert.deepEqual(JSON.parse(saved.requests), [{ path: "one.ts", line: 3, comment: "fix this\ncontinued" }, { path: "two.ts", comment: "and this" }]);
}));

test("a hand-off kept for a later attempt carries its verdict to that attempt's next review", () => withFixture(async item => {
  const asked = [{ severity: "blocker", category: "testing", title: "No contract test", why: "AC2 asks for one.", fix: "Add the contract test AC2 requires", path: "README.md" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked });
  await item.auto.tick();
  const first = item.board.getAutoReviewJob(item.run.id)!;
  mock.timers.tick(1000);
  const second = item.attempt("schemas and the contract test");
  assert.equal(item.board.keepAutoReview(item.card.id, second.id, item.run.id, "fingerprint"), true);
  const copied = item.board.getAutoReviewJob(second.id)!;
  assert.deepEqual([copied.reviewedBase, copied.reviewedTree, copied.requests], [first.reviewedBase, first.reviewedTree, first.requests]);
  item.requeue(second.id);
  item.answer({ verdict: "approve", reason: "Fix list: 1 done. AC1 met; AC2 met" });
  await item.auto.tick();
  const prompt = item.prompts()[1];
  assert.match(prompt, /The fix list, numbered:\n1\. Blocker · Testing: No contract test/);
  assert.match(prompt, new RegExp(`git diff ${first.reviewedTree} `), "it diffs from the work the kept hand-off judged");
}));

test("the card's fix list freezes once, and its known gaps add up, each once, redacted", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reviewer-bar-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const card = board.createCard({ repo: board.addRepo(join(dir, "repo")).repo, title: criteriaCard.title, body: criteriaCard.body });
    const finding = { severity: "major" as const, category: "bug" as const, title: "Drops lines", why: "The parser drops line numbers.", fix: "Keep them", path: "a.ts" };
    assert.equal(board.fixList(card.id), null, "no fix list before a verdict");
    board.recordReviewScope(card.id, { fixList: [] });
    assert.deepEqual(board.fixList(card.id), [], "a first review that asked for nothing freezes an empty list");
    board.recordReviewScope(card.id, { fixList: [finding] });
    assert.deepEqual(board.fixList(card.id), [], "a later review never changes it");
    const secret = "fix-list-secret-value";
    addSecret(secret);
    const gap = { ...finding, severity: "minor" as const, title: "Audit enums", why: `Logs ${secret}` };
    board.recordReviewScope(card.id, { knownGaps: [gap] });
    board.recordReviewScope(card.id, { knownGaps: [{ ...gap, why: `Logs ${secret}` }, { ...finding, severity: "blocker" }] });
    const gaps = readFindings(board.getCard(card.id)!.knownGaps);
    assert.deepEqual(gaps.map(item => `${item.severity} ${item.title}`), ["blocker Drops lines", "minor Audit enums"], "each once, blockers first");
    assert.equal(gaps[1].why, "Logs [redacted]");
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a verdict whose context cannot be stored does not publish approval", () => withFixture(async item => {
  const { board, card, run } = item;
  board.beginAutoReview(card.id, run.id);
  board.sqlite.exec("CREATE TRIGGER refuse_context BEFORE UPDATE OF requests ON auto_review_jobs BEGIN SELECT RAISE(ABORT, 'context refused'); END");
  assert.throws(() => board.finishAutoReview(run.id, "approved", "done", "", undefined, "", { approvedTree: "tree", verdict: { verdict: "approve", reason: "done", reviewed: { base: "base", tree: "tree" } } }), /context refused/);
  const job = board.getAutoReviewJob(run.id)!;
  assert.deepEqual([job.state, job.approvedTree, job.finishedAt], ["running", "", null]);
}));

test("checks for a person exclude what CI, the merge queue, or an agent can confirm, since they hold the merge", () => {
  const prompt = reviewerPrompt(openCard, "DIFF");
  assert.match(prompt, /humanChecks.*only for what needs a person's eyes or judgement/);
  assert.match(prompt, /leave out anything CI or a merge queue already enforces/);
  assert.match(prompt, /and anything you can confirm with the tools and access you have/);
});
