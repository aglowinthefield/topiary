import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { nurseryRun, nurseryTrail } from "../shared/api.js";
import { Nursery } from "../server/nursery.js";
import { readSession } from "../server/nursery-session.js";
import { addSecret } from "../server/secrets.js";

const start = "2026-02-01T11:00:00Z";
const finish = "2026-02-01T11:10:00Z";
const session = { id: "r2", sessionId: "wheelbarrow", startedAt: start, finishedAt: finish };
const header = { type: "session", id: session.sessionId };
const entry = (message: object, timestamp = start) => ({ type: "message", timestamp, message });
const command = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
const lines = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n");

test("a continued session contributes only this attempt's calls, paired by id, never its transcript", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nursery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "run.jsonl");
  addSecret("mint-and-basil-123");
  await writeFile(sessionFile, lines(header,
    entry({ role: "assistant", content: [command("before", "before")] }, "2026-02-01T10:59:59Z"),
    entry({ role: "user", content: "private" }),
    entry({ role: "assistant", content: [
      { type: "thinking", thinking: "private" }, { type: "text", text: "private" },
      command("a", "cat mint-and-basil-123\nprivate"), command("b", "pwd"), command("d", "export API_KEY=private"),
      { type: "toolCall", id: "c", name: "write", arguments: { path: "seeds.txt", content: "private" } },
    ] }),
    entry({ role: "toolResult", toolCallId: "b", isError: false, content: [{ text: "ENOENT" }] }),
    entry({ role: "toolResult", toolCallId: "a", isError: true, durationMs: 73, content: [{ text: "ENOENT: private" }] }),
    entry({ role: "toolResult", toolCallId: "c", isError: false }, "2026-02-01T12:00:00Z"),
  ) + "\n{");
  const result = await readSession({ ...session, sessionFile }, root);
  assert.equal(result.partial, true);
  const at = Date.parse(start);
  assert.deepEqual(nurseryTrail.parse(result.calls), [
    { at, tool: "bash", preview: "cat [redacted]…", result: "error", durationMs: 73, mentions: ["ENOENT"] },
    { at, tool: "bash", preview: "pwd", result: "ok", durationMs: null, mentions: [] },
    { at, tool: "bash", preview: "[command hidden]", result: "unknown", durationMs: null, mentions: [] },
    { at, tool: "write", preview: "seeds.txt", result: "unknown", durationMs: null, mentions: [] },
  ]);
});

test("a missing file, wrong header, outside path or symlink cannot supply a trail", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nursery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "run.jsonl");
  const run = { ...session, sessionFile };
  assert.equal((await readSession(run, root)).calls, null);
  await writeFile(sessionFile, lines(header));
  assert.equal((await readSession({ ...run, sessionId: "different" }, root)).calls, null);
  assert.equal((await readSession(run, join(root, "other"))).calls, null);
  if (process.platform !== "win32") {
    const link = join(root, "link.jsonl");
    await symlink(sessionFile, link);
    assert.equal((await readSession({ ...run, sessionFile: link }, root)).calls, null);
  }
  assert.deepEqual((await readSession(run, root)).calls, []);
});

test("an overlong trail is explicitly partial", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nursery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "run.jsonl");
  const content = Array.from({length: 514}, (_,i) => command(String(i), "pwd"));
  await writeFile(sessionFile, lines(header, entry({ role: "assistant", content })));
  const result = await readSession({ ...session, sessionFile }, root);
  assert.equal(result.calls?.length, 512);
  assert.equal(result.partial, true);
});

test("the nursery exposes only finished visible work, without session identifiers, even when a session is unreadable", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE boards(id,repo,archived); CREATE TABLE cards(id,repo,title,status);
    CREATE TABLE runs(id,cardId,attempt,status,agent,startedAt,finishedAt,turns,turnsIncomplete,cost,sessionFile,sessionId);
    INSERT INTO boards VALUES ('b','garden',0),('a','old',1);
    INSERT INTO cards VALUES ('c','garden','Grow parsley','done'),('x','garden','Retired','archived'),('y','old','Hidden','done');`);
  const insert = db.prepare("INSERT INTO runs VALUES(?,?,1,'review','seed',?,?,2,0,NULL,'outside.jsonl','secret-id')");
  for (const id of ["c","x","y"]) insert.run(id,id,start,finish);
  insert.run("active","c",start,null);
  // The server records an interrupted run's finish with SQLite's datetime(), five minutes before the other here.
  db.exec("INSERT INTO runs VALUES('cut','c',2,'interrupted','seed','2026-02-01T11:00:00Z','2026-02-01 11:05:00',2,0,NULL,NULL,'s')");
  const nursery = new Nursery(db);
  const [rows, duplicate] = await Promise.all([nursery.runs(), nursery.runs()]);
  assert.deepEqual(rows,duplicate);
  assert.deepEqual(rows.map(row => [row.id,row.finishedAt]),[["c","2026-02-01T11:10:00.000Z"],["cut","2026-02-01T11:05:00.000Z"]]);
  assert.equal(nurseryRun.parse(rows[0]).calls,null);
  assert.equal(rows[0].id,"c");
  assert.equal(await nursery.trail("y"),null);
});
