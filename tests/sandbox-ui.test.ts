import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const boards = [{ id: "lab", repo: "/tmp/lab" }, { id: "plain", repo: "/tmp/plain" }];
const image = `/api/boards/lab/sandbox/images/${"a".repeat(40)}?path=docs%2Flab%2Fin.png`;
const at = "2026-01-01T00:00:00.000Z";
const entry = { branch: "lab/a", changedAt: at, image: null, images: {}, links: {} };
const journal = {
  name: "<b>The shed</b>",
  talkUrl: "https://github.com/o/r/issues/7",
  branches: [
    { name: "lab/a", message: "Say more", committedAt: at, open: { text: "http://127.0.0.1:8080", url: "http://127.0.0.1:8080/" } },
    { name: "lab/b", message: "Nothing yet", committedAt: at, open: { text: "javascript:alert(1)", url: null } },
  ],
  entries: [
    { ...entry, id: "lab/a:first night.md", title: "First night", path: "docs/lab/first night.md", images: { "in.png": image }, links: { "next.md": "#lab/a:next.md" },
      markdown: "# First night\n\nA line\nthat wraps.\n\n<img src=x onerror=\"window.ran = true\">\n\n![Seedling](in.png)\n\n![Outside](https://example.com/out.png)\n\n    pnpm start\n\n## Then\n\nRead [the next](next.md), not [this page](page.html).\n" },
    { ...entry, id: "lab/a:next.md", title: "The next", path: "docs/lab/next.md", markdown: "# The next\n\nShort.\n" },
  ],
  skipped: [{ branch: "lab/a", path: "docs/lab/big.md", reason: "is over 1 MB" }],
};

test("the Sandbox tab opens an entry, and a board without a lab has no tab", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const outside: string[] = [];
    page.on("request", request => { if (request.url().includes("example.com")) outside.push(request.url()); });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/boards") return route.fulfill({ json: boards });
      if (url.pathname === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (url.pathname + url.search === image) return route.fulfill({ contentType: "image/png", body: png });
      return route.fulfill({ json: [] });
    });
    // After the mock above, whose boards have no lab (tests/setup.ts).
    await page.route("**/api/boards/lab/sandbox", route => route.fulfill({ json: journal }));
    await page.goto(new URL("/board/lab", server.resolvedUrls!.local[0]).href);
    // The agents' name is shown as the text they wrote.
    const tab = page.getByRole("link", { name: "<b>The shed</b>", exact: true });
    await tab.click();
    await page.getByRole("heading", { level: 1, name: "<b>The shed</b>" }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/board/lab/sandbox");
    assert.equal(await page.getByRole("link", { name: "Talk to the agents" }).getAttribute("href"), journal.talkUrl);
    assert.equal(await page.getByRole("link", { name: "http://127.0.0.1:8080" }).getAttribute("href"), "http://127.0.0.1:8080/");
    await page.getByText("javascript:alert(1)").waitFor();
    assert.equal(await page.locator("a[href^='javascript']").count(), 0);
    await page.getByText("Skipped docs/lab/big.md on lab/a: it is over 1 MB.").waitFor();

    await page.getByRole("link", { name: "First night" }).click();
    await page.getByRole("heading", { level: 1, name: "First night" }).waitFor();
    const article = page.getByRole("article");
    await article.getByText("A line that wraps.").waitFor();
    await article.getByText("<img src=x").waitFor();
    assert.equal(await article.locator("pre").innerText(), "pnpm start");
    assert.deepEqual(await article.locator("img").evaluateAll(images => images.map(item => item.getAttribute("src"))), [image]);
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>("article img")?.naturalWidth === 1);
    assert.equal(await article.getByRole("link", { name: "this page" }).count(), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { ran?: boolean }).ran), undefined);
    assert.deepEqual(outside, []);
    await article.getByRole("link", { name: "the next" }).click();
    await page.getByRole("heading", { level: 1, name: "The next" }).waitFor();
    // An entry keeps its address, and the tab goes back to the list.
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "The next" }).waitFor();
    await tab.click();
    await page.getByRole("list", { name: "Journal entries" }).waitFor();

    await page.getByRole("button", { name: "plain", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "plain" }).waitFor();
    await tab.waitFor({ state: "hidden" });
    assert.deepEqual(await page.locator("[data-repo-id='plain'] a").allInnerTexts(), ["Kanban", "Visualizer", "Chat"]);
    // The address of a tab the board doesn't have says so.
    await page.goto(new URL("/board/plain/sandbox", page.url()).href);
    await page.getByText("No lab branch here has a docs/lab/ folder.").waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});
