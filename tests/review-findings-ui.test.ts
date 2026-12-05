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

type Job = { details: string; changes?: object[]; requests?: object[]; criteria?: object[] };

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
      ...(job.criteria ? { criteria: JSON.stringify(job.criteria) } : {}),
    })),
  };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
  await page.getByRole("button", { name: /Rework/ }).click();
  await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
  const entries = page.locator("ol > li");
  await entries.nth(attempts - 1).getByText(/^Attempt 1$/).waitFor();
  const lines = (text: string) => text.trim().split("\n").filter(Boolean);
  const shown = await Promise.all(jobs.map(async (_, index) => ({
    text: await entries.nth(index).innerText(),
    findings: (await entries.nth(index).getByTestId("reviewer-finding").allInnerTexts()).map(lines),
    criteria: (await entries.nth(index).getByTestId("reviewer-criterion").allInnerTexts()).map(text => text.trim()),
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
    ["Blocker · Bug: Off by one on src/a.ts:12", "The loop reads past the end.", "Fix: Use < not <="],
    ["Minor · Documentation: Stale README on README.md", "It names the old flag.", "Fix: Rename it"],
  ]);
  assert.deepEqual(old.findings, [["Requested change on src/b.ts:3", "Handle the empty list"]]);
  assert.match(latest.text, /Agent review: sent back to the implementer/);
});

test("a hand-off shows its requested changes from the stored requests, blockers first, and its reason without the findings JSON", async () => {
  // Three findings of 1,900 characters each: more than the 4,000 a review's details keep.
  const long = (index: number) => `${"x".repeat(1900)} END${index}`;
  const findings = [0, 1, 2].map(index => ({ severity: index === 2 ? "blocker" : "major", category: "bug", title: `Problem ${index}`, why: long(index), fix: `Fix ${index}`, path: `src/${index}.ts` }));
  const [latest, old] = await reviews([
    { details: "Agent requested changes: Many problems", requests: findings },
    // Before findings had a severity, a hand-off appended them to its reason as JSON, cut off at 4,000 characters.
    { details: `Agent requested changes: Old reason [{"path":"src/c.ts","comment":"Old hand-off comm`, requests: [{ path: "src/c.ts", comment: "Old hand-off comment" }] },
  ]);
  assert.deepEqual(latest.findings.map(lines => lines[0]), ["Blocker · Bug: Problem 2 on src/2.ts", "Major · Bug: Problem 0 on src/0.ts", "Major · Bug: Problem 1 on src/1.ts"]);
  assert.deepEqual(latest.findings.map(lines => lines[1]), [long(2), long(0), long(1)], "every finding shows whole");
  assert.match(latest.text, /Agent review: needs you/, "a hand-off is not a send-back");
  assert.deepEqual(old.findings, [["Requested change on src/c.ts", "Old hand-off comment"]]);
  assert.match(old.text, /Agent requested changes: Old reason\n/);
  assert.doesNotMatch(old.text, /\[\{/, "no raw JSON");
});

test("a review shows each criterion a reviewer command judged with its evidence, and a review without criteria shows none", async () => {
  const [latest, old] = await reviews([
    { details: "Sent back to the implementer: orders/I1 is broken", changes: [{ severity: "blocker", category: "bug", title: "No audit rows", why: "Support can't tell who archived.", fix: "Call audit()", path: "src/archive.ts" }],
      criteria: [{ id: "AC2", verdict: "met", evidence: "src/archive.ts:14 throws a 400." }, { id: "orders/I1", verdict: "unmet", evidence: "src/archive.ts:22 never calls audit()." }, { id: "AC3", verdict: "after-deploy", evidence: "" }] },
    { details: "Agent requested human review: older review" },
  ]);
  assert.deepEqual(latest.criteria, ["AC2 met: src/archive.ts:14 throws a 400.", "orders/I1 unmet: src/archive.ts:22 never calls audit().", "AC3 after-deploy"]);
  assert.equal(latest.findings.length, 1, "findings still show once, beside the criteria");
  assert.deepEqual(old.criteria, []);
});
