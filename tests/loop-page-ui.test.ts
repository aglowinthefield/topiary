import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { detail, hash } from "./loop-detail.js";

let server: ViteDevServer;
let browser: Browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const row = { name: "tidy", kind: "ok", tone: "quiet", state: "Finished 6h ago", also: "next in 16h", detail: [] };
/** Today with one loop whose changes the fake server applies. `refuse` makes the next change fail. */
async function open(first = detail(), clock = false) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  if (clock) await page.clock.install();
  const state = { loop: first as Record<string, unknown>, sent: [] as Record<string, string>[], refuse: "", hold: null as Promise<void> | null };
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: [{ id: "board-a", repo: "/code/alpha", autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {}, cost24h: 0 }] });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/running/view") return route.fulfill({ json: { active: [], waiting: [], ready: [], triage: [], queued: { total: 0, runs: 0, reviews: 0, drafts: 0, prs: 0 }, loops: { rows: [row], note: "" } } });
    if (path !== "/api/loops/tidy") return route.fulfill({ json: [] });
    if (request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, string>;
      state.sent.push(body);
      await state.hold;
      if (state.refuse) return route.fulfill({ status: 400, json: { error: state.refuse } });
      if (body.action === "pause" || body.action === "resume") state.loop = { ...state.loop, paused: body.action === "pause" };
      if (body.action === "restart") state.loop = { ...state.loop, stopped: [] };
      if (body.action === "schedule") state.loop = { ...state.loop, schedule: body.schedule };
      if (body.action === "save") state.loop = { ...state.loop, instructions: { ...first.instructions, text: body.text, hash: "b".repeat(64) } };
    }
    return route.fulfill({ json: { ...state.loop, row } });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("region", { name: "Loops" }).getByRole("link", { name: "tidy" }).click();
  await page.getByRole("heading", { name: "tidy", exact: true }).waitFor();
  return { page, state };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("a loop opens from Today, and can be paused, resumed, run and rescheduled", async () => {
  const { page, state } = await open();
  try {
    assert.equal(new URL(page.url()).pathname, "/loop/tidy");
    for (const text of ["Tidies the backlog.", "Every day at 03:30 EST", "Desk", "after 4 empty runs", "Filed 3 cards", "File up to 8 cards."]) await page.getByText(text).waitFor();
    await button(page, "Pause").click();
    await button(page, "Resume").click();
    await button(page, "Pause").waitFor();
    await button(page, "Run now").click();
    await page.getByRole("dialog").getByRole("button", { name: "Run now" }).click();
    await button(page, "Change schedule").click();
    await page.getByLabel("Day").selectOption("Mon");
    await page.getByLabel("Time").fill("06:15");
    await button(page, "Save schedule").click();
    await page.getByText("Mondays at 06:15 EST").waitFor();
    assert.deepEqual(state.sent, [{ action: "pause" }, { action: "resume" }, { action: "run" }, { action: "schedule", schedule: "Mon *-*-* 06:15:00" }]);
    await page.goBack();
    await page.getByRole("heading", { name: "Today" }).waitFor();
  } finally { await page.close(); }
});

test("an edit survives a reload and a refusal, and is saved after its changes were shown", async () => {
  const { page, state } = await open(detail({ instructions: { ...detail().instructions, published: "me/skills" } }));
  try {
    await button(page, "Edit instructions").click();
    assert.ok(await button(page, "Review changes").isDisabled());
    const next = detail().instructions.text.replace("8", "5");
    await page.getByRole("textbox", { name: "Instructions" }).fill(next);
    await page.reload();
    await button(page, "Review changes").click();
    await page.getByText("File up to 5 cards.").waitFor();
    await page.getByText("File up to 8 cards.").waitFor();
    await page.getByText("publishes this text to me/skills").waitFor();
    state.refuse = "the instructions changed since you opened them";
    await button(page, "Save and publish").click();
    await page.getByRole("alert").getByText(state.refuse).waitFor();
    state.refuse = "";
    // Nothing can be typed while a save runs, since the save clears the edit.
    let release = () => {};
    state.hold = new Promise(resolve => { release = resolve; });
    await button(page, "Save and publish").click();
    await page.locator("button:disabled", { hasText: "Keep editing" }).waitFor();
    release();
    await button(page, "Edit instructions").waitFor();
    assert.deepEqual(state.sent.at(-1), { action: "save", hash, text: next });
    await page.getByText("File up to 5 cards.").waitFor();
  } finally { await page.close(); }
});

test("a loop its off rule stopped says so, and offers a restart only when it can restart", async () => {
  const halves = await open(detail({ stopped: ["Sentry"] }));
  try {
    await button(halves.page, "Restart Sentry").click();
    await button(halves.page, "Restart Sentry").waitFor({ state: "detached" });
    assert.deepEqual(halves.state.sent, [{ action: "restart" }]);
  } finally { await halves.page.close(); }
  const { page } = await open(detail({ paused: true, stopped: ["tidy"], restarts: false }));
  try {
    await page.getByText("Stopped by its off rule").waitFor();
    assert.ok(await button(page, "Run now").isDisabled());
    assert.equal(await page.getByRole("button", { name: /Resume|Restart|Pause/ }).count(), 0);
  } finally { await page.close(); }
});

test("a reading asked for during a change doesn't undo it when it lands afterwards", async () => {
  const { page, state } = await open(detail(), true);
  try {
    await button(page, "Pause").waitFor();
    let answer = () => {}, change = () => {};
    const held = new Promise<void>(resolve => { answer = resolve; });
    state.hold = new Promise(resolve => { change = resolve; });
    const old = { ...state.loop, row };
    await page.route("**/api/loops/tidy", async route => {
      if (route.request().method() === "POST") return route.fallback();
      await held;
      await route.fulfill({ json: old });
    });
    const asked = page.waitForRequest(request => request.method() === "GET" && request.url().endsWith("/api/loops/tidy"));
    await button(page, "Pause").click();
    await page.locator("button:disabled", { hasText: "Pause" }).waitFor();
    await page.clock.runFor(10_000);
    await asked;
    change();
    await button(page, "Resume").waitFor();
    const landed = page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith("/api/loops/tidy"));
    answer();
    await (await landed).finished();
    await page.clock.runFor(100);
    assert.ok(await button(page, "Resume").isVisible());
  } finally { await page.close(); }
});
