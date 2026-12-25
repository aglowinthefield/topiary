import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import type { RunStory } from "../shared/run-story.js";
import { readStory } from "../server/nursery-session.js";
import { inventedRoot, inventedStart, writeInventedRun } from "./fixtures/invented-run.js";
import { createServer } from "./vite.js";

const title = "Watering reminders fire twice when the clocks change";

/** The app over one invented run, told by the server's own reader. `until` shows it as it stood while still running. */
async function withRun(until: string | undefined, use: (page: Page, url: (path: string) => string, story: RunStory) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "timelapse-ui-"))), sessionFile = join(dir, "run.jsonl");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const { finishedAt, cost, turns } = writeInventedRun(sessionFile), run = { id: "r1", sessionId: "e0", sessionFile, startedAt: inventedStart, finishedAt: until ?? finishedAt };
    const row = { id: "r1", attempt: 1, status: until ? "running" : "done", startedAt: inventedStart, finishedAt: until ? null : finishedAt, cost };
    const story: RunStory = { run: { ...row, agent: "pi", error: null }, card: { id: "c1", title, repo: inventedRoot, board: "b1" }, ...(await readStory(run, dir)).summary };
    const pot = { ...row, title, repo: inventedRoot, turns, agent: "pi", calls: 1, errors: 0, mentions: [], boardId: "b1", cardId: "c1", cardStatus: "done" };
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    if (until) {
      await page.clock.install({time: new Date(Date.parse(until) - 60_000)});
      await page.clock.pauseAt(new Date(until));
    }
    await page.route("**/api/**", async route => {
      const { pathname } = new URL(route.request().url()), step = /\/story\/(\d+)$/.exec(pathname);
      if (pathname === "/api/boards") return route.fulfill({ json: [{ id: "b1", repo: inventedRoot }] });
      if (pathname === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (pathname === "/api/nursery") return route.fulfill({ json: [{...pot, id: "newer", title: "A later attempt"}, pot] });
      if (pathname.startsWith("/api/nursery/")) return route.fulfill({json: []});
      if (pathname === "/api/running/view") return route.fulfill({json: {active: [], waiting: [], queued: {total: 0}}});
      if (pathname === "/api/runs/r1/story") return route.fulfill({ json: story });
      if (step) return route.fulfill({ json: (await readStory(run, dir, Number(step[1]))).detail });
      return route.fulfill({ json: [] });
    });
    await use(page, path => new URL(path, server.resolvedUrls!.local[0]).href, story);
  } finally { await browser.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("a run opens from a pot, and its moments, files and steps lead to each other", () => withRun(undefined, async (page, url) => {
  await page.goto(url("/today"));
  await page.keyboard.press("g");
  await page.keyboard.press("n");
  const pot = page.locator(".nursery-sill button").nth(1);
  await pot.click();
  const watch = page.getByRole("link", {name: "Watch it in 30 seconds"});
  await watch.click();
  await page.getByRole("heading", { level: 1, name: title }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/nursery/r1/time-lapse");

  const slider = page.getByRole("slider", { name: "Time in the run" });
  const end = Number(await slider.getAttribute("aria-valuemax"));
  assert.equal(Number(await slider.getAttribute("aria-valuenow")), end, "at rest the whole run is grown");
  const moments = page.getByRole("region", { name: "Moments" });
  await moments.getByRole("button", { name: /May have been stuck: 3 failing checks.*A guess/ }).click();
  assert.ok(Number(await slider.getAttribute("aria-valuenow")) < end);

  // A file narrows the steps to those that named it.
  const steps = page.getByRole("region", { name: "Step by step" });
  await page.getByRole("button", { name: /^packages\/server\/src\/calendar\.ts:/ }).click();
  await steps.getByText("Only steps that named").waitFor();
  assert.equal(await steps.getByRole("listitem").count(), 1);
  await steps.getByRole("button", { name: "Show all files" }).click();

  await steps.getByRole("searchbox").fill("whole suite");
  await steps.getByRole("button", { name: /Running the whole suite now/ }).click();
  await steps.getByText("pass 213").waitFor();

  await page.getByRole("link", {name: "Back to Nursery"}).click();
  await watch.waitFor();
  assert.equal(await pot.getAttribute("aria-pressed"), "true");
  await watch.click();
  await slider.waitFor();
  await page.goBack();
  await watch.waitFor();
  assert.equal(await pot.getAttribute("aria-pressed"), "true");
}));

test("keys play, pause and step through a run", () => withRun(undefined, async (page, url) => {
  await page.goto(url("/nursery/r1/time-lapse"));
  const slider = page.getByRole("slider", { name: "Time in the run" }), now = async () => Number(await slider.getAttribute("aria-valuenow"));
  await slider.waitFor();
  await page.keyboard.press("Home");
  assert.equal(await now(), 0);
  await page.keyboard.press("ArrowRight");
  const second = await now();
  assert.ok(second > 0);
  await page.keyboard.press("ArrowLeft");
  assert.ok(await now() < second);
  await page.keyboard.press(" ");
  await page.getByRole("button", { name: "Pause" }).waitFor();
  await page.keyboard.press(" ");
  await page.getByRole("button", { name: "Keep watching" }).waitFor();
}));

test("a run still going shows what it is doing and has nothing to play", () => withRun("2026-01-14T15:10:00.000Z", async (page, url, story) => {
  await page.goto(url("/nursery/r1/time-lapse"));
  await page.getByText("Waiting for a command").waitFor();
  await page.getByText(/^Going for 10m/).waitFor();
  assert.equal(await page.getByRole("button", { name: /Watch it in/ }).count(), 0);
  const list = page.getByRole("region", {name: "Step by step"}).getByRole("list");
  const remaining = () => list.evaluate(box => box.scrollHeight - box.clientHeight - box.scrollTop);
  const append = async (said: string) => {
    story.steps.push({...story.steps[0], id: story.steps.length, said});
    await page.clock.runFor(2000);
    await list.getByText(said).waitFor({state: "attached"});
  };
  const scroll = (end: boolean) => list.evaluate((box, end) => {
    box.scrollTop = end ? box.scrollHeight : 0;
    box.dispatchEvent(new Event("scroll"));
  }, end);
  assert.ok(await list.evaluate(box => box.scrollTop > 0));
  await scroll(false);
  await append("New step while reading");
  assert.equal(await list.evaluate(box => box.scrollTop), 0);
  await scroll(true);
  await append("Another step at the end");
  assert.ok(await remaining() <= 2);
}));

const liveTime = "2026-01-14T15:10:00.000Z";
const film = "/nursery/r1/time-lapse";

test("a failed run shows its status and error instead of claiming it finished with a report", () => withRun(undefined, async (page, url, story) => {
  story.run.status = "failed";
  story.run.error = "Water supply interrupted";
  await page.goto(url(film));
  await page.locator(".lapse-stage").waitFor();
  const text = await page.locator(".lapse").innerText();
  assert.match(text, /Run failed/);
  assert.match(text, /Water supply interrupted/);
  assert.doesNotMatch(text, /Finished with a report/);
}));

async function countPolls(page: Page) {
  await page.addInitScript(() => {
    const fetch = window.fetch;
    let polls = 0;
    window.fetch = (...args) => {
      const data = document.documentElement.dataset;
      if (String(args[0]).endsWith("/story")) data.polls = String(++polls);
      return fetch(...args);
    };
  });
  return () => page.evaluate(() => Number(document.documentElement.dataset.polls));
}

test("a hidden time-lapse stops polling and refreshes once when visible", () => withRun(liveTime, async (page, url) => {
  const polls = await countPolls(page);
  await page.goto(url(film));
  await page.locator(".lapse-stage").waitFor();
  const hide = (hidden: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, "hidden", {configurable: true, value: hidden});
    Object.defineProperty(document, "visibilityState", {configurable: true, value: hidden ? "hidden" : "visible"});
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await hide(true);
  await page.clock.runFor(6500);
  assert.equal(await polls(), 1);
  await hide(false);
  assert.equal(await polls(), 2);
}));

test("a missing run does not poll forever", () => withRun(liveTime, async (page, url) => {
  const polls = await countPolls(page);
  await page.route("**/api/runs/r1/story", route => route.fulfill({status: 404, json: {error: "Run missing"}}));
  await page.goto(url(film));
  await page.getByText("Run missing").waitFor();
  await page.clock.runFor(30_000);
  assert.equal(await polls(), 1);
}));

test("a selected live moment stays selected as steps arrive", () => withRun(liveTime, async (page, url, story) => {
  await page.goto(url(film));
  const moments = page.getByRole("region", {name: "Moments"});
  await moments.getByRole("button").first().click();
  const selected = page.locator("li[aria-current=step]");
  const before = await selected.getAttribute("data-step");
  assert.notEqual(before, String(story.steps.length - 1));
  story.steps.push({...story.steps[0], id: story.steps.length, said: "The next task"});
  await page.clock.runFor(2000);
  await page.getByRole("region", {name: "Step by step"}).getByText("The next task").waitFor({state: "attached"});
  assert.equal(await selected.getAttribute("data-step"), before);
}));

test("the live garden draws at most one frame every 80 ms", () => withRun(liveTime, async (page, url) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(url(film));
  const canvas = page.locator(".lapse-stage canvas");
  await canvas.waitFor();
  await page.clock.runFor(160);
  await canvas.evaluate(canvas => {
    const context = (canvas as HTMLCanvasElement).getContext("2d")!;
    const clear = context.clearRect.bind(context);
    canvas.dataset.frames = "0";
    context.clearRect = (...args) => { canvas.dataset.frames = String(Number(canvas.dataset.frames) + 1); clear(...args); };
  });
  await page.clock.runFor(800);
  const frames = Number(await canvas.getAttribute("data-frames"));
  assert.ok(frames > 0 && frames <= 10, `${frames} frames in 800ms`);
}));

test("a partial live run does not present the last captured command as current", () => withRun(liveTime, async (page, url, story) => {
  story.partial = true;
  await page.goto(url(film));
  await page.getByText(/^Partial session/).waitFor();
  await page.locator(".lapse-stage canvas").waitFor();
  assert.doesNotMatch(await page.locator(".lapse-stage").innerText(), /Waiting for a command|npm test|Last check|Working out a reply/);
}));
