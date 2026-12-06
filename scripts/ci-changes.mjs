#!/usr/bin/env node
// Decides which `test` jobs a pull request needs. `.github/workflows/ci.yml` runs it on the PR's merge commit and
// reads `test` and `os` from its output. Pushes to main skip it and run the full matrix.
//
//   node scripts/ci-changes.mjs            compares HEAD with its first parent (the base branch)
//   node scripts/ci-changes.mjs a.md b.ts  classifies the given paths
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Changes that cannot affect what the tests check. docs/openapi.json is generated, and the build fails when it is stale.
const docsOnly = [/\.md$/i, /^docs\/(?!openapi\.json$)/, /^\.github\/ISSUE_TEMPLATE\//];
const testedDocs = ["docs/troubleshooting.md"];

// Code that behaves differently on macOS: platform shims, spawning processes and creating worktrees, and the UI,
// which the tests drive in WebKit only on macOS (tests/setup.ts), with shared/, which the UI bundles. Their tests and the CI setup count too.
// These server modules spawn child processes or handle worktrees; a test file or test helper named after one
// (`chat.test.ts`, `chat-images.test.ts`, `github-pr-fixture.ts`) counts with it.
const processModules = [
  "platform", "auto-review", "board", "catch-up", "chat", "discuss", "github", "index", "integration", "lock",
  "origin-main", "origin", "pi-shim", "pr-draft", "shared-cache-env",
  "turbo-summary", "updates", "worker",
];
const processCode = [
  new RegExp(`^server/(${processModules.join("|")})\\.(ts|mjs)$`),
  new RegExp(`^tests/(${processModules.join("|")})(-[\\w-]+)?(\\.test)?\\.ts$`),
  /^tests\/setup\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-changes\.mjs$/,
];
// Tests that launch Playwright without the `-ui.test.ts` suffix (grep -l playwright tests/*.ts).
const browserTests = [
  "attempt-path", "compline-theme", "density", "lane-status", "repo-appearance", "review-navigation",
  "review-notification", "theme",
];
const macosSensitive = [
  ...processCode,
  new RegExp(`^tests/(${browserTests.join("|")})\\.test\\.ts$`),
  /^src\//,
  /^shared\//,
  /^public\//,
  /^index\.html$/,
  /^vite\.config\.ts$/,
  /^tests\/[\w-]+-ui\.test\.ts$/,
  /^desktop\//,
  /^src-tauri\//,
];

// Code that starts processes behaves differently on Windows too: child startup, job objects, Git's shell paths and
// short path names. The full Windows suite runs for it, as it does on main, since a pull request that skipped it broke
// main's Windows suite for two days. The process-tree and fresh-base tests count too, and so does the Herdr plugin,
// which starts topiary through npm's .cmd shim there.
const windowsSensitive = [...processCode, /^tests\/(kill-tree-callers|fresh-base|herdr-plugin)\.test\.ts$/, /^herdr\//];
// UI tests and their fixtures (`chat-ui.test.ts`, `chat-ui-fixture.ts`) drive the browser, not processes.
const uiTests = /^tests\/[\w-]+-ui(-[\w-]+)?(\.test)?\.ts$/;

const linux = "ubuntu-latest";
const macos = "macos-latest";
const windows = "windows-latest";

/**
 * The paths HEAD changed against its first parent. Without rename detection a moved file lists its old path too, so
 * renaming a file a test reads still counts as changing it.
 */
export function changedFiles(cwd = process.cwd()) {
  return execFileSync("git", ["diff", "--no-renames", "--name-only", "HEAD^1", "HEAD"], { cwd, encoding: "utf8" }).split("\n").filter(Boolean);
}

/** Whether `test` runs for these changed paths, and on which runners. */
export function plan(files) {
  // No diff to go on means we can't tell what changed, so test everywhere.
  if (!files.length) return { test: true, os: [linux, macos, windows] };
  if (files.every((file) => docsOnly.some((pattern) => pattern.test(file)) && !testedDocs.includes(file))) return { test: false, os: [] };
  const needs = (patterns, paths = files) => paths.some((file) => patterns.some((pattern) => pattern.test(file)));
  const windowsNeeded = needs(windowsSensitive, files.filter((file) => !uiTests.test(file)));
  return { test: true, os: [linux, ...(needs(macosSensitive) ? [macos] : []), ...(windowsNeeded ? [windows] : [])] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const given = process.argv.slice(2);
  const files = given.length ? given : changedFiles();
  const result = plan(files);
  console.error(`${files.length} changed file(s): ${result.test ? `test on ${result.os.join(", ")}` : "no tests needed"}`);
  console.log(`test=${result.test}`);
  console.log(`os=${JSON.stringify(result.os)}`);
}
