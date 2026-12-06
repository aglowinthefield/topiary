import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

type Job = { details: string; changes?: object[]; requests?: object[]; criteria?: object[]; verdict?: string };

/** Opens the Reviews tab of a card whose attempts, newest first, carry these agent reviews; returns each attempt's text and its findings. */
async function reviews(jobs: Job[]) {
  const page = await browser.newPage();
  const attempts = jobs.length;
  const card = { id: "card", title: "Rework", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, attempts, reviewRounds: 0 };
  const run = (attempt: number) => ({ id: `run${attempt}`, attempt, status: "review", output: "", error: null, worktree: null, startedAt: `2026-01-0${attempt}`, finishedAt: `2026-01-0${attempt}`, startedBy: "manual" });
  const data: Record<string, unknown> = {
    "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "local", remoteUrl: "" }],
    "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
    "/api/boards/board/cards": [card],
    "/api/boards/board/cards/card/runs": jobs.map((_, index) => run(attempts - index)),
    "/api/boards/board/cards/card/approval": { pending: false },
    "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [{ path: "src/a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
    "/api/boards/board/cards/card/auto-review": jobs.map((job, index) => ({
      cardId: "card", runId: `run${attempts - index}`, state: "needs_human", details: job.details, fingerprint: "", startedAt: `2026-01-0${attempts - index}`, finishedAt: `2026-01-0${attempts - index}`,
      agent: "", interruptions: 0, requeued: 0, changes: job.changes ? JSON.stringify(job.changes) : "", requests: JSON.stringify(job.requests ?? job.changes ?? []),
      criteria: job.criteria ? JSON.stringify(job.criteria) : "", verdict: job.verdict ?? "", handoff: "",
    })),
  };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
  await page.getByRole("button", { name: /Rework/ }).click();
  await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
  const entries = page.getByRole("list", { name: "Reviews" }).locator(":scope > li");
  await entries.nth(attempts - 1).getByText(/^Attempt 1$/).waitFor();
  const lines = (text: string) => text.trim().split("\n").filter(Boolean);
  // Only the newest attempt starts open; the rest are one line each until opened.
  const open = await entries.locator(":scope > * > details").evaluateAll(list => list.map(item => (item as HTMLDetailsElement).open));
  assert.deepEqual(open, jobs.map((_, index) => index === 0));
  for (let index = 1; index < attempts; index++) await entries.nth(index).locator("summary").first().click();
  const shown = await Promise.all(jobs.map(async (_, index) => ({
    text: lines(await entries.nth(index).innerText()).join("\n"),
    findings: (await entries.nth(index).getByTestId("reviewer-finding").allInnerTexts()).map(lines),
    criteria: await entries.nth(index).getByTestId("review-criterion").allInnerTexts(),
  })));
  await page.close();
  return shown;
}

test("the Reviews tab shows each requested change's severity and title, blockers first, and old changes with their comment", async () => {
  const [latest, old] = await reviews([
    { details: "Sent back to the implementer: not yet", changes: [
      { severity: "minor", category: "documentation", title: "Stale README", why: "It names the old flag.", fix: "Rename it", path: "README.md" },
      { severity: "blocker", category: "bug", title: "Off by one", why: "The loop reads past the end.", fix: "Use < not <=", path: "src/a.ts", line: 12 },
    ] },
    { details: "Sent back to the implementer: not yet", changes: [{ path: "src/b.ts", line: 3, comment: "Handle the empty list" }] },
  ]);
  assert.deepEqual(latest.findings, [
    ["BLOCKER · BUG", "Off by one", "src/a.ts:12", "The loop reads past the end.", "FIX Use < not <="],
    ["MINOR · DOCUMENTATION", "Stale README", "README.md", "It names the old flag.", "FIX Rename it"],
  ]);
  assert.deepEqual(old.findings, [["Requested change", "src/b.ts:3", "Handle the empty list"]]);
  assert.match(latest.text, /^Attempt 2\nSENT BACK TO THE IMPLEMENTER\nnot yet\n/, "the outcome says what happened, so the reason drops the prefix");
});

test("a hand-off shows its requested changes from the stored requests, blockers first, and its reason without the findings JSON", async () => {
  // Three findings of 1,900 characters each: more than the 4,000 a review's details keep.
  const long = (index: number) => `${"x".repeat(1900)} END${index}`;
  const findings = [0, 1, 2].map(index => ({ severity: index === 2 ? "blocker" : "major", category: "bug", title: `Problem ${index}`, why: long(index), fix: `Fix ${index}`, path: `src/${index}.ts` }));
  const [failed, latest, old] = await reviews([
    // A retry that stopped before a verdict keeps the hand-off's requests on its row; they are not this review's.
    { details: "Agent review did not settle with one complete verdict: the reply was aborted", requests: findings },
    { details: "Agent requested changes: Many problems", requests: findings, verdict: "request_changes", criteria: [
      { id: "AC1", verdict: "met", evidence: "Every route has a schema." },
      { id: "Fix 1", verdict: "unmet", evidence: "The contract test is still missing." },
      { id: "AC2", verdict: "needs-run", evidence: "Needs a phone." },
    ] },
    // An older hand-off from before findings had a severity, its details as the server returns them once the
    // review-details-without-findings migration has dropped the JSON it appended.
    { details: "Agent requested changes: Old reason", requests: [{ path: "src/c.ts", comment: "Old hand-off comment" }], verdict: "request_changes" },
  ]);
  assert.deepEqual(failed.findings, []);
  assert.deepEqual(latest.findings.map(lines => lines.slice(0, 3).join(" ")), ["BLOCKER · BUG Problem 2 src/2.ts", "MAJOR · BUG Problem 0 src/0.ts", "MAJOR · BUG Problem 1 src/1.ts"]);
  assert.deepEqual(latest.findings.map(lines => lines[3]), [long(2), long(0), long(1)], "every finding shows whole");
  assert.match(latest.text, /^Attempt 2\nCHANGES REQUESTED · OUT OF RERUNS, SO IT'S YOURS\nMany problems\nCHECKED · 1 OF 3 MET\nFIX 1 · NOT MET\nThe contract test is still missing.\nAC2 · NEEDS A PERSON\nNeeds a phone.\nTHE 1 MET\nREQUESTED CHANGES · 3\n/,
    "a hand-off says why it is yours, its reason reads alone, and only what was not met shows");
  assert.deepEqual(latest.criteria.map(text => text.replace(/\s+/g, " ")), ["FIX 1 · NOT MET The contract test is still missing.", "AC2 · NEEDS A PERSON Needs a phone.", ""], "the met one is folded");
  assert.deepEqual(old.findings, [["Requested change", "src/c.ts", "Old hand-off comment"]]);
  assert.match(old.text, /^Attempt 1\nCHANGES REQUESTED · OUT OF RERUNS, SO IT'S YOURS\nOld reason\n/);
  assert.doesNotMatch(old.text, /\[\{/, "no raw JSON");
});
