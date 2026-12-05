import { fakeGh as ghFixture } from "./github-pr-fixture.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

// Card runs outlive a restart in their shims, but a chat's Pi is the server's child, so a planned restart waits for it.
test("a restart drain waits for a chat reply in progress and refuses new chat messages meanwhile", { skip: process.platform === "win32" && "the fake Pi is a shell script" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-drain-chat-"));
  const repo = join(home, "repo"), gate = join(home, "go"), started = join(home, "started"), fakePi = join(home, "pi-fake");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  // A chat turn (it has --session-dir) waits for the gate; the topic call answers at once.
  writeFileSync(fakePi, `#!/bin/sh
case "$*" in *--session-dir*) touch '${started}'; while [ ! -f '${gate}' ]; do sleep 0.05; done;; esac
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Answer"}}' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"Answer"}]}}' '{"type":"agent_settled","aborted":false}'
`);
  chmodSync(fakePi, 0o755);
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), TOPIARY_PI_BIN: fakePi },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  const messages: { type?: string; activeRuns?: number }[] = [];
  child.on("message", message => messages.push(message as { type?: string }));
  const request = async (path: string, method = "GET", input?: unknown) => {
    const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
    return { status: response.status, data: await response.json() };
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    const end = Date.now() + 15_000;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  try {
    await until(async () => { try { await fetch(`${url}/api/boards`); return true; } catch { return false; } }, "the server to listen");
    const board = (await request("/boards", "POST", { repo })).data;
    const chat = (await request(`/boards/${board.id}/chats`, "POST", {})).data;
    const other = (await request(`/boards/${board.id}/chats`, "POST", {})).data;
    assert.equal((await request(`/boards/${board.id}/chats/${chat.id}/messages`, "POST", { message: "Hello" })).status, 202);
    await until(() => existsSync(started), "the chat's Pi to start");
    // The topic call runs Pi too and would count toward the drain; it answers at once.
    await until(async () => !!(await request(`/boards/${board.id}/chats/${chat.id}`)).data.chat.topic, "the chat's topic");

    child.send({ type: "drain" });
    await until(() => messages.some(message => message.type === "draining"), "the drain to start");
    assert.equal(messages.find(message => message.type === "draining")!.activeRuns, 1, "the chat reply counts");
    assert.equal((await request("/status")).data.activeRuns, 1);
    const refused = await request(`/boards/${board.id}/chats/${other.id}/messages`, "POST", { message: "Another" });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /restarting/);
    assert.ok(!messages.some(message => message.type === "drained"), "the drain waits for the reply");

    writeFileSync(gate, "");
    await until(() => messages.some(message => message.type === "drained"), "the drain to finish");
    const { messages: saved } = (await request(`/boards/${board.id}/chats/${chat.id}`)).data;
    assert.deepEqual(saved.map((message: { role: string; body: string }) => [message.role, message.body]), [["user", "Hello"], ["agent", "Answer"]]);
  } finally {
    writeFileSync(gate, "");
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("a restart drain waits for a Publish in progress and refuses a new one", { skip: process.platform === "win32" && "the fake gh is a shell script" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-drain-publish-"));
  const repo = join(home, "repo"), dataDir = join(home, "data"), armed = join(home, "armed"), gate = join(home, "go"), started = join(home, "started"), fakeGh = join(home, "gh-fake");
  mkdirSync(repo, { recursive: true }); mkdirSync(dataDir);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  // Publish starts by checking `gh auth status`; once the test arms it, that check waits for the gate.
  writeFileSync(fakeGh, `#!/bin/sh\ncase "$*" in --version) exit 0;; *"auth status"*) if [ -f '${armed}' ]; then touch '${started}'; while [ ! -f '${gate}' ]; do sleep 0.05; done; exit 0; fi;; esac\nexit 1\n`);
  chmodSync(fakeGh, 0o755);
  const { Board } = await import("../server/board.js");
  const seed = new Board(join(dataDir, "topiary.sqlite"));
  const repoBoard = seed.addRepo(repo);
  seed.setRemoteUrl(repoBoard.id, "https://github.com/acme/widget");
  seed.setIntegration(repoBoard.id, "github-pr");
  const card = seed.createCard({ title: "Merged locally", body: "", repo });
  seed.setStatus(card.id, "done");
  seed.close();
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PORT: String(port), TOPIARY_GH_BIN: fakeGh, TOPIARY_GITHUB_SYNC_MS: "3600000" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  const messages: { type?: string; activeRuns?: number }[] = [];
  child.on("message", message => messages.push(message as { type?: string }));
  const publish = async () => {
    const response = await fetch(`${url}/api/boards/${repoBoard.id}/cards/${card.id}/publish`, { method: "POST" });
    return { status: response.status, data: await response.json() };
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    const end = Date.now() + 15_000;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  try {
    await until(async () => { try { await fetch(`${url}/api/boards`); return true; } catch { return false; } }, "the server to listen");
    writeFileSync(armed, "");
    const first = publish();
    await until(() => existsSync(started), "Publish to start");
    child.send({ type: "drain" });
    await until(() => messages.some(message => message.type === "draining"), "the drain to start");
    assert.equal(messages.find(message => message.type === "draining")!.activeRuns, 1, "the Publish counts");
    const refused = await publish();
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /restarting/);
    assert.ok(!messages.some(message => message.type === "drained"), "the drain waits for the Publish");
    writeFileSync(gate, "");
    await first;
    await until(() => messages.some(message => message.type === "drained"), "the drain to finish");
  } finally {
    writeFileSync(gate, "");
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

// Review's own PR draft runs Pi in the server, and a CI fix's push runs git and gh there, so a restart waits for each
// one in progress and starts none once the drain has begun.
test("a restart drain waits for a Review PR draft and a CI fix push in progress, and starts neither meanwhile", { skip: process.platform === "win32" && "the fakes are shell scripts" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-drain-background-"));
  const at = (name: string) => join(home, name);
  const origin = at("origin.git"), repo = at("repo"), dataDir = at("data"), fakePi = at("pi-fake"), fakeGh = at("gh-fake"), ghLog = at("calls.log");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("clone", "-q", origin, repo);
  git("-C", repo, "checkout", "-q", "-b", "main");
  // With a PR template, Review's draft asks Pi to fill it in.
  mkdirSync(join(repo, ".github"));
  writeFileSync(join(repo, ".github", "pull_request_template.md"), "## Summary\n");
  git("-C", repo, "add", ".github");
  git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  git("-C", repo, "push", "-q", "origin", "main");
  mkdirSync(dataDir);
  // A draft (--print) waits for draft-go; a card run writes a file and settles once its run-<card id> gate exists.
  writeFileSync(at("pi-fake.cjs"), `const fs = require("node:fs"), path = require("node:path");
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
const gate = name => new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(path.join(${JSON.stringify(home)}, name))) { clearInterval(timer); resolve(); } }, 20); });
const reply = text => { emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }); emit({ type: "agent_settled", aborted: false }); };
(async () => {
  if (process.argv.includes("--print")) { fs.writeFileSync(path.join(${JSON.stringify(home)}, "draft-" + process.pid), ""); await gate("draft-go"); reply("Add the feature\\n\\nAdds feature.txt."); return; }
  fs.writeFileSync("feature.txt", "feature\\n");
  emit({ type: "agent_start" });
  await gate("run-" + path.basename(process.cwd()));
  reply("Done.");
})();
`);
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${at("pi-fake.cjs")}" "$@"\n`);
  // Once armed, a push's PR lookup (pr list --head) waits for push-go.
  writeFileSync(at("gh.cjs"), ghFixture);
  writeFileSync(fakeGh, `#!/bin/sh
case "$*" in *"pr list"*--head*) if [ -f '${at("armed")}' ]; then touch '${at("push-started")}'; while [ ! -f '${at("push-go")}' ]; do sleep 0.05; done; fi;; esac
exec '${process.execPath}' '${at("gh.cjs")}' "$@"
`);
  chmodSync(fakePi, 0o755); chmodSync(fakeGh, 0o755);
  const { Board } = await import("../server/board.js");
  let seed = new Board(join(dataDir, "topiary.sqlite"));
  const repoBoard = seed.addRepo(repo);
  seed.setRemoteUrl(repoBoard.id, "https://github.com/acme/widget");
  seed.setIntegration(repoBoard.id, "github-pr");
  // Without agent review a Review run drafts its PR itself, as Approve needs it.
  seed.setAutoReview(repoBoard.id, false);
  const [first, second] = ["First", "Second"].map(title => { const card = seed.createCard({ title, body: "", repo }); seed.setStatus(card.id, "ready"); return card; });
  seed.close();
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const until = async <T>(check: () => T | Promise<T>, what: string) => {
    const end = Date.now() + 20_000;
    for (let value = await check(); ; value = await check()) {
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const api = async (path: string, method = "GET") => { const response = await fetch(`${url}${path}`, { method }); return response.json(); };
  const latestRun = async (cardId: string) => (await api(`/api/boards/${repoBoard.id}/cards/${cardId}/runs`))[0];
  const drafts = () => readdirSync(home).filter(name => name.startsWith("draft-") && name !== "draft-go").length;
  let child: ReturnType<typeof spawn> | undefined;
  const messages: { type?: string; activeRuns?: number }[] = [];
  const launch = async () => {
    messages.length = 0;
    child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PORT: String(port), FAKE_GH_DIR: home, FAKE_GH_ORIGIN: origin, TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: "", TOPIARY_GH_BIN: fakeGh, TOPIARY_GITHUB_SYNC_MS: "3600000" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("message", message => messages.push(message as { type?: string }));
    await until(async () => { try { await fetch(`${url}/api/boards`); return true; } catch { return false; } }, "the server to listen");
  };
  const drain = async () => {
    child!.send({ type: "drain" });
    return (await until(() => messages.find(message => message.type === "draining"), "the drain to start")).activeRuns;
  };
  const drainedYet = () => messages.some(message => message.type === "drained");
  const stop = async () => { if (child && child.exitCode === null) { const closed = new Promise(resolve => child!.once("close", resolve)); child.kill("SIGTERM"); await closed; } };
  try {
    // A Review run's draft is going when the drain starts; another run reaches Review during the drain.
    await launch();
    writeFileSync(at(`run-${first.id}`), "");
    await api(`/api/boards/${repoBoard.id}/cards/${first.id}/start`, "POST");
    await until(() => drafts() === 1, "the first card's Review draft to start");
    await api(`/api/boards/${repoBoard.id}/cards/${second.id}/start`, "POST");
    await until(() => existsSync(join(dataDir, "worktrees", second.id, "feature.txt")), "the second card's run to start");
    await until(async () => (await api("/api/status")).activeRuns === 1, "the second run to become detachable");
    assert.equal(await drain(), 1, "the draft counts; the detached card run does not");
    writeFileSync(at(`run-${second.id}`), "");
    await until(async () => (await latestRun(second.id))?.status === "review", "the second card to reach Review");
    assert.equal((await api("/api/status")).activeRuns, 1, "no draft started for the card that reached Review during the drain");
    assert.equal(drainedYet(), false, "the drain waits for the draft");
    writeFileSync(at("draft-go"), "");
    await until(drainedYet, "the drain to finish");
    assert.equal(drafts(), 1);
    await stop();

    // The first card's run becomes a CI fix to push to its open PR; the second leaves Review.
    seed = new Board(join(dataDir, "topiary.sqlite"));
    seed.sqlite.prepare("UPDATE runs SET ciFix=1 WHERE id=?").run((seed.listRuns(first.id)[0]).id);
    seed.setStatus(second.id, "ready");
    seed.close();
    writeFileSync(at("prs.json"), JSON.stringify([{ number: 7, url: "https://github.com/acme/widget/pull/7", state: "OPEN", headRefName: `topiary/${first.id}`, headRefOid: "0".repeat(40), baseRefName: "main", title: "First", body: "", isDraft: false, statusCheckRollup: [] }]));

    // A sync during a drain leaves the push for the next server.
    await launch();
    await drain();
    await until(drainedYet, "the idle drain to finish");
    await api(`/api/boards/${repoBoard.id}/sync`, "POST");
    const log = () => readFileSync(ghLog, "utf8");
    assert.match(log(), /pullRequests\(headRefName:/, "the sync looked at the card branch");
    assert.doesNotMatch(log(), /--head/, "no push started during the drain");
    await stop();

    // A push in progress when the drain starts is waited for.
    writeFileSync(at("armed"), "");
    await launch();
    const sync = api(`/api/boards/${repoBoard.id}/sync`, "POST");
    await until(() => existsSync(at("push-started")), "the CI fix push to start");
    assert.equal(await drain(), 1, "the push counts");
    assert.equal(drainedYet(), false);
    writeFileSync(at("push-go"), "");
    await sync;
    await until(drainedYet, "the drain to finish after the push");
  } finally {
    for (const name of ["draft-go", "push-go", `run-${first.id}`, `run-${second.id}`]) writeFileSync(at(name), "");
    await stop();
    rmSync(home, { recursive: true, force: true });
  }
});
