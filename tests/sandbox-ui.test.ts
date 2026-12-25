import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const boards = [{ id: "lab", repo: "/tmp/lab" }, { id: "plain", repo: "/tmp/plain" }];
const file = (path: string) => `/api/boards/lab/sandbox/file?${new URLSearchParams({ branch: "lab/a", path })}`;
const image = file("docs/lab/in.png");
const at = "2026-01-01T00:00:00.000Z";
const entry = { branch: "lab/a", copies: [], changedAt: at };
const journal = {
  name: "<b>The shed</b>",
  branches: [
    { name: "lab/a", message: "Say more", committedAt: at, open: { text: "http://127.0.0.1:8080", url: "http://127.0.0.1:8080/" } },
    { name: "lab/b", message: "Nothing yet", committedAt: at, open: { text: "javascript:alert(1)", url: null } },
  ],
  moreBranches: false,
  entries: [
    ...Array.from({ length: 30 }, (_, i) => ({ ...entry, title: `Night ${i}`, path: `docs/lab/${i}.md` })),
    { ...entry, title: "First night", path: "docs/lab/first night.md" },
    { ...entry, title: "The next", path: "docs/lab/next.md" },
  ],
  moreEntries: true,
  skipped: [{ branch: "lab/a", path: "docs/lab/big.md", reason: "is over 1 MB" }],
};
const texts: Record<string, string> = {
  [file("docs/lab/first night.md")]: "# First night\n\nA line\nthat wraps.\n\n<img src=x onerror=\"window.ran = true\">\n\n![Seedling](in.png)\n\n![Lost](lost.png)\n\n![Outside](https://example.com/out.png)\n\n    pnpm start\n\n```constructor\nfenced\n```\n\n```__proto__\nfenced too\n```\n\n## Then\n\nRead [the next](next.md), not [this page](page.html).\n" + "\nMore.\n".repeat(100),
  [file("docs/lab/next.md")]: "# The next\n\nShort.\n",
};

test("the Sandbox tab opens an entry, and a board without a lab has no tab", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const outside: string[] = [], asked: string[] = [];
    let sendText = () => {};
    const textHeld = new Promise<void>(resolve => { sendText = resolve; });
    page.on("request", request => { if (request.url().includes("example.com")) outside.push(request.url()); });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/boards") return route.fulfill({ json: boards });
      if (url.pathname === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      asked.push(url.pathname + url.search);
      if (texts[url.pathname + url.search]) await textHeld;
      if (texts[url.pathname + url.search]) return route.fulfill({ contentType: "text/plain", body: texts[url.pathname + url.search] });
      if (url.pathname.endsWith("/sandbox/file") && url.pathname + url.search !== image) return route.fulfill({ status: 404, json: { error: "File not found" } });
      if (url.pathname + url.search === image) return route.fulfill({ contentType: "image/png", body: png });
      return route.fulfill({ json: [] });
    });
    // After the mock above, whose boards have no lab (tests/setup.ts).
    await page.route("**/api/boards/lab/sandbox", route => route.fulfill({ json: journal }));
    const plainAsked: string[] = [];
    page.on("request", request => { if (request.url().endsWith("/api/boards/plain/sandbox")) plainAsked.push(request.url()); });
    await page.goto(new URL("/board/lab", server.resolvedUrls!.local[0]).href);
    // The agents' name is shown as the text they wrote.
    const tab = page.getByRole("link", { name: "<b>The shed</b>", exact: true });
    await tab.click();
    await page.getByRole("heading", { level: 1, name: "<b>The shed</b>" }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/board/lab/sandbox");
    assert.equal(await page.getByRole("link", { name: "http://127.0.0.1:8080" }).getAttribute("href"), "http://127.0.0.1:8080/");
    await page.getByText("javascript:alert(1)").waitFor();
    assert.equal(await page.locator("a[href^='javascript']").count(), 0);
    await page.getByText("Skipped docs/lab/big.md on lab/a: it is over 1 MB.").waitFor();
    await page.getByText("Older entries aren't listed.").waitFor();
    // Texts are read when an entry opens, and a repository folded in the sidebar isn't asked about.
    assert.deepEqual(asked.filter(path => path.includes("/sandbox/file")), []);
    assert.deepEqual(plainAsked, []);

    // On a phone the list is below the sidebar. An entry opens at its title, and is still there once its text has come.
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 500 });
    await page.evaluate(() => new Promise(resolve => { addEventListener("scroll", resolve, { once: true }); scrollTo(0, document.documentElement.scrollHeight); }));
    await page.getByRole("link", { name: "First night" }).click();
    const title = page.getByRole("heading", { level: 1, name: "First night" });
    await page.getByText("Reading the entry…").waitFor();
    sendText();
    await page.getByRole("article").getByText("fenced too").waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const { y } = (await title.boundingBox())!;
    assert.ok(y >= 0 && y < 200, `the title is ${y} px down`);
    await page.setViewportSize(desktop);
    const article = page.getByRole("article");
    await article.getByText("A line that wraps.").waitFor();
    await article.getByText("<img src=x").waitFor();
    assert.deepEqual(await article.locator("pre").allInnerTexts(), ["pnpm start", "fenced", "fenced too"]);
    // The title is the page's heading, so the text doesn't repeat it, and an image that isn't there leaves its description.
    assert.equal(await article.getByRole("heading", { name: "First night" }).count(), 0);
    await article.getByText("Lost (image unavailable)").waitFor();
    assert.equal(await article.getByRole("link", { name: "Lost" }).count(), 0);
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
