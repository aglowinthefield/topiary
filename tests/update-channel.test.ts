import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { Updates, installScript, updateChannel } from "../server/updates.js";

// The release channel: a hosted checkout installs origin's latest published GitHub release, never a commit past it.
// These run the real scripts/update.sh and scripts/latest-release.mjs, and the README's install commands, against a
// fake remote and a fake GitHub API, with npm and npx stubbed so an install only fast-forwards. The scripts run
// asynchronously, since the fake GitHub answers from this process.

const skip = { skip: process.platform === "win32" && "the update script and the fake npm are shell scripts" };
const run = promisify(execFile);
// The README clones this; Git reaches the fake remote instead through url.<remote>.insteadOf.
const origin = "https://github.com/aglowinthefield/topiary.git";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
}

/** GitHub's releases/latest for the repository: 404 until something is published, then the release with an ETag. */
async function fakeGitHub() {
  let latest: { tag_name: string; body: string } | null = null;
  const answers = { notModified: 0 };
  const server = createServer((req, res) => {
    if (req.url !== "/repos/aglowinthefield/topiary/releases/latest" || !latest) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"message":"Not Found"}');
      return;
    }
    const etag = `"${Buffer.from(JSON.stringify(latest)).toString("base64url")}"`;
    if (req.headers["if-none-match"] === etag) { answers.notModified++; res.writeHead(304).end(); return; }
    res.writeHead(200, { "content-type": "application/json", etag }).end(JSON.stringify({ ...latest, draft: false, prerelease: false }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    answers,
    publish(tag: string, body: string) { latest = { tag_name: tag, body }; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// `repo` is the hosted checkout, `publisher` a clone that pushes commits and tags to their shared origin.
async function fixture() {
  const github = await fakeGitHub();
  const dir = mkdtempSync(join(tmpdir(), "topiary-update-channel-"));
  const repo = join(dir, "repo"), remote = join(dir, "remote.git"), publisher = join(dir, "publisher"), bin = join(dir, "bin");
  const npmLog = join(dir, "npm.log");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "$*" >> "$NPM_LOG"\nexit "${FAKE_NPM_EXIT:-0}"\n', { mode: 0o755 });
  writeFileSync(join(bin, "npx"), "#!/bin/sh\nmkdir -p dist-next.partial\n", { mode: 0o755 });
  for (const script of ["update.sh", "latest-release.mjs"]) copyFileSync(join(process.cwd(), "scripts", script), join(repo, "scripts", script));
  writeFileSync(join(repo, ".gitignore"), "dist/\ndist-next/\n");
  writeFileSync(join(repo, "README.md"), "Topiary\n");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-url", "origin", origin);
  git(dir, "clone", "-q", remote, publisher);
  const keys = ["PATH", "TOPIARY_GITHUB_API", "TOPIARY_UPDATE_CHANNEL", "FAKE_NPM_EXIT", "NPM_LOG", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    PATH: `${bin}${delimiter}${saved.PATH}`, TOPIARY_GITHUB_API: github.url, NPM_LOG: npmLog,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: origin,
  });
  delete process.env.TOPIARY_UPDATE_CHANNEL;
  delete process.env.FAKE_NPM_EXIT;
  return {
    dir, repo, github,
    npmCalls: () => existsSync(npmLog) ? readFileSync(npmLog, "utf8").trim().split("\n") : [],
    commit(subject: string, file: string, text = `${subject}\n`) {
      mkdirSync(dirname(join(publisher, file)), { recursive: true });
      writeFileSync(join(publisher, file), text);
      git(publisher, "add", file);
      git(publisher, "commit", "-qm", subject);
      return git(publisher, "rev-parse", "HEAD");
    },
    tag(name: string) { git(publisher, "tag", "-f", "-a", name, "-m", `topiary ${name}`); },
    push() { git(publisher, "push", "-q", "-f", "--tags", "origin", "main"); },
    deleteTag(name: string) { git(publisher, "push", "-q", "origin", `:refs/tags/${name}`); },
    clone(name: string) {
      const path = join(dir, name);
      git(dir, "clone", "-q", origin, path);
      return path;
    },
    // The update timer's job.
    async fetch() { return (await run("bash", ["scripts/update.sh"], { cwd: repo, encoding: "utf8" })).stdout.trim(); },
    release: (onUi = () => {}) => new Updates(repo, "release", installScript(repo), () => {}, onUi),
    async close() {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await github.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const notes = "### Updates\n\n- Ship the release channel";
const checkout = (cwd: string) => run(process.execPath, ["scripts/latest-release.mjs", "checkout"], { cwd, encoding: "utf8" });

test("a release install takes the latest published release, never an untagged commit, a local tag or an unpublished one", skip, async () => {
  const fx = await fixture();
  try {
    const initial = git(fx.repo, "rev-parse", "HEAD");
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.commit("Unpublished release candidate", "server/next.ts");
    fx.tag("v1.0.0");
    fx.commit("Untagged work on main", "server/worker.ts");
    fx.push();
    // A higher tag only this checkout has, and a local v0.3.0 on another commit than origin's.
    git(fx.repo, "fetch", "-q", "--no-tags", "origin", "main");
    git(fx.repo, "tag", "v9.0.0", "refs/remotes/origin/main");
    git(fx.repo, "tag", "v0.3.0", initial);

    assert.equal(await fx.fetch(), "origin has no published release yet.");
    const updates = fx.release();
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "tags alone are not releases");

    fx.github.publish("v0.3.0", notes);
    assert.match(await fx.fetch(), /^Latest release: v0\.3\.0/);
    updates.refresh();
    assert.deepEqual(updates.state.release, { tag: "v0.3.0", notes }, "the published release, not the higher v1.0.0 or v9.0.0 tags");
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Ship the release channel"]);
    assert.equal(git(fx.repo, "rev-parse", "v0.3.0^{commit}"), initial, "local tags are left alone");

    let swapped = 0;
    const installing = fx.release(() => swapped++);
    await installing.apply();
    assert.equal(installing.state.error, null);
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "main moves to origin's v0.3.0, not the local one");
    assert.equal(swapped, 1);
    assert.deepEqual([installing.state.commits, installing.state.release], [[], null]);
    await fx.fetch();
    await installing.poll(true);
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "the timer installs nothing past the release");

    const main = new Updates(fx.repo, "main", installScript(fx.repo), () => {});
    main.refresh();
    assert.deepEqual(main.state.commits.map(commit => commit.subject), ["Untagged work on main", "Unpublished release candidate"], "the main channel opts in to both");
  } finally { await fx.close(); }
});

test("an unchanged release is checked against origin's tag on every fetch, so a moved or deleted tag is never offered", skip, async () => {
  const fx = await fixture();
  try {
    fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    await fx.fetch();
    const targets: string[] = [];
    const updates = new Updates(fx.repo, "release", async target => { targets.push(target); }, () => {}, () => {});

    const moved = fx.commit("Fix the release", "src/style.css", "body {}\n");
    fx.tag("v0.3.0");
    fx.push();
    assert.match(await fx.fetch(), /^Latest release: v0\.3\.0/);
    assert.equal(fx.github.answers.notModified, 1, "GitHub said the release is unchanged");
    updates.refresh();
    assert.deepEqual(updates.state.release, { tag: "v0.3.0", notes }, "the cached notes");
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Fix the release", "Ship the release channel"]);
    await updates.apply();
    assert.deepEqual(targets, [moved], "the commit the tag points at now");

    fx.deleteTag("v0.3.0");
    assert.equal(await fx.fetch(), "origin has no tag v0.3.0 for its latest published release.");
    assert.equal(fx.github.answers.notModified, 2);
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "nothing is offered");
    assert.equal(git(fx.repo, "for-each-ref", "refs/topiary"), "");
  } finally { await fx.close(); }
});

test("the README's install stops before npm without a published release, and installs the release once there is one", skip, async () => {
  const fx = await fixture();
  try {
    const block = /## Install[\s\S]*?```sh\n([\s\S]*?)```/.exec(readFileSync(join(process.cwd(), "README.md"), "utf8"))![1];
    const install = (name: string) => {
      const cwd = join(fx.dir, name);
      mkdirSync(cwd);
      return run("sh", ["-c", block], { cwd, encoding: "utf8" }).then(() => join(cwd, "topiary"));
    };
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    const tip = fx.commit("Untagged work on main", "server/worker.ts");
    fx.push();

    await assert.rejects(install("first"), /no published release yet/);
    assert.deepEqual(fx.npmCalls(), [], "npm never ran");
    assert.equal(git(join(fx.dir, "first", "topiary"), "rev-parse", "HEAD"), tip, "nothing moved");

    fx.github.publish("v0.3.0", notes);
    const clone = await install("second");
    assert.deepEqual(fx.npmCalls(), ["install", "link"]);
    assert.equal(git(clone, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(clone, "rev-parse", "HEAD"), released);
    assert.equal(existsSync(join(clone, "server", "worker.ts")), false, "the untagged commit's files are not checked out");
    const updates = new Updates(clone, "release", async () => {}, () => {});
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "the first server starts up to date");
  } finally { await fx.close(); }
});

test("moving to the latest release refuses a checkout with staged or unstaged changes and keeps them", skip, async () => {
  const fx = await fixture();
  try {
    fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    const tip = fx.commit("Untagged work on main", "server/worker.ts");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    const clone = fx.clone("clone");
    // Staged only: README.md is the same in both commits, which is where reset --keep would drop the index.
    writeFileSync(join(clone, "README.md"), "Staged\n");
    git(clone, "add", "README.md");
    await assert.rejects(checkout(clone), /uncommitted changes/);
    assert.equal(git(clone, "rev-parse", "HEAD"), tip);
    assert.equal(git(clone, "show", ":README.md"), "Staged", "the staged content is kept");
    git(clone, "reset", "-q", "README.md");
    await assert.rejects(checkout(clone), /uncommitted changes/, "unstaged changes stop it too");
    assert.equal(readFileSync(join(clone, "README.md"), "utf8"), "Staged\n");
    assert.equal(git(clone, "rev-parse", "HEAD"), tip);
  } finally { await fx.close(); }
});

test("an older release main already contains doesn't make a UI-only local merge wait for a restart", skip, async () => {
  const fx = await fixture();
  try {
    fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.commit("Untagged server change", "server/worker.ts");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    // The checkout ran main before switching to releases, so it is past the release.
    git(fx.repo, "pull", "-q", "--ff-only", "origin", "main");
    await fx.fetch();
    let swapped = 0, restarted = 0;
    const updates = new Updates(fx.repo, "release", installScript(fx.repo), () => restarted++, () => swapped++);
    writeFileSync(join(fx.repo, "src", "style.css"), "body { color: red }\n");
    git(fx.repo, "commit", "-qam", "Topiary card: Restyle");
    updates.refresh();
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Topiary card: Restyle"]);
    assert.equal(updates.state.release, null);
    assert.equal(updates.state.restart, false, "the install builds main as it is, which changes only the UI");
    await updates.poll(false);
    assert.deepEqual({ swapped, restarted }, { swapped: 1, restarted: 0 }, "installed while runs are active");
  } finally { await fx.close(); }
});

test("a build that fails after the fast-forward keeps the release pending through a restart until the new build is served", skip, async () => {
  const fx = await fixture();
  try {
    const initial = git(fx.repo, "rev-parse", "HEAD");
    // The UI a first `topiary service install` built, with no record of its commit.
    mkdirSync(join(fx.repo, "dist"));
    writeFileSync(join(fx.repo, "dist", "index.html"), "old\n");
    const started = fx.release();
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    await fx.fetch();

    process.env.FAKE_NPM_EXIT = "1";
    await started.apply();
    assert.ok(started.state.error, "npm install failed");
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "after main fast-forwarded");
    started.refresh(); // the timer's next check
    assert.deepEqual(started.state.release, { tag: "v0.3.0", notes });

    let restarted = 0;
    const restart = () => new Updates(fx.repo, "release", installScript(fx.repo), () => restarted++);
    const second = restart();
    second.refresh();
    assert.equal(second.state.ui, initial, "the server still serves the old build");
    assert.deepEqual(second.state.release, { tag: "v0.3.0", notes }, "the notes stay up after the restart");
    assert.deepEqual(second.state.commits.map(commit => commit.subject), ["Ship the release channel"]);

    process.env.FAKE_NPM_EXIT = "0";
    await second.apply();
    assert.equal(second.state.error, null);
    assert.equal(restarted, 0, "the server already runs this code, so the retry only swaps the UI in");
    assert.equal(readFileSync(join(fx.repo, "dist", ".build-commit"), "utf8").trim(), released);
    assert.deepEqual([second.state.commits, second.state.release, second.state.ui], [[], null, released], "cleared once the new build is served");
    const third = restart();
    third.refresh();
    assert.deepEqual([third.state.commits, third.state.release], [[], null]);
  } finally { await fx.close(); }
});

test("TOPIARY_UPDATE_CHANNEL follows releases unless it says main", () => {
  assert.equal(updateChannel(undefined), "release");
  assert.equal(updateChannel("main"), "main");
  assert.equal(updateChannel("release"), "release");
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => { warnings.push(message); };
  try { assert.equal(updateChannel("mian"), "release"); } finally { console.warn = warn; }
  assert.match(warnings[0], /TOPIARY_UPDATE_CHANNEL=mian/);
});
