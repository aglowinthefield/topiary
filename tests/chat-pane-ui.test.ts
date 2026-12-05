import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Locator, type Page } from "playwright";
import { createServer } from "./vite.js";
import { boards, chat, messages, unreadHarness, fontsLoaded, waitUntil } from "./chat-ui-fixture.js";

// The chat pane: the model picker, timestamps and date grouping, the list's resizable width, the phone layout, and
// entries fading in. The list of chats and unread counts are in chat-ui.test.ts.

test("the chat model picker shows the chat's model and saves a switch", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    const patches: unknown[] = [];
    // Keeps each save like the real server does, so the chat list's periodic refresh never hands back the old choice.
    let saved = chat;
    let thirdSave!: () => void;
    const savedThree = new Promise<void>(resolve => { thirdSave = resolve; });
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/models") return route.fulfill({ json: { models: ["openai/gpt-6.1-sol", "anthropic/claude-sonnet-4-5"] } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [saved] });
      if (path === "/api/boards/b1/chats/c1" && request.method() === "PATCH") {
        const input = request.postDataJSON();
        patches.push(input);
        saved = { ...saved, ...input };
        await route.fulfill({ json: saved });
        if (patches.length === 3) thirdSave();
        return;
      }
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat: saved, messages: [], live: null } });
      if (path === "/api/boards/b1/chats/c1/events") return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "live", live: null })}\n\n` });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const model = page.getByLabel("Chat model"), thinking = page.getByLabel("Chat thinking");
    await model.waitFor();
    assert.equal(await model.inputValue(), "openai/gpt-6.1-sol");
    assert.equal(await thinking.inputValue(), "low");
    await thinking.selectOption("high");
    await model.fill("anthropic/claude-sonnet-4-5");
    await model.press("Enter");
    await thinking.selectOption("medium");
    await savedThree;
    assert.deepEqual(patches, [
      { model: "openai/gpt-6.1-sol", thinking: "high" },
      { model: "anthropic/claude-sonnet-4-5", thinking: "high" },
      { model: "anthropic/claude-sonnet-4-5", thinking: "medium" },
    ]);
    assert.equal(await thinking.inputValue(), "medium");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a failed save does not discard a corrected pick queued behind it", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    let saved = { ...chat };
    const patches: { model: string; thinking: string }[] = [];
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [saved] });
      if (path === "/api/boards/b1/chats/c1" && request.method() === "PATCH") {
        const input = request.postDataJSON();
        patches.push(input);
        if (patches.length === 1) { await new Promise(resolve => setTimeout(resolve, 400)); return route.fulfill({ status: 400, json: { error: "bad model" } }); }
        saved = { ...saved, ...input };
        return route.fulfill({ json: saved });
      }
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat: saved, messages: [], live: null } });
      if (path === "/api/boards/b1/chats/c1/events") return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "live", live: null })}\n\n` });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const thinking = page.getByLabel("Chat thinking");
    await thinking.waitFor();
    await thinking.selectOption("high");
    await thinking.selectOption("medium");
    while (patches.length < 2) await page.waitForTimeout(100);
    assert.equal(patches.length, 2, "the corrected pick is still sent after the first save fails");
    assert.equal(patches[1].thinking, "medium");
    await page.reload();
    // The select shows the default choice until the chat list loads.
    await page.waitForFunction(() => (document.querySelector('[aria-label="Chat thinking"]') as HTMLSelectElement | null)?.value === "medium");
    assert.equal(await thinking.inputValue(), "medium");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("quick model and thinking picks both persist, and Send waits for them to save", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    let saved = { ...chat }, patchesDone = 0;
    const patches: unknown[] = [], log: string[] = [];
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/models") return route.fulfill({ json: { models: ["anthropic/claude-sonnet-4-5"] } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [saved] });
      if (path === "/api/boards/b1/chats/c1" && request.method() === "PATCH") {
        const input = request.postDataJSON();
        patches.push(input); log.push("patch");
        await new Promise(resolve => setTimeout(resolve, 300));
        saved = { ...saved, ...input }; patchesDone++;
        return route.fulfill({ json: saved });
      }
      if (path === "/api/boards/b1/chats/c1/messages") { log.push(`message after ${patchesDone} saves`); return route.fulfill({ status: 202, json: {} }); }
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat: saved, messages: [], live: null } });
      if (path === "/api/boards/b1/chats/c1/events") return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "live", live: null })}\n\n` });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const model = page.getByLabel("Chat model"), thinking = page.getByLabel("Chat thinking");
    await model.waitFor();
    await thinking.selectOption("high");
    await model.fill("anthropic/claude-sonnet-4-5");
    await page.getByLabel("Message the agent").fill("hello");
    await page.getByRole("button", { name: "Send" }).click();
    while (!log.some(entry => entry.startsWith("message"))) await page.waitForTimeout(100);
    assert.deepEqual(log.at(-1), `message after ${patches.length} saves`);
    assert.deepEqual(patches.at(-1), { model: "anthropic/claude-sonnet-4-5", thinking: "high" }, "the newest choice is the last one saved");
    assert.equal(patchesDone, patches.length, "no save was still pending when the message was sent");
    assert.equal(await thinking.inputValue(), "high");
    await page.reload();
    // The input renders from cached chats first, then the refetch lands.
    await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model"]') as HTMLInputElement | null)?.value === "anthropic/claude-sonnet-4-5");
    assert.equal(await thinking.inputValue(), "high");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("chat timestamps show, Date grouping lists days newest first, None restores the flat list, and the choice survives a reload", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ locale: "en-US", timezoneId: "UTC" })).newPage();
    const recent = new Date().toISOString();
    const older = "2020-03-04T10:15:00Z";
    const first = { ...chat, title: "Why is card B still waiting after A finished yesterday?", topic: "", updatedAt: older };
    const second = { ...chat, id: "c2", title: "Triage", topic: "Triage cleanup", updatedAt: recent };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [second, first] });
      if (path === "/api/boards/b1/chats/c2") return route.fulfill({ json: { chat: second, messages: [], live: null } });
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat: first, messages, live: null } });
      if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: ": idle\n\n" });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const nav = page.getByRole("navigation", { name: "Chats" });
    await nav.getByRole("button", { name: "Why is card B still…", exact: true }).waitFor();
    assert.equal(await nav.locator("h3").count(), 0, "ungrouped by default");
    assert.equal(await nav.locator("[data-chat-time]").last().innerText(), "Mar 4, 2020");
    assert.match((await nav.locator("[data-chat-time]").last().getAttribute("title"))!, /Wednesday, March 4, 2020/);

    await nav.getByRole("button", { name: "Why is card B still…", exact: true }).click();
    await page.locator("[data-message-time]").first().waitFor();
    assert.match((await page.locator("[data-message-time]").first().getAttribute("title"))!, /January 1, 2025/);

    const grouping = nav.getByRole("combobox", { name: "Group chats by" });
    await grouping.selectOption("date");
    assert.deepEqual(await nav.locator("h3").allTextContents(), ["Today", "Wed, Mar 4, 2020"]);
    assert.equal(await nav.locator("[data-chat-group] [data-chat-time]").last().innerText(), "10:15 AM");
    await page.reload();
    await nav.locator("h3").first().waitFor();
    assert.equal(await nav.getByRole("combobox", { name: "Group chats by" }).inputValue(), "date", "the grouping survives a reload");

    await nav.getByRole("combobox", { name: "Group chats by" }).selectOption("none");
    assert.equal(await nav.locator("h3").count(), 0);
    await nav.getByRole("button", { name: "Triage cleanup", exact: true }).waitFor();
    await page.reload();
    await nav.getByRole("button", { name: "Triage cleanup", exact: true }).waitFor();
    assert.equal(await nav.getByRole("combobox", { name: "Group chats by" }).inputValue(), "none");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("the chat list resizes by its divider up to its longest label, keeps the width across reloads, and follows the window", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 800 } })).newPage();
    const list = [
      { id: "c1", topic: "Why is card B still waiting on A", unread: 3 },
      { id: "c2", topic: "Short", unread: 0 },
    ];
    await unreadHarness(page, list);
    // Open the short chat, so the longest label keeps its badge (see the wide-glyph test below).
    await page.addInitScript(() => sessionStorage.setItem("topiary-chat-b1", "c2"));
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const nav = page.getByRole("navigation", { name: "Chats" });
    await nav.getByRole("button", { name: /^Why is card B/ }).waitFor();
    await nav.getByLabel("3 unread", { exact: true }).waitFor();
    const divider = page.getByRole("separator", { name: "Resize chat list" });
    const width = async () => Math.round((await nav.boundingBox())!.width);
    const value = async (name: string) => Number(await divider.getAttribute(name));
    await fontsLoaded(page);
    await waitUntil(async () => (await value("aria-valuemax")) > 180);
    const max = await value("aria-valuemax"), min = await value("aria-valuemin");
    assert.equal(min, 180);
    assert.ok(max < 600, `the maximum follows the longest label, not a fixed size (${max})`);
    assert.equal(await width(), Math.min(224, max));

    // The widest row fits on one line at the maximum, with its badge and controls.
    await divider.focus();
    await page.keyboard.press("End");
    assert.equal(await width(), max);
    assert.equal(await value("aria-valuenow"), max);
    const fits = await nav.evaluate(el => {
      const label = el.querySelector<HTMLElement>("[data-chat-label]")!;
      return [...el.querySelectorAll<HTMLElement>("[data-chat-label]")].every(item => item.scrollWidth <= item.clientWidth) && label.scrollWidth <= label.clientWidth && el.scrollWidth <= el.clientWidth;
    });
    assert.ok(fits, "no label is clipped and nothing scrolls sideways at the maximum");
    await page.keyboard.press("ArrowRight");
    assert.equal(await width(), max, "the divider cannot go past the longest label");
    await page.keyboard.press("Home");
    assert.equal(await width(), 180);
    await page.keyboard.press("ArrowRight");
    assert.equal(await width(), 196);
    await page.keyboard.press("Shift+ArrowRight");
    assert.equal(await width(), Math.min(260, max));

    // Dragging moves it and stops at the maximum.
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x - 30, box.y + 40);
    assert.ok((await width()) < Math.min(260, max), "dragging left narrows the list");
    await page.mouse.move(1300, box.y + 40);
    await page.mouse.up();
    assert.equal(await width(), max, "dragging far right stops at the longest label");

    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowRight");
    const saved = await width();
    await page.reload();
    await nav.getByRole("button", { name: /^Why is card B/ }).waitFor();
    await fontsLoaded(page);
    await waitUntil(async () => (await value("aria-valuemax")) > 180);
    assert.equal(await width(), saved, "the chosen width survives a reload");

    // A narrower window clamps what shows, keeping room for the messages, without losing the choice.
    await divider.focus();
    await page.keyboard.press("End");
    await page.setViewportSize({ width: 800, height: 800 });
    await waitUntil(async () => (await value("aria-valuemax")) <= 800 - 360);
    assert.ok((await width()) <= 440);
    assert.ok((await page.getByRole("region", { name: "Chat" }).boundingBox())!.width >= 350, "the message pane stays usable");
    await page.setViewportSize({ width: 1400, height: 800 });
    await waitUntil(async () => (await width()) === max);

    // A longer label raises the maximum.
    list[1].topic = "A much longer topic for another chat";
    await waitUntil(async () => (await value("aria-valuemax")) > max);

    // On a phone the list stacks above the chat and has no divider.
    await page.setViewportSize({ width: 420, height: 800 });
    await divider.waitFor({ state: "detached" });
    const navBox = (await nav.boundingBox())!;
    assert.ok(navBox.width >= 400, "the list takes the width of the screen");
    assert.ok((await page.getByRole("region", { name: "Chat" }).boundingBox())!.y >= navBox.y + navBox.height - 1, "the chat sits below the list");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("shortening or deleting the longest label lowers the maximum and clamps a wider saved width", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 800 } })).newPage();
    const list = [
      { id: "c1", topic: "Hi", unread: 0 },
      { id: "c2", topic: "Why is card B still waiting on A", unread: 0 },
    ];
    await page.addInitScript(() => localStorage.setItem("topiary-chat-sidebar-width", "900"));
    await unreadHarness(page, list);
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const nav = page.getByRole("navigation", { name: "Chats" });
    const divider = page.getByRole("separator", { name: "Resize chat list" });
    const value = async (name: string) => Number(await divider.getAttribute(name));
    const width = async () => Math.round((await nav.boundingBox())!.width);
    await nav.getByRole("button", { name: /^Why is card B/ }).waitFor();
    await waitUntil(async () => (await width()) === (await value("aria-valuemax")) && (await width()) < 900);
    const long = await value("aria-valuemax");

    list[1].topic = "Mid length topic";
    await waitUntil(async () => (await value("aria-valuemax")) < long);
    const mid = await value("aria-valuemax");
    assert.equal(await width(), mid, "the saved width is clamped to the shorter label");

    list.splice(1, 1);
    await waitUntil(async () => (await value("aria-valuemax")) < mid);
    assert.equal(await value("aria-valuemax"), 180, "only a short label is left, so the minimum applies");
    assert.equal(await width(), 180);
  } finally {
    await browser.close();
    await server.close();
  }
});

test("on a phone a long transcript scrolls inside the chat and the composer stays reachable", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 420, height: 800 } })).newPage();
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, chatId: "c1", role: i % 2 ? "agent" : "user", body: `Message ${i}`, parts: i % 2 ? [{ type: "text", text: `Message ${i} `.repeat(30) }] : [], createdAt: "2025-01-01T00:00:00Z" }));
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/b1/chats") return route.fulfill({ json: [chat] });
      if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat, messages: many, live: null } });
      if (path === "/api/boards/b1/chats/c1/events") return route.fulfill({ contentType: "text/event-stream", body: ": idle\n\n" });
      await route.fulfill({ json: [] });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const section = page.getByRole("region", { name: "Chat" });
    await section.locator("[data-role]").first().waitFor();
    const box = (await section.boundingBox())!;
    assert.ok(box.height <= 800, `the chat section is bounded (${box.height})`);
    const transcript = section.locator("ol");
    assert.ok(await transcript.evaluate(el => el.scrollHeight > el.clientHeight), "the transcript scrolls inside the chat");
    const composer = section.getByRole("textbox", { name: "Message the agent" });
    await composer.scrollIntoViewIfNeeded();
    const field = (await composer.boundingBox())!;
    assert.ok(field.y >= 0 && field.y + field.height <= 800, "the composer is within the screen");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("at the maximum a wide-glyph label with a badge fits with fractional widths, and the message pane keeps its full minimum", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 800 } })).newPage();
    const list = [{ id: "c1", topic: "WWWWWW multi word title", unread: 2 }, { id: "c2", topic: "Short", unread: 0 }];
    await unreadHarness(page, list);
    // Open the short chat. Opening c1 would mark it read whenever the page has focus, which drops its badge and bold
    // weight at a moment that depends on the machine's speed.
    await page.addInitScript(() => sessionStorage.setItem("topiary-chat-b1", "c2"));
    await page.goto(`${server.resolvedUrls!.local[0]}board/b1/chat`);
    const nav = page.getByRole("navigation", { name: "Chats" });
    const divider = page.getByRole("separator", { name: "Resize chat list" });
    await nav.getByRole("button", { name: /^WWWWWW/ }).waitFor();
    await nav.getByLabel("2 unread", { exact: true }).waitFor();
    await fontsLoaded(page);
    await waitUntil(async () => Number(await divider.getAttribute("aria-valuemax")) > 180);
    await divider.focus();
    await page.keyboard.press("End");
    const gap = await nav.evaluate(el => {
      const label = el.querySelector<HTMLElement>("[data-chat-label]")!;
      const range = document.createRange();
      range.selectNodeContents(label);
      const style = getComputedStyle(label);
      return label.getBoundingClientRect().width - range.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    assert.ok(gap >= 0, `the label box holds its text and padding (short by ${-gap}px)`);

    await page.setViewportSize({ width: 800, height: 800 });
    await waitUntil(async () => Number(await divider.getAttribute("aria-valuemax")) <= 800 - 360);
    await page.keyboard.press("End");
    const pane = (await page.getByRole("region", { name: "Chat" }).boundingBox())!.width;
    assert.ok(pane >= 360, `the message pane keeps its minimum (${pane})`);
  } finally {
    await browser.close();
    await server.close();
  }
});

// Fade-in checks: a document-level listener records every `chat-entry-in` animation that starts, with the text of its element.
const fadeSpy = () => {
  const log: string[] = [];
  (window as unknown as { __entryFades: string[] }).__entryFades = log;
  document.addEventListener("animationstart", event => {
    if (event.animationName === "chat-entry-in") log.push((event.target as HTMLElement).textContent ?? "");
  }, true);
};

const entryFades = (page: Page) => page.evaluate(() => (window as unknown as { __entryFades: string[] }).__entryFades.slice());

// An entry's fade starts a frame or more after its text appears, later still on a loaded runner. Once the entry
// has no animation pending or running, any `chat-entry-in` it was going to play has started and been logged.
const entryFadesAfter = async (entry: Locator) => {
  await waitUntil(() => entry.evaluate(el => el.getAnimations().length === 0));
  return entryFades(entry.page());
};

const entry = (page: Page, text: string) => page.locator("li[data-role]", { hasText: text });

async function fadeHarness(reducedMotion: "reduce" | "no-preference") {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ reducedMotion })).newPage();
  await page.addInitScript(fadeSpy);
  // A controllable event stream: tests push chat events with window.__emit.
  await page.addInitScript(() => {
    const sources: { onmessage: ((event: { data: string }) => void) | null; onopen: (() => void) | null; onerror: (() => void) | null }[] = [];
    // A plain constructor: a named class would pull a transpiler helper into the page that does not exist there.
    (window as unknown as { EventSource: unknown }).EventSource = function (this: (typeof sources)[number]) {
      this.onmessage = null;
      this.onopen = null;
      this.onerror = null;
      sources.push(this);
      setTimeout(() => this.onopen?.(), 0);
    };
    (window as unknown as { EventSource: { prototype: object } }).EventSource.prototype = { close() {} };
    (window as unknown as { __drop: () => void }).__drop = () => sources.at(-1)?.onerror?.();
    (window as unknown as { __emit: (data: unknown) => void }).__emit = data => sources.at(-1)?.onmessage?.({ data: JSON.stringify(data) });
  });
  const discussion: { messages: unknown[]; pending: boolean } = { messages: [], pending: false };
  const transcript = { messages: [...messages] as unknown[] };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: boards });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/boards/b1/chats") return route.fulfill({ json: [chat] });
    if (path === "/api/boards/b1/chats/c1") return route.fulfill({ json: { chat, messages: transcript.messages, live: null } });
    if (path === "/api/boards/b1/cards") return route.fulfill({ json: [{ id: "k1", title: "Card", body: "", repo: "/tmp/b1", source: "manual", status: "triage", createdAt: "2025-01-01", updatedAt: "2025-01-01", turns: 0, turnsIncomplete: 0 }] });
    if (path === "/api/boards/b1/cards/k1/discussion") return route.fulfill({ json: discussion });
    await route.fulfill({ json: [] });
  });
  return { server, browser, page, discussion, transcript, url: server.resolvedUrls!.local[0] };
}

test("chat entries fade in once, a streamed reply does not fade again when saved, and reduced motion turns it off", async () => {
  for (const motion of ["no-preference", "reduce"] as const) {
    const { server, browser, page, url } = await fadeHarness(motion);
    try {
      await page.goto(`${url}board/b1/chat`);
      await page.locator("[data-role='agent']").getByText("Card B waits on A.").waitFor();
      const initial = await entryFadesAfter(entry(page, "What is blocked?"));
      if (motion === "reduce") {
        assert.deepEqual(initial, [], "reduced motion starts no entry animation");
        assert.equal(await page.locator("[data-role='agent']").evaluate(el => getComputedStyle(el).animationName), "none");
      } else {
        assert.ok(initial.some(text => text.includes("What is blocked?")), "loaded messages fade in");
      }
      const before = (await entryFades(page)).length;

      // A new saved message fades in.
      await page.evaluate(() => (window as unknown as { __emit: (d: unknown) => void }).__emit({ type: "message", message: { id: "m3", chatId: "c1", role: "user", body: "Fresh question", parts: [], createdAt: "2025-01-01T00:00:03Z" } }));
      await page.getByText("Fresh question").waitFor();
      assert.equal((await entryFadesAfter(entry(page, "Fresh question"))).filter(text => text.includes("Fresh question")).length, motion === "reduce" ? 0 : 1);

      // A reply streams in, then is saved: the live bubble fades in, the saved copy does not.
      await page.evaluate(() => (window as unknown as { __emit: (d: unknown) => void }).__emit({ type: "live", live: { startedAt: "2025-01-01T00:00:04Z", parts: [{ type: "text", text: "Streamed answer" }] } }));
      await page.locator("[data-live='true']").getByText("Streamed answer").waitFor();
      const mid = await entryFadesAfter(page.locator("[data-live='true']"));
      await page.evaluate(() => {
        const emit = (window as unknown as { __emit: (d: unknown) => void }).__emit;
        emit({ type: "message", message: { id: "m4", chatId: "c1", role: "agent", body: "Streamed answer", parts: [{ type: "text", text: "Streamed answer" }], createdAt: "2025-01-01T00:00:05Z" } });
        emit({ type: "live", live: null });
      });
      await page.locator("[data-role='agent']").getByText("Streamed answer").waitFor();
      const after = await entryFadesAfter(entry(page, "Streamed answer"));
      assert.equal(after.length, mid.length, "saving the streamed reply starts no new fade");
      assert.ok(after.length >= before);
    } finally {
      await browser.close();
      await server.close();
    }
  }
});

test("discussion entries fade in, and not under reduced motion", async () => {
  for (const motion of ["no-preference", "reduce"] as const) {
    const { server, browser, page, discussion, url } = await fadeHarness(motion);
    try {
      discussion.messages = [{ id: "d1", role: "user", body: "Why this approach?", createdAt: "2025-01-01T00:00:00Z" }];
      await page.goto(`${url}board/b1/card/k1`);
      await page.getByRole("tab", { name: "Discuss" }).or(page.getByRole("button", { name: "Discuss", exact: true })).first().click();
      await page.getByText("Why this approach?").waitFor();
      const fades = (await entryFadesAfter(entry(page, "Why this approach?"))).filter(text => text.includes("Why this approach?")).length;
      assert.equal(fades, motion === "reduce" ? 0 : 1);
    } finally {
      await browser.close();
      await server.close();
    }
  }
});

test("a streamed reply that finishes while the stream is down does not fade again when the reconnect catches up", async () => {
  const { server, browser, page, transcript, url } = await fadeHarness("no-preference");
  try {
    await page.goto(`${url}board/b1/chat`);
    await page.locator("[data-role='agent']").getByText("Card B waits on A.").waitFor();
    await page.evaluate(() => (window as unknown as { __emit: (d: unknown) => void }).__emit({ type: "live", live: { startedAt: "2025-01-01T00:00:04Z", parts: [{ type: "text", text: "Streamed answer" }] } }));
    await page.locator("[data-live='true']").getByText("Streamed answer").waitFor();
    const mid = (await entryFadesAfter(page.locator("[data-live='true']"))).length;
    // The stream drops, the reply finishes unseen, and the reconnect's load() returns it saved with no live turn.
    transcript.messages = [...messages, { id: "m4", chatId: "c1", role: "agent", body: "Streamed answer", parts: [{ type: "text", text: "Streamed answer" }], createdAt: "2025-01-01T00:00:05Z" }];
    await page.evaluate(() => (window as unknown as { __drop: () => void }).__drop());
    await page.evaluate(() => (window as unknown as { __emit: (d: unknown) => void }).__emit({ type: "live", live: null }));
    await page.locator("[data-role='agent']").getByText("Streamed answer").waitFor();
    assert.equal((await entryFadesAfter(entry(page, "Streamed answer"))).length, mid, "the caught-up reply starts no new fade");
  } finally {
    await browser.close();
    await server.close();
  }
});
