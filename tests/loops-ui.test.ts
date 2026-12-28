import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "vite";

// The Loops section on Today: read-only rows from the server's running view.

let server: ViteDevServer;
let browser: Browser;

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const loop = (name: string, fields: Record<string, unknown> = {}) => ({ name, kind: "ok", tone: "quiet", state: "Finished 6h ago", also: "next in 16h", detail: ["Finished 6h ago · next in 16h"], ...fields });

async function open(loops: unknown, viewport = { width: 1400, height: 900 }) {
  const page = await browser.newPage({ viewport });
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: [{ id: "board-a", repo: "/code/alpha", autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {}, cost24h: 0 }] });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/running/view") return route.fulfill({ json: { active: [], waiting: [], ready: [], triage: [], queued: { total: 0, runs: 0, reviews: 0, drafts: 0, prs: 0 }, loops } });
    return route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("heading", { name: "Today" }).waitFor();
  return page;
}

test("Today lists loops, and marks only the ones that run, broke or wait for you", async () => {
  const page = await open({ note: "", rows: [
    loop("triage"),
    loop("tidy", { kind: "running", state: "Running for 4m" }),
    loop("digest", { kind: "failed", tone: "wrong", state: "Mail: failed 2h ago" }),
    loop("retro", { tone: "you", also: "2 waiting for you" }),
  ] });
  try {
    const row = (name: string) => page.getByRole("region", { name: "Loops" }).getByRole("listitem").filter({ hasText: name });
    await row("triage").getByText("Finished 6h ago").waitFor();
    const marks = async (name: string) => [await row(name).locator("[data-slot=badge]").allTextContents(), await row(name).locator("svg.grow-mark").count()];
    assert.deepEqual(await marks("triage"), [[], 0]);
    assert.deepEqual(await marks("tidy"), [[], 1]);
    assert.deepEqual(await marks("digest"), [["Mail: failed 2h ago"], 0]);
    assert.deepEqual(await marks("retro"), [["2 waiting for you"], 0]);
  } finally { await page.close(); }
});

test("Today says why it can't list loops, and has no section on a server without them", async () => {
  const broken = await open({ rows: [], note: "Can't check: sched not found" });
  try { await broken.getByRole("region", { name: "Loops" }).getByText("Can't check: sched not found").waitFor(); }
  finally { await broken.close(); }
  const without = await open(undefined);
  try {
    await without.getByText("Nothing running.").waitFor();
    assert.equal(await without.getByRole("region", { name: "Loops" }).count(), 0);
  } finally { await without.close(); }
});
