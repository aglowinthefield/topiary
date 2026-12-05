import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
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

const body = [
  "Goal: make `topiary running` one small request. Each poll fetches `/api/running` and `/api/cards`.",
  "",
  "**Why:** the sidebar polls every 10 s.",
  "",
  "## Steps",
  "",
  "- Move `runningView` to `shared/`.",
  "- Add `GET /api/running/view`.",
  "",
  "## Acceptance criteria",
  "",
  "- Tests in `tests/running-view.test.ts` match the old view.",
  "- [ ] `topiary running` makes one request.",
  "",
  "## Something else",
  "",
  "- a plain bullet",
  "",
  "See also: nothing here is a label inside a list.",
].join("\n");

test("a card body groups its sections by kind: ruled heads with icons, lead labels, numbered steps and criteria rows", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
      "/api/boards/board/cards": [{ id: "card", title: "Sections card", body, repo: "/tmp/repo", source: "manual", status: "triage", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0 }],
    };
    await route.fulfill({ json: path in data ? data[path] : path.endsWith("/approval") ? { pending: false } : [] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Sections card/ }).click();
    const details = page.locator(".markdown");
    await details.waitFor();

    const sections = await details.locator("section").evaluateAll(list => list.map(section => section.getAttribute("data-section")));
    assert.deepEqual(sections, ["steps", "criteria", null]);
    // Known heads carry an icon; an unknown head is still a ruled head, without one.
    assert.equal(await details.locator("section[data-section=steps] h2.markdown-head svg").count(), 1);
    assert.equal(await details.locator("section[data-section=criteria] h2.markdown-head svg").count(), 1);
    assert.equal(await details.locator("section:not([data-section]) h2.markdown-head svg").count(), 0);

    const leads = details.locator(".markdown-lead");
    assert.deepEqual(await leads.allInnerTexts(), ["Goal", "Why", "See also"].map(text => text.toUpperCase()));
    assert.equal(await leads.first().locator("svg").count(), 1, "Goal is a known kind, so its lead has an icon");
    const paragraph = async (index: number) => (await details.locator("p").nth(index).innerText()).replace(/\s+/g, " ");
    assert.match(await paragraph(0), /^GOAL make topiary running one small request/);
    assert.match(await paragraph(1), /^WHY the sidebar polls/);

    const listStyle = (selector: string) => details.locator(selector).evaluate(list => getComputedStyle(list).listStyleType);
    assert.equal(await listStyle("section[data-section=steps] > ul"), "decimal");
    assert.equal(await listStyle("section[data-section=criteria] > ul"), "none");
    assert.equal(await listStyle("section:not([data-section]) > ul"), "disc");
    assert.equal(await details.locator("section[data-section=criteria] input[type=checkbox]").count(), 1);

    const code = await details.locator("p code").first().evaluate(element => getComputedStyle(element).backgroundColor);
    assert.equal(code, "rgba(0, 0, 0, 0)", "inline code has no box");
  } finally {
    await page.close();
  }
});
