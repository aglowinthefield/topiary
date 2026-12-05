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
const report = "Done.\n\n## Follow-ups\n- Add an index on `cards.repo`; lookups must stay fast\n- Run the backfill\n- Rename the flag\n- Remove the old importer";
// Wide enough (10 routes) that the Ready check offers Turn into a plan.
const routes = ["/settings", "/settings/profile", "/settings/billing", "/settings/team", "/settings/keys", "/boards/:id", "/boards/:id/cards", "/statistics", "/logs", "/today"];
const wideBody = `Move these routes:\n${routes.map(route => `- \`${route}\``).join("\n")}\n\nDone when each route must render.`;

type Options = {
  viewport?: { width: number; height: number };
  /** Awaited before each follow-up lookup is answered; "fail" answers 500. */
  lookup?: () => Promise<"ok" | "fail">;
  /** Installs Playwright's clock, so a test can pause timers and fire the report's poll when it chooses. */
  clock?: boolean;
};

/**
 * A Review card whose report lists four follow-ups; the second and fourth are already Triage cards, and an unrelated
 * card's key merely starts like the first one's. The mock server applies `from`, `checked` and `followUp` as Topiary
 * does: a change is refused with 409 when the card left that status, its text changed, or it is not the follow-up under
 * the title the row showed. A create returns the card already made under its key, as Topiary does. Every write is
 * recorded. Hooks: while `pending` is set, each lookup waits there until the test answers it "ok" (with the cards as they
 * are by then) or "fail", so a test can change a card while Start or Drop re-reads it (the report also polls the lookup);
 * `beforeCreate` runs once before the next create; `boardList`, when set, is what the board poll answers instead of
 * the live cards.
 */
async function open(layout: "dialog" | "side", options: Options = {}) {
  const page = await browser.newPage({ viewport: options.viewport ?? { width: 1280, height: 800 } });
  const cards: Record<string, Record<string, unknown>> = {
    card: { ...base, id: "card", title: "Ship the importer", source: "ui", status: "review", attempts: 1, idempotencyKey: null },
    queued: { ...base, id: "queued", title: "Run the backfill", source: "follow-up", status: "triage", idempotencyKey: "follow-up:run:1" },
    stale: { ...base, id: "stale", title: "Remove the old importer", source: "follow-up", status: "triage", idempotencyKey: "follow-up:run:3" },
    unrelated: { ...base, id: "unrelated", title: "Someone else's card", source: "api", status: "triage", idempotencyKey: "follow-up:run:other:0" },
  };
  const run = { id: "run", cardId: "card", attempt: 1, status: "review", report, output: "", error: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
  const data: Record<string, unknown> = {
    "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
    "/api/settings": { confirmRunStart: false, cardDetailsLayout: layout, theme: "default" },
    "/api/boards/board/conflicts": [],
    "/api/boards/board/cards/card/runs": [run],
    "/api/boards/board/cards/card/approval": { pending: false },
    "/api/boards/board/cards/card/push-progress": null,
    "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
    "/api/status": { draining: false, activeRuns: 0 },
  };
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const hooks: Hooks = {};
  if (options.clock) await page.clock.install();
  const refuse = (error: string) => ({ status: 409, json: { code: "card_changed", error } });
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    const target = path.match(/^\/api\/boards\/board\/cards\/([\w-]+)(?:\/(status|close))?$/);
    if (method === "POST" || method === "PATCH") {
      const body = request.postDataJSON() ?? {};
      writes.push({ method, path, body });
      if (path === "/api/boards/board/cards") {
        hooks.beforeCreate?.();
        hooks.beforeCreate = undefined;
        const existing = Object.values(cards).find(card => card.idempotencyKey === body.idempotencyKey);
        if (existing) return route.fulfill({ json: existing });
        const id = `made-${writes.length}`;
        cards[id] = { ...base, ...body, id, status: "triage" };
        return route.fulfill({ status: 201, json: cards[id] });
      }
      const card = target && cards[target[1]];
      if (!card) return route.fulfill({ json: {} });
      if (body.from && card.status !== body.from) return route.fulfill(refuse(`This card is ${card.status} now, not ${body.from}, so nothing changed`));
      if (body.checked && (body.checked.title !== card.title || body.checked.body !== card.body)) return route.fulfill(refuse("This card's text changed since you checked it, so nothing changed"));
      if (body.followUp && (body.followUp.key !== card.idempotencyKey || body.followUp.title !== card.title)) return route.fulfill(refuse(`This follow-up is "${card.title}" now, not "${body.followUp.title}", so nothing changed`));
      if (method === "PATCH") Object.assign(card, { title: body.title, body: body.body });
      else Object.assign(card, { status: target[2] === "close" ? "done" : body.status });
      return route.fulfill({ json: card });
    }
    if (path === "/api/boards/board/cards/card/follow-ups") {
      assert.equal(url.searchParams.get("runId"), "run");
      if ((await options.lookup?.()) === "fail") return route.fulfill({ status: 500, json: { error: "database is locked" } });
      if (hooks.pending) {
        const queue = hooks.pending;
        if ((await new Promise(resolve => queue.push(resolve))) === "fail") return route.fulfill({ status: 500, json: { error: "database is locked" } });
      }
      // Answers every key that starts like this run's, as a careless server might; the page must match keys exactly.
      return route.fulfill({ json: Object.values(cards).filter(card => String(card.idempotencyKey).startsWith("follow-up:run:")) });
    }
    if (path === "/api/boards/board/cards") return route.fulfill({ json: hooks.boardList ?? Object.values(cards) });
    return route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
  await page.getByRole("button", { name: /Ship the importer/ }).first().click();
  const rows = page.getByTestId("follow-up");
  await rows.nth(3).waitFor();
  if (!options.lookup) await rows.nth(1).getByText("In Triage").waitFor();
  return { page, rows, cards, writes, hooks };
}

const decisions = /^(Start|Drop|Add to Triage|Add to scope)$/;
type Hooks = { pending?: ((answer: "ok" | "fail") => void)[]; beforeCreate?: () => void; boardList?: unknown[] };
/** Holds every lookup from now on; the returned function answers them all, with whatever the cards are by then. */
const holdLookups = (hooks: Hooks) => {
  const queue: NonNullable<Hooks["pending"]> = (hooks.pending = []);
  return () => { hooks.pending = undefined; for (const answer of queue) answer("ok"); };
};
/** Resolves once `check` holds, polling every 50 ms. */
const until = async (check: () => boolean | Promise<boolean>) => {
  while (!(await check())) await new Promise(resolve => setTimeout(resolve, 50));
};

for (const layout of ["dialog", "side"] as const) {
  test(`a Review card's follow-ups can be started or dropped from its report (${layout} layout)`, async () => {
    const { page, rows, cards, writes, hooks } = await open(layout);
    try {
      // A follow-up that is already a Triage card says so and offers only the decision.
      assert.equal(await rows.nth(1).getByRole("button", { name: "Add to Triage" }).count(), 0);

      // Start on a new follow-up whose text passes the Ready check: made, then moved to Ready only if still in Triage.
      await rows.nth(0).getByRole("button", { name: "Start" }).click();
      await rows.nth(0).getByText("Started").waitFor();
      assert.deepEqual(writes.slice(0, 2), [
        { method: "POST", path: "/api/boards/board/cards", body: { title: "Add an index on cards.repo; lookups must stay fast", body: "Add an index on `cards.repo`; lookups must stay fast\n\nFollow-up from card card: Ship the importer", idempotencyKey: "follow-up:run:0", source: "follow-up" } },
        { method: "POST", path: "/api/boards/board/cards/made-1/status", body: { status: "ready", from: "triage", followUp: { key: "follow-up:run:0", title: "Add an index on cards.repo; lookups must stay fast" } } },
      ]);

      // Drop on the existing Triage card closes that card without a run; nothing new is made.
      await rows.nth(1).getByRole("button", { name: "Drop" }).click();
      await rows.nth(1).getByText("Dropped").waitFor();
      assert.deepEqual(writes[2], { method: "POST", path: "/api/boards/board/cards/queued/close", body: { reason: "not-needed", from: "triage", followUp: { key: "follow-up:run:1", title: "Run the backfill" } } });

      // Start goes through the same text check as Move to Ready; Ready anyway finishes the move.
      await rows.nth(2).getByRole("button", { name: "Start" }).click();
      await page.getByRole("button", { name: "Ready anyway" }).click();
      await rows.nth(2).getByText("Started").waitFor();
      assert.deepEqual(writes.slice(3).map(item => item.path), ["/api/boards/board/cards", "/api/boards/board/cards/made-4/status"]);

      // Someone drops the fourth elsewhere, after this view loaded it in Triage: Start re-reads it first, sends
      // nothing, and the row shows where it went.
      const release = holdLookups(hooks);
      await rows.nth(3).getByRole("button", { name: "Start" }).click();
      cards.stale.status = "done";
      release();
      await rows.nth(3).getByText("Dropped").waitFor();
      assert.equal(writes.length, 5);
      assert.equal(await rows.getByRole("button", { name: /^(Start|Drop)$/ }).count(), 0);
      assert.equal(cards.unrelated.status, "triage");
    } finally { await page.close(); }
  });

  test(`at 375px every follow-up's Start and Drop fit without horizontal scrolling (${layout} layout)`, async () => {
    const { page, rows } = await open(layout, { viewport: { width: 375, height: 812 } });
    try {
      const buttons = rows.getByRole("button", { name: /^(Start|Drop)$/ });
      assert.equal(await buttons.count(), 8);
      for (const button of await buttons.all()) {
        await button.scrollIntoViewIfNeeded();
        const box = (await button.boundingBox())!;
        assert.ok(box.x >= 0 && box.x + box.width <= 375, `${await button.innerText()} spans ${box.x}..${box.x + box.width}`);
      }
      const overflow = await page.getByRole("dialog").evaluate(dialog => dialog.scrollWidth - dialog.clientWidth);
      assert.equal(overflow, 0);
      // The board behind may scroll sideways (its lanes are wide); the dialog or panel itself stays on screen.
      const dialog = (await page.getByRole("dialog").boundingBox())!;
      assert.ok(dialog.x >= 0 && dialog.x + dialog.width <= 375, `the ${layout} spans ${dialog.x}..${dialog.x + dialog.width}`);
    } finally { await page.close(); }
  });
}

test("a card whose key only starts like a follow-up's is not that follow-up, so Drop leaves it alone", async () => {
  const { page, rows, cards, writes } = await open("dialog");
  try {
    // follow-up:run:other:0 must not claim row 0, which is still new.
    await rows.nth(0).getByRole("button", { name: "Add to Triage" }).waitFor();
    await rows.nth(0).getByRole("button", { name: "Drop" }).click();
    await rows.nth(0).getByText("Dropped").waitFor();
    assert.deepEqual(writes.map(item => item.path), ["/api/boards/board/cards", "/api/boards/board/cards/made-1/close"]);
    assert.equal(writes[0].body.idempotencyKey, "follow-up:run:0");
    assert.equal(cards.unrelated.status, "triage");
  } finally { await page.close(); }
});

test("a follow-up renamed since its row was drawn is not started under the old title; the row shows the new one", async () => {
  const { page, rows, cards, writes, hooks } = await open("dialog");
  try {
    await rows.nth(1).getByText("Run the backfill").waitFor();
    // Renamed elsewhere just as Start re-reads it: nothing is sent, and the row now names the card as it is.
    const release = holdLookups(hooks);
    await rows.nth(1).getByRole("button", { name: "Start" }).click();
    cards.queued.title = "Run the backfill on staging first";
    release();
    await rows.nth(1).getByText("Run the backfill on staging first").waitFor();
    assert.equal(writes.length, 0);
    // A second click decides on the title the row shows now.
    await rows.nth(1).getByRole("button", { name: "Drop" }).click();
    await rows.nth(1).getByText("Dropped").waitFor();
    assert.deepEqual(writes.map(item => item.body.followUp), [{ key: "follow-up:run:1", title: "Run the backfill on staging first" }]);
  } finally { await page.close(); }
});

test("a follow-up renamed while its Ready check is open is refused with 409 and its row shows the new title", async () => {
  const { page, rows, cards, writes, hooks } = await open("dialog");
  try {
    // A new follow-up whose text the Ready check flags: Start makes its card, then waits on the check.
    await rows.nth(2).getByRole("button", { name: "Start" }).click();
    await page.getByRole("button", { name: "Ready anyway" }).waitFor();
    // The board poll keeps answering the old title; the row must follow the follow-up lookup, not that.
    hooks.boardList = structuredClone(Object.values(cards));
    cards["made-1"].title = "Rename the flag and its env var";
    await page.getByRole("button", { name: "Ready anyway" }).click();
    await page.getByText('This follow-up is "Rename the flag and its env var" now, not "Rename the flag", so nothing changed').first().waitFor();
    await rows.nth(2).getByText("Rename the flag and its env var").waitFor();
    await rows.nth(2).getByText("In Triage").waitFor();
    assert.equal(cards["made-1"].status, "triage");
    assert.deepEqual(writes[1].body, { status: "ready", from: "triage", followUp: { key: "follow-up:run:2", title: "Rename the flag" } });
  } finally { await page.close(); }
});

test("Start on a new follow-up that someone else just made and renamed changes nothing and opens no Ready check", async () => {
  const { page, rows, cards, writes, hooks } = await open("dialog");
  try {
    // Another reviewer makes the follow-up's card and renames it after this Start read the lookup but before its
    // create, so the create returns their card. A plan rewrite would otherwise turn it into a plan and start it.
    const other = { ...base, id: "other", title: "Rename the flag and its env var", body: wideBody, source: "follow-up", status: "triage", idempotencyKey: "follow-up:run:2" };
    hooks.beforeCreate = () => { cards.other = { ...other }; };
    await rows.nth(2).getByRole("button", { name: "Start" }).click();
    await page.getByText('This follow-up is "Rename the flag and its env var" now, not "Rename the flag", so nothing changed').first().waitFor();
    await rows.nth(2).getByText("Rename the flag and its env var").waitFor();
    await rows.nth(2).getByText("In Triage").waitFor();
    assert.equal(await page.getByRole("button", { name: "Turn into a plan" }).count(), 0);
    assert.deepEqual(writes.map(item => item.method + " " + item.path), ["POST /api/boards/board/cards"]);
    assert.deepEqual(cards.other, other);
  } finally { await page.close(); }
});

test("a Start lookup that fails after a newer poll answered leaves the newer follow-ups on screen", async () => {
  const { page, rows, cards, hooks } = await open("dialog", { clock: true });
  try {
    // Stop the page's timers, so the report polls only when the test fires it.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const queue: NonNullable<Hooks["pending"]> = (hooks.pending = []);
    await rows.nth(1).getByRole("button", { name: "Start" }).click();
    await until(() => queue.length === 1);
    cards.queued.title = "Run the backfill on staging first";
    await page.clock.runFor(4000);
    await until(() => queue.length === 2);
    // The poll started after Start's read, so its answer is the newer one and stays even when Start's read then fails.
    queue[1]("ok");
    await rows.nth(1).getByText("Run the backfill on staging first").waitFor();
    queue[0]("fail");
    const start = rows.nth(1).getByRole("button", { name: "Start" });
    await until(async () => !(await start.isDisabled()));
    assert.equal(await page.getByText("Could not check which follow-ups already have cards.").count(), 0);
    assert.equal(await rows.nth(1).getByText("Run the backfill on staging first").count(), 1);
    assert.equal(await rows.nth(1).getByText("In Triage").count(), 1);
  } finally { await page.close(); }
});

test("an edit made while the Ready check is open survives Turn into a plan; Start again plans the edited text", async () => {
  const { page, rows, cards, writes } = await open("dialog");
  try {
    cards.queued.body = wideBody;
    await rows.nth(1).getByRole("button", { name: "Start" }).click();
    await page.getByRole("button", { name: "Turn into a plan" }).waitFor();
    // Someone edits the follow-up while the dialog is open.
    const edited = `${wideBody}\n\nAlso keep the old URLs redirecting.`;
    cards.queued.body = edited;
    await page.getByRole("button", { name: "Turn into a plan" }).click();
    await page.getByText("This card's text changed since you checked it, so nothing changed").first().waitFor();
    assert.equal(cards.queued.body, edited);
    assert.equal(cards.queued.status, "triage");
    await rows.nth(1).getByText("In Triage").waitFor();
    assert.deepEqual(writes.map(item => item.method + " " + item.path), ["PATCH /api/boards/board/cards/queued"]);

    // Start reads the follow-up again, so this time the check and the plan start from the edited text.
    await rows.nth(1).getByRole("button", { name: "Start" }).click();
    await page.getByRole("button", { name: "Turn into a plan" }).click();
    await rows.nth(1).getByText("Started").waitFor();
    assert.deepEqual(writes[1].body.checked, { title: "Run the backfill", body: edited });
    assert.match(String(cards.queued.body), /Also keep the old URLs redirecting\.$/);
    assert.equal(cards.queued.status, "ready");
  } finally { await page.close(); }
});

test("no decision is offered until the follow-up lookup succeeds, and a failed lookup can be retried", async () => {
  let release: (answer: "ok" | "fail") => void = () => {};
  const { page, rows } = await open("dialog", { lookup: () => new Promise(resolve => { release = resolve; }) });
  try {
    // While the lookup is out, the row already in Triage must not look new: no Add to scope, no decisions at all.
    await page.getByText("Checking which follow-ups already have cards…").waitFor();
    assert.equal(await rows.getByRole("button", { name: decisions }).count(), 0);
    release("fail");
    await page.getByText("Could not check which follow-ups already have cards.").waitFor();
    assert.equal(await rows.getByRole("button", { name: decisions }).count(), 0);
    await page.getByRole("button", { name: "Retry" }).click();
    await page.getByText("Checking which follow-ups already have cards…").waitFor();
    release("ok");
    await rows.nth(1).getByText("In Triage").waitFor();
    assert.equal(await rows.nth(1).getByRole("button", { name: "Add to scope" }).count(), 0);
    assert.equal(await rows.nth(0).getByRole("button", { name: "Add to scope" }).count(), 1);
    assert.equal(await rows.nth(1).getByRole("button", { name: "Start" }).count(), 1);
  } finally { await page.close(); }
});
