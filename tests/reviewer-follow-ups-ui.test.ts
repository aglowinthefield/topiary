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

const base = { body: "", repo: "/tmp/repo", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0, attempts: 0, reviewRounds: 0, runAgent: "", reviewAgent: "", dependsOn: [], blocked: false };

/**
 * Opens a Review card whose latest run has `report` and whose agent review left `followUps`. `made` are cards already
 * made from follow-ups. The mock answers the follow-up lookup with the made cards of every run it names, records each
 * lookup's run ids, and makes a card for each create.
 */
async function open(report: string | null, followUps: { title: string; body: string; key: string }[], made: Record<string, unknown>[] = [], later?: "failed" | "empty") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const card = { ...base, id: "card", title: "Response schemas and a contract test", source: "ui", status: "review", attempts: 2, idempotencyKey: null };
  const run = { id: "run", cardId: "card", attempt: 2, status: "review", report, output: "", error: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
  const job = { cardId: "card", runId: "run", state: "approved", details: "AC1 met; AC2 met", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01", agent: "", interruptions: 0, requeued: 0, changes: "", requests: "[]", followUps: JSON.stringify(followUps) };
  const data: Record<string, unknown> = {
    "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
    "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
    "/api/boards/board/cards": [card],
    "/api/boards/board/cards/card/runs": [...(later ? [{ ...run, id: "next", attempt: 3, report: "New attempt report" }] : []), run],
    "/api/boards/board/cards/card/auto-review": [...(later ? [{ ...job, runId: "next", state: later === "failed" ? "needs_human" : "approved", requests: later === "failed" ? "" : "[]", followUps: "" }] : []), job],
    "/api/boards/board/cards/card/approval": { pending: false },
    "/api/boards/board/cards/card/push-progress": null,
    "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
    "/api/status": { draining: false, activeRuns: 0 },
  };
  const cards = [...made], lookups: string[][] = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (request.method() === "POST" && path === "/api/boards/board/cards") {
      const body = request.postDataJSON();
      const existing = cards.find(item => item.idempotencyKey === body.idempotencyKey);
      if (existing) return route.fulfill({ json: existing });
      const created = { ...base, ...body, id: `made-${cards.length}`, status: "triage" };
      cards.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    if (request.method() === "POST") {
      const target = cards.find(item => path === `/api/boards/board/cards/${item.id}/close`);
      if (target) target.status = "done";
      return route.fulfill({ json: target ?? {} });
    }
    if (path === "/api/boards/board/cards/card/follow-ups") {
      const runIds = url.searchParams.getAll("runId");
      lookups.push(runIds);
      return route.fulfill({ json: cards.filter(item => runIds.some(runId => String(item.idempotencyKey).startsWith(`follow-up:${runId}:`))) });
    }
    return route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
  await page.getByRole("button", { name: /Response schemas/ }).first().click();
  const rows = page.getByTestId("follow-up");
  if (later) await page.getByText("New attempt report", { exact: true }).waitFor();
  if (later !== "empty") await rows.nth(followUps.length - 1).waitFor();
  return { page, rows, cards, lookups };
}

test("the agent reviewer's follow-ups are listed after the report's, with their details, under their own keys", async () => {
  const { page, rows, cards } = await open("Done.\n\n## Follow-ups\n- Write the changelog entry",
    [{ title: "Make the OpenAPI document match what the server enforces", body: "Audit each route's validation against its schema.", key: "follow-up:run:1" }]);
  try {
    await rows.nth(1).getByText("From the reviewer").waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.nth(0).getByText("From the reviewer").count(), 0, "the report's own follow-up is not marked");
    assert.equal(await rows.nth(1).getByText("Audit each route's validation against its schema.").isVisible(), true, "the details show before any decision");
    if (process.env.REVIEWER_FOLLOW_UPS_SCREENSHOT) await page.getByRole("region").filter({ has: rows.first() }).screenshot({ path: process.env.REVIEWER_FOLLOW_UPS_SCREENSHOT });
    await rows.nth(1).getByRole("button", { name: "Add to Triage" }).click();
    await rows.nth(1).getByText("In Triage").waitFor();
    assert.deepEqual(cards.map(item => ({ title: item.title, key: item.idempotencyKey, source: item.source })),
      [{ title: "Make the OpenAPI document match what the server enforces", key: "follow-up:run:1", source: "follow-up" }]);
    assert.match(String(cards[0].body), /^Audit each route's validation against its schema\.\n\nFollow-up from card card:/);
  } finally { await page.close(); }
});

test("with no report, the reviewer's follow-ups still show, and each acts only on the card under its own key", async () => {
  // `follow-up:old:2` was carried over from attempt 1 and is already in Triage. `follow-up:run:1` was decided on an
  // earlier review of this run, whose suggestion a re-review replaced with the one at `follow-up:run:2`.
  const { page, rows, cards, lookups } = await open(null, [
    { title: "Audit enums", body: "Check every enum against the schema.", key: "follow-up:old:2" },
    { title: "Replacement suggestion", body: "Document the error shape.", key: "follow-up:run:2" },
  ], [
    { ...base, id: "carried", title: "Audit enums", source: "follow-up", status: "triage", idempotencyKey: "follow-up:old:2" },
    { ...base, id: "decided", title: "Replaced suggestion", source: "follow-up", status: "ready", idempotencyKey: "follow-up:run:1" },
  ]);
  try {
    const region = page.getByRole("region", { name: "Reviewer follow-ups" });
    await region.waitFor();
    assert.equal(await region.getByRole("button", { name: "Copy report as markdown" }).count(), 0, "no report, so nothing to copy");
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.nth(0).getByText("Check every enum against the schema.").isVisible(), true);
    assert.equal(await rows.nth(1).getByText("Document the error shape.").isVisible(), true);
    assert.deepEqual(lookups[0], ["run", "old"], "the lookup covers the run a carried key names");
    await rows.nth(0).getByText("In Triage").waitFor();
    if (process.env.REVIEWER_FOLLOW_UPS_SCREENSHOT) await region.screenshot({ path: process.env.REVIEWER_FOLLOW_UPS_SCREENSHOT.replace(/\.png$/, "-no-report.png") });
    assert.equal(await rows.nth(1).getByText("Replaced suggestion").count(), 0, "a new suggestion never takes a decided card's title");
    assert.equal(await rows.nth(1).getByRole("button", { name: "Add to Triage" }).count(), 1, "nor its decision");
    await rows.nth(0).getByRole("button", { name: "Drop" }).click();
    await rows.nth(0).getByText("Dropped").waitFor();
    assert.equal(cards.find(item => item.id === "carried")!.status, "done", "Drop closed the carried suggestion's card");
    assert.equal(cards.find(item => item.id === "decided")!.status, "ready", "and left the decided one alone");
    assert.equal(cards.length, 2, "nothing new was made");
  } finally { await page.close(); }
});


test("a failed review on a newer attempt keeps earlier suggestions actionable; an empty verdict clears them", async () => {
  const item = { title: "Audit enums", body: "check each", key: "follow-up:run:2" };
  for (const later of ["failed", "empty"] as const) {
    const { page, rows, cards } = await open(null, [item], [], later);
    try {
      if (later === "empty") assert.equal(await rows.count(), 0);
      else {
        await rows.first().getByRole("button", { name: "Add to Triage" }).click();
        await rows.first().getByText("In Triage").waitFor();
        assert.equal(cards[0].idempotencyKey, item.key);
      }
    } finally { await page.close(); }
  }
});
