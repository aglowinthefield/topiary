import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { evidencePrompt, quoteArg } from "../server/attachments.js";
import { startServer } from "./server.js";

// A 1x1 PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** Runs topiary as a person would: without the TOPIARY_RUN_ID a work run sets, unless `env` passes one. */
function cliWith(env: NodeJS.ProcessEnv, port: number, cwd: string, ...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(process.cwd(), "scripts", "topiary.mjs"), ...args], { cwd, env: { ...process.env, TOPIARY_RUN_ID: undefined, ...env, TOPIARY_URL: `http://127.0.0.1:${port}` } });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("close", code => resolve({ code, out, err }));
  });
}
const cli = (port: number, cwd: string, ...args: string[]) => cliWith({}, port, cwd, ...args);

test("topiary attach saves local files on the card; they survive deleting the originals and a server restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-evidence-"));
  const repo = join(home, "repo"), data = join(home, "data"), capture = join(home, "capture");
  mkdirSync(repo); mkdirSync(capture);
  execFileSync("git", ["init", "-q", repo]);
  let server: ChildProcess | undefined, port = 0;
  // The restart takes the same port, so the links the first server printed still resolve.
  const start = async () => { ({ child: server, port } = await startServer({ HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PORT: String(port) })); };
  const stop = async () => { const child = server!; child.kill("SIGTERM"); await new Promise(resolve => child.once("close", resolve)); };
  try {
    await start();
    const origin = `http://127.0.0.1:${port}`, api = `${origin}/api`;
    const added = await fetch(`${api}/boards`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo }) });
    assert.equal(added.status, 201);
    const boardId = ((await (await fetch(`${api}/boards`)).json()) as { id: string }[])[0].id;
    const card = await (await fetch(`${api}/boards/${boardId}/cards`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Shots", body: "" }) })).json() as { id: string };

    writeFileSync(join(capture, "before.png"), png);
    writeFileSync(join(capture, "run.log"), "log line\n");
    const attached = await cli(port, repo, "attach", card.id, join(capture, "before.png"), join(capture, "run.log"), "--board", boardId);
    assert.equal(attached.code, 0, attached.err);
    const lines = attached.out.trim().split("\n");
    const base = `/api/boards/${boardId}/cards/${card.id}/attachments`;
    assert.match(lines[0], new RegExp(`^!\\[before\\.png\\]\\(${base}/[\\w-]+\\)$`));
    assert.match(lines[1], new RegExp(`^\\[run\\.log\\]\\(${base}/[\\w-]+\\)$`));
    const url = (line: string) => `http://127.0.0.1:${port}${line.match(/\(([^)]+)\)/)![1]}`;

    // The card now lists both, and the image is served as an image.
    assert.equal(((await (await fetch(`${api}/boards/${boardId}/cards`)).json()) as { attachmentCount: number }[])[0].attachmentCount, 2);
    const shot = await fetch(url(lines[0]));
    assert.equal(shot.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await shot.arrayBuffer()).equals(png));
    assert.equal((await fetch(url(lines[1]))).headers.get("content-type"), "application/octet-stream");

    // Evidence no longer depends on the original files or this server process.
    rmSync(capture, { recursive: true });
    await stop();
    await start();
    const again = await fetch(url(lines[0]));
    assert.equal(again.status, 200);
    assert.ok(Buffer.from(await again.arrayBuffer()).equals(png));

    // A missing file, a directory and an unknown card each fail by name, and attach nothing.
    const missing = await cli(port, repo, "attach", card.id, join(capture, "gone.png"), "--board", boardId);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /Cannot attach .*gone\.png: no such file/);
    const directory = await cli(port, repo, "attach", card.id, home, "--board", boardId);
    assert.match(directory.err, /not a regular file/);
    const noCard = await cli(port, repo, "attach", "no-such-card", join(home, "repo"), "--board", boardId);
    assert.match(noCard.err, /Card not found/);
    assert.equal(((await (await fetch(`${api}/boards/${boardId}/cards`)).json()) as { attachmentCount: number }[])[0].attachmentCount, 2);

    // The server has no route that reads a path: a path in the query or body is not a file read.
    const sneaky = await fetch(`${origin}${base}?name=passwd&path=/etc/passwd`, { method: "POST", headers: { "Content-Type": "image/png" }, body: "x" });
    assert.equal(sneaky.status, 201);
    const stored = await sneaky.json() as { id: string; size: number };
    assert.equal(stored.size, 1);
    assert.equal(await (await fetch(`${origin}${base}/${stored.id}`)).text(), "x");
  } finally {
    if (server && server.exitCode === null) await stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a work run's prompt tells the agent to attach evidence with the CLI, and omits it when the server address is unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-evidence-"));
  const repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "pi-fake");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const board = new Board(join(dir, "board.sqlite"));
    const repoBoard = board.addRepo(repo);
    const prompts: string[] = [];
    for (const attach of [{ cli: "/opt/topiary/topiary.mjs", env: { TOPIARY_URL: "http://127.0.0.1:4317", TOPIARY_ALLOW_REMOTE: "1" } }, undefined]) {
      const promptFile = join(dir, `prompt-${prompts.length}.txt`);
      writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$8" > '${promptFile}'\nprintf '%s %s %s' "$TOPIARY_URL" "$TOPIARY_ALLOW_REMOTE" "$TOPIARY_RUN_ID" > '${promptFile}.env'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
      chmodSync(fakePi, 0o755);
      const card = board.createCard({ title: "Test", body: "", repo });
      board.setStatus(card.id, "ready");
      const run = new Worker(board, data, fakePi, undefined, attach).start(board.getCard(card.id)!);
      const deadline = Date.now() + 10_000;
      while (board.getRun(run.id)?.status !== "review") {
        if (Date.now() > deadline) throw new Error("Run did not finish");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(existsSync(promptFile));
      prompts.push(readFileSync(promptFile, "utf8"));
      // The address reaches the agent through its environment, not a shell prefix in the command.
      if (attach) assert.equal(readFileSync(`${promptFile}.env`, "utf8"), `http://127.0.0.1:4317 1 ${run.id}`);
      if (attach) assert.ok(prompts[0].includes(`node ${quoteArg("/opt/topiary/topiary.mjs")} attach ${card.id} --board ${repoBoard.id} FILE...`));
    }
    assert.match(prompts[0], /saved as attachments of this card before you finish/);
    assert.match(prompts[0], /Do not upload files anywhere else\. /, "a local-merge board keeps the blanket ban");
    assert.doesNotMatch(prompts[1], /attach/i);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the attach command quotes an installation path with spaces for POSIX shells and for cmd and PowerShell", () => {
  assert.equal(quoteArg("/opt/my tools/topiary.mjs", "linux"), "'/opt/my tools/topiary.mjs'");
  assert.equal(quoteArg("/opt/it's here/cli.mjs", "darwin"), `'/opt/it'\\''s here/cli.mjs'`);
  assert.equal(quoteArg("C:\\Program Files\\Topiary\\scripts\\topiary.mjs", "win32"), '"C:\\Program Files\\Topiary\\scripts\\topiary.mjs"');
  const posix = evidencePrompt({ cli: "/opt/my tools/topiary.mjs" }, "b1", "c1", true, "linux");
  assert.ok(posix.includes("`node '/opt/my tools/topiary.mjs' attach c1 --board b1 FILE...`"));
  const windows = evidencePrompt({ cli: "C:\\Program Files\\Topiary\\topiary.mjs" }, "b1", "c1", true, "win32");
  assert.ok(windows.includes('`node "C:\\Program Files\\Topiary\\topiary.mjs" attach c1 --board b1 FILE...`'));
  // Card af5db4bb: silk-remix lets agents publish PR screenshots, but the blanket ban left its PR with TODOs instead.
  assert.match(posix, /anywhere else, with one exception.*repository's own agent instructions, as they stand on its main branch, allow publishing pull request screenshots/);
  assert.doesNotMatch(windows, /TOPIARY_URL|TOPIARY_ALLOW_REMOTE/, "no POSIX environment prefix, which cmd.exe and PowerShell cannot run");
});

test("topiary attach prints each saved file at once and keeps it when a later file fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-evidence-"));
  const repo = join(home, "repo"), data = join(home, "data");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  const { child: server, port, url } = await startServer({ HOME: home, TOPIARY_DATA_DIR: data });
  try {
    const api = `${url}/api`;
    await fetch(`${api}/boards`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo }) });
    const boardId = ((await (await fetch(`${api}/boards`)).json()) as { id: string }[])[0].id;
    const card = (await (await fetch(`${api}/boards/${boardId}/cards`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Shots", body: "" }) })).json()) as { id: string };
    writeFileSync(join(home, "ok.png"), png);
    const text = await cli(port, repo, "attach", card.id, join(home, "ok.png"), join(home, "gone.png"), "--board", boardId);
    assert.notEqual(text.code, 0);
    assert.match(text.out.trim(), new RegExp(`^!\\[ok\\.png\\]\\(/api/boards/${boardId}/cards/${card.id}/attachments/[\\w-]+\\)$`));
    assert.match(text.err, /Cannot attach .*gone\.png: no such file/);
    const json = await cli(port, repo, "attach", card.id, join(home, "ok.png"), join(home, "gone.png"), "--board", boardId, "--json");
    assert.notEqual(json.code, 0);
    const saved = JSON.parse(json.out) as { name: string }[];
    assert.deepEqual(saved.map(item => item.name), ["ok.png"]);
    assert.match(json.err, /gone\.png/);
  } finally {
    // Wait for the server to exit: on Windows it holds the database open until it is gone.
    if (server.exitCode === null) { const exited = new Promise(resolve => server.once("exit", resolve)); server.kill(); await exited; }
    rmSync(home, { recursive: true, force: true });
  }
});

test("a file the work agent attaches is recorded as its run's; a person's upload and another card's run ID are not", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-evidence-"));
  const repo = join(home, "repo"), data = join(home, "data"), fakePi = join(home, "pi-fake"), shot = join(home, "shot.png");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(shot, png);
  const { child: server, port, url } = await startServer({ TOPIARY_RUN_ID: undefined, HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    const api = `${url}/api`;
    const json = async (path: string, method = "GET", input?: unknown) =>
      (await fetch(`${api}${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined })).json();
    const boardId = (await json("/boards", "POST", { repo })).id as string;
    const card = await json(`/boards/${boardId}/cards`, "POST", { title: "Shots", body: "" }) as { id: string };
    const other = await json(`/boards/${boardId}/cards`, "POST", { title: "Other", body: "" }) as { id: string };
    // The fake agent attaches its screenshot the way a work prompt tells it to, with the environment Topiary gave it.
    writeFileSync(fakePi, `#!/bin/sh\n'${process.execPath}' '${join(process.cwd(), "scripts", "topiary.mjs")}' attach ${card.id} '${shot}' --board ${boardId} >&2\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(fakePi, 0o755);
    await json(`/boards/${boardId}/cards/${card.id}/status`, "POST", { status: "ready" });
    await json(`/boards/${boardId}/cards/${card.id}/start`, "POST");
    let runs: { id: string; status: string }[] = [];
    for (let i = 0; i < 400 && runs[0]?.status !== "review"; i++) { await new Promise(resolve => setTimeout(resolve, 25)); runs = await json(`/boards/${boardId}/cards/${card.id}/runs`); }
    assert.equal(runs[0]?.status, "review");

    assert.equal((await cli(port, repo, "attach", card.id, shot, "--board", boardId)).code, 0);
    assert.equal((await cliWith({ TOPIARY_RUN_ID: runs[0].id }, port, repo, "attach", other.id, shot, "--board", boardId)).code, 0);
    const runIds = async (cardId: string) => ((await json(`/boards/${boardId}/cards/${cardId}/attachments`)) as { runId: string | null }[]).map(item => item.runId);
    assert.deepEqual(await runIds(card.id), [runs[0].id, null]);
    assert.deepEqual(await runIds(other.id), [null]);
  } finally { server.kill(); rmSync(home, { recursive: true, force: true }); }
});
