import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { renderMetrics, type ActiveWork, type Live } from "../server/metrics.js";
import { parseTime } from "../server/stats.js";
import { Worker } from "../server/worker.js";
import { blockingStats } from "../server/blocking.js";
import { startServer } from "./server.js";

// topiary_active_run_started_seconds: one series per run, agent review and pull request draft going now, for
// Grafana's Running now table.

/** The value of one sample line, found by its exact name and labels. */
const sample = (text: string, series: string) => {
  const line = text.split("\n").find(item => item.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

const going = (overrides: Partial<ActiveWork>): ActiveWork => ({ kind: "run", repo: "/code/app", cardId: "c1", title: "Ship it", startedAt: Date.parse("2026-01-01T10:00:00Z"), ...overrides });
const live = (overrides: Partial<Live>): Live => ({ runs: 0, reviews: 0, pullRequests: 0, work: [], ...overrides });
/** The Running now series in a scrape: each one's labels as written, and its value. */
const runningNow = (text: string) => text.split("\n").filter(line => line.startsWith("topiary_active_run_started_seconds{"))
  .map(line => { const end = line.lastIndexOf("} "); return { labels: line.slice("topiary_active_run_started_seconds{".length, end), value: Number(line.slice(end + 2)) }; });
/** A repository path as it appears in a label value: backslashes (Windows paths) are escaped. */
const repoLabel = (path: string) => path.replace(/\\/g, "\\\\");

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * A fake Pi written in JavaScript, so it runs on every platform: an npm-style `.cmd` shim on Windows, which Topiary
 * runs under node (server/platform.ts), and a shell wrapper elsewhere. `body` runs with these helpers: `until(file)`
 * waits for a gate file, `emit(...events)` prints Pi's JSON events and `settled` is the event that ends a clean run.
 * Pi runs in its own process group, so a test process killed before its cleanup (a timeout, Ctrl-C) never opens the
 * gate: `until` gives up and exits once the gate's directory is removed or Pi's parent has gone (its ppid changes).
 * Every fake records its pid in `dir`, and one that starts after `endFakes` closed `dir` exits at once.
 */
function fakePi(dir: string, body: string) {
  const script = fakeScript(dir), bin = join(dir, "pi-fake");
  writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
appendFileSync(${JSON.stringify(join(dir, "fakes"))}, process.pid + "\\n");
if (existsSync(${JSON.stringify(join(dir, "closed"))})) process.exit(1);
const parent = process.ppid;
const until = async file => {
  while (!existsSync(file)) {
    if (process.ppid !== parent || !existsSync(dirname(file))) process.exit(1);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const emit = (...events) => { for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n"); };
const settled = { type: "agent_settled", aborted: false };
${body}
`);
  if (process.platform === "win32") writeFileSync(`${bin}.cmd`, `@"%~dp0\\pi-fake.mjs" %*\r\n`);
  else { writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`); chmodSync(bin, 0o755); }
  return bin;
}
/** Fake Pi code for a card run: a change in the worktree, then a clean finish. */
const workBody = `appendFileSync("feature.txt", "feature\\n"); emit(settled);`;
/** Whether a process is still running. */
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The pids in `file`, one per line; none before it exists. */
const pidLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map(Number);

/** The script every fake Pi in `dir` runs. */
const fakeScript = (dir: string) => join(dir, "pi-fake.mjs");

/**
 * What became of recorded fake `pid`. "gone" is a confirmed exit, or a pid now held by a process whose full arguments
 * don't name `script` (pid reuse). A check that fails gives its reason instead of a guess.
 */
function fakeState(script: string, pid: number): "running" | "gone" | `unknown: ${string}` {
  try { process.kill(pid, 0); } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    // EPERM: a process this user may not signal, so never one of this test's fakes.
    return code === "ESRCH" || code === "EPERM" ? "gone" : `unknown: probing it failed: ${message}`;
  }
  try {
    // Untruncated: without -ww, ps cuts each line to COLUMNS characters, which can drop the script path.
    const args = process.platform === "win32"
      ? execFileSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8" })
      : execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
    return args.includes(script) ? "running" : "gone";
  } catch (error) {
    // ps exits 1 with no output once no process has the pid.
    const { status, stdout, message } = error as { status?: number; stdout?: string; message: string };
    return status === 1 && !stdout?.trim() ? "gone" : `unknown: reading its arguments failed: ${message}`;
  }
}

/**
 * Ends a fixture whose fake Pis run from `dir`. It closes `dir` so no fake registers from then on, runs `stop` (which
 * opens the gates and stops whatever starts fakes), and gives every recorded fake `graceMs` to exit. A fake still
 * running this fixture's script then gets SIGKILL. `dir` is removed only once every recorded fake is confirmed gone,
 * and the fixture fails when stopping failed or any fake had to be killed, could not be signalled, or is not confirmed gone.
 */
async function endFakes(dir: string, stop: () => Promise<void>, graceMs = 5_000) {
  const script = fakeScript(dir), problems: string[] = [];
  writeFileSync(join(dir, "closed"), "");
  // A failed stop still reaches the checks below, since it may be what left a fake running.
  await stop().catch((error: Error) => { problems.push(`stopping the fixture failed: ${error.message}`); });
  // A fake that records its pid after this read sees `closed` and exits, so this list is final.
  const recorded = pidLines(join(dir, "fakes"));
  await waitFor(() => !recorded.some(alive), graceMs).catch(() => {});
  const killed: number[] = [];
  for (const pid of recorded) {
    // Checked right before the signal, so a pid another process took since is left alone.
    if (fakeState(script, pid) !== "running") continue;
    killed.push(pid);
    try { process.kill(pid, "SIGKILL"); } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code !== "ESRCH") problems.push(`SIGKILL to fake Pi ${pid} failed: ${message}`);
    }
  }
  if (killed.length) problems.push(`fake Pi ${killed.join(", ")} outlived the test and got SIGKILL`);
  await waitFor(() => !killed.some(alive), 5_000).catch(() => {});
  const unconfirmed = recorded.map(pid => ({ pid, state: fakeState(script, pid) })).filter(({ state }) => state !== "gone");
  for (const { pid, state } of unconfirmed) problems.push(`fake Pi ${pid} is ${state === "running" ? "still running" : state}`);
  if (unconfirmed.length) problems.push(`${dir} is kept, since not every fake is confirmed gone`);
  else rmSync(dir, { recursive: true, force: true });
  if (problems.length) assert.fail(`Fake Pi processes outlived their fixture:\n${problems.join("\n")}`);
}

/** Runs `body`, then `cleanup` even when `body` failed, and fails with every error either raised so neither hides the other. */
async function withCleanup(body: () => Promise<void>, cleanup: () => Promise<void>) {
  const errors: unknown[] = [];
  await body().catch(error => { errors.push(error); });
  await cleanup().catch(error => { errors.push(error); });
  if (errors.length > 1) throw new AggregateError(errors, "The test and its cleanup both failed");
  if (errors.length) throw errors[0];
}

/** A repository with one commit on main, pushed to a local bare origin. */
function gitRepo(dir: string, files: Record<string, string>) {
  const repo = join(dir, "repo"), origin = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), text); }
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  execFileSync("git", ["-C", repo, "push", "-q", "-u", "origin", "main"]);
  return repo;
}

/** A Topiary data directory in `home` whose board holds one card that has reached Review, run by `pi` in this process. */
async function reviewCard(home: string, repo: string, pi: string, setUp: (board: Board, boardId: string) => void) {
  const data = join(home, "data");
  mkdirSync(data);
  const board = new Board(join(data, "topiary.sqlite"));
  try {
    const repoBoard = board.addRepo(repo);
    setUp(board, repoBoard.id);
    const card = board.createCard({ title: "Add the feature file", body: "", repo });
    board.setStatus(card.id, "ready");
    const worker = new Worker(board, data, pi);
    const run = worker.start(board.getCard(card.id)!);
    // A card run's shim outlives a drain, so this waits for the run itself.
    await waitFor(() => worker.activeCount === 0);
    assert.equal(board.getRun(run.id)?.status, "review", board.getRun(run.id)?.error ?? "");
    return { boardId: repoBoard.id, cardId: card.id };
  } finally { board.close(); }
}

test("teardown kills a stuck fake Pi, found by its full arguments however narrow COLUMNS is, and reports it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-metrics-stuck-"));
  // Ignores its gate and SIGTERM, so only SIGKILL ends it.
  fakePi(dir, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
  const stuck = spawn(process.execPath, [fakeScript(dir)], { stdio: "ignore" }), columns = process.env.COLUMNS;
  // A narrow terminal: ps without -ww would cut the script path off its arguments and miss the fake.
  process.env.COLUMNS = "20";
  try {
    await waitFor(() => pidLines(join(dir, "fakes")).includes(stuck.pid!));
    // No grace period, since this fake never exits by itself.
    await assert.rejects(endFakes(dir, async () => {}, 0), new RegExp(`fake Pi ${stuck.pid} outlived the test and got SIGKILL`));
    assert.equal(alive(stuck.pid!), false);
    assert.equal(existsSync(dir), false);
  } finally {
    if (columns === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = columns;
    stuck.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a title is cut to 80 code points, keeping an emoji at the limit whole", () => {
  const title = `${"a".repeat(79)}🐈 and the rest is left out`;
  const text = renderMetrics({ runs: [], reviews: [], cards: [], closes: [] }, live({ work: [going({ title })] }), "1", blockingStats());
  assert.deepEqual(runningNow(text), [{ labels: `repo="/code/app",card="c1",title="${"a".repeat(79)}🐈",kind="run"`, value: 1_767_261_600 }]);
});

test("a run going now has one Running now series, gone once the run finishes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-metrics-run-"));
  const gate = join(dir, "gate");
  const repo = gitRepo(dir, { "README.md": "fixture\n" });
  // Pi stays running until the test opens the gate, then settles cleanly.
  const pi = fakePi(dir, `await until(${JSON.stringify(gate)}); emit({ type: "turn_start" }, { type: "turn_end", message: { stopReason: "stop" } }, settled);`);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), pi);
  await withCleanup(async () => {
    const title = "Show what Topiary is running in Grafana's Running now table, one row per run, review and draft";
    const card = board.createCard({ title, body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    const series = () => runningNow(renderMetrics(board.statsInput(), live({ runs: worker.activeCount, work: board.runsGoingNow(worker.activeRunIds) }), "1", blockingStats()));

    assert.deepEqual(series(), [{ labels: `repo="${repoLabel(repo)}",card="${card.id}",title="${title.slice(0, 80)}",kind="run"`, value: parseTime(run.startedAt)! / 1000 }]);
    writeFileSync(gate, "");
    await waitFor(() => worker.activeCount === 0);
    assert.equal(board.getRun(run.id)?.status, "review", board.getRun(run.id)?.error ?? "");
    assert.deepEqual(series(), []);
  }, () => endFakes(dir, async () => {
    // Let Pi exit before its directory goes, even when an assertion failed.
    writeFileSync(gate, "");
    await worker.shutdown();
    board.close();
  }));
});

/** Starts Topiary's server with its data in `home`. */
async function metricsServer(home: string, env: Record<string, string>) {
  const { child, url: origin } = await startServer({ HOME: home, TOPIARY_DATA_DIR: join(home, "data"), ...env });
  const url = (path: string) => `${origin}${path}`;
  // Tracked from the start: a server that a signal already ended has a null exitCode and may have closed already.
  const exited = new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("exit", () => resolve()); });
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); return exited; };
  return { url, stop, metrics: async () => (await fetch(url("/metrics"))).text() };
}

type Drafting = { server: Awaited<ReturnType<typeof metricsServer>>; boardId: string; cardId: string; labels: string; startedAfter: number; pids: () => number[]; stops: () => number[]; release: () => void };
/**
 * Runs `body` against a server whose manual-approval github-pr board has a card in Review, which the server starts
 * drafting at startup. The drafter (the only Pi call without tools) records its pid and holds the draft open until the
 * test ends; with `slowStop` it answers SIGTERM by recording its pid again and exiting only once `release()` is called.
 */
async function withDrafting(name: string, slowStop: boolean, body: (drafting: Drafting) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), `topiary-metrics-${name}-`));
  const gate = join(home, "gate"), releaseFile = join(home, "release"), drafters = join(home, "drafters"), stopped = join(home, "stopped");
  // A PR template makes Topiary ask Pi for the draft instead of using the card text.
  const repo = gitRepo(home, { "README.md": "fixture\n", ".github/pull_request_template.md": "Summary\n" });
  const reply = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ title: "Add the feature file", body: "Summary\n\nAdds feature.txt." }) }] } };
  // The SIGTERM handler is in place before the pid is recorded, so a recorded drafter always shows it.
  const onStop = slowStop ? `process.on("SIGTERM", async () => { appendFileSync(${JSON.stringify(stopped)}, process.pid + "\\n"); await until(${JSON.stringify(releaseFile)}); process.exit(0); });` : "";
  const pi = fakePi(home, `if (process.argv.includes("--no-tools")) { ${onStop} appendFileSync(${JSON.stringify(drafters)}, process.pid + "\\n"); await until(${JSON.stringify(gate)}); emit(${JSON.stringify(reply)}, settled); } else { ${workBody} }`);
  let server: Drafting["server"] | undefined;
  await withCleanup(async () => {
    const { boardId, cardId } = await reviewCard(home, repo, pi, (board, id) => {
      // Manual approval: new boards start with auto-review on.
      board.setAutoReview(id, false); board.setRemoteUrl(id, "https://github.com/acme/widgets"); board.setIntegration(id, "github-pr");
    });
    const startedAfter = Date.now() / 1000;
    // A slow-stopping drafter must outlast the SIGKILL that follows SIGTERM, however slow the machine.
    server = await metricsServer(home, { TOPIARY_METRICS: "1", TOPIARY_PI_BIN: pi, ...(slowStop && { TOPIARY_KILL_AFTER_MS: "60000" }) });
    await body({ server, boardId, cardId, startedAfter, labels: `repo="${repoLabel(repo)}",card="${cardId}",title="Add the feature file",kind="pr_draft"`,
      pids: () => pidLines(drafters), stops: () => pidLines(stopped), release: () => writeFileSync(releaseFile, "") });
  }, () => endFakes(home, async () => {
    // Let every drafter exit before the server stops, so nothing still runs in the directory being removed.
    writeFileSync(releaseFile, "");
    writeFileSync(gate, "");
    await server?.stop();
  }));
}
/** Starts the card's next attempt; it finishes at once and reaches Review. */
async function startAttempt({ server, boardId, cardId }: Drafting) {
  assert.equal((await fetch(server.url(`/api/boards/${boardId}/cards/${cardId}/start`), { method: "POST" })).status, 202);
}

test("/metrics lists one pull request draft per card: a newer attempt reaching Review replaces the draft still being written", () => withDrafting("draft", false, async drafting => {
  const { server, labels, startedAfter, pids } = drafting;
  const series = async () => runningNow(await server.metrics());
  // The first draft is listed from the moment its drafter runs.
  await waitFor(() => pids().length === 1);
  const [first, ...others] = await series();
  assert.deepEqual(others, []);
  assert.equal(first.labels, labels);
  assert.ok(first.value >= startedAfter && first.value <= Date.now() / 1000, `start time ${first.value} is not during this test`);

  // A second attempt reaches Review while the first draft is still open; the first drafter is stopped and the new one starts.
  await startAttempt(drafting);
  await waitFor(() => pids().length === 2);
  await waitFor(() => !alive(pids()[0]));
  const text = await server.metrics();
  assert.deepEqual(runningNow(text).map(item => item.labels), [labels]);
  assert.ok(runningNow(text)[0].value >= first.value);
  // The count of automatic pull requests is unchanged: this draft is for a person's Approve.
  assert.equal(sample(text, "topiary_active_pull_request_drafts"), 0);
}));

test("a replaced draft stays listed until its drafter exits, and the next draft waits for it", { skip: process.platform === "win32" && "taskkill ends Pi at once, so it cannot delay its exit" }, () => withDrafting("slow-stop", true, async drafting => {
  const { server, boardId, cardId, labels, pids, stops, release } = drafting;
  const series = async () => runningNow(await server.metrics());
  await waitFor(() => pids().length === 1);
  const [first] = await series();

  // The second attempt stops the first drafter, which does not exit yet, and reaches Review, where its draft is prepared.
  await startAttempt(drafting);
  await waitFor(() => stops().includes(pids()[0]));
  await waitFor(async () => (await (await fetch(server.url(`/api/boards/${boardId}/cards/${cardId}/pr-draft`))).json()).hooks !== null);
  assert.deepEqual(await series(), [first]);
  assert.deepEqual(pids(), [pids()[0]]);
  assert.ok(alive(pids()[0]));

  // Once the first drafter exits, the replacement starts and is the only draft listed.
  release();
  await waitFor(() => pids().length === 2);
  await waitFor(() => !alive(pids()[0]));
  await waitFor(async () => (await series()).length === 1 && (await series())[0].value !== first.value);
  assert.deepEqual((await series()).map(item => item.labels), [labels]);
}));

test("/metrics lists an agent review while it runs, and drops it once the review settles", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-metrics-review-"));
  const gate = join(home, "gate");
  const repo = gitRepo(home, { "README.md": "fixture\n" });
  // The reviewer (a --print call) waits for the gate and gives no verdict, so the review settles as needing a person.
  const pi = fakePi(home, `if (process.argv.includes("--print")) { await until(${JSON.stringify(gate)}); emit(settled); } else { ${workBody} }`);
  let server: Awaited<ReturnType<typeof metricsServer>> | undefined;
  await withCleanup(async () => {
    const { cardId } = await reviewCard(home, repo, pi, (board, id) => board.setAutoReview(id, true));
    const startedAfter = Date.now() / 1000;
    server = await metricsServer(home, { TOPIARY_METRICS: "1", TOPIARY_PI_BIN: pi });
    const series = async () => runningNow(await server!.metrics());
    await waitFor(async () => (await series()).length > 0);
    const text = await server.metrics();
    assert.deepEqual(runningNow(text).map(item => item.labels), [`repo="${repoLabel(repo)}",card="${cardId}",title="Add the feature file",kind="agent_review"`]);
    const [review] = runningNow(text);
    assert.ok(review.value >= startedAfter && review.value <= Date.now() / 1000, `start time ${review.value} is not during this test`);
    assert.equal(sample(text, "topiary_active_agent_reviews"), 1);

    writeFileSync(gate, "");
    await waitFor(async () => (await series()).length === 0);
    assert.equal(sample(await server.metrics(), "topiary_active_agent_reviews"), 0);
  }, () => endFakes(home, async () => {
    writeFileSync(gate, "");
    await server?.stop();
  }));
});
