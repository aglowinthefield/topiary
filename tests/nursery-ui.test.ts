import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import type { NurseryRun, NurseryTrail } from "../shared/api.js";
import { createServer } from "./vite.js";

const startedAt = "2026-04-15T20:12:00Z";
const finishedAt = "2026-04-15T20:27:00Z";
const runs: NurseryRun[] = Array.from({ length: 13 }, (_, i) => ({
  id: `run-${i}`, title: `Plant row ${i}`, boardId: "farm", cardId: `row-${i}`, repo: "/garden/farm",
  status: i === 2 ? "failed" : "review", cardStatus: "done", startedAt, finishedAt, agent: i % 2 ? "spring" : "autumn",
  calls: 3, turns: 2, turnsIncomplete: 0, attempt: 1, cost: 1, partial: false, errors: 1, mentions: ["ENOENT"],
}));
const calls: NurseryTrail = ["pwd", "cat seed", "ls"].map((preview,i) => ({
  at: Date.parse(startedAt) + i * 60_000, preview, tool: "bash", result: i === 1 ? "error" : "ok",
  durationMs: 45, mentions: i === 1 ? ["ENOENT"] : [],
}));

test("Nursery inspects a tool trail, seeks errors, filters attempts and fits a phone", async t => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", timezoneId: "UTC" });
  await page.clock.install({ time: new Date("2026-04-16T09:00:00Z") });
  await page.clock.pauseAt(new Date("2026-04-16T09:01:00Z"));
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/settings") return route.fulfill({ json: { theme: "default" } });
    if (path === "/api/boards") return route.fulfill({ json: [{ id: "farm", repo: "/garden/farm", cardCounts: {} }] });
    if (path === "/api/running/view") return route.fulfill({ json: { active: [], waiting: [], queued: {total: 0} } });
    if (path === "/api/nursery") return route.fulfill({ json: runs });
    if (path.startsWith("/api/nursery/")) return route.fulfill({ json: calls });
    return route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0] + "nursery");
  const slider = page.getByRole("slider", { name: "Tool call" });
  await slider.waitFor();
  assert.equal(await page.locator(".nursery-sill button").count(), 12);
  const pots = page.locator(".nursery-sill button");
  assert.equal(await page.getByRole("button", { name: /Plant row 2.*Run failed/ }).count(), 2);
  await pots.first().press("ArrowRight");
  await page.getByRole("link", { name: "Plant row 1", exact: true }).waitFor();
  await slider.waitFor();
  await slider.press("ArrowRight");
  await page.getByText("Call 2 / 3").waitFor();
  await slider.press("ArrowLeft");
  await page.getByText("Call 1 / 3").waitFor();
  await page.getByRole("button", {name: /Next error/}).click();
  await page.getByText("Error output mentions “ENOENT”").waitFor();
  await page.getByRole("button", {name: "Older"}).click();
  await page.getByRole("link", {name: "Plant row 12"}).waitFor();
  const watch = page.getByRole("link", { name: "Watch it in 30 seconds" });
  assert.equal(await watch.getAttribute("href"), "/nursery/run-12/time-lapse");
  await page.getByLabel("Finished when").selectOption("night");
  await page.getByRole("button", { name: /^ENOENT · / }).click();
  await page.getByText("Call 2 / 3").waitFor();
  await page.getByRole("button", { name: /spring 6 runs/ }).click();
  await page.getByRole("button", { name: "All agents" }).waitFor();
  assert.equal(await page.locator(".nursery-sill button").count(),6);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.body.scrollWidth),390);
});
