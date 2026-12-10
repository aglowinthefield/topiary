import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, migrations } from "../server/migrate.js";
import { AutoReview, acceptanceCriteria, namesCriterion, nonGoals, reviewerPrompt, reviewerVerdict, sendBackReason } from "../server/auto-review.js";
import { Integration } from "../server/integration.js";
import { Worker } from "../server/worker.js";
import { pullRequestBody, withKnownGaps } from "../server/pr-draft.js";
import { readFindings, type Finding } from "../shared/findings.js";
import { approve, fixture, reviewedCard, waitForRun, type Fixture } from "./github-pr-fixture.js";
import { syncKnownGaps } from "../server/github.js";

// A card's first agent review freezes its fix list; re-reviews check that list, the criteria and reproduced
// regressions, and every other finding is a known gap, listed on the card and in its pull request.

const body = `Cache lookups by key.

## Acceptance criteria
- AC1: a lookup returns the cached value
- AC2: a miss loads the value once

## Non-goals
- Lookups racing the 30 s expiry; a late resolve may load twice.`;

const settle = (verdict: object) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const finding = (title: string, extra: object = {}) => ({ severity: "minor", category: "bug", title, why: `${title}, found this round.`, fix: "Fix it", path: "cache.ts", ...extra });
/** A re-review of `body` with a two-item fix list, and its first review. */
const reReview = (verdict: object) => reviewerVerdict(settle(verdict), { body, fixList: 2 });
const firstReview = (verdict: object) => reviewerVerdict(settle(verdict), { body, fixList: null });
const titles = (findings?: { title?: string }[]) => (findings ?? []).map(item => item.title);
const reproduced = { check: "npm test -- cache", onCard: "fail", onMain: "pass" };

test("a re-review's new minor finding is a known gap, and a request_changes left with none is an approval that keeps its checks", () => {
  const verdict = reReview({ verdict: "request_changes", reason: "Fix list: 1 done; 2 done.", changes: [finding("Bind limit at 65,534 rows")], humanChecks: ["Try a cold cache"] });
  assert.equal(verdict.verdict, "approve");
  assert.equal(verdict.changes, undefined);
  assert.deepEqual(verdict.humanChecks, ["Try a cold cache"]);
  assert.deepEqual(titles(verdict.knownGaps), ["Bind limit at 65,534 rows"]);
  assert.match(verdict.reason, /^Fix list: 1 done; 2 done\.\n\nTopiary moved 1 requested change to the known gaps: [^\n]*on a re-review a change must also name an acceptance criterion or fix-list item, show a reproduced regression, or be a blocker\. With none left, the verdict is approve\.$/);
  assert.deepEqual(reReview({ verdict: "request_changes", reason: "x", changes: [finding("Major", { severity: "major" })] }).verdict, "approve", "major is below blocker too");
});

test("a re-review keeps a new blocker, and a change whose regression check fails on the card's tree and passes on main", () => {
  const verdict = reReview({ verdict: "request_changes", reason: "x", changes: [
    finding("Deletes the cache file", { severity: "blocker", category: "security" }),
    finding("Lookup now throws on a miss", { regression: reproduced }),
    finding("Non-ASCII multipart field names"),
  ] });
  assert.equal(verdict.verdict, "request_changes");
  assert.deepEqual(titles(verdict.changes), ["Deletes the cache file", "Lookup now throws on a miss"]);
  assert.deepEqual(titles(verdict.knownGaps), ["Non-ASCII multipart field names"]);
  assert.deepEqual(Object.keys(verdict.changes![1]).sort(), ["category", "fix", "path", "severity", "title", "why"], "a stored change is a plain contract finding");
  assert.match(verdict.changes![1].why, /\n\nReproduced: `npm test -- cache` fails on the card's tree and passes on main\.$/);
});

test("a regression claim that was not reproduced is no basis: its change is a known gap", () => {
  for (const claim of [{ ...reproduced, onCard: "pass" }, { ...reproduced, onMain: "fail" }, { ...reproduced, onCard: "pass", onMain: "fail" }]) {
    const verdict = reReview({ verdict: "request_changes", reason: "x", changes: [finding("Maybe slower", { regression: claim })] });
    assert.deepEqual([verdict.verdict, titles(verdict.knownGaps)], ["approve", ["Maybe slower"]], JSON.stringify(claim));
  }
  for (const bad of ["Not reproduced on main or the card tree.", { check: "x", onCard: "broken", onMain: "pass" }, { check: " ", onCard: "fail", onMain: "pass" }, { ...reproduced, note: "x" }])
    assert.throws(() => reReview({ verdict: "request_changes", reason: "x", changes: [finding("t", { regression: bad })] }), /malformed basis/, JSON.stringify(bad));
});

test("a re-review keeps an unresolved fix-list item, but not a number past the list's end", () => {
  const verdict = reReview({ verdict: "request_changes", reason: "Fix list: 1 done; 2 not done.", changes: [finding("Still no test", { fixItem: 2 }), finding("Item three", { fixItem: 3 })] });
  assert.deepEqual([verdict.verdict, titles(verdict.changes), titles(verdict.knownGaps)], ["request_changes", ["Still no test"], ["Item three"]]);
});

test("a re-review keeps a change that names a criterion by id or by quote, a whole short one included, never a Non-goal", () => {
  const verdict = reReview({ verdict: "request_changes", reason: "AC2 not met", changes: [
    finding("Loads twice", { criterion: "AC2" }),
    finding("Returns stale", { criterion: "a lookup returns the cached value" }),
    finding("Unknown id", { criterion: "AC7" }),
    finding("Expiry race", { criterion: "Lookups racing the 30 s expiry" }),
  ] });
  assert.deepEqual(titles(verdict.changes), ["Loads twice", "Returns stale"]);
  assert.deepEqual(titles(verdict.knownGaps), ["Unknown id", "Expiry race"]);
  const ads = "## Acceptance criteria\n- No ads\n- The page loads in under a second";
  const short = reviewerVerdict(settle({ verdict: "request_changes", reason: "No ads is not met", changes: [finding("Shows a banner ad", { criterion: "No ads" })] }), { body: ads, fixList: 0 });
  assert.deepEqual([short.verdict, titles(short.changes)], ["request_changes", ["Shows a banner ad"]], "a whole criterion counts however short");
  assert.equal(namesCriterion(ads, "**no  ads**"), true, "compared without case, emphasis or extra space");
  assert.equal(namesCriterion(ads, "ads"), false, "a short fragment is not a quote");
  assert.equal(namesCriterion(body, "AC1 (the lookup)"), true, "an id may lead a longer citation");
  // An example in the criteria section defines nothing: neither its ids nor its text are criteria.
  const fenced = "## Acceptance criteria\n- AC1: returns 404\n\nExample:\n```md\n- AC99: a lookup retries forever on a miss\n```";
  const example = reviewerVerdict(settle({ verdict: "request_changes", reason: "x", changes: [finding("Retries", { criterion: "AC99" }), finding("Loops", { criterion: "a lookup retries forever on a miss" })] }), { body: fenced, fixList: 0 });
  assert.deepEqual([example.verdict, titles(example.knownGaps)], ["approve", ["Retries", "Loops"]]);
  assert.equal(namesCriterion(fenced, "AC1"), true);
  assert.equal(namesCriterion("## Acceptance criteria\n- returns 404, unlike AC5 did", "AC5"), false, "an id mentioned in prose is no label");
  assert.equal(namesCriterion("## Acceptance criteria\n- AC10: x", "AC1"), false, "AC1 is not AC10");
  assert.equal(namesCriterion("Make the button blue.\n\n## Non-goals\n- dark mode", "Make the button blue"), true, "without criteria the stated goal counts");
  assert.equal(namesCriterion("Make the button blue.\n\n## Non-goals\n- dark mode support", "dark mode support"), false);
  // Markdown blocks decide: a nested item is a criterion, a quoted or fenced example inside a blockquote is not.
  const blocks = "## Acceptance criteria\n- AC1: returns 404\n    - AC2: a deleted card returns 410\n\n> Example:\n> ```md\n> - AC8: a lookup retries forever on a miss\n> ```\n> a lookup loads twice on a miss";
  const cited = reviewerVerdict(settle({ verdict: "request_changes", reason: "x", changes: [
    finding("Deleted card is 404", { criterion: "AC2" }),
    finding("Returns 404 for gone", { criterion: "a deleted card returns 410" }),
    finding("Retries", { criterion: "AC8" }),
    finding("Loops", { criterion: "a lookup retries forever on a miss" }),
    finding("Loads twice", { criterion: "a lookup loads twice on a miss" }),
  ] }), { body: blocks, fixList: 0 });
  assert.deepEqual([titles(cited.changes), titles(cited.knownGaps)], [["Deleted card is 404", "Returns 404 for gone"], ["Retries", "Loops", "Loads twice"]]);
});

test("a change that cites a Non-goal is a known gap on any review, so it never joins the fix list or sends a card back", () => {
  const nonGoal = { nonGoal: "Lookups racing the 30 s expiry; a late resolve may load twice." };
  const first = firstReview({ verdict: "request_changes", reason: "x", changes: [finding("Expiry race", { ...nonGoal, severity: "blocker" }), finding("Loads twice on a miss")] });
  assert.deepEqual([first.verdict, titles(first.changes), titles(first.knownGaps)], ["request_changes", ["Loads twice on a miss"], ["Expiry race"]], "the first review's fix list leaves it out");
  const again = reReview({ verdict: "request_changes", reason: "x", changes: [finding("Expiry race", { ...nonGoal, criterion: "AC2", fixItem: 1, regression: reproduced, severity: "blocker" })] });
  assert.deepEqual([again.verdict, titles(again.knownGaps)], ["approve", ["Expiry race"]], "a Non-goal outranks every other basis");
  // A criterion citation that matches only a Non-goal is the same: by quote, or by an id defined only under a nested
  // heading inside the Non-goals.
  const viaCriterion = firstReview({ verdict: "request_changes", reason: "x", changes: [finding("Expiry race", { criterion: "Lookups racing the 30 s expiry" }), finding("Loads twice on a miss", { criterion: "AC2" })] });
  assert.deepEqual([titles(viaCriterion.changes), titles(viaCriterion.knownGaps)], [["Loads twice on a miss"], ["Expiry race"]]);
  const nested = "Do it.\n\n## Acceptance criteria\n- AC1: returns 404\n\n## Non-goals\n### Acceptance criteria\n- AC9: retries forever";
  for (const fixList of [null, 1]) {
    const verdict = reviewerVerdict(settle({ verdict: "request_changes", reason: "x", changes: [finding("Retries", { criterion: "AC9", severity: "blocker" })] }), { body: nested, fixList });
    assert.deepEqual([verdict.verdict, titles(verdict.knownGaps)], ["approve", ["Retries"]], `fixList ${fixList}`);
  }
  // A nested Non-goal item is a Non-goal too, cited either way, so the first review's fix list leaves it out.
  const nestedItem = "Do it.\n\n## Acceptance criteria\n- AC1: returns 404\n\n## Non-goals\n- Faults:\n    - a Redis partition while Postgres is up";
  const viaNested = reviewerVerdict(settle({ verdict: "request_changes", reason: "x", changes: [
    finding("Partition", { nonGoal: "a Redis partition while Postgres is up" }),
    finding("Partition again", { criterion: "a Redis partition while Postgres is up" }),
    finding("Not 404", { criterion: "AC1" }),
  ] }), { body: nestedItem, fixList: null });
  assert.deepEqual([titles(viaNested.changes), titles(viaNested.knownGaps)], [["Not 404"], ["Partition", "Partition again"]]);
  const unknown = firstReview({ verdict: "request_changes", reason: "x", changes: [finding("Other", { nonGoal: "Something the card never said" })] });
  assert.deepEqual(titles(unknown.changes), ["Other"], "a citation that quotes no Non-goal changes nothing");
});

test("a card's Non-goals are never criteria, even under a nested criteria heading, and the reviewer is told their findings are known gaps", () => {
  assert.equal(acceptanceCriteria(body), "- AC1: a lookup returns the cached value\n- AC2: a miss loads the value once");
  assert.equal(nonGoals(body), "- Lookups racing the 30 s expiry; a late resolve may load twice.");
  const nested = "Do it.\n\n## Non-goals\n### Acceptance criteria\n- AC9: retries forever\n## Acceptance criteria\n- AC1: returns 404";
  assert.equal(acceptanceCriteria(nested), "- AC1: returns 404");
  assert.equal(nonGoals(nested), "### Acceptance criteria\n- AC9: retries forever");
  assert.equal(namesCriterion(nested, "AC9"), false);
  assert.equal(nonGoals("## Non-goals\n- a\n## Context\n- c\n## Non-goals\n- b"), "- a\n- b", "every Non-goals section counts");
  assert.equal(nonGoals("```md\n## Non-goals\n- x\n```"), null, "a heading in fenced code is an example");
  for (const prompt of [reviewerPrompt({ title: "Cache", body }, "DIFF"), reviewerPrompt({ title: "Cache", body }, "DIFF", { fixList: [] })]) {
    assert.match(prompt, /Non-goals, from the card body: the cases and faults this behaviour does not attempt\. A finding that needs one of them is a known gap, never a change, whatever its severity: [^\n]*"nonGoal"[^\n]*:\n- Lookups racing the 30 s expiry/);
    assert.match(prompt, /"nonGoal": optional, a quote of the Non-goal the change needs/);
  }
});

test("a first review's changes all stand and become the fix list; their basis fields are dropped", () => {
  const verdict = firstReview({ verdict: "request_changes", reason: "AC2 not met", changes: [finding("Minor polish"), finding("Loads twice", { criterion: "AC2" })] });
  assert.deepEqual([verdict.verdict, titles(verdict.changes), verdict.knownGaps], ["request_changes", ["Minor polish", "Loads twice"], undefined]);
  assert.ok(verdict.changes!.every(item => !("criterion" in item)));
  for (const bad of [{ criterion: "" }, { fixItem: 0 }, { fixItem: "1" }, { nonGoal: 3 }])
    assert.throws(() => reReview({ verdict: "request_changes", reason: "x", changes: [finding("t", bad)] }), /malformed basis/, JSON.stringify(bad));
});

test("the pull request body lists the card's known gaps, and an update replaces only the section above the card's footer", () => {
  const gaps = JSON.stringify([finding("Bind limit"), { path: "", why: "Audit enums\nCheck every enum" }]);
  const opened = pullRequestBody("What changed.", { id: "card", idempotencyKey: null, knownGaps: gaps }, { output: "" });
  assert.match(opened, /^What changed\.\n\n<!-- topiary-known-gaps -->\n## Known gaps\n\nThe agent reviewer found these, and this card does not fix them:\n\n1\. Minor · Bug: Bind limit \(`cache\.ts`\)\n {3}Bind limit, found this round\.\n {3}Fix: Fix it\n2\. Audit enums\n {3}Check every enum\n<!-- \/topiary-known-gaps -->\n\n---\n\nOpened by Topiary for card `card`\.$/);
  assert.equal(pullRequestBody("What changed.", { id: "card", idempotencyKey: null }, { output: "" }), "What changed.\n\n---\n\nOpened by Topiary for card `card`.", "no gaps, no section");
  const card = (list: object[]) => ({ id: "card", knownGaps: JSON.stringify(list) });
  const more = card([finding("Bind limit"), finding("Expiry race")]);
  /** The edited body, failing when withKnownGaps finds it current or refuses it. */
  const edited = (text: string, gaps: ReturnType<typeof card>) => {
    const edit = withKnownGaps(text, gaps);
    assert.ok("body" in edit, JSON.stringify(edit));
    return edit.body;
  };
  const updated = edited(`${opened}\n\nEdited by a person.`, more);
  assert.match(updated, /2\. Minor · Bug: Expiry race/);
  assert.equal(updated.match(/## Known gaps/g)?.length, 1);
  assert.match(updated, /^What changed\.\n\n<!-- topiary-known-gaps -->[\s\S]*Opened by Topiary for card `card`\.\n\nEdited by a person\.$/, "the rest of the body is kept");
  assert.deepEqual(withKnownGaps(updated, more), { current: true }, "an unchanged section is not edited");
  assert.match(edited("Hand-written.\n\n---\n\nOpened by Topiary for card `card`.", more), /^Hand-written\.\n\n<!-- topiary-known-gaps -->[\s\S]*<!-- \/topiary-known-gaps -->\n\n---\n\nOpened by Topiary/, "added above the footer");

  // A fenced example of the markers above the section is left alone.
  const example = "How the section looks:\n\n```md\n<!-- topiary-known-gaps -->\n## Known gaps\nexample\n<!-- /topiary-known-gaps -->\n```";
  const withExample = edited(updated.replace("What changed.", `What changed.\n\n${example}`), card([finding("Expiry race")]));
  assert.ok(withExample.includes(example));
  assert.doesNotMatch(withExample, /Bind limit/, "the generated section is the one replaced");
  // A marker pair a person wrote after the footer is theirs, text inside it included.
  const appended = `${updated}\n\n<!-- topiary-known-gaps -->\nA person's notes on the gaps.\n<!-- /topiary-known-gaps -->`;
  const afterFooter = edited(appended, card([finding("Expiry race")]));
  assert.ok(afterFooter.endsWith("<!-- topiary-known-gaps -->\nA person's notes on the gaps.\n<!-- /topiary-known-gaps -->"));
  assert.doesNotMatch(afterFooter, /Bind limit/);
  // Inline triple backticks open no fence, so the section after them is still found and replaced, not duplicated.
  const inline = edited(updated.replace("What changed.", "What changed.\n```npm test``` passes."), card([finding("Expiry race")]));
  assert.equal(inline.match(/<!-- topiary-known-gaps -->/g)?.length, 1);
  assert.doesNotMatch(inline, /Bind limit/);
  // Without this card's footer Topiary can't tell its own text, so it changes nothing.
  assert.ok("refused" in withKnownGaps("A person rewrote the whole body.", more));
  assert.ok("refused" in withKnownGaps(opened.replace("`card`", "`other`"), more), "another card's footer");
  assert.ok("refused" in withKnownGaps(`\`\`\`\n${opened}\n\`\`\``, more), "a footer inside fenced code");
  // A person's notes between markers above the footer are not Topiary's section, so they are refused, not replaced.
  const notes = "What changed.\n\n<!-- topiary-known-gaps -->\nA person's notes.\n<!-- /topiary-known-gaps -->\n\n---\n\nOpened by Topiary for card `card`.";
  assert.ok("refused" in withKnownGaps(notes, more), "notes between markers");
  // A generated section that is not directly above the footer, or a second one, is ambiguous.
  assert.ok("refused" in withKnownGaps(updated.replace("\n\n---\n\nOpened", "\n\nA person's line.\n\n---\n\nOpened"), more), "section moved up");
  const section = opened.slice(opened.indexOf("<!-- topiary-known-gaps -->"), opened.indexOf("<!-- /topiary-known-gaps -->") + 28);
  assert.ok("refused" in withKnownGaps(`${section}\n\n${opened}`, more), "two generated sections");
});

/** A reviewer that records its prompt and answers `verdict`. */
function reviewer(f: Fixture, name: string, verdict: object) {
  const bin = join(f.dir, name);
  writeFileSync(bin, `#!/bin/sh\ncat > '${bin}.prompt'\ncat <<'EVENTS'\n${settle(verdict)}EVENTS\n`);
  chmodSync(bin, 0o755);
  return { bin, prompt: () => readFileSync(`${bin}.prompt`, "utf8") };
}

test("after both send-backs, a third request hands off, an attempt a person starts gets the frozen fix list, and its re-review checks it", async () => {
  const f = fixture(undefined, "github-pr");
  try {
    f.board.setReviewerSendBackLimit(f.repoBoard.id, 2);
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was turned on. */ }
    const card = f.board.createCard({ title: "Cache lookups", body, repo: f.repo });
    f.board.setStatus(card.id, "ready");
    await waitForRun(f.board, new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!).id);
    const integration = new Integration(f.board, f.data);
    const promptFile = join(f.dir, "implementer.prompt"), implementer = join(f.dir, "implementer-pi");
    writeFileSync(implementer, `#!/bin/sh\nprintf '%s\\n' "$@" > '${promptFile}'\necho "loads once" > feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(implementer, 0o755);
    const worker = new Worker(f.board, f.data, implementer);
    const sentBack: string[] = [];
    /** One agent review with the send-back hook on; resolves once any attempt it started reaches Review. */
    const review = async (name: string, verdict: object) => {
      const bin = reviewer(f, name, verdict);
      const before = sentBack.length;
      await new AutoReview(f.board, integration, bin.bin, latest => { sentBack.push(latest.id); return worker.start(latest, { kind: "send-back", why: sendBackReason }); }).tick();
      if (sentBack.length > before) await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
      return bin;
    };
    const frozen = finding("Loads twice on a miss", { severity: "major" });
    await review("first-pi", { verdict: "request_changes", reason: "AC2 not met", changes: [frozen], knownGaps: [finding("Audit expiry")] });
    assert.deepEqual(titles(f.board.fixList(card.id)!), ["Loads twice on a miss"]);
    const second = await review("second-pi", { verdict: "request_changes", reason: "Fix list: 1 not done.", changes: [{ ...frozen, fixItem: 1 }] });
    assert.match(second.prompt(), /The fix list, numbered:\n1\. Major · Bug: Loads twice on a miss/);
    assert.equal(sentBack.length, 2);
    assert.equal(f.board.reviewerSendBacks(card.id), 2);
    // The cap: the third request goes to a person without calling the hook.
    await review("third-pi", { verdict: "request_changes", reason: "Fix list: 1 still not done.", changes: [{ ...frozen, fixItem: 1 }] });
    assert.equal(sentBack.length, 2, "no third send-back");
    const handedOff = f.board.getAutoReviewJob(f.board.listRuns(card.id)[0].id)!;
    assert.deepEqual([handedOff.state, handedOff.changes], ["needs_human", ""]);

    // A person runs it again by hand: no send-back hands the changes over, so the frozen fix list does.
    writeFileSync(promptFile, "");
    const run = worker.start(f.board.getCard(card.id)!, { kind: "person" });
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    assert.match(readFileSync(promptFile, "utf8"), /This card has a fix list: the changes the agent reviewer's first review of it asked for\. They are part of the card's scope like its acceptance criteria[^\n]*\n\n1\. Major · Bug: Loads twice on a miss \(`cache\.ts`\)/);

    // The re-review checks the fix list and finds one new minor problem, which Topiary records as a known gap.
    const fourth = await review("fourth-pi", { verdict: "request_changes", reason: "Fix list: 1 done. AC1 met; AC2 met.", changes: [finding("Non-ASCII field names")], humanChecks: ["Load a cold cache"] });
    assert.match(fourth.prompt(), /The fix list, numbered:\n1\. Major · Bug: Loads twice on a miss/);
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.deepEqual([job.state, job.verdict, JSON.parse(job.humanChecks)], ["approved", "approve", ["Load a cold cache"]]);
    assert.deepEqual(titles(f.board.fixList(card.id)!), ["Loads twice on a miss"], "the fix list stays frozen");
    assert.deepEqual(titles(readFindings(f.board.getCard(card.id)!.knownGaps)), ["Audit expiry", "Non-ASCII field names"]);
    assert.deepEqual(f.board.listCards(f.repo).map(item => item.id), [card.id], "no follow-up card is made");

    await approve(f, card.id);
    assert.match(f.prs()[0].body, /## Known gaps\n\nThe agent reviewer found these, and this card does not fix them:\n\n1\. Minor · Bug: Audit expiry[\s\S]*2\. Minor · Bug: Non-ASCII field names[\s\S]*\n\n---\n\nOpened by Topiary for card/);
    assert.equal(f.board.knownGapsPending(card.id), 0, "the new body lists them");

    // A review that records a gap and pushes nothing: the next sync brings the open pull request's body up to date.
    f.board.recordReviewScope(card.id, { knownGaps: [finding("Expiry race", { category: "performance" }) as Finding] });
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.prs()[0].body, /3\. Minor · Performance: Expiry race/);
    assert.equal(f.board.knownGapsPending(card.id), 0);
    // A failed edit leaves the card due, and the next sync retries it.
    writeFileSync(join(f.ghDir, "edit-error"), "");
    f.board.recordReviewScope(card.id, { knownGaps: [finding("Bind limit") as Finding] });
    await f.sync.syncBoard(f.repoBoard.id);
    assert.doesNotMatch(f.prs()[0].body, /Bind limit/);
    assert.ok(f.board.knownGapsPending(card.id) > 0, "still due after the failure");
    rmSync(join(f.ghDir, "edit-error"));
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.prs()[0].body, /Minor · Bug: Bind limit/);
    assert.equal(f.prs()[0].body.match(/## Known gaps/g)?.length, 1);
    assert.equal(f.board.knownGapsPending(card.id), 0);
    // A person removes the footer: nothing is edited and the gaps stay due, then restoring it publishes them.
    const full = f.prs()[0].body, footer = full.slice(full.lastIndexOf("\n\n---\n\nOpened by Topiary"));
    f.setPrs([{ ...f.prs()[0], body: full.replace(footer, "") }]);
    f.board.recordReviewScope(card.id, { knownGaps: [finding("Cold start") as Finding] });
    await f.sync.syncBoard(f.repoBoard.id);
    assert.doesNotMatch(f.prs()[0].body, /Cold start/);
    assert.ok(f.board.knownGapsPending(card.id) > 0, "still due while the footer is gone");
    f.setPrs([{ ...f.prs()[0], body: `${f.prs()[0].body}${footer}` }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.prs()[0].body, /Minor · Bug: Cold start/);
    assert.equal(f.board.knownGapsPending(card.id), 0);
  } finally { f.cleanup(); }
});

test("known gaps reach only the card's own open pull request, and overlapping refreshes leave the latest gaps published", async () => {
  const f = fixture(undefined, "github-pr");
  try {
    const card = await reviewedCard(f, "Cache lookups");
    await approve(f, card.id);
    const own = f.prs()[0];
    assert.equal(own.headRefName, `topiary/${card.id}`);
    // Another repository has its own pull request 100, from another branch.
    f.setPrs([{ ...own, repo: "acme/widgets" }, { ...own, repo: "acme/other", url: "https://github.com/acme/other/pull/100", headRefName: "feature/x", body: "Unrelated." }]);
    f.board.recordReviewScope(card.id, { knownGaps: [finding("Bind limit") as Finding] });
    // The board's remote now names the other repository, so its sync looks up the card's number there.
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/other");
    await syncKnownGaps(f.github, f.board, card.id, "acme/other", own.number);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.prs()[1].body, "Unrelated.", "nothing is published on another repository's pull request");
    assert.ok(f.board.knownGapsPending(card.id) > 0, "the gaps stay due");
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/widgets");

    // Two refreshes overlap: the first reads the gaps, then a review adds one, then the second starts.
    const first = syncKnownGaps(f.github, f.board, card.id, "acme/widgets", own.number);
    await Promise.resolve();
    f.board.recordReviewScope(card.id, { knownGaps: [finding("Expiry race") as Finding] });
    const second = syncKnownGaps(f.github, f.board, card.id, "acme/widgets", own.number);
    await Promise.all([first, second]);
    assert.match(f.prs()[0].body, /Bind limit[\s\S]*Expiry race/, "the last write is the latest version");
    assert.equal(f.board.knownGapsPending(card.id), 0);
    assert.equal(f.prs()[0].body.match(/## Known gaps/g)?.length, 1);
  } finally { f.cleanup(); }
});

test("the upgrade freezes each reviewed card's earliest requests as its fix list, and keeps reviewer follow-ups as known gaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-fix-list-"));
  const db = new DatabaseSync(join(dir, "board.sqlite"));
  try {
    const name = migrations.find(item => item.name.endsWith("-fix-list-known-gaps"))!.name;
    migrate(db, migrations.filter(item => item.name < name));
    const card = db.prepare("INSERT INTO cards (id, title, body, repo, status, source, createdAt, updatedAt) VALUES (?, ?, '', '/repo', 'review', 'ui', '2026-12-01', '2026-12-01')");
    for (const id of ["sent", "approved", "legacy", "unreviewed", "conflicted", "conflictOnly"]) card.run(id, id);
    db.prepare("UPDATE cards SET prNumber=7, prState='OPEN' WHERE id='sent'").run();
    const job = db.prepare("INSERT INTO auto_review_jobs (cardId, runId, state, startedAt, verdict, requests, changes, followUps) VALUES (?, ?, 'needs_human', ?, ?, ?, ?, ?)");
    const first = JSON.stringify([finding("First request")]), later = JSON.stringify([finding("Later request")]);
    const suggestion = (title: string) => ({ title, body: "Check every enum", key: `follow-up:r:${title}` });
    job.run("sent", "s2", "2026-12-02", "request_changes", later, later, JSON.stringify([suggestion("Audit enums")]));
    job.run("sent", "s1", "2026-12-01", "request_changes", first, first, JSON.stringify([suggestion("Audit enums"), suggestion("Pin versions")]));
    job.run("approved", "a1", "2026-12-01", "approve", "[]", "", "not json");
    job.run("legacy", "l1", "2026-12-01", "", "", JSON.stringify([{ path: "a.ts", comment: "old" }]), "");
    job.run("unreviewed", "u1", "2026-12-01", "", "", "", "");
    // Topiary's own merge-conflict verdict, before any reviewer ran: no tree, and its reason says so.
    const conflict = db.prepare("INSERT INTO auto_review_jobs (cardId, runId, state, startedAt, verdict, verdictReason, details, requests, changes) VALUES (?, ?, 'needs_human', ?, 'request_changes', ?, ?, ?, ?)");
    const conflictReason = "The work does not merge cleanly with current main (abc): merging it conflicts in a.ts. Topiary changed nothing in the card worktree.";
    const conflictChanges = JSON.stringify([finding("Merge conflict with main", { severity: "blocker" })]);
    conflict.run("conflicted", "c1", "2026-12-01", conflictReason, `Sent back to the implementer: ${conflictReason}`, conflictChanges, conflictChanges);
    job.run("conflicted", "c2", "2026-12-02", "request_changes", first, first, "");
    conflict.run("conflictOnly", "o1", "2026-12-01", conflictReason, `Sent back to the implementer: ${conflictReason}`, conflictChanges, conflictChanges);
    // From before verdicts were saved: only the details show it was a conflict.
    conflict.run("conflictOnly", "o2", "2026-12-02", "", `Sent back to the implementer: ${conflictReason}`, "", conflictChanges);
    migrate(db);
    const rows = Object.fromEntries(db.prepare("SELECT id, fixList, knownGaps FROM cards").all().map(row => [row.id, { fixList: String(row.fixList), knownGaps: String(row.knownGaps) }]));
    assert.deepEqual(titles(readFindings(rows.sent.fixList)), ["First request"], "the earliest verdict's requests");
    assert.deepEqual(readFindings(rows.sent.knownGaps).map(item => [item.path, item.why]), [["", "Audit enums\nCheck every enum"], ["", "Pin versions\nCheck every enum"]], "each follow-up once");
    assert.equal(rows.approved.fixList, "[]");
    const due = db.prepare("SELECT id FROM cards WHERE knownGapsPending>0 AND prNumber IS NOT NULL AND prState='OPEN'").all().map(row => row.id);
    assert.deepEqual(due, ["sent"], "imported gaps are due on the card's open pull request");
    assert.equal(rows.approved.knownGaps, "");
    assert.deepEqual(readFindings(rows.legacy.fixList), [{ path: "a.ts", why: "old" }], "a send-back from before verdicts were saved");
    assert.equal(rows.unreviewed.fixList, "", "no verdict, no fix list");
    assert.deepEqual(titles(readFindings(rows.conflicted.fixList)), ["First request"], "the reviewer's requests, not the conflict before them");
    assert.equal(rows.conflictOnly.fixList, "", "a merge conflict alone is no review");
    const columns = db.prepare("PRAGMA table_info(auto_review_jobs)").all().map(column => column.name);
    assert.ok(!columns.includes("followUps") && !columns.includes("followUpsIssued"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
