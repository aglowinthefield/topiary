import type { Page, Route } from "playwright";

// Shared by chat-ui.test.ts and chat-pane-ui.test.ts, which are split by topic so CI's shards can run them in parallel.

export const boards = [{ id: "b1", repo: "/tmp/b1", remoteUrl: "" }];
export const chat = { id: "c1", boardId: "b1", title: "What is blocked?", model: "openai/gpt-6.1-sol", thinking: "low", createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z" };
export const messages = [
  { id: "m1", chatId: "c1", role: "user", body: "What is blocked?", parts: [], createdAt: "2025-01-01T00:00:00Z" },
  { id: "m2", chatId: "c1", role: "agent", body: "Card B waits on A.", createdAt: "2025-01-01T00:00:01Z",
    parts: [
      { type: "tool", id: "t1", name: "bash", input: "topiary cards", output: "A\nB", status: "done" },
      { type: "text", text: "Card B waits on A." },
    ] },
];

/**
 * Serves a board whose chats carry unread counts the test can change, logging stream opens and view updates. Like the
 * server it keeps each open stream's view and the revision of its last update, so finishTurn() counts a turn only
 * when no view is looking. onView can answer a view update itself, for example to fail or delay it.
 */
export async function unreadHarness(page: Page, list: { id: string; topic: string; unread: number }[]) {
  const views: string[] = [];
  const watching = new Map<string, { chatId: string; looking: boolean; revision: number }>();
  const read = (id: string) => { list.find(item => item.id === id)!.unread = 0; };
  const harness = {
    views,
    onView: undefined as undefined | ((looking: boolean, route: Route) => Promise<boolean>),
    finishTurn(id: string) {
      if (![...watching.values()].some(view => view.chatId === id && view.looking)) list.find(item => item.id === id)!.unread++;
    },
  };
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    const total = list.reduce((sum, item) => sum + item.unread, 0);
    if (path === "/api/boards") return route.fulfill({ json: [{ ...boards[0], chatUnread: total }] });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/boards/b1/chats") return route.fulfill({ json: list.map(item => ({ ...chat, ...item })) });
    if (path === "/api/test/closed") {
      watching.delete(new URL(url.searchParams.get("stream")!, url).searchParams.get("viewer")!);
      return route.fulfill({ json: {} });
    }
    const match = path.match(/^\/api\/boards\/b1\/chats\/(c\d)(?:\/(events|view))?$/);
    if (match?.[2] === "events") {
      views.push(`${match[1]} open looking=${url.searchParams.get("looking")}`);
      watching.set(url.searchParams.get("viewer")!, { chatId: match[1], looking: url.searchParams.get("looking") === "1", revision: 0 });
      if (url.searchParams.get("looking") === "1") read(match[1]);
      return route.fulfill({ contentType: "text/event-stream", body: ": idle\n\n" });
    }
    if (match?.[2] === "view") {
      const { viewer, looking, revision } = route.request().postDataJSON() as { viewer: string; looking: boolean; revision: number };
      views.push(`${match[1]} view looking=${looking}`);
      if (harness.onView && await harness.onView(looking, route)) return;
      const view = watching.get(viewer);
      if (view && revision > view.revision) {
        Object.assign(view, { looking, revision });
        if (looking) read(match[1]);
      }
      return route.fulfill({ json: { ok: true, known: !!view } });
    }
    if (match) return route.fulfill({ json: { chat: { ...chat, ...list.find(item => item.id === match[1]) }, messages: [], live: null } });
    await route.fulfill({ json: [] });
  });
  const nav = page.getByRole("navigation", { name: "Chats" });
  const unreadOf = (label: string) => nav.locator("div", { has: page.getByRole("button", { name: label, exact: true }) }).locator("[data-unread]");
  return { ...harness, harness, nav, unreadOf };
}

/**
 * Waits for Inter to load and the render it causes to land. The chat list measures its labels in the font on screen,
 * so a maximum read while the fallback still shows would change under the test once Inter swaps in.
 */
export async function fontsLoaded(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** Polls until `condition` holds; the test runner's per-test timeout ends a wait that never does. */
export async function waitUntil(condition: () => boolean | Promise<boolean>) {
  while (!(await condition())) await new Promise(resolve => setTimeout(resolve, 25));
}

export const fresh = { ...chat, id: "c2", title: "", createdAt: "2025-01-02T00:00:00Z", updatedAt: "2025-01-02T00:00:00Z" };

/** Waits until `check` holds; the test runner's per-test timeout ends a wait that never does. */
export async function expectEventually(check: () => boolean | Promise<boolean>) {
  while (!(await check())) await new Promise(resolve => setTimeout(resolve, 100));
}
