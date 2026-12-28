import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Loops, loopsView, type LoopsReading } from "../server/loops.js";
import { runningView } from "../shared/api.js";
import { startServer } from "./server.js";

type Loop = Extract<LoopsReading, { loops: unknown }>["loops"][number];
const now = Date.parse("2026-12-02T12:00:00Z");
// A nightly loop that ran at 03:00 and finished at 03:10.
const nightly = (fields: Partial<Loop> = {}): Loop => ({
  name: "tidy", half: "", enabled: true, off: false, running: null, queued: false, failed: null, down: null, started: "2026-11-01T00:00:00Z", open: 0, error: null,
  last: "2026-12-02T03:00:00Z", next: "2026-12-03T03:00:00Z", finished: "2026-12-02T03:10:00Z", written: "2026-11-01T00:00:00Z", ...fields,
});
const read = (...loops: Loop[]) => loopsView({ at: now, loops }, now);
const row = (...loops: Loop[]) => {
  const first = read(...loops).rows[0]!;
  return { ...first, said: [first.state, first.also].filter(Boolean).join(" · ") };
};
const shows = (r: ReturnType<typeof row>) => [r.kind, r.tone, r.said];

test("a healthy loop is quiet and says when it finished and runs next", () => {
  const r = row(nightly());
  assert.deepEqual(shows(r), ["ok", "quiet", "Finished 8h ago · next in 15h"]);
  assert.deepEqual(r.detail, ["Finished 8h ago · next in 15h"]);
});

test("a failed run stays failed until a later run finishes", () => {
  const failed = "2026-12-02T03:20:00Z";
  assert.deepEqual(shows(row(nightly({ failed, finished: "2026-12-01T03:10:00Z" }))), ["failed", "wrong", "Failed 8h ago · next in 15h"]);
  // It recorded its result, then the service failed anyway.
  assert.equal(row(nightly({ failed })).kind, "failed");
  assert.equal(row(nightly({ failed, finished: "2026-12-02T05:00:00Z" })).kind, "ok");
});

test("a due run with no finish is missed, once it has had time to start", () => {
  const finished = "2026-12-01T03:10:00Z";
  assert.deepEqual(shows(row(nightly({ finished }))), ["missed", "wrong", "Missed its run 9h ago · next in 15h"]);
  assert.equal(row(nightly({ finished, last: "2026-12-02T11:58:00Z" })).kind, "ok");
  assert.equal(row(nightly({ finished, running: "2026-12-02T11:50:00Z" })).kind, "running");
  assert.equal(row(nightly({ next: "2026-12-02T09:00:00Z" })).kind, "missed", "the timer is stuck in the past");
  assert.equal(row(nightly({ finished, started: "2026-12-02T08:00:00Z" })).kind, "ok", "it was off for that run and resumed since");
  // Enabling the timer stamped it as fired, a second after the link was made.
  assert.equal(row(nightly({ finished, started: "2026-12-02T02:59:59Z" })).kind, "ok");
});

test("a run in progress says how long it has been going, whoever started it", () => {
  const running = "2026-12-02T11:20:00Z";
  assert.deepEqual(shows(row(nightly({ running }))), ["running", "quiet", "Running for 40m · next in 15h"]);
  assert.equal(row(nightly({ running, enabled: false, next: null })).said, "Running for 40m", "by hand, with its timer off");
  assert.equal(row(nightly({ running, open: 2 })).said, "Running for 40m · 2 waiting for you");
  assert.equal(row(nightly({ running, failed: "2026-12-02T03:20:00Z" })).kind, "running", "a new run replaces the last failure");
});

test("a run names its half, and the half waiting its turn is neither missed nor finished", () => {
  const running = "2026-12-02T11:20:00Z", old = "2026-12-01T03:10:00Z";
  const web = (fields: Partial<Loop> = {}) => nightly({ half: "Web", ...fields }), mail = (fields: Partial<Loop>) => nightly({ half: "Mail", ...fields });
  const first = row(web({ running }), mail({ queued: true, finished: old }));
  assert.equal(first.said, "Web: running for 40m · next in 15h");
  assert.match(first.detail.join("\n"), /Mail: waiting its turn/);
  assert.deepEqual(shows(row(web(), mail({ queued: true, finished: old }))), ["queued", "quiet", "Mail: waiting its turn · next in 15h"]);
  assert.equal(row(web(), mail({ running, finished: old })).said, "Mail: running for 40m · next in 15h");
  // A handover caught mid-read: both halves look as if they are running.
  assert.equal(row(web({ running }), mail({ running: "2026-12-02T11:59:00Z" })).said, "Mail: running for 1m · next in 15h");
  assert.equal(row(web({ enabled: false, next: null }), mail({ enabled: false, next: null, queued: true })).said, "Mail: waiting its turn");
  assert.equal(row(web({ running }), mail({ failed: "2026-12-02T03:20:00Z" })).said, "Mail: failed 8h ago · Web running for 40m");
});

test("an outage is its own state, even when the run around it finished", () => {
  const down = "2026-12-01T03:05:00Z";
  assert.deepEqual(shows(row(nightly(), nightly({ half: "mail", down }))), ["down", "wrong", "Mail: can't run, down for 1d · next in 15h"]);
  assert.equal(row(nightly({ down, off: true })).kind, "off");
});

test("a loop that never ran is quiet until a run of its own is due", () => {
  const fresh = { finished: null, last: null };
  assert.deepEqual(shows(row(nightly(fresh))), ["never", "quiet", "Hasn't run yet · next in 15h"]);
  // Its timer fired for the other half, before this half existed.
  assert.equal(row(nightly({ finished: null, written: "2026-12-02T10:00:00Z" })).kind, "never");
  assert.equal(row(nightly({ finished: null })).kind, "missed");
  // The first run was started by hand, so the timer has never fired.
  assert.equal(row(nightly({ last: null })).kind, "ok");
});

test("a loop that is off is quiet, whatever its last run did", () => {
  const old = { finished: "2026-11-01T03:10:00Z", failed: "2026-11-02T03:10:00Z" };
  assert.deepEqual(shows(row(nightly({ ...old, enabled: false, next: null }))), ["off", "quiet", "Switched off"]);
  assert.deepEqual(shows(row(nightly({ ...old, off: true }))), ["off", "quiet", "Stopped by its off rule"]);
});

test("open answers wait for you, and don't hide a failure", () => {
  assert.deepEqual(shows(row(nightly({ open: 2 }))), ["ok", "you", "Finished 8h ago · 2 waiting for you"]);
  assert.deepEqual(shows(row(nightly({ open: 2, failed: "2026-12-02T03:20:00Z" }))), ["failed", "wrong", "Failed 8h ago · 2 waiting for you"]);
  assert.equal(row(nightly({ open: 1, off: true })).tone, "you");
});

test("two halves share a row that speaks for the worst one", () => {
  const half = (fields: Partial<Loop> = {}) => nightly({ half: "mail", ...fields });
  assert.equal(read(nightly(), half()).rows.length, 1);
  const failed = row(nightly(), half({ failed: "2026-12-02T03:20:00Z" }));
  assert.deepEqual(shows(failed), ["failed", "wrong", "Mail: failed 8h ago · next in 15h"]);
  assert.match(failed.detail.join("\n"), /^Finished 8h ago.*\nMail: failed 8h ago/);
  const fresh = row(nightly(), half({ finished: null, last: null }));
  assert.equal(fresh.said, "Finished 8h ago · next in 15h");
  assert.match(fresh.detail.join("\n"), /Mail: hasn't run yet/);
  assert.equal(row(nightly(), half({ finished: "2026-12-02T04:30:00Z" })).said, "Finished 7h ago · next in 15h");
  assert.equal(row(nightly({ off: true }), half()).said, "Mail: finished 8h ago · next in 15h");
});

test("a loop whose gate or ledger can't be read is never healthy", () => {
  assert.deepEqual(shows(row(nightly({ error: "gate: exit 255" }))), ["unknown", "wrong", "Can't check, gate: exit 255 · next in 15h"]);
});

test("a failed or old reading shows a note and no rows", () => {
  assert.deepEqual(loopsView({ at: now, error: "Can't check: timed out" }, now), { rows: [], note: "Can't check: timed out" });
  assert.deepEqual(loopsView({ at: now - 4 * 60_000, loops: [nightly()] }, now), { rows: [], note: "Checking…" });
  assert.deepEqual(loopsView(null, now), { rows: [], note: "Checking…" });
  assert.deepEqual(read(), { rows: [], note: "No loops." });
});

test("without a command there are no loops to show", () => {
  assert.equal(new Loops(undefined).view(), undefined);
  assert.equal(new Loops(" ").view(), undefined);
});

test("the command runs when someone looks, at most once a minute, and what it can't say becomes a note", async () => {
  // Split on spaces, so the script is named without its directory.
  const dir = mkdtempSync(join(tmpdir(), "topiary-loops-")), cwd = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("list.cjs", `require("node:fs").appendFileSync("ran", process.argv[2]); console.log(require("node:fs").readFileSync("facts.json", "utf8"));`);
    writeFileSync("facts.json", JSON.stringify({ loops: [nightly()] }));
    const loops = new Loops("node list.cjs x"), start = Date.now();
    assert.equal(loops.view(start)?.note, "Checking…", "the request doesn't wait for the command");
    await loops.settled();
    const view = loops.view(start);
    assert.deepEqual(view?.rows.map(item => item.name), ["tidy"]);
    assert.ok(runningView.shape.loops.safeParse(view).success, "the answer fits the contract");
    await loops.settled();
    assert.equal(readFileSync("ran", "utf8"), "x");
    writeFileSync("facts.json", `{"loops":[null]}`);
    loops.view(Date.now() + 61_000);
    await loops.settled();
    assert.equal(readFileSync("ran", "utf8"), "xx");
    assert.deepEqual(loops.view(), { rows: [], note: "Can't check: node printed something other than loop facts" });
    const missing = new Loops("no-such-loops-command");
    missing.view();
    await missing.settled();
    assert.deepEqual(missing.view(), { rows: [], note: "Can't check: no-such-loops-command not found" });
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
});

test("a command that hangs is ended at its deadline, and one that can't launch is a note, each tried again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-loops-")), cwd = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("hang.cjs", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const hung = new Loops("node hang.cjs", 300);
    for (const start of [Date.now(), Date.now() + 120_000]) {
      hung.view(start);
      await hung.settled();
      assert.deepEqual(hung.view(), { rows: [], note: "Can't check: node took over 0.3 seconds" });
    }
    // It answers and exits, but what it started still holds its stderr.
    writeFileSync("leave.cjs", `const child = require("node:child_process").spawn(process.execPath, ["hang.cjs"], { stdio: ["ignore", "ignore", "inherit"] }); require("node:fs").writeFileSync("pid", String(child.pid)); child.unref(); console.log('{"loops":[]}');`);
    const left = new Loops("node leave.cjs", 5000);
    left.view();
    await left.settled();
    const pid = Number(readFileSync("pid", "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive()) await new Promise(resolve => setTimeout(resolve, 20));
    // A NUL makes spawn throw instead of reporting an error later.
    const unlaunchable = new Loops("node a\0b");
    unlaunchable.view();
    await unlaunchable.settled();
    assert.deepEqual(unlaunchable.view(), { rows: [], note: "Can't check: node couldn't start" });
    const stopping = new Loops("node hang.cjs", 60_000);
    stopping.view();
    const asked = Date.now();
    stopping.shutdown();
    await stopping.settled();
    assert.ok(Date.now() - asked < 30_000, "it ended well before its deadline");
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
});

test("facts that make no sense are unreadable, and credentials in errors stay on the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-loops-")), cwd = process.cwd();
  process.chdir(dir);
  try {
    const answer = async (line: string) => { const loops = new Loops(line); loops.view(); await loops.settled(); return loops.view()!; };
    writeFileSync("list.cjs", `console.log(require("node:fs").readFileSync("facts.json", "utf8"));`);
    writeFileSync("facts.json", JSON.stringify({ loops: [nightly({ name: "café" })] }));
    assert.equal((await answer("node list.cjs")).rows[0]?.name, "café");
    writeFileSync("fail.cjs", `console.error("denied for ghp_abcdefghijklmnop"); process.exit(1);`);
    for (const fields of [{ finished: "not-a-date" }, { open: -1 }]) {
      writeFileSync("facts.json", JSON.stringify({ loops: [nightly(fields)] }));
      assert.match((await answer("node list.cjs")).note, /something other than loop facts/);
    }
    writeFileSync("facts.json", JSON.stringify({ loops: [nightly({ error: "gate: token=inventedABC1234" })] }));
    writeFileSync("flood.cjs", `process.stdout.write("x".repeat(3_000_000));`);
    assert.equal((await answer("node flood.cjs")).note, "Can't check: node printed too much");
    for (const line of ["node list.cjs", "node fail.cjs", "SCHED_TOKEN=inventedABC1234 node list.cjs"]) assert.doesNotMatch(JSON.stringify(await answer(line)), /ghp_|invented/);
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
});

test("the second fact names every other thing that is wrong or waits for you", () => {
  const mail = nightly({ half: "mail", failed: "2026-12-02T03:20:00Z" });
  assert.equal(row(nightly({ half: "web", running: "2026-12-02T11:20:00Z", open: 2 }), mail).said, "Mail: failed 8h ago · web running for 40m · 2 waiting for you");
  assert.equal(row(nightly({ half: "web", down: "2026-12-02T03:05:00Z" }), mail).also, "web can't run, down for 8h");
  assert.equal(row(nightly({ half: "web", error: "gate: down" }), nightly({ half: "mail", error: "gate: denied" })).said, "Web: can't check, gate: down · mail can't check, gate: denied");
  assert.deepEqual(row(mail).detail, ["Mail: failed 8h ago · last finished 8h ago · next in 15h"]);
});

test("the server lists loops in its running view only when it has a command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-loops-"));
  try {
    for (const command of ["node -p process.env.FACTS", ""]) {
      const data = mkdtempSync(join(dir, "data-"));
      const server = await startServer({ TOPIARY_DATA_DIR: data, TOPIARY_LOOPS_COMMAND: command, FACTS: JSON.stringify({ loops: [nightly()] }) });
      try {
        const get = async () => (await (await fetch(`${server.url}/api/running/view`)).json()).loops;
        if (!command) { assert.equal(await get(), undefined); continue; }
        while ((await get()).note === "Checking…") await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual((await get()).rows.map((item: { name: string }) => item.name), ["tidy"]);
      } finally { const closed = new Promise(resolve => server.child.once("close", resolve)); server.child.kill("SIGTERM"); await closed; }
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
