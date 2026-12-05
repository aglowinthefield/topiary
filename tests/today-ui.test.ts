import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
let url: string;

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = server.resolvedUrls!.local[0];
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const lastVisit = "2026-03-01T09:00:00.000Z";
const board = { autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {} };
const boards = [
  { ...board, id: "board-a", repo: "/code/alpha", cost24h: 1.25 },
  { ...board, id: "board-b", repo: "/code/beta", cost24h: 0.5 },
];
const card = (id: string, repo: string, status: string, updatedAt: string, extra: { reviewAction?: string } = {}) =>
  ({ id, title: `Card ${id}`, body: "", repo, status, source: "manual", priority: 0, createdAt: "2026-02-01T00:00:00.000Z", updatedAt, turns: 0, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", ...extra });

// Cards may carry more fields than `card` sets, such as reviewSince or reviewWait.
type TestCard = ReturnType<typeof card> & Record<string, unknown>;
/** `holdCreate` keeps every card-create request unanswered until it resolves. */
async function open(options: { cards: TestCard[]; settings?: Record<string, unknown>; holdCreate?: Promise<void>; boards?: typeof boards; viewport?: { width: number; height: number } }) {
  const page = await browser.newPage(options.viewport ? { viewport: options.viewport } : {});
  const requests: { method: string; path: string; input: unknown }[] = [];
  // `createdStatus` overrides the lane a create answers with; otherwise it follows the server: Ready unless `triage`.
  // `made` holds each created card by its idempotency key, and `dropReply` loses the next create's reply after the card is made.
  // `failCreate` fails the next create before it makes a card. `resolve-create` answers a key's card or adds the key to
  // `closed`, and a create under a closed key is refused.
  const state: { cards: TestCard[]; createdStatus?: string; made: Map<string, unknown>; closed: Set<string>; dropReply?: boolean; failCreate?: boolean } = { cards: options.cards, made: new Map(), closed: new Set() };
  await page.addInitScript(visit => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("topiary-last-visit", visit); sessionStorage.setItem("seeded", "1"); } }, lastVisit);
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    requests.push({ method: request.method(), path, input: request.postDataJSON() });
    if (path === "/api/boards") return route.fulfill({ json: options.boards ?? boards });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", ...options.settings } });
    if (path === "/api/cards") return route.fulfill({ json: state.cards });
    if (/^\/api\/boards\/board-[ab]\/cards$/.test(path) && request.method() === "POST") {
      await options.holdCreate;
      if (state.failCreate) { state.failCreate = false; return route.fulfill({ status: 500, json: { error: "Database is locked" } }); }
      const input = request.postDataJSON() as { title: string; triage?: boolean; idempotencyKey: string };
      if (state.closed.has(input.idempotencyKey)) return route.fulfill({ status: 409, json: { code: "card_changed", error: "Replaced by an edited draft" } });
      const existing = state.made.get(input.idempotencyKey);
      const repo = path.includes("board-a") ? "/code/alpha" : "/code/beta";
      if (!existing) state.made.set(input.idempotencyKey, { ...card(`new${state.made.size + 1}`, repo, state.createdStatus ?? (input.triage ? "triage" : "ready"), "2026-03-02T00:00:00.000Z"), title: input.title });
      if (state.dropReply) { state.dropReply = false; return route.abort("connectionreset"); }
      return route.fulfill({ status: existing ? 200 : 201, json: state.made.get(input.idempotencyKey) });
    }
    if (/^\/api\/boards\/board-[ab]\/resolve-create$/.test(path)) {
      const { idempotencyKey } = request.postDataJSON() as { idempotencyKey: string };
      if (!state.made.has(idempotencyKey)) state.closed.add(idempotencyKey);
      return route.fulfill({ json: { card: state.made.get(idempotencyKey) ?? null } });
    }
    if (/^\/api\/boards\/board-[ab]\/cards$/.test(path)) return route.fulfill({ json: state.cards.filter(item => path.includes("board-a") === (item.repo === "/code/alpha")) });
    if (path.endsWith("/approval")) return route.fulfill({ json: { pending: false } });
    if (path.endsWith("/review")) return route.fulfill({ json: { cardId: "x", fingerprint: "f".repeat(64), files: [] } });
    return route.fulfill({ json: [] });
  });
  await page.goto(url);
  return { page, requests, state };
}

const section = (page: Page, name: string) => page.getByRole("region", { name });
const titles = (page: Page, name: string) => section(page, name).getByRole("listitem").allInnerTexts().then(items => items.map(item => item.split("\n")[0]));

// Each repository's cards arrive on their own request, so a section can show nothing or part of its list at first.
async function eventually<T>(read: () => Promise<T>, expected: T) {
  while (!isDeepStrictEqual(await read(), expected)) await new Promise(resolve => setTimeout(resolve, 25));
}

test("Today opens first and gathers what needs you across every repository", async () => {
  const { page } = await open({ cards: [
    card("review-new", "/code/beta", "review", "2026-03-02T10:00:00.000Z"),
    card("review-old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"),
    card("broken", "/code/alpha", "failed", "2026-03-02T11:00:00.000Z"),
    card("busy", "/code/beta", "running", "2026-03-02T12:00:00.000Z"),
    card("merged", "/code/alpha", "done", "2026-03-02T08:00:00.000Z"),
    card("merged-before", "/code/alpha", "done", "2026-02-20T08:00:00.000Z"),
    card("idea", "/code/beta", "triage", "2026-03-02T08:00:00.000Z"),
  ] });
  try {
    await page.getByRole("heading", { name: "Today" }).waitFor();
    await eventually(() => titles(page, "Needs you"), ["Card review-old", "Card review-new", "Card broken"]);
    await eventually(() => titles(page, "In progress"), ["Card busy"]);
    await eventually(() => titles(page, "Finished since your last visit"), ["Card merged"]);
    await page.getByRole("status", { name: "Since your last visit" }).filter({ hasText: /1 merged.*3 need you.*\$1\.75 last 24h/ }).waitFor();
    await section(page, "In progress").getByRole("button", { name: /Card busy/ }).click();
    await page.getByRole("dialog").getByText("Card busy").waitFor();
  } finally { await page.close(); }
});

test("quick capture adds a Ready card to the chosen repository, or a Triage card when ticked, and remembers the repository", async () => {
  const { page, requests, state } = await open({ cards: [] });
  try {
    await page.getByText("Nothing needs you.").waitFor();
    await page.getByRole("combobox", { name: "Repository" }).selectOption({ label: "beta" });
    const input = page.getByRole("textbox", { name: "Capture a card" });
    await input.fill("Water the plants");
    await input.press("Enter");
    await page.getByText("Added to beta Ready").waitFor();
    assert.equal(await input.inputValue(), "");
    const triage = page.getByRole("checkbox", { name: "Triage" });
    await triage.check();
    await input.fill("Maybe repot the fern");
    await input.press("Enter");
    await page.getByText("Added to beta Triage").waitFor();
    assert.equal(await triage.isChecked(), false, "the next capture goes to Ready again");
    // The confirmation names the lane the server answered with, not the checkbox.
    state.createdStatus = "triage";
    await input.fill("Server decides");
    await input.press("Enter");
    await page.getByText("Added to beta Triage").waitFor();
    const posts = requests.filter(item => item.method === "POST").map(item => [item.path, item.input as { idempotencyKey: string }] as const);
    assert.deepEqual(posts.map(([path, { idempotencyKey: _key, ...input }]) => [path, input]), [
      ["/api/boards/board-b/cards", { title: "Water the plants", body: "", origin: "ui", triage: false }],
      ["/api/boards/board-b/cards", { title: "Maybe repot the fern", body: "", origin: "ui", triage: true }],
      ["/api/boards/board-b/cards", { title: "Server decides", body: "", origin: "ui", triage: false }],
    ]);
    const keys = posts.map(([, input]) => input.idempotencyKey);
    assert.ok(keys.every(key => /^ui:[0-9a-f]{32}$/.test(key)), keys.join());
    assert.equal(new Set(keys).size, 3, "each capture is its own card");
    await page.reload();
    assert.equal(await page.getByRole("combobox", { name: "Repository" }).inputValue(), "board-b");
  } finally { await page.close(); }
});

test("quick capture wraps on a narrow screen instead of squeezing the title or clipping Add", async () => {
  const { page } = await open({ cards: [], viewport: { width: 390, height: 800 }, boards: [{ ...boards[0], repo: "/code/unconscious-development" }, boards[1]] });
  try {
    await page.getByText("Nothing needs you.").waitFor();
    const field = (await page.getByRole("textbox", { name: "Capture a card" }).boundingBox())!;
    const add = (await page.getByRole("button", { name: "Add", exact: true }).boundingBox())!;
    const select = (await page.getByRole("combobox", { name: "Repository" }).boundingBox())!;
    assert.ok(field.width >= 250, `the title field is ${field.width}px wide`);
    assert.ok(add.x >= 0 && add.x + add.width <= 390, `Add spans ${add.x}–${add.x + add.width}px of a 390px screen`);
    assert.ok(select.x + select.width <= 390, "the repository picker fits");
  } finally { await page.close(); }
});

test("quick capture creates one card however often it is submitted while the first create is pending", async () => {
  let release!: () => void;
  const { page, requests } = await open({ cards: [], holdCreate: new Promise<void>(resolve => { release = resolve; }) });
  const posts = () => Promise.resolve(requests.filter(item => item.method === "POST").length);
  try {
    await page.getByText("Nothing needs you.").waitFor();
    const input = page.getByRole("textbox", { name: "Capture a card" });
    await input.fill("Only once");
    // Two submits in one task land before React re-renders, so only the guard can stop the second.
    await input.evaluate(element => { const form = element.closest("form")!; form.requestSubmit(); form.requestSubmit(); });
    await eventually(posts, 1);
    assert.equal(await page.getByRole("button", { name: "Add", exact: true }).isDisabled(), true, "Add is disabled while the create is pending");
    await input.press("Enter");
    release();
    await page.getByText(/Added to \w+ Ready/).waitFor();
    assert.equal(await posts(), 1);
  } finally { await page.close(); }
});

test("quick capture tried again after a lost reply sends the same key, so the server makes one card", async () => {
  const { page, requests, state } = await open({ cards: [] });
  try {
    await page.getByText("Nothing needs you.").waitFor();
    const input = page.getByRole("textbox", { name: "Capture a card" });
    await input.fill("Renew the domain");
    state.dropReply = true;
    await input.press("Enter");
    await page.locator('[role="alert"]').waitFor();
    assert.equal(await input.inputValue(), "Renew the domain", "the title stays for another try");
    await input.press("Enter");
    await page.getByText(/Added to \w+ Ready/).waitFor();
    const keys = requests.filter(item => item.method === "POST").map(item => (item.input as { idempotencyKey: string }).idempotencyKey);
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1], "the retry repeats the first try's key");
    assert.equal(state.made.size, 1, "one card");
    // The next capture is a different card, so it gets a new key.
    await input.fill("Pay the invoice");
    await input.press("Enter");
    await eventually(() => Promise.resolve(state.made.size), 2);
  } finally { await page.close(); }
});

test("quick capture edited after a lost reply names the card the first try made and keeps the edits for another Add", async () => {
  const { page, requests, state } = await open({ cards: [] });
  const posts = () => requests.filter(item => item.method === "POST" && item.path.endsWith("/cards")).map(item => [item.path, item.input as { title: string; triage: boolean; idempotencyKey: string }] as const);
  const settles = () => requests.filter(item => item.path.endsWith("/resolve-create")).map(item => [item.path, (item.input as { idempotencyKey: string }).idempotencyKey]);
  try {
    await page.getByText("Nothing needs you.").waitFor();
    const input = page.getByRole("textbox", { name: "Capture a card" }), triage = page.getByRole("checkbox", { name: "Triage" });
    await input.fill("Renew the domain");
    state.dropReply = true;
    await input.press("Enter");
    await page.locator('[role="alert"]').waitFor();
    // A new title, another repository and Triage, then Add again.
    await input.fill("Renew both domains");
    await page.getByRole("combobox", { name: "Repository" }).selectOption({ label: "beta" });
    await triage.check();
    await input.press("Enter");
    await page.getByText('"Renew the domain" was added to alpha before your edits and is in Ready now. Add again to add this one too.').waitFor();
    assert.equal(await input.inputValue(), "Renew both domains", "the edits stay");
    assert.equal(await triage.isChecked(), true);
    assert.equal(posts().length, 1, "nothing new was sent");
    assert.deepEqual(settles(), [["/api/boards/board-a/resolve-create", posts()[0][1].idempotencyKey]], "the first try was settled on its own board");
    await input.press("Enter");
    await page.getByText("Added to beta Triage").waitFor();
    const [[, first], [path, second]] = posts();
    assert.deepEqual([path, second.title, second.triage], ["/api/boards/board-b/cards", "Renew both domains", true]);
    assert.notEqual(second.idempotencyKey, first.idempotencyKey, "the edited capture is its own card");

    // When the try before the edits made no card, the edited capture goes straight out under a new key.
    state.failCreate = true;
    await input.fill("Pay the invoice");
    await input.press("Enter");
    await page.locator('[role="alert"]').waitFor();
    await input.fill("Pay both invoices");
    await input.press("Enter");
    await page.getByText("Added to beta Ready").waitFor();
    const [, , [, failed], [, edited]] = posts();
    assert.notEqual(edited.idempotencyKey, failed.idempotencyKey);
    assert.deepEqual(settles()[1], ["/api/boards/board-b/resolve-create", failed.idempotencyKey], "the failed try's key was closed first");
    assert.deepEqual([...state.made.values()].map(item => (item as { title: string }).title), ["Renew the domain", "Renew both domains", "Pay both invoices"]);
  } finally { await page.close(); }
});

test("review queue walks Review cards oldest first and moves on once a card leaves Review", async () => {
  const { page, state } = await open({ cards: [
    card("second", "/code/beta", "review", "2026-03-02T10:00:00.000Z"),
    card("first", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"),
    card("third", "/code/alpha", "review", "2026-03-03T10:00:00.000Z"),
  ] });
  try {
    await page.getByRole("button", { name: "Review 3 cards" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card first" }).waitFor();
    assert.match(await dialog.getByRole("status", { name: "Review queue" }).innerText(), /1 of 3/i);
    await dialog.getByRole("button", { name: "Next card" }).click();
    await dialog.getByRole("heading", { name: "Card second" }).waitFor();
    // Approving elsewhere (or here) moves the card to Done; the queue follows on the next poll.
    state.cards = state.cards.map(item => item.id === "second" ? { ...item, status: "done" } : item);
    await dialog.getByRole("heading", { name: "Card third" }).waitFor();
    assert.match(await dialog.getByRole("status", { name: "Review queue" }).innerText(), /3 of 3/i);
    await dialog.getByRole("button", { name: "Finish" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
  } finally { await page.close(); }
});

test("the review queue shows a follow-up archived after it was dropped as Started, not as new", async () => {
  const { page } = await open({ cards: [card("parent", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
  try {
    // Today's card list leaves archived cards out, so the follow-up's card is only in the follow-ups lookup.
    const run = { id: "run", cardId: "parent", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Run the backfill", output: "", error: null, startedAt: "2026-03-01", finishedAt: "2026-03-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    await page.route("**/api/boards/board-a/cards/parent/runs", route => route.fulfill({ json: [run] }));
    await page.route("**/api/boards/board-a/cards/parent/follow-ups?runId=run", route =>
      route.fulfill({ json: [{ ...card("dropped", "/code/alpha", "archived", "2026-03-01T11:00:00.000Z"), attempts: 0, idempotencyKey: "follow-up:run:0" }] }));
    await page.getByRole("button", { name: "Review 1 card" }).click();
    const row = page.getByRole("dialog").getByTestId("follow-up");
    // Archived counts as started even with no run, since Today never sees archived cards to tell otherwise.
    await row.getByText("Started", { exact: true }).waitFor();
    assert.equal(await row.getByRole("button").count(), 0);
  } finally { await page.close(); }
});

test("the review queue shows a follow-up made and archived between polls as Started, not still new", async () => {
  const { page } = await open({ cards: [card("parent", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
  try {
    let lookup: unknown[] = [];
    const run = { id: "run", cardId: "parent", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Run the backfill", output: "", error: null, startedAt: "2026-03-01", finishedAt: "2026-03-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    await page.route("**/api/boards/board-a/cards/parent/runs", route => route.fulfill({ json: [run] }));
    await page.route("**/api/boards/board-a/cards/parent/follow-ups?runId=run", route => route.fulfill({ json: lookup }));
    await page.getByRole("button", { name: "Review 1 card" }).click();
    const row = page.getByRole("dialog").getByTestId("follow-up");
    await row.getByRole("button", { name: "Add to Triage" }).waitFor();
    // Made and archived elsewhere: Today's card list never holds it, so only the follow-up lookup can say so.
    lookup = [{ ...card("follow", "/code/alpha", "archived", "2026-03-01T11:00:00.000Z"), title: "Run the backfill", attempts: 0, idempotencyKey: "follow-up:run:0" }];
    await row.getByText("Started", { exact: true }).waitFor();
    assert.equal(await row.getByRole("button").count(), 0);
  } finally { await page.close(); }
});

test("the review queue turns a Dropped follow-up to Started once it is archived, without reopening the report", async () => {
  const followUp = { ...card("follow", "/code/alpha", "done", "2026-03-01T11:00:00.000Z"), title: "Run the backfill", attempts: 0, idempotencyKey: "follow-up:run:0" };
  const { page, state } = await open({ cards: [card("parent", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), followUp] });
  try {
    let lookup = [followUp];
    const run = { id: "run", cardId: "parent", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Run the backfill", output: "", error: null, startedAt: "2026-03-01", finishedAt: "2026-03-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    await page.route("**/api/boards/board-a/cards/parent/runs", route => route.fulfill({ json: [run] }));
    await page.route("**/api/boards/board-a/cards/parent/follow-ups?runId=run", route => route.fulfill({ json: lookup }));
    await page.getByRole("button", { name: "Review 1 card" }).click();
    const row = page.getByRole("dialog").getByTestId("follow-up");
    await row.getByText("Dropped", { exact: true }).waitFor();
    // Archived elsewhere while the report stays open: it leaves Today's list, and only the lookup says it is archived.
    lookup = [{ ...followUp, status: "archived" }];
    state.cards = state.cards.filter(item => item.id !== "follow");
    await row.getByText("Started", { exact: true }).waitFor();
    assert.equal(await row.getByRole("button").count(), 0);
  } finally { await page.close(); }
});

test("the review queue shows a follow-up dropped and archived between polls as Started, not still in Triage", async () => {
  const followUp = { ...card("follow", "/code/alpha", "triage", "2026-03-01T11:00:00.000Z"), title: "Run the backfill", attempts: 0, idempotencyKey: "follow-up:run:0" };
  const { page, state } = await open({ cards: [card("parent", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), followUp] });
  try {
    let lookup = [followUp];
    const run = { id: "run", cardId: "parent", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Run the backfill", output: "", error: null, startedAt: "2026-03-01", finishedAt: "2026-03-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    await page.route("**/api/boards/board-a/cards/parent/runs", route => route.fulfill({ json: [run] }));
    await page.route("**/api/boards/board-a/cards/parent/follow-ups?runId=run", route => route.fulfill({ json: lookup }));
    await page.getByRole("button", { name: "Review 1 card" }).click();
    const row = page.getByRole("dialog").getByTestId("follow-up");
    await row.getByText("In Triage").waitFor();
    // Someone drops and archives it elsewhere: Today's list just stops including it, and never saw it in Done.
    lookup = [{ ...followUp, status: "archived" }];
    state.cards = state.cards.filter(item => item.id !== "follow");
    await row.getByText("Started", { exact: true }).waitFor();
    assert.equal(await row.getByRole("button").count(), 0);
  } finally { await page.close(); }
});

// Resolves after the page has polled the card lists twice since now, so a change made to `state` was seen.
const polled = async (page: Page, requests: { method: string; path: string }[]) => {
  const count = () => requests.filter(item => item.method === "GET" && item.path.endsWith("/cards")).length;
  const start = count();
  while (count() < start + 2) await page.waitForTimeout(100);
};
const openToday = (page: Page, name: RegExp, lane = "Needs you") => section(page, lane).getByRole("button", { name }).click();
const openBoard = async (page: Page, repo: string, title: string, lane?: string) => {
  await page.getByRole("button", { name: repo, exact: true }).click();
  await page.getByRole("link", { name: "Kanban" }).click();
  // Lanes of only Done or archived cards start collapsed.
  if (lane) await page.getByRole("button", { name: `Expand ${lane} lane` }).click();
  await page.locator("section[data-status]").getByText(title, { exact: true }).click();
};
const asStatus = (state: { cards: TestCard[] }, id: string, status: string) => {
  state.cards = state.cards.map(item => item.id === id ? { ...item, status } : item);
};

for (const terminal of ["done", "archived"]) {
  test(`an open card closes in Today when it reaches ${terminal}`, async () => {
    const { page, state } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
    try {
      await openToday(page, /Card open/);
      await page.getByRole("dialog").getByRole("heading", { name: "Card open" }).waitFor();
      asStatus(state, "open", terminal);
      await page.getByRole("dialog").waitFor({ state: "detached" });
    } finally { await page.close(); }
  });

  test(`an open card closes on its board when it reaches ${terminal}`, async () => {
    const { page, state } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
    try {
      await openBoard(page, "alpha", "Card open");
      await page.getByRole("dialog").getByRole("heading", { name: "Card open" }).waitFor();
      asStatus(state, "open", terminal);
      await page.getByRole("dialog").waitFor({ state: "detached" });
    } finally { await page.close(); }
  });
}

test("an open card stays open through a nonterminal change", async () => {
  const { page, state, requests } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
  try {
    await openBoard(page, "alpha", "Card open");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card open" }).waitFor();
    asStatus(state, "open", "running");
    await polled(page, requests);
    await dialog.getByRole("heading", { name: "Card open" }).waitFor();
  } finally { await page.close(); }
});

test("opening a card that is already done or archived keeps it open", async () => {
  const { page, requests } = await open({ cards: [
    card("shipped", "/code/alpha", "done", "2026-03-01T10:00:00.000Z"),
    card("old", "/code/alpha", "archived", "2026-03-01T09:00:00.000Z"),
  ] });
  try {
    await openBoard(page, "alpha", "Card shipped", "Done");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card shipped" }).waitFor();
    await polled(page, requests);
    await dialog.getByRole("heading", { name: "Card shipped" }).waitFor();
  } finally { await page.close(); }
});

test("sidebar switches between Today and a repository board, and the choice persists", async () => {
  const { page } = await open({ cards: [card("idea", "/code/beta", "triage", "2026-03-02T08:00:00.000Z")] });
  try {
    await page.getByRole("heading", { name: "Today" }).waitFor();
    await page.getByRole("button", { name: "beta", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    await page.getByRole("heading", { name: "beta" }).waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "beta" }).waitFor();
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.getByRole("heading", { name: "Today" }).waitFor();
  } finally { await page.close(); }
});

test("Review cards past their board's threshold are marked stale and listed in Today with their actions", async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
  const { page, requests } = await open({ cards: [
    { ...card("old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), reviewSince: daysAgo(4) },
    { ...card("fresh", "/code/alpha", "review", "2026-03-01T11:00:00.000Z"), reviewSince: daysAgo(1) },
    { ...card("waiting", "/code/beta", "review", "2026-03-01T12:00:00.000Z"), reviewSince: daysAgo(6), reviewWait: "github" },
    { ...card("blocked", "/code/beta", "review", "2026-03-01T13:00:00.000Z"), reviewSince: daysAgo(5), blocked: true },
  ] });
  try {
    await eventually(() => titles(page, "Stale in review"), ["Card waiting", "Card blocked", "Card old"]);
    const stale = section(page, "Stale in review");
    const old = stale.getByRole("listitem").filter({ hasText: "Card old" });
    await old.getByText("alpha · 4d in review").waitFor();
    const waiting = stale.getByRole("listitem").filter({ hasText: "Card waiting" });
    assert.equal(await waiting.getByRole("button", { name: "Run again" }).isDisabled(), true, "GitHub still has it");
    const blocked = stale.getByRole("listitem").filter({ hasText: "Card blocked" }).getByRole("button", { name: "Run again" });
    assert.equal(await blocked.isDisabled(), true, "a card waiting on an unfinished dependency cannot run again");
    assert.match(await blocked.getAttribute("title") ?? "", /Waiting on unfinished cards/);
    await old.getByRole("button", { name: "Run again" }).click();
    await old.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Close without merging" }).click();
    await eventually(() => Promise.resolve(requests.filter(item => item.method === "POST").map(item => [item.path, item.input])), [
      ["/api/boards/board-a/cards/old/start", null],
      ["/api/boards/board-a/cards/old/close", {}],
    ]);
    await old.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByRole("heading", { name: "Card old" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "alpha", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    const lane = page.locator("section[data-status]");
    await lane.getByText("Card fresh", { exact: true }).waitFor();
    assert.deepEqual(await lane.getByTestId("stale-badge").allTextContents(), ["Stale 4d"]);
  } finally { await page.close(); }
});

test("an agent-approved card reads as approved, apart from a hand-off that needs you", async () => {
  const { page } = await open({ cards: [
    card("approved", "/code/alpha", "review", "2026-03-02T10:00:00.000Z", { reviewAction: "agent_approved" }),
    card("handed-off", "/code/alpha", "review", "2026-03-02T11:00:00.000Z", { reviewAction: "needs_you" }),
  ] });
  try {
    await eventually(() => titles(page, "Needs you"), ["Card handed-off"]);
    await eventually(() => titles(page, "Agent approved"), ["Card approved"]);
    assert.match(await page.getByRole("status", { name: "Since your last visit" }).innerText(), /1 need you/i);
    await page.getByRole("button", { name: "alpha", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    const badge = (title: string) => page.locator("section[data-status]").getByRole("button", { name: new RegExp(title) }).getByTestId("activity-badge");
    await expectText(() => badge("Card approved").textContent().then(String), "Agent approved");
    await expectText(() => badge("Card handed-off").textContent().then(String), "Needs you");
    await page.locator("section[data-status]").getByText("Card approved", { exact: true }).click();
    await expectText(() => page.getByTestId("review-action-chip").textContent().then(String), "Agent approved");
    await page.keyboard.press("Escape");
    await page.locator("section[data-status]").getByText("Card handed-off", { exact: true }).click();
    await expectText(() => page.getByTestId("review-action-chip").textContent().then(String), "Needs you");
  } finally { await page.close(); }
});
const expectText = (read: () => Promise<string>, expected: string) => eventually(() => read().then(text => text.trim()), expected);

test("With no repositories, setup replaces Today and links the trust model beside the repository field", async () => {
  const { page } = await open({ cards: [], boards: [] });
  try {
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    const link = page.getByRole("region", { name: "Repository" }).getByRole("link", { name: "What a run can do on this machine" });
    assert.equal(await link.getAttribute("href"), "https://github.com/aglowinthefield/topiary/blob/main/docs/security.md");
    assert.equal(await page.getByText("Nothing needs you.").count(), 0);
  } finally { await page.close(); }
});

test("Run again from Today asks first when run starts need confirming; cancelling sends nothing", async () => {
  const reviewSince = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
  const { page, requests } = await open({
    cards: [{ ...card("old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), reviewSince }],
    // density is applied in the same callback that stores the settings, so it marks them as loaded.
    settings: { confirmRunStart: true, density: "cozy" },
  });
  try {
    await page.locator("html[data-density=cozy]").waitFor({ state: "attached" });
    const rerun = section(page, "Stale in review").getByRole("button", { name: "Run again" });
    // The question opens in the page, since it links the trust model and the browser's own box can't.
    const dialog = page.getByRole("dialog");
    const asked = dialog.waitFor().then(() => dialog.innerText());
    // A start that skips the question fails here at once, instead of waiting for a dialog that never opens.
    const skipped = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/start")).then(() => "started without asking", () => "");
    await rerun.click();
    assert.match(await Promise.race([asked, skipped]), /Start Pi on "Card old"\? This run may use paid model tokens\. Pi runs with the Topiary server account's files and credentials\./);
    assert.match(await dialog.getByRole("link", { name: "What a run can do on this machine" }).getAttribute("href") ?? "", /docs\/security\.md$/);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "hidden" });
    await rerun.click();
    await dialog.getByRole("button", { name: "Start run" }).click();
    const starts = () => Promise.resolve(requests.filter(item => item.method === "POST").map(item => [item.path, item.input]));
    // Only the confirmed click reached the server; the cancelled one would have come first.
    await eventually(starts, [["/api/boards/board-a/cards/old/start", null]]);
  } finally { await page.close(); }
});
