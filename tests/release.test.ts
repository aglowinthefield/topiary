import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/release.mjs", import.meta.url));
/** The checked-in API contract, which carries the package version in `info.version`. */
const contract = JSON.parse(readFileSync(fileURLToPath(new URL("../docs/openapi.json", import.meta.url)), "utf8")) as { info: { version: string }; paths: unknown; components: unknown };

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-release-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "tag.gpgsign", "false");
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "src-tauri"));
  copyFileSync(script, join(dir, "scripts/release.mjs"));
  const json = (v: object) => `${JSON.stringify(v, null, 2)}\n`;
  writeFileSync(join(dir, "package.json"), json({ name: "demo", version: "0.1.0" }));
  writeFileSync(join(dir, "package-lock.json"), json({ name: "demo", version: "0.1.0", packages: { "": { name: "demo", version: "0.1.0" }, "node_modules/x": { version: "9.9.9" } } }));
  writeFileSync(join(dir, "src-tauri/tauri.conf.json"), json({ productName: "Demo", version: "0.1.0" }));
  writeFileSync(join(dir, "src-tauri/Cargo.toml"), '[package]\nname = "demo-desktop"\nversion = "0.1.0"\n\n[dependencies]\nserde = { version = "1" }\n');
  writeFileSync(join(dir, "src-tauri/Cargo.lock"), '[[package]]\nname = "serde"\nversion = "1.0.0"\n\n[[package]]\nname = "demo-desktop"\nversion = "0.1.0"\n');
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\nChanges since the last release are in changelog.d.\n");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs/openapi.json"), json({ ...contract, info: { ...contract.info, version: "0.1.0" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "Initial");
  return dir;
}

/** Lands a change with its changelog fragment, as a squash-merged pull request does. */
function land(dir: string, name: string, entry: string) {
  mkdirSync(join(dir, "changelog.d"), { recursive: true });
  writeFileSync(join(dir, `changelog.d/${name}.md`), `${entry}\n`);
  writeFileSync(join(dir, `${name}.txt`), name);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", `Land ${name}`);
}

const run = (dir: string, ...args: string[]) => spawnSync("node", ["scripts/release.mjs", ...args], { cwd: dir, encoding: "utf8" });

test("release bumps versions, writes the changelog, commits and tags without pushing", () => {
  const dir = fixture();
  try {
    land(dir, "b-second", "- Second change");
    land(dir, "a-first", "- First change\n- Its follow-on note");
    const first = run(dir, "0.2.0");
    assert.equal(first.status, 0, first.stderr);

    const read = (p: string) => readFileSync(join(dir, p), "utf8");
    assert.equal(JSON.parse(read("package.json")).version, "0.2.0");
    const lock = JSON.parse(read("package-lock.json"));
    assert.equal(lock.version, "0.2.0");
    assert.equal(lock.packages[""].version, "0.2.0");
    assert.equal(lock.packages["node_modules/x"].version, "9.9.9");
    assert.equal(JSON.parse(read("src-tauri/tauri.conf.json")).version, "0.2.0");
    assert.match(read("src-tauri/Cargo.toml"), /name = "demo-desktop"\nversion = "0.2.0"/);
    assert.match(read("src-tauri/Cargo.toml"), /serde = \{ version = "1" \}/);
    const cargoLock = read("src-tauri/Cargo.lock");
    assert.match(cargoLock, /name = "serde"\nversion = "1.0.0"/);
    assert.match(cargoLock, /name = "demo-desktop"\nversion = "0.2.0"/);
    // The tagged release's API contract names the new version and is otherwise unchanged.
    const released = JSON.parse(git(dir, "show", "v0.2.0:docs/openapi.json"));
    assert.equal(released.info.version, "0.2.0");
    assert.deepEqual({ paths: released.paths, components: released.components }, { paths: contract.paths, components: contract.components });

    const changelog = read("CHANGELOG.md");
    assert.match(changelog, /^# Changelog\n\nChanges since the last release are in changelog\.d\.\n\n## 0\.2\.0 - \d{4}-\d{2}-\d{2}\n\n- First change\n- Its follow-on note\n- Second change\n$/);
    assert.equal(run(dir, "--notes", "v0.2.0").stdout.trim(), "- First change\n- Its follow-on note\n- Second change");
    // The release commit removes the fragments it gathered.
    assert.equal(existsSync(join(dir, "changelog.d/a-first.md")), false);
    assert.equal(git(dir, "ls-files", "changelog.d"), "");

    assert.equal(git(dir, "tag", "--list"), "v0.2.0");
    assert.equal(git(dir, "log", "-1", "--format=%s"), "Release v0.2.0");
    assert.equal(git(dir, "rev-parse", "v0.2.0^{commit}"), git(dir, "rev-parse", "HEAD"));
    assert.equal(git(dir, "status", "--porcelain"), "");

    // The next release lists only the fragments added since, above the previous release.
    land(dir, "third", "- Third change");
    assert.equal(run(dir, "0.3.0").status, 0);
    assert.equal(run(dir, "--notes", "0.3.0").stdout.trim(), "- Third change");
    assert.match(read("CHANGELOG.md"), /changelog\.d\.\n\n## 0\.3\.0 - [\d-]+\n\n- Third change\n\n## 0\.2\.0 /);
    assert.equal(run(dir, "0.3.0").status, 1);

    // A release with no fragments says so.
    assert.equal(run(dir, "0.4.0").status, 0);
    assert.equal(run(dir, "--notes", "0.4.0").stdout.trim(), "- No user-facing changes.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release rejects bad versions and dirty trees", () => {
  const dir = fixture();
  try {
    assert.equal(run(dir, "banana").status, 1);
    writeFileSync(join(dir, "stray.txt"), "x");
    const dirty = run(dir, "0.2.0");
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /not clean/);
    assert.equal(git(dir, "tag", "--list"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
