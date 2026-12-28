import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { Page } from "playwright";
import { posixShell } from "../server/platform.js";

// Tests that start `server/index.ts` reach it on http://127.0.0.1:<port>. When the suite runs inside a Topiary agent, the
// environment carries Topiary's own remote-hosting settings, which would bind the test server to another address.
delete process.env.TOPIARY_HOST;
delete process.env.TOPIARY_ALLOWED_HOSTS;
// A test server that inherited a legacy Discord webhook would post its test runs there. Fallback tests pass their own values.
delete process.env.TOPIARY_DISCORD_WEBHOOK_URL;
delete process.env.ALICE_DISCORD_WEBHOOK_URL;
// Test servers would run the operator's own loops command. Loop tests pass their own.
delete process.env.TOPIARY_LOOPS_COMMAND;
// A Topiary agent on a board with shared caches inherits them too; the worker tests check that only an enabled board sets them.
delete process.env.TURBO_CACHE_DIR;
delete process.env.TURBO_RUN_SUMMARY;
// Inside a Topiary systemd service, a test server would start card runs in real systemd scopes; tests that want
// that set the worker's scope themselves.
delete process.env.INVOCATION_ID;

/**
 * A navigation ends once the app has started, so a test's first locator waits only for what the test asked about.
 * Other sessions on the machine start and stop Docker containers, and each new network interface makes Chromium abort
 * requests in flight with net::ERR_NETWORK_CHANGED. When that hits the app's modules, `load` still fires but the app
 * never starts. "Started" means src/entry.tsx ran: `createRoot` marks `#root` as it runs, and `load` waits for module
 * scripts, so the mark is there when the navigation returns. It does not wait for anything the app renders, so a test
 * can still hold /api/settings and check the page before it. A load whose app did not start is tried again, up to three
 * times, then the navigation fails naming the files that failed. Pages without the app's `#root` are left as they are.
 */
/** The app's own files. A failed API call is the test's business, and an aborted request belongs to the page being left. */
const appFiles = new Set(["document", "script", "stylesheet", "font"]);
function startAppOnNavigation(page: Page): void {
  for (const name of ["goto", "reload", "goBack", "goForward"] as const) {
    const navigate = (page[name] as (...args: unknown[]) => ReturnType<Page["reload"]>).bind(page);
    (page as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      for (let attempt = 1; ; attempt++) {
        const failed: string[] = [];
        const record = (request: { url(): string; failure(): { errorText: string } | null; resourceType(): string }) => {
          const error = request.failure()?.errorText ?? "";
          if (appFiles.has(request.resourceType()) && error !== "net::ERR_ABORTED") failed.push(`${request.url()} (${error})`);
        };
        page.on("requestfailed", record);
        let response;
        try { response = await navigate(...args); }
        catch (error) {
          if (attempt < 3 && String(error).includes("net::ERR_NETWORK_CHANGED")) continue;
          throw error;
        } finally { page.off("requestfailed", record); }
        const started = await page.evaluate(() => {
          const root = document.getElementById("root");
          return !root || Object.keys(root).some(key => key.startsWith("__reactContainer$"));
        });
        if (started) return response;
        if (attempt === 3) throw new Error(`The app did not start after ${attempt} loads${failed.length ? `: ${failed.join(", ")}` : ""}`);
      }
    };
  }
}

/**
 * The app asks each open board for its Sandbox journal, and few tests are about it. A test that mocks the whole API gets
 * a board without a lab, which looks as it did before that tab. A later `page.route` for the address wins over this.
 */
function mockNoSandbox(page: Page): void {
  const route = page.route.bind(page);
  page.route = async (...args) => {
    const added = await route(...args);
    if (args[0] === "**/api/**") await route("**/api/boards/*/sandbox", answer => answer.fulfill({ json: null }));
    return added;
  };
}

// Browser tests wait for conditions, not for fixed deadlines: under load (a
// reviewer's full suite beside other agent runs) an element can take far longer than usual. Playwright's own limit sits
// just under the test runner's 120 s (`--test-timeout` in package.json) only as a backstop for a call that never
// returns. The runner's timeout fails a test without stopping it, so its `finally` never closes the page and the stuck
// call can wedge the browser for every later test in the file. Playwright's limit throws inside the test instead,
// names what it waited for, and lets the page close.
//
// On macOS the tests run in WebKit: headless Chromium falls back to software GPU rendering there and pegs every core.
// Tests keep calling `chromium.launch()`; set TOPIARY_TEST_BROWSER=chromium (in the shell, or at the top of a test file
// that needs Chromium-only features such as clipboard permissions) to get real Chromium back, or
// TOPIARY_TEST_BROWSER=webkit to run WebKit on another platform.
if (/-ui\.test\.tsx?$/.test(process.argv[1])) {
  const { chromium, webkit } = await import("playwright");
  const launchChromium = chromium.launch.bind(chromium);
  chromium.launch = async (...args) => {
    const useWebkit = process.env.TOPIARY_TEST_BROWSER === "webkit" || (process.platform === "darwin" && process.env.TOPIARY_TEST_BROWSER !== "chromium");
    const browser = await (useWebkit ? webkit.launch() : launchChromium(...args));
    const newContext = browser.newContext.bind(browser);
    // Browser.newPage creates its context through this, so pages opened either way get the limit. Service workers are
    // blocked: the app registers public/sw.js at startup, and once it controls a page WebKit sends that page's requests
    // through it, past the `page.route` mocks, so every test that reloaded a page failed on macOS. tests/push-ui.test.ts
    // fakes the service worker API instead.
    browser.newContext = async (options = {}) => {
      const context = await newContext({ serviceWorkers: "block", ...options });
      context.setDefaultTimeout(100_000);
      context.setDefaultNavigationTimeout(100_000);
      // Pages a test opens itself, and those the app opens (window.open), both start through this.
      const newPage = context.newPage.bind(context), started = new WeakSet<Page>();
      const start = (page: Page) => { if (!started.has(page)) { started.add(page); startAppOnNavigation(page); mockNoSandbox(page); } return page; };
      context.on("page", start);
      context.newPage = async () => start(await newPage());
      return context;
    };
    return browser;
  };
}

// Fake `pi`, `wt` and `gh` binaries are `#!/bin/sh` or `#!/usr/bin/env node` scripts, which Windows cannot spawn.
// Tests make them executable with chmodSync, so on Windows that call also writes an npm-style `<name>.cmd` shim
// beside the script. `server/platform.ts` resolves a bare or absolute name to the shim and runs its `.cjs` target under
// node, which runs the script with Git's sh (or node itself). Git hooks need nothing: Git for Windows reads their shebang.
if (process.platform === "win32") {
  const chmodSync = fs.chmodSync;
  fs.chmodSync = (path: fs.PathLike, mode: fs.Mode) => {
    chmodSync(path, mode);
    const file = String(path);
    if (/\.(cmd|cjs)$/i.test(file) || /[\\/]hooks[\\/]/.test(file) || fs.statSync(file).isDirectory()) return;
    const shebang = /^#!(\S+)(?: (\S+))?/.exec(fs.readFileSync(file, "utf8").slice(0, 200));
    if (!shebang) return;
    const node = shebang[2] === "node" || shebang[1].endsWith("/node");
    const runner = node ? process.execPath : posixShell();
    if (!runner) throw new Error("Git for Windows' sh.exe is required to run the fake binaries in tests");
    // The wrapper relays output through itself instead of inheriting handles, so a test that kills the fake
    // leaves no orphaned `sleep` holding the server's pipes open.
    fs.writeFileSync(`${file}.cjs`, `const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(runner)}, [${JSON.stringify(file)}, ...process.argv.slice(2)], { stdio: ["inherit", "pipe", "pipe"] });
child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
child.on("close", code => process.exit(code ?? 1));
`);
    fs.writeFileSync(`${file}.cmd`, `@ECHO off\r\n"%~dp0\\${file.split(/[\\/]/).pop()}.cjs" %*\r\n`);
  };
}

// A process that was just stopped can hold its working directory for a moment after Windows reports it gone, so
// removing a test's temp directory right away fails with EPERM. On macOS a process the server stopped, such as git,
// can still write in the directory while it is removed, which fails with ENOTEMPTY. Retrying is Node's documented
// answer; tests also close their databases and wait for the servers they start before removing anything.
// If the directory is still held after the retries, cleanup is abandoned with a warning: throwing from a test's
// `finally` would replace the assertion that actually failed, and a leftover temp directory is harmless.
const rmSync = fs.rmSync;
fs.rmSync = ((path: fs.PathLike, options?: fs.RmOptions) => {
  if (!options?.recursive) return rmSync(path, options);
  try { rmSync(path, { maxRetries: 8, retryDelay: 100, ...options }); }
  catch (error) {
    if (!["EPERM", "EBUSY", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    console.warn(`left ${String(path)} behind: ${(error as Error).message}`);
  }
}) as typeof fs.rmSync;
syncBuiltinESMExports();
