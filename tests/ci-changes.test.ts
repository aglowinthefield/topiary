import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error plain .mjs script without types
import { changedFiles, plan } from "../scripts/ci-changes.mjs";

const linux = "ubuntu-latest", macos = "macos-latest", windows = "windows-latest";

test("docs, Markdown and issue templates alone skip the tests", () => {
  assert.deepEqual(plan(["README.md", "docs/desktop.md", ".github/ISSUE_TEMPLATE/bug.yml"]), { test: false, os: [] });
  // The generated API contract is checked by the build, which runs with the tests.
  assert.equal(plan(["docs/openapi.json"]).test, true);
});

test("the troubleshooting page runs the tests, since one checks it against doctor", () => {
  assert.deepEqual(plan(["docs/troubleshooting.md"]), { test: true, os: [linux] });
});

test("renaming the troubleshooting page to another Markdown file still runs the tests", t => {
  const repo = mkdtempSync(join(tmpdir(), "topiary-ci-changes-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q");
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs", "troubleshooting.md"), "# Troubleshooting\n\n## `pi`\n\nInstall Pi.\n");
  git("add", "."); git("commit", "-qm", "page");
  git("mv", "docs/troubleshooting.md", "docs/help.md"); git("commit", "-qm", "rename");
  assert.deepEqual(changedFiles(repo).sort(), ["docs/help.md", "docs/troubleshooting.md"], "the old path is listed, not only the rename's destination");
  assert.equal(plan(changedFiles(repo)).test, true);
});

test("a test and a dev dependency run on Linux only", () => {
  assert.deepEqual(plan(["README.md", "tests/stats.test.ts", "package.json", "package-lock.json"]), { test: true, os: [linux] });
});

test("the UI and desktop shell add macOS only", () => {
  for (const file of ["src/review.tsx", "shared/wire.ts", "desktop/index.html", "src-tauri/Cargo.toml"]) {
    assert.deepEqual(plan(["README.md", file]), { test: true, os: [linux, macos] }, file);
  }
});

test("browser tests and fixtures alone need only the Linux checks", () => {
  const browserFiles = ["tests/density-ui.test.ts", "tests/chat-ui.test.ts", "tests/chat-ui-fixture.ts", "tests/sidebar-ui.test.tsx"];
  assert.deepEqual(plan(browserFiles), { test: true, os: [linux] });
  assert.deepEqual(plan([...browserFiles, "server/chat.ts"]), { test: true, os: [linux, macos, windows] });
});

test("a change to the CI plan itself runs everywhere, and an empty diff is not skipped", () => {
  for (const file of [".github/workflows/ci.yml", "scripts/ci-changes.mjs", "tests/setup.ts"]) {
    assert.deepEqual(plan([file]), { test: true, os: [linux, macos, windows] }, file);
  }
  assert.deepEqual(plan([]), { test: true, os: [linux, macos, windows] });
});

test("every server module that spawns processes selects macOS and Windows, and so do its tests", () => {
  for (const file of ["server/platform.ts", "server/worker.ts", "server/integration.ts", "server/catch-up.ts", "server/pi-shim.mjs", "server/chat.ts", "server/auto-review.ts", "server/github.ts", "server/discuss.ts", "server/pr-draft.ts", "server/board.ts", "tests/chat.test.ts", "tests/auto-review.test.ts", "tests/github-pr.test.ts", "tests/github-pr-sync.test.ts", "tests/github-pr-fixture.ts", "tests/discuss.test.ts", "tests/pr-draft.test.ts", "tests/platform.test.ts", "tests/worker.test.ts"]) {
    assert.deepEqual(plan(["README.md", file]), { test: true, os: [linux, macos, windows] }, file);
  }
});

test("the process-tree, fresh-base and Herdr plugin tests, and the plugin, select Windows", () => {
  for (const file of ["tests/kill-tree-callers.test.ts", "tests/fresh-base.test.ts", "tests/herdr-plugin.test.ts", "herdr/pane.mjs"]) {
    assert.deepEqual(plan([file]), { test: true, os: [linux, windows] }, file);
  }
});

test("Playwright tests use the -ui suffix so only npm run test:ui runs them", () => {
  for (const name of readdirSync(new URL("./", import.meta.url))) {
    if (!/\.test\.tsx?$/.test(name)) continue;
    if (!/from ["']playwright["']/.test(readFileSync(new URL(name, import.meta.url), "utf8"))) continue;
    assert.match(name, /-ui\.test\.tsx?$/, name);
  }
});
