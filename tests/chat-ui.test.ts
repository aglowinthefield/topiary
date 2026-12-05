import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Locator, type Page, type Route } from "playwright";
import { createServer } from "./vite.js";
import { boards, chat, messages, unreadHarness, waitUntil, fresh, expectEventually } from "./chat-ui-fixture.js";

// The Chat tab's list of chats: listing and topics, unread counts as focus and streams come and go, and discarding
// empty chats. The chat pane itself is in chat-pane-ui.test.ts.

test("the Chat tab lists chats, shows tool calls, streams the live reply", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/b1/chats" && route.request().method() === "POST") return route.fulfill({ json: { ...chat, id: "c2", title: "" } });
      if (path === "/api/boards/b1/chats/c2") return route.fulfill({ json: { chat: { ...chat, id: "c2", title: "" }, messages: [], live: null } });
      if (path === "/api/boards/b1/chats/c2/events") return route.fulfill({ contentType: "text/event-stream", body: ": idle\n\n" });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [chat] });
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat, messages, live: null } });
      if (path === "/api/boards/b1/chats/c1/events") {
        const live = { startedAt: "2025-01-01T00:00:02Z", parts: [{ type: "text", text: "Streaming **now**" }] };
        return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "live", live })}\n\n` });
      }
      await route.fulfill({ json: [] });
    });
    await page.goto(server.resolvedUrls!.local[0]);
    const row = page.getByRole("button", { name: "b1", exact: true });
    await row.waitFor();
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
    await page.getByRole("link", { name: "Chat", exact: true }).click();
    assert.match(page.url(), /\/board\/b1\/chat$/);
    await page.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: "What is blocked?", exact: true }).waitFor();
    await page.locator("[data-role='agent']").getByText("Card B waits on A.").waitFor();
    assert.equal(await page.locator("[data-tool='bash']").count(), 1);
    await page.locator("[data-live='true']").getByText("now").waitFor();
    assert.equal(await page.getByRole("button", { name: "Stop" }).count(), 1, "a live reply offers Stop, not Send");
    assert.equal(await page.getByRole("button", { name: "Send" }).count(), 0);

    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const box = page.getByRole("textbox", { name: "Message the agent" });
    await box.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message the agent");
    await page.keyboard.type("hello");
    assert.equal(await box.inputValue(), "hello", "New chat leaves the message box focused for typing");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("the chat list shows each chat's topic, updates it live, and collapses to a rail", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    const named = { ...chat, title: "Why is card B still waiting after A finished yesterday?", topic: "" };
    const other = { ...chat, id: "c2", title: "Please clean up the triage lane", topic: "Triage cleanup" };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [named, other] });
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat: named, messages, live: null } });
      if (path === "/api/boards/b1/chats/c1/events")
        return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "chat", chat: { ...named, topic: "Card B waiting" } })}\n\n` });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const nav = page.getByRole("navigation", { name: "Chats" });
    await nav.getByRole("button", { name: "Triage cleanup", exact: true }).waitFor();
    await nav.getByRole("button", { name: "Card B waiting", exact: true }).waitFor();
    assert.equal(await nav.getByRole("button", { name: "Card B waiting", exact: true }).getAttribute("title"), named.title, "the full first line is the tooltip");

    await nav.getByRole("button", { name: "Collapse chat list" }).click();
    assert.equal(await nav.getAttribute("data-collapsed"), "true");
    assert.ok((await nav.boundingBox())!.width < 80, "collapsed to a narrow rail");
    assert.equal(await nav.getByRole("button", { name: "Delete Triage cleanup" }).count(), 0);
    await nav.getByRole("button", { name: "Triage cleanup", exact: true }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Expand chat list" }).click();
    assert.equal(await nav.getAttribute("data-collapsed"), null, "the choice survives a reload, and expanding restores the list");
    assert.ok((await nav.boundingBox())!.width > 200);
    await nav.getByRole("button", { name: "Delete Triage cleanup" }).waitFor({ state: "attached" });
  } finally {
    await browser.close();
    await server.close();
  }
});

// Stands in for the browser's focus and EventSource: each stream requests its URL (so the route sees it), opens,
// and stays open until the test drops it with window.dropStreams(). Closing a stream tells the route, as a closed
// connection tells the server.
function controlledPage(focused: boolean) {
  const w = window as unknown as { focused: boolean; dropStreams: () => void; EventSource: unknown };
  w.focused = focused;
  document.hasFocus = () => w.focused;
  const streams = new Set<{ onopen?: () => void; onerror?: () => void }>();
  // oxlint-disable-next-line unicorn/no-useless-spread -- copies the set because the loop deletes from it
  w.dropStreams = () => { for (const stream of [...streams]) { streams.delete(stream); stream.onerror?.(); } };
  w.EventSource = class {
    onopen?: () => void; onerror?: () => void; onmessage?: (event: { data: string }) => void;
    url: string;
    constructor(url: string) {
      this.url = url;
      streams.add(this);
      void fetch(url).then(() => { if (streams.has(this)) this.onopen?.(); });
    }
    close() { streams.delete(this); void fetch(`/api/test/closed?stream=${encodeURIComponent(this.url)}`); }
  };
}

const setFocus = (page: Page, focused: boolean) => page.evaluate(focused => {
  (window as unknown as { focused: boolean }).focused = focused;
  window.dispatchEvent(new Event(focused ? "focus" : "blur"));
}, focused);

test("unread replies show per chat and as board totals, and looking at a chat clears them", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    // The page starts unfocused, so opening the first chat does not read it yet.
    await page.addInitScript(controlledPage, false);
    const list = [{ id: "c1", topic: "First", unread: 1 }, { id: "c2", topic: "Second", unread: 2 }];
    const { views, nav, unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const sidebarChat = page.getByRole("link", { name: /^Chat\b/ });
    await sidebarChat.locator("[data-chat-unread='3']").waitFor();
    await unreadOf("First").filter({ hasText: "1" }).waitFor();
    await unreadOf("Second").filter({ hasText: "2" }).waitFor();
    assert.deepEqual(views, ["c1 open looking=0"]);

    await setFocus(page, true);
    await page.waitForFunction(() => !document.querySelector("nav[aria-label='Chats'] [data-unread='1']"));
    await sidebarChat.locator("[data-chat-unread='2']").waitFor();
    assert.deepEqual(views, ["c1 open looking=0", "c1 view looking=true"]);

    await nav.getByRole("button", { name: "Second", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector("nav[aria-label='Chats'] [data-unread]"));
    await page.waitForFunction(() => !document.querySelector("[data-chat-unread]"));
    assert.deepEqual(views.slice(2), ["c2 open looking=1"]);

    // A turn that finishes in another chat shows up on the next poll of the board totals.
    list[0].unread = 1;
    await unreadOf("First").filter({ hasText: "1" }).waitFor();
    await sidebarChat.locator("[data-chat-unread='1']").waitFor();

    const row = page.getByRole("button", { name: /^b1/ });
    assert.equal(await row.locator("[data-chat-unread]").count(), 0, "an open repository shows the total on its Chat entry only");
    await row.click();
    await row.locator("[data-chat-unread='1']").waitFor();
    // The entry slides shut before it hides.
    await sidebarChat.waitFor({ state: "hidden" });
  } finally {
    await browser.close();
    await server.close();
  }
});

test("unread chats show a badge and a bold title, independently, with date grouping and short labels; opening one clears both", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(controlledPage, false);
    const list = [
      { id: "c1", topic: "First", unread: 2 },
      { id: "c2", topic: "Second chat with a very long descriptive topic", unread: 1 },
      { id: "c3", topic: "Third", unread: 0 },
    ];
    const { nav, unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    await nav.getByRole("combobox", { name: "Group chats by" }).selectOption("date");
    await nav.locator("[data-chat-group]").first().waitFor();
    const second = nav.getByRole("button", { name: /^Second chat with a very/ });
    const weight = (button: Locator) => button.evaluate(el => Number(getComputedStyle(el).fontWeight));
    const first = nav.getByRole("button", { name: "First", exact: true });
    const third = nav.getByRole("button", { name: "Third", exact: true });
    await unreadOf("First").filter({ hasText: "2" }).waitFor();
    await nav.locator("[data-unread='1']").waitFor();
    assert.ok((await weight(first)) >= 600, "an unread title is bold");
    assert.ok((await weight(second)) >= 600);
    assert.equal(await weight(third), 400, "a read chat keeps the normal weight");
    assert.equal(await unreadOf("Third").count(), 0, "a read chat has no badge");
    assert.match((await second.innerText()).trim(), /…$/, "the label is still shortened");

    await setFocus(page, true);
    await nav.locator("[data-unread='2']").waitFor({ state: "detached" });
    assert.equal(await weight(first), 400, "reading a chat clears its bold title");
    assert.ok((await weight(second)) >= 600, "the other chat keeps its own count");
    await nav.locator("[data-unread='1']").waitFor();

    await second.click();
    await nav.locator("[data-unread]").first().waitFor({ state: "detached" });
    assert.equal(await weight(second), 400, "opening a chat clears its bold title");
    assert.equal(await weight(third), 400);
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a stream that reconnects while the operator is away keeps the reply it missed unread", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(controlledPage, true);
    const list = [{ id: "c1", topic: "First", unread: 0 }];
    const { views, unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    await page.waitForFunction(() => document.querySelector("nav[aria-label='Chats'] button"));
    await waitUntil(() => views.length === 1);
    assert.deepEqual(views, ["c1 open looking=1"]);

    await setFocus(page, false);
    await waitUntil(() => views.length === 2);
    list[0].unread = 1; // a reply finished while the operator was away
    await page.evaluate(() => (window as unknown as { dropStreams: () => void }).dropStreams());
    await waitUntil(() => views.length === 3);
    assert.deepEqual(views, ["c1 open looking=1", "c1 view looking=false", "c1 open looking=0"], "the reconnect reports the current state");
    assert.equal(list[0].unread, 1);
    await unreadOf("First").filter({ hasText: "1" }).waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});

test("unread counts that move between chats show up even when the board's total stays the same", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(controlledPage, true);
    const list = [{ id: "c1", topic: "First", unread: 0 }, { id: "c2", topic: "Second", unread: 1 }, { id: "c3", topic: "Third", unread: 0 }];
    const { unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    await unreadOf("Second").filter({ hasText: "1" }).waitFor();
    // Another browser reads Second while a turn finishes in Third.
    list[1].unread = 0;
    list[2].unread = 1;
    await unreadOf("Third").filter({ hasText: "1" }).waitFor();
    assert.equal(await unreadOf("Second").count(), 0);
    await page.getByRole("link", { name: /^Chat\b/ }).locator("[data-chat-unread='1']").waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a blur the server never received is recovered by reconnecting, so the next reply still counts", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(controlledPage, true);
    const list = [{ id: "c1", topic: "First", unread: 0 }];
    const { harness, views, unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    await waitUntil(() => views.length === 1);
    harness.onView = async (_looking, route) => { await route.fulfill({ status: 500, json: { error: "unavailable" } }); return true; };
    await setFocus(page, false);
    await waitUntil(() => views.length === 3);
    harness.onView = undefined;
    assert.deepEqual(views, ["c1 open looking=1", "c1 view looking=false", "c1 open looking=0"], "the failed blur reopens the stream with the current state");
    harness.finishTurn("c1");
    await unreadOf("First").filter({ hasText: "1" }).waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a focus update delayed past the blur that followed it does not leave the chat looked at", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(controlledPage, false);
    const list = [{ id: "c1", topic: "First", unread: 0 }];
    const { harness, views, unreadOf } = await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    await waitUntil(() => views.length === 1);
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    harness.onView = async looking => { if (looking) await held; return false; };
    await setFocus(page, true);
    await waitUntil(() => views.length === 2);
    await setFocus(page, false);
    await waitUntil(() => views.length === 3);
    // Let the blur land first, then the focus that was sent before it.
    await page.waitForTimeout(200);
    release();
    await page.waitForTimeout(200);
    harness.finishTurn("c1");
    await unreadOf("First").filter({ hasText: "1" }).waitFor();
    assert.deepEqual(views, ["c1 open looking=0", "c1 view looking=true", "c1 view looking=false"], "no reconnect was needed");
  } finally {
    await browser.close();
    await server.close();
  }
});

type Harness = { page: Page; nav: Locator; discards: string[]; deletes: string[]; close: () => Promise<void> };

/** Opens the Chat tab with one populated chat (c1). New chat creates the empty c2. `onC2`/`onSend` let a test control those responses. */
async function openChat(opts: { onC2?: (route: Route) => Promise<void>; onSend?: (route: Route) => Promise<void>; discarded?: () => boolean } = {}): Promise<Harness> {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  const discards: string[] = [], deletes: string[] = [];
  let created = false, gone = false;
  const page = await (await browser.newContext()).newPage();
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: boards });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/boards/b1/chats") {
      if (request.method() === "POST") { created = true; return route.fulfill({ json: fresh }); }
      return route.fulfill({ json: created && !gone ? [fresh, chat] : [chat] });
    }
    if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat, messages, live: null } });
    if (path === "/api/boards/b1/chats/c2/discard") { discards.push("c2"); const discarded = opts.discarded ? opts.discarded() : true; gone ||= discarded; return route.fulfill({ json: { discarded } }); }
    if (path === "/api/boards/b1/chats/c2/messages") return opts.onSend ? opts.onSend(route) : route.fulfill({ status: 202, json: {} });
    if (path === "/api/boards/b1/chats/c2") {
      if (request.method() === "DELETE") { deletes.push("c2"); return route.fulfill({ json: {} }); }
      return opts.onC2 ? opts.onC2(route) : route.fulfill({ json: { chat: fresh, messages: [], live: null } });
    }
    if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "" });
    await route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  const row = page.getByRole("button", { name: "b1", exact: true });
  await row.waitFor();
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await page.getByRole("link", { name: "Chat", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Chats" });
  await nav.getByRole("button", { name: "What is blocked?", exact: true }).waitFor();
  await page.locator("[data-role='agent']").getByText("Card B waits on A.").waitFor();
  return { page, nav, discards, deletes, close: async () => { await browser.close(); await server.close(); } };
}

const listed = async (h: Harness, want: number) => {
  await expectEventually(async () => (await h.nav.getByRole("button", { name: "Delete New chat" }).count()) === want);
  return want;
};

const switchBack = (h: Harness) => h.nav.getByRole("button", { name: "What is blocked?", exact: true }).click();

test("an empty chat is discarded when the user switches to another chat; chats with messages stay", async () => {
  const h = await openChat();
  try {
    await h.nav.getByRole("button", { name: "New chat" }).click();
    await h.page.getByRole("button", { name: "Delete New chat" }).waitFor();
    await h.page.waitForTimeout(300);
    assert.deepEqual(h.discards, [], "the empty chat is kept while it is open");
    await switchBack(h);
    await expectEventually(() => h.discards.length === 1);
    assert.equal(await listed(h, 0), 0, "the discarded chat leaves the list");
    assert.deepEqual(h.deletes, [], "cleanup never uses the explicit-delete endpoint");
    assert.equal(await h.nav.getByRole("button", { name: "What is blocked?", exact: true }).count(), 1, "a chat with messages is kept");
    await switchBack(h);
    await h.page.waitForTimeout(300);
    assert.deepEqual(h.discards, ["c2"], "leaving a populated chat asks for no cleanup");
  } finally { await h.close(); }
});

test("leaving an empty chat before its transcript loads still discards it", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = await openChat({ onC2: async route => { await gate; await route.fulfill({ json: { chat: fresh, messages: [], live: null } }); } });
  try {
    await h.nav.getByRole("button", { name: "New chat" }).click();
    await h.page.getByRole("button", { name: "Delete New chat" }).waitFor();
    await switchBack(h);
    await expectEventually(() => h.discards.length === 1);
    release();
    assert.equal(await listed(h, 0), 0);
  } finally { release(); await h.close(); }
});

test("a chat whose first send failed is discarded on leaving; one whose send is pending is not until it settles", async () => {
  let fail!: () => void;
  const gate = new Promise<void>(resolve => { fail = resolve; });
  const h = await openChat({ onSend: async route => { await gate; await route.fulfill({ status: 500, json: { error: "boom" } }); } });
  try {
    await h.nav.getByRole("button", { name: "New chat" }).click();
    await h.page.getByRole("button", { name: "Delete New chat" }).waitFor();
    await h.page.getByRole("textbox").fill("hello");
    await h.page.getByRole("button", { name: "Send" }).click();
    await switchBack(h);
    await h.page.waitForTimeout(400);
    assert.deepEqual(h.discards, [], "no cleanup while the first send is in flight");
    fail();
    await expectEventually(() => h.discards.length === 1);
    assert.equal(await listed(h, 0), 0, "after the send failed the empty chat is discarded");
  } finally { fail(); await h.close(); }
});

test("a chat whose first send was saved is kept when the server refuses the discard", async () => {
  let saved!: () => void;
  const gate = new Promise<void>(resolve => { saved = resolve; });
  const h = await openChat({ discarded: () => false, onSend: async route => { await gate; await route.fulfill({ status: 202, json: {} }); } });
  try {
    await h.nav.getByRole("button", { name: "New chat" }).click();
    await h.page.getByRole("button", { name: "Delete New chat" }).waitFor();
    await h.page.getByRole("textbox").fill("hello");
    await h.page.getByRole("button", { name: "Send" }).click();
    await switchBack(h);
    saved();
    await expectEventually(() => h.discards.length === 1);
    assert.equal(await listed(h, 1), 1, "the server kept the chat, so it stays listed");
  } finally { saved(); await h.close(); }
});
