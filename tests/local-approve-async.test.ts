import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";

// A test that times out aborts `t.signal`, which every wait below listens to, and runs the cleanup each fixture
// registered with `t.after` when it was made: gates first, so held programs exit and the server can stop.
const deadline = { timeout: 60_000 };

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}
/** Git with the repository's hooks and fsmonitor off, for the test's own changes while a gate holds. */
const quietGit = (dir: string, repo: string, ...args: string[]) => git(repo, "-c", `core.hooksPath=${join(dir, "no-hooks")}`, "-c", "core.fsmonitor=false", ...args);

/**
 * A program a hook, filter, fsmonitor or upload-pack runs that holds until the test lets it go. It connects to the
 * test's server, so the test learns it started from the connection, not by polling. Released, it exits 0 (a filter
 * copies its input to its output; fsmonitor exits 1, which Git takes as "rescan everything"). If the test ends first,
 * the connection drops and it exits 1, failing the Git command that ran it. Given a directory, it holds only when run
 * there and passes straight through anywhere else.
 */
async function gate(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-gate-"));
  const sockets = new Set<Socket>();
  const waiting: { count: number; resolve: () => void }[] = [];
  let arrivals = 0, open = 0, overlapped = false, released = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); open--; });
    if (open++ > 0) overlapped = true;
    arrivals++;
    if (released) socket.end("go");
    for (const wait of waiting.filter(item => arrivals >= item.count)) wait.resolve();
  });
  const close = () => { for (const socket of sockets) socket.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); };
  t.after(close);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const script = join(dir, "gate.mjs");
  writeFileSync(script, `import { connect } from "node:net";
import { realpathSync } from "node:fs";
// Git adds its own arguments after these (fsmonitor's version and token), so the directory is named, not placed.
const mode = process.argv[2] ?? "hook", only = process.argv.find(arg => arg.startsWith("--only="))?.slice("--only=".length);
const done = ok => {
  if (mode === "filter" && ok) process.stdin.pipe(process.stdout);
  else process.exit(ok && mode !== "fsmonitor" ? 0 : 1);
};
// The native realpath, which expands Windows short names: Git runs programs in a long-named directory there, while the
// test's temporary paths come short (RUNNER~1).
if (only && realpathSync.native(process.cwd()) !== realpathSync.native(only)) done(true);
else {
  let released = false;
  const socket = connect(${(server.address() as AddressInfo).port}, "127.0.0.1");
  socket.on("data", data => { released ||= String(data).includes("go"); });
  socket.on("error", () => {});
  socket.on("close", () => done(released));
}
`);
  /** The command line that runs the gate, as `mode`, holding only in `only` when given. */
  const command = (mode = "hook", only?: string) => `"${process.execPath}" "${script}" ${mode}${only ? ` "--only=${only}"` : ""}`;
  return {
    command,
    /** Writes `repo`'s `name` hook so it holds at this gate. */
    hook(repo: string, name: string) {
      const path = join(repo, ".git", "hooks", name);
      writeFileSync(path, `#!/bin/sh\nexec ${command()}\n`);
      chmodSync(path, 0o755);
    },
    /** Resolves once `count` programs have reached the gate; rejects if the test is cut off first. */
    arrived: (count = 1) => new Promise<void>((resolve, reject) => {
      if (arrivals >= count) { resolve(); return; }
      waiting.push({ count, resolve });
      t.signal.addEventListener("abort", () => reject(new Error(`Only ${arrivals} of ${count} programs reached the gate before the test was cut off`)), { once: true });
    }),
    get arrivals() { return arrivals; },
    /** Whether a program reached the gate while another still held there. */
    get overlapped() { return overlapped; },
    /** Lets the programs holding now go on; later ones still hold. */
    pass() { for (const socket of sockets) socket.end("go"); },
    /** Lets every held program go on, and every later one pass straight through. */
    release() { released = true; for (const socket of sockets) socket.end("go"); },
  };
}

function repoWithMain(dir: string) {
  const repo = join(dir, "repo");
  mkdirSync(repo); mkdirSync(join(dir, "no-hooks"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  return repo;
}
/**
 * A card in Review whose run wrote `file`, uncommitted, in its own worktree, as a finished run leaves it. With
 * `repairOf`, the run is the automatic repair of a conflict between that commit and main in `file`.
 */
function reviewCard(board: Board, repo: string, data: string, title: string, file: string, repairOf?: string) {
  const card = board.createCard({ title, body: "", repo });
  board.setStatus(card.id, "ready");
  if (repairOf) board.recordRepairMerge(card.id, repairOf, [file]);
  const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
  if (repairOf) board.startCiFix(card.id, run.id, "conflict");
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  board.attach(run.id, process.pid, worktree);
  board.finish(run.id, "review");
  writeFileSync(join(worktree, file), `${title}\n`);
  return board.getCard(card.id)!;
}

/** A server on `data`, once it listens. Its port comes from its log line, so no fixed port and no polling. */
async function serve(t: TestContext, home: string, data: string, registerStop: (stop: () => Promise<void>) => void) {
  // No agent runs in these tests; a stand-in Pi fails at once if anything tries.
  const pi = join(home, "no-pi");
  writeFileSync(pi, "#!/bin/sh\nexit 1\n");
  chmodSync(pi, 0o755);
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: data, TOPIARY_PORT: "0", TOPIARY_PI_BIN: pi, TOPIARY_WT_BIN: join(home, "no-wt") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { const closed = new Promise(resolve => child.once("close", resolve)); child.kill("SIGTERM"); await closed; } };
  registerStop(stop);
  let output = "";
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const port = await new Promise<string>((resolve, reject) => {
    let log = "";
    child.stdout.on("data", chunk => { log += chunk.toString(); const found = log.match(/Topiary listening on http:\/\/[^:]+:(\d+)/); if (found) resolve(found[1]); });
    child.once("exit", () => reject(new Error(`Server exited before it listened: ${output}`)));
    t.signal.addEventListener("abort", () => reject(new Error(`Server did not listen before the test was cut off: ${output}`)), { once: true });
  });
  const url = `http://127.0.0.1:${port}/api`;
  return {
    url,
    kill: () => { const dead = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGKILL"); return dead; },
    /** GET /api/status, which must answer within a second whatever Approve is waiting on. */
    status: () => fetch(`${url}/status`, { signal: AbortSignal.timeout(1000) }),
    request: async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined, signal: t.signal });
      return { status: response.status, data: await response.json() };
    },
  };
}
/** A Review card served over HTTP, for Approve. Make the test's gate first, so it is let go before the server stops. */
async function servedCard(t: TestContext, file: string) {
  const home = mkdtempSync(join(tmpdir(), "topiary-approve-async-")), data = join(home, "data");
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(home, { recursive: true, force: true }); });
  const repo = repoWithMain(home);
  mkdirSync(join(data, "worktrees"), { recursive: true });
  const board = new Board(join(data, "topiary.sqlite"));
  const repoBoard = board.addRepo(repo);
  // Only Approve touches the card: no agent review starts on it.
  board.setAutoReview(repoBoard.id, false);
  const card = reviewCard(board, repo, data, "Slow Git", file);
  board.close();
  const start = () => serve(t, home, data, cleanup => { stop = cleanup; });
  const server = await start();
  const base = `/boards/${repoBoard.id}/cards/${card.id}`;
  return { home, repo, base, start, settings: `/boards/${repoBoard.id}/settings`, server };
}

test("a restarted Approve finishes only its written merge and never rewrites a later edit", deadline, async t => {
  const held = await gate(t), f = await servedCard(t, "work.txt");
  const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
  const before = git(f.repo, "rev-parse", "HEAD"), path = join(f.repo, "work.txt");
  // read-tree has installed both files and index when this hook starts. Git still holds
  // main's prepared ref lock. Kill the HTTP server, not a mock of its Git adapter.
  const hook = join(f.repo, ".git", "hooks", "post-index-change");
  writeFileSync(hook, `#!/bin/sh\n[ -f work.txt ] && exec ${held.command("hook", f.repo)}\nexit 0\n`);
  chmodSync(hook, 0o755);
  const interrupted = assert.rejects(f.server.request(`${f.base}/approve`, "POST", { fingerprint }));
  await held.arrived(); await f.server.kill(); held.release(); await interrupted;
  rmSync(hook);
  assert.equal(git(f.repo, "rev-parse", "main"), before);
  const marker = "refs/worktree/topiary-main-move", prepared = git(f.repo, "rev-parse", `${marker}^2`);
  assert.equal(git(f.repo, "write-tree"), git(f.repo, "rev-parse", `${prepared}^{tree}`));
  const retry = await f.start();
  const approve = (key: string) => retry.request(`${f.base}/approve`, "POST", { fingerprint: key });
  assert.ok((await approve("different-review")).status >= 400);
  writeFileSync(path, "later edit\n");
  for (const staged of [false, true]) {
    if (staged) { git(f.repo, "add", "work.txt"); writeFileSync(path, "Slow Git\n"); }
    const index = git(f.repo, "write-tree");
    const refused = await approve(fingerprint);
    assert.match(refused.data.error, /differ from the interrupted update/);
    assert.equal(git(f.repo, "write-tree"), index);
    assert.equal(git(f.repo, "rev-parse", "main"), before);
    assert.equal(readFileSync(path, "utf8"), staged ? "Slow Git\n" : "later edit\n");
    assert.equal((await retry.request(`${f.base}/approval`)).data.pending, true);
  }
  // The operator saves their edit and restores the prepared checkout; retry moves only the ref.
  git(f.repo, "restore", `--source=${prepared}`, "--staged", "--worktree", "work.txt");
  const done = await approve(fingerprint);
  assert.equal(done.data.status, "done", JSON.stringify(done));
  assert.equal(git(f.repo, "rev-parse", "HEAD"), prepared);
  assert.equal(git(f.repo, "for-each-ref", marker), "");
  assert.equal(git(f.repo, "status", "--porcelain"), "");
});

test("while Approve waits on a commit hook, the server answers, and refuses a run, a draft comment or a mode change", deadline, async t => {
  const held = await gate(t);
  const f = await servedCard(t, "work.txt");
  const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
  held.hook(f.repo, "pre-commit");
  const approved = f.server.request(`${f.base}/approve`, "POST", { fingerprint });
  await held.arrived();
  assert.equal((await f.server.status()).status, 200, "the server answers while the hook runs");
  // Approve holds the card before its first Git call: nothing may start or change its review meanwhile.
  const start = await f.server.request(`${f.base}/start`, "POST");
  assert.ok(start.status >= 400, JSON.stringify(start));
  assert.match(start.data.error, /Approval is in progress/);
  const comment = await f.server.request(`${f.base}/comments`, "POST", { fingerprint, path: "", line: 0, body: "wait" });
  assert.ok(comment.status >= 400, JSON.stringify(comment));
  assert.match(comment.data.error, /Approval is in progress/);
  // The board's mode decides whether Approve may merge locally, so it cannot change under a running Approve.
  const mode = await f.server.request(f.settings, "PATCH", { integration: "github-pr" });
  assert.ok(mode.status >= 400, JSON.stringify(mode));
  assert.match(mode.data.error, /Approve is merging a card on this board/);
  assert.equal((await f.server.request(`${f.base}/approval`)).data.pending, true);
  held.release();
  const { status: code, data } = await approved;
  assert.equal(code, 200, JSON.stringify(data));
  assert.equal(data.status, "done");
  assert.equal(git(f.repo, "show", "main:work.txt"), "Slow Git");
  assert.equal((await f.server.request(`${f.base}/runs`)).data.length, 1, "no run started");
  assert.deepEqual((await f.server.request(`${f.base}/comments`)).data, [], "no comment was added");
});

test("while Approve waits on a clean filter reading the work, the server answers and refuses review changes without running Git", deadline, async t => {
  const held = await gate(t);
  const f = await servedCard(t, "work.held");
  const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
  // From here on, `git add` of the card's work runs a clean filter that holds at the gate.
  const attributes = join(f.home, "attributes");
  writeFileSync(attributes, "*.held filter=hold\n");
  git(f.repo, "config", "core.attributesFile", attributes);
  git(f.repo, "config", "filter.hold.clean", `${held.command("filter")}`);
  const approved = f.server.request(`${f.base}/approve`, "POST", { fingerprint });
  await held.arrived();
  assert.equal((await f.server.status()).status, 200, "the server answers while the clean filter runs");
  assert.notEqual((await f.server.request(`${f.base}/review?fingerprint=1`)).status, 200);
  // Each is refused before its snapshot: a second `git add` would start another filter on the server's own thread.
  for (const [path, input] of [["comments", { fingerprint, path: "", line: 0, body: "wait" }], ["request-changes", { fingerprint }], ["accept-findings", { fingerprint }]] as const) {
    const refused = await f.server.request(`${f.base}/${path}`, "POST", input);
    assert.ok(refused.status >= 400, `${path}: ${JSON.stringify(refused)}`);
    assert.match(refused.data.error, /Approval is in progress/, path);
  }
  assert.equal(held.arrivals, 1, "no second clean filter started");
  assert.equal((await f.server.status()).status, 200, "the server still answers");
  held.release();
  const { status: code, data } = await approved;
  assert.equal(code, 200, JSON.stringify(data));
  assert.equal(data.status, "done");
});

test("every fsmonitor query Approve makes runs off the server's thread", deadline, async t => {
  const held = await gate(t);
  const f = await servedCard(t, "work.txt");
  const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
  // From here on every Git command that reads an index (the root's, the card's or a scratch checkout's) asks the gate.
  git(f.repo, "config", "core.fsmonitor", held.command("fsmonitor"));
  git(f.repo, "config", "core.fsmonitorHookVersion", "2");
  let settled = false;
  const approved = f.server.request(`${f.base}/approve`, "POST", { fingerprint }).finally(() => { settled = true; });
  // Hold each query in turn: if the server ran any of them itself, it could not answer while that one holds.
  for (let count = 1; ; count++) {
    await Promise.race([held.arrived(count), approved]);
    if (settled) break;
    assert.equal((await f.server.status()).status, 200, `the server answers while fsmonitor query ${count} holds`);
    held.pass();
  }
  held.release();
  const { status: code, data } = await approved;
  assert.equal(code, 200, JSON.stringify(data));
  assert.equal(data.status, "done");
  assert.ok(held.arrivals > 3, `Approve's index reads went through fsmonitor (${held.arrivals})`);
});

/** An in-process Integration over a card in Review, for tests that change the repository root while Git runs. */
function local(t: TestContext, title = "Root work", file = "work.txt", repairOf?: (repo: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-approve-root-"));
  const repo = repoWithMain(dir), data = join(dir, "data");
  mkdirSync(join(data, "worktrees"), { recursive: true });
  const board = new Board(join(dir, "board.sqlite"));
  const integration = new Integration(board, data);
  // An Approve the test was cut off from settles once the gate is let go; the board closes only after it.
  t.after(async () => { await integration.drain(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  const card = reviewCard(board, repo, data, title, file, repairOf?.(repo));
  const approve = (id = card.id) => { const fresh = board.getCard(id)!; return integration.approve(fresh, integration.review(fresh).fingerprint); };
  return { dir, repo, data, board, integration, card, approve };
}

test("Approve merges nothing when the repository root leaves main during the merge, and merges once main is back", deadline, async t => {
  const held = await gate(t);
  const f = local(t);
  const tip = git(f.repo, "rev-parse", "main");
  // The scratch checkout Approve merges in runs post-checkout; the operator switches branches meanwhile.
  held.hook(f.repo, "post-checkout");
  const approved = f.approve();
  await held.arrived();
  quietGit(f.dir, f.repo, "switch", "-q", "-c", "side");
  held.release();
  await assert.rejects(approved, /repository root left main while Topiary was updating it \(it is on side\)/);
  assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
  assert.equal(git(f.repo, "rev-parse", "side"), tip, "the branch the root switched to is unchanged");
  assert.equal(f.board.getCard(f.card.id)!.status, "review");
  assert.equal(f.board.approvalPending(f.card.id), true, "the approval stays for a retry");

  quietGit(f.dir, f.repo, "switch", "-q", "main");
  assert.equal((await f.approve()).status, "done");
  assert.equal(git(f.repo, "show", "main:work.txt"), "Root work");
  assert.equal(git(f.repo, "rev-parse", "side"), tip);
});

test("The root ref transaction refuses switching HEAD while Git writes main's files", deadline, async t => {
  const held = await gate(t);
  const f = local(t, "Root work", "work.held");
  const tip = git(f.repo, "rev-parse", "main");
  // Writing work.held into the root runs a smudge filter that holds there, after Git has started the root update;
  // the merge in the scratch checkout passes straight through it.
  const attributes = join(f.dir, "attributes");
  writeFileSync(attributes, "*.held filter=hold\n");
  git(f.repo, "config", "core.attributesFile", attributes);
  git(f.repo, "config", "filter.hold.smudge", held.command("filter", f.repo));
  const approved = f.approve();
  await held.arrived();
  quietGit(f.dir, f.repo, "branch", "side");
  assert.throws(() => quietGit(f.dir, f.repo, "symbolic-ref", "HEAD", "refs/heads/side"), /lock/);
  held.release();
  assert.equal((await approved).status, "done");
  assert.equal(quietGit(f.dir, f.repo, "status", "--porcelain"), "");
  assert.equal(git(f.repo, "show", "main:work.held"), "Root work");
  assert.equal(git(f.repo, "rev-parse", "side"), tip);
});

/** `f.repo` with an origin that has one commit main lacks. */
function behindOrigin(f: ReturnType<typeof local>) {
  const origin = join(f.dir, "origin.git"), other = join(f.dir, "other");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(f.repo, "remote", "add", "origin", origin);
  git(f.repo, "push", "-q", "origin", "main");
  git(f.repo, "fetch", "-q", "origin");
  execFileSync("git", ["clone", "-q", origin, other]);
  writeFileSync(join(other, "theirs.txt"), "theirs\n");
  git(other, "add", "theirs.txt");
  git(other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "theirs");
  git(other, "push", "-q", "origin", "main");
}

test("Approve leaves the repository root alone when it leaves main while origin is fetched", deadline, async t => {
  const held = await gate(t);
  const f = local(t);
  behindOrigin(f);
  const tip = git(f.repo, "rev-parse", "main");
  // Origin's upload-pack holds the fetch, and the operator switches branches meanwhile.
  const uploadPack = join(f.dir, "upload-pack");
  writeFileSync(uploadPack, `#!/bin/sh\n${held.command()} || exit 1\nexec git upload-pack "$@"\n`);
  chmodSync(uploadPack, 0o755);
  // Git runs this through sh, which would read a Windows path's backslashes as escapes.
  git(f.repo, "config", "remote.origin.uploadpack", uploadPack.replaceAll("\\", "/"));
  const approved = f.approve();
  await held.arrived();
  quietGit(f.dir, f.repo, "switch", "-q", "-c", "side");
  held.release();
  await assert.rejects(approved, /repository root left main while Topiary was updating it \(it is on side\)/);
  assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
  assert.equal(git(f.repo, "rev-parse", "side"), tip, "Git did not fast-forward the branch the root switched to");
  assert.equal(f.board.getCard(f.card.id)!.status, "review");
});

test("a diverged main is rebased in a scratch checkout, and not moved when the root leaves main meanwhile", deadline, async t => {
  const held = await gate(t);
  const f = local(t);
  behindOrigin(f);
  writeFileSync(join(f.repo, "mine.txt"), "mine\n");
  git(f.repo, "add", "mine.txt");
  git(f.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "mine");
  const tip = git(f.repo, "rev-parse", "main");
  git(f.repo, "config", "rebase.updateRefs", "true");
  // The scratch checkout the rebase runs in starts with post-checkout; the operator switches branches meanwhile.
  held.hook(f.repo, "post-checkout");
  const approved = f.approve();
  await held.arrived();
  quietGit(f.dir, f.repo, "switch", "-q", "-c", "side");
  held.release();
  await assert.rejects(approved, /repository root left main while Topiary was updating it \(it is on side\)/);
  assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
  assert.equal(git(f.repo, "rev-parse", "side"), tip, "the rebase did not move the branch the root switched to");
  assert.equal(quietGit(f.dir, f.repo, "status", "--porcelain"), "");

  quietGit(f.dir, f.repo, "switch", "-q", "main");
  await assert.rejects(f.approve(), /Rebased 1 local commit on main onto origin\/main\. Refresh the diff and approve again/);
  assert.equal(git(f.repo, "rev-list", "--left-right", "--count", "main...origin/main"), "1\t0");
  assert.equal(git(f.repo, "rev-parse", "side"), tip);
  assert.equal((await f.approve()).status, "done");
});

function gatePreparingMain(repo: string, held: Awaited<ReturnType<typeof gate>>) {
  const hook = join(repo, ".git", "hooks", "reference-transaction");
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] && grep -q ' refs/heads/main$' && exec ${held.command()}\nexit 0\n`);
  chmodSync(hook, 0o755);
}

test("unattended repair cannot fast-forward main during catch-up after authorization is withdrawn", deadline, async t => {
  const held = await gate(t), f = local(t, "Repaired", "work.txt", repo => git(repo, "rev-parse", "main"));
  behindOrigin(f);
  gatePreparingMain(f.repo, held);
  const tip = git(f.repo, "rev-parse", "HEAD"), card = f.board.getCard(f.card.id)!;
  let blocker = "";
  const merging = f.integration.mergeRepairedConflict(card, f.integration.review(card).fingerprint, [], () => blocker);
  await held.arrived(); blocker = "unattended review is off"; held.release();
  assert.equal(await merging, null);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), tip);
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  assert.equal(f.board.getCard(card.id)!.status, "review");
  assert.equal(f.board.approvalPending(card.id), false);
});

test("an automatic conflict repair waits for a person when its settings stop allowing it while the merge runs", deadline, async t => {
  const held = await gate(t);
  // The repair's original candidate is main itself, so the repair changed only the file that conflicted.
  const f = local(t, "Repaired", "work.txt", repo => git(repo, "rev-parse", "main"));
  const tip = git(f.repo, "rev-parse", "main");
  let blocker = "";
  gatePreparingMain(f.repo, held);
  const card = f.board.getCard(f.card.id)!;
  const merging = f.integration.mergeRepairedConflict(card, f.integration.review(card).fingerprint, [], () => blocker);
  await held.arrived();
  // The operator turns unattended review off while the merge waits on Git.
  blocker = "unattended review is off";
  held.release();
  assert.equal(await merging, null);
  assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
  assert.equal(f.board.getCard(f.card.id)!.status, "review");
  assert.equal(f.board.approvalPending(f.card.id), false, "a person can approve it");
  const notes = f.board.listCardEvents(f.card.id).map(event => event.reason);
  assert.ok(notes.some(note => /approved the automatic conflict repair, but unattended review is off, so it waits in Review for your Approve/.test(note)), notes.join("\n"));
  assert.equal((await f.approve()).status, "done");
});

test("two approves on one repository take turns, and withdraw refuses while one runs", deadline, async t => {
  const held = await gate(t);
  const f = local(t, "First");
  const second = reviewCard(f.board, f.repo, f.data, "Second", "second.txt");
  held.hook(f.repo, "pre-commit");
  const first = f.approve(), next = f.approve(second.id);
  await held.arrived();
  assert.throws(() => f.integration.withdraw(f.board.getCard(f.card.id)!), /Approve is still merging this card/);
  held.release();
  assert.deepEqual((await Promise.all([first, next])).map(card => card.status), ["done", "done"]);
  assert.equal(held.arrivals, 2, "each approve committed through the hook");
  assert.equal(held.overlapped, false, "the second commit started only after the first approve");
  // Each merge landed on the one before it, so neither was made against a main that moved under it.
  assert.deepEqual(git(f.repo, "log", "--first-parent", "--format=%s", "main").split("\n"), ["Merge card: Second", "Merge card: First", "initial"]);
});
