import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { format } from "node:util";
import { Board } from "../server/board.js";
import { ReviewProgress } from "../server/auto-review.js";
import { Chats, parseTopic, type ChatEvent } from "../server/chat.js";
import { GitHub } from "../server/github.js";
import type { Integration } from "../server/integration.js";
import { LogBuffer } from "../server/logs.js";
import { parseDraftReply } from "../server/pr-draft.js";
import { Readiness } from "../server/readiness.js";
import { addSecret, addWebhookSecret, redact, redactingOutput, redactingStream, redactOutput } from "../server/secrets.js";
import { startServer } from "./server.js";

async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
  const end = Date.now() + 20_000;
  while (true) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** Every file under `dir` whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map(name => join(dir, name))
    .filter(path => statSync(path).isFile() && readFileSync(path).includes(needle));
}

/** Whether any string inside `value` contains `needle` as written, so JSON escaping cannot hide a match. */
function holds(value: unknown, needle: string): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (Array.isArray(value)) return value.some(item => holds(item, needle));
  return !!value && typeof value === "object" && Object.values(value).some(item => holds(item, needle));
}

const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path; };
const emit = (event: unknown) => `printf '%s\\n' '${JSON.stringify(event)}'`;
/** A fake process waits here until the test creates `file`, so the test can look at what was stored mid-stream. */
const waitFor = (file: string) => `while [ ! -f "${file}" ]; do sleep 0.05; done`;

test("a stream redacted on its own hides a secret written in parts, though another stream's output came between them", () => {
  const secret = "interleaved_secret_value_for_the_test";
  addSecret(secret);
  const stdout = redactingStream(), stderr = redactingStream();
  // How a reader that mixes the two streams sees the chunks arrive.
  const mixed = [stdout.write(`token ${secret.slice(0, 12)}`), stderr.write("checking\n"), stdout.write(`${secret.slice(12)} is set\n`), stdout.end(), stderr.end()].join("");
  assert.equal(mixed, "token checking\n[redacted] is set\n");
  // A stream that ends on most of a secret replaces it; a short tail that only might start one is kept.
  const cut = redactingStream();
  assert.equal(cut.write(`end ${secret.slice(0, 20)}`) + cut.end(), "end [redacted]");
  const short = redactingStream();
  assert.equal(short.write(`end ${secret.slice(0, 3)}`) + short.end(), `end ${secret.slice(0, 3)}`);
});

test("a run with the Discord webhook set leaves no copy of it in the logs or the database", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-secrets-"));
  const repo = join(home, "code", "alpha"), dataDir = join(home, "data"), go = join(home, "go");
  const posts: string[] = [];
  const discord = createServer((req, res) => { let body = ""; req.on("data", chunk => { body += chunk; }); req.on("end", () => { posts.push(body); res.writeHead(204).end(); }); });
  await new Promise<void>(resolve => discord.listen(0, "127.0.0.1", resolve));
  const token = "topiary-secret-token-for-the-test";
  const hook = `http://127.0.0.1:${(discord.address() as { port: number }).port}/api/webhooks/1/${token}`;
  // All but the last character catches a prefix written before the rest arrived; all but the first, a cap that cut
  // the start of the token and kept the rest.
  const partial = token.slice(0, -1), suffix = token.slice(1);
  let server: ChildProcess | undefined;
  try {
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    // The agent echoes the webhook every way a run stores text: streamed and split before its last character, its
    // token alone, in its report and on stderr. It also records whether it inherited the webhook from the server.
    const pi = script(join(home, "pi-fake"), [
      `printf '%s' "\${TOPIARY_DISCORD_WEBHOOK_URL:-none} \${ALICE_DISCORD_WEBHOOK_URL:-none}" > "${join(home, "pi-env")}"`,
      emit({ type: "turn_start" }),
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `Posting to ${hook.slice(0, -1)}` } }),
      waitFor(go),
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `${hook.slice(-1)} now, token ${token}.\n` } }),
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Report: the webhook is ${hook}; its token is ${token}` }] } }),
      emit({ type: "turn_end" }),
      `echo "could not post to ${hook} with ${token}" >&2`,
      // The error keeps the last 1,500 characters of stderr: this filler puts that cut one character into the token.
      `echo "${token}" >&2`,
      `head -c ${1500 - token.length} /dev/zero | tr '\\0' x >&2`,
      "exit 1",
    ].join("\n"));
    const started = await startServer({ HOME: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PI_BIN: pi, TOPIARY_WT_BIN: "", TOPIARY_DISCORD_WEBHOOK_URL: hook, ALICE_DISCORD_WEBHOOK_URL: hook });
    const { child, url, output: serverOutput } = started;
    server = child;
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    };

    const boardId = (await request("/boards", "POST", { repo })).data.id;
    const card = (await request(`/boards/${boardId}/cards`, "POST", { title: "Leak the webhook", body: `Post to ${hook} when done.` })).data;
    assert.equal(card.body, "Post to [redacted] when done.");
    assert.equal((await request(`/boards/${boardId}/cards/${card.id}/status`, "POST", { status: "ready" })).status, 200);
    assert.equal((await request(`/boards/${boardId}/cards/${card.id}/start`, "POST")).status, 202);
    const runs = async () => (await request(`/boards/${boardId}/cards/${card.id}/runs`)).data;

    // Paused with all but the webhook's last character streamed: the live run shows the text before it, and no
    // file holds the part already sent.
    const live = await until(async () => { const [run] = await runs(); return run?.output.includes("Posting to") && run; }, "the first chunk");
    assert.equal(live.status, "running");
    assert.ok(live.output.endsWith("Posting to "), `the possible start of the webhook is held back: ${live.output}`);
    assert.deepEqual(filesContaining(dataDir, partial), [], "the database and WAL hold no part of the webhook mid-stream");
    writeFileSync(go, "");

    const [run] = await until(async () => { const list = await runs(); return list[0]?.status === "failed" && list; }, "the run to fail");
    await until(async () => posts.length > 0, "the Discord post");
    assert.match(run.output, /Posting to \[redacted\] now, token \[redacted\]\./, "the transcript keeps the text around the webhook and its token");
    assert.equal(run.report, "Report: the webhook is [redacted]; its token is [redacted]");
    assert.match(run.error, /; stderr: (?:.|\n)*x{100}$/, "the error keeps the end of stderr");
    assert.ok(!run.error.includes(suffix), `a cap on stderr does not keep the end of the token: ${run.error.slice(-1600, -1400)}`);
    assert.equal(readFileSync(join(home, "pi-env"), "utf8"), "none none", "agents do not inherit either legacy webhook variable");
    assert.ok(!posts[0].includes(partial), "the Discord message does not repeat the webhook");

    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
    assert.ok(readFileSync(join(dataDir, "logs", "topiary.log"), "utf8").includes("finished"), "the server wrote its log");
    for (const part of [partial, suffix]) {
      assert.deepEqual(filesContaining(dataDir, part), [], "no file in the data dir (database, WAL, logs) holds the webhook");
      assert.ok(!serverOutput().includes(part), "the server's stdout and stderr do not print the webhook");
    }
  } finally {
    server?.kill("SIGKILL");
    discord.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a webhook saved in Settings is kept there and nowhere else in the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-board-")), path = join(dir, "board.sqlite"), repo = join(dir, "repo");
  const token = "settings-secret-token-for-the-test", hook = `https://discord.com/api/webhooks/123/${token}`;
  try {
    mkdirSync(repo); execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    const board = new Board(path), repoBoard = board.addRepo(repo);
    board.updateSettings({ webhookUrl: hook });
    board.updateSettings({ webhookUrl: hook, theme: "default" });
    assert.equal(board.getSettings().webhookUrl, hook, "saving the same webhook again keeps it");
    const card = board.createCard({ repo, title: "Leak", body: `post to ${hook}` });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.append(run.id, hook.slice(0, -1)); board.append(run.id, `${hook.slice(-1)}\n`);
    board.append(run.id, `The run ended on ${hook.slice(0, -1)}`);
    board.recordReport(run.id, `Report: ${hook}, token ${token}`);
    board.finish(run.id, "failed", `stderr: ${token}`);
    board.addDiscussionMessage(card.id, "agent", `It is ${hook}`);
    const chat = board.createChat(repoBoard.id);
    board.addChatMessage(chat.id, "agent", token, [{ type: "text", text: hook }]);
    const finished = board.getRun(run.id)!;
    assert.equal(finished.output, "[redacted]\nThe run ended on [redacted]", "an unfinished secret at the end of a run is replaced, not stored");
    assert.equal(finished.report, "Report: [redacted], token [redacted]");
    board.close();

    const db = new DatabaseSync(path);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name);
    const holding = tables.filter(name => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(token));
    db.close();
    assert.deepEqual(holding, ["settings"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a secret that matches a repository path leaves the board's repository and lookups alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-repo-")), repo = join(dir, "repository");
  try {
    mkdirSync(repo); execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    addSecret(repo);
    const board = new Board(join(dir, "board.sqlite"));
    try {
      const first = board.addRepo(repo);
      assert.equal(board.addRepo(repo).id, first.id, "adding the same repository again finds it");
      assert.equal(board.boardForRepo(repo)?.id, first.id);
      assert.deepEqual(board.listRepos(), [repo]);
      assert.equal(board.createCard({ repo, title: "Card", body: "" }).repo, repo);
    } finally { board.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the log buffer, its file and the console never print a secret, also inside formatted objects", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-log-")), file = join(dir, "topiary.log");
  const secret = "log-secret-token-for-the-test", quoted = 'log "quoted"\nsecret-value-for-the-test';
  try {
    const printed: string[] = [];
    const print = (...args: unknown[]) => { printed.push(format(...args)); };
    const target = { debug: print, log: print, info: print, warn: print, error: print } as unknown as Console;
    const logs = new LogBuffer();
    logs.persist(file);
    logs.captureConsole(target);
    addSecret(secret); addSecret(quoted);
    target.error("posting to %s failed", `https://example.test/${secret}`);
    target.log("unrelated", 42);
    target.warn("request", { headers: { authorization: quoted } }, [quoted]);
    // Formatting prints an error's cause and custom fields as escaped strings, which no longer match the secret.
    const error = Object.assign(new Error("request failed", { cause: new Error("upstream", { cause: quoted }) }), { detail: quoted });
    target.error("push failed:", error);
    const messages = logs.since().map(entry => entry.message);
    assert.deepEqual(messages.slice(0, 2), ["posting to https://example.test/[redacted] failed", "unrelated 42"]);
    assert.match(messages[2], /authorization: '\[redacted\]'/);
    assert.match(messages[3], /request failed[\s\S]*detail: '\[redacted\]'[\s\S]*\[cause\]: '\[redacted\]'/, messages[3]);
    assert.match(messages[3], /    at /, "the error keeps its stack");
    assert.deepEqual(printed, messages);
    for (const text of [...messages, readFileSync(file, "utf8")]) assert.ok(!text.includes("secret-value-for-the-test") && !text.includes(secret), text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a pull request title, body or comment never carries a secret to GitHub, and its repository and branch stay as given", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-gh-")), secret = "gh-secret-token-for-the-test", repo = "owner/repository-name";
  try {
    addSecret(secret); addSecret(repo);
    const gh = script(join(dir, "gh"), `printf '%s\\n' "$@" >> "${join(dir, "args")}"\necho https://github.com/owner/repository-name/pull/7`);
    await new GitHub(gh).comment(repo, 7, `The agent saw ${secret} in its environment.`);
    await new GitHub(gh).create(repo, "topiary/card", `Fix ${secret}`, `Body ${secret}`);
    const args = readFileSync(join(dir, "args"), "utf8").split("\n");
    assert.ok(args.includes("The agent saw [redacted] in its environment.") && args.includes("Fix [redacted]") && args.includes("Body [redacted]"), args.join("\n"));
    assert.ok(!args.some(arg => arg.includes(secret)));
    assert.equal(args.filter(arg => arg === repo).length, 2, "the repository argument is not redacted");
    assert.ok(args.includes("topiary/card"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a pull request draft is redacted before Approve sees it or Topiary keeps it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-draft-")), repo = join(dir, "repo");
  const token = "draft-secret-token-for-the-test", hook = `https://discord.com/api/webhooks/9/${token}`;
  const board = new Board(join(dir, "board.sqlite"));
  try {
    mkdirSync(repo); execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    addWebhookSecret(hook);
    const card = board.createCard({ repo, title: "Draft", body: "" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id); board.finish(run.id, "review");
    const readiness = new Readiness(board, {} as Integration, {
      draft: async (_card, _run, onProgress) => {
        onProgress(`Read ${hook}`);
        return { title: `Post to ${token}`, body: `Webhook ${hook}`, source: "agent", problem: `Title names ${token}`, templatePath: null, semantic: null };
      },
      sendBack: () => false,
    });
    const draft = await readiness.draft(board.getCard(card.id)!);
    assert.deepEqual([draft.title, draft.body, draft.problem], ["Post to [redacted]", "Webhook [redacted]", "Title names [redacted]"], "the first response is redacted");
    assert.ok(!board.getReadiness(run.id)?.includes(token), "the stored draft is redacted");
    assert.deepEqual(readiness.status(card.id).progress.steps.map(step => step.text), ["Read [redacted]"]);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a chat's live transcript holds back a secret until it is complete, and never shows or stores it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-chat-")), go = join(dir, "go");
  // Quotes and a newline: JSON escapes them, so only redacting the decoded strings hides this one.
  const secret = 'chat "quoted"\nsecret-token-for-the-test';
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(dir);
  try {
    addSecret(secret);
    const pi = script(join(dir, "pi"), [
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `The token is ${secret.slice(0, -1)}` } }),
      waitFor(go),
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `${secret.slice(-1)}.` } }),
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }),
      emit({ type: "agent_settled", aborted: false }),
    ].join("\n"));
    const chats = new Chats(board, { piBin: pi, sessionDir: join(dir, "sessions"), cli: "cli", env: process.env });
    const chat = board.createChat(repoBoard.id);
    let first: { event: unknown; snapshot: unknown } | undefined;
    const events = await new Promise<ChatEvent[]>(resolve => {
      const seen: ChatEvent[] = [];
      const off = chats.subscribe(chat.id, event => {
        // Copied on arrival, as the event stream serializes it: a live event's parts keep growing after it is sent.
        seen.push(structuredClone(event));
        if (!first && event.type === "live" && event.live?.parts.length) {
          first = { event: structuredClone(event), snapshot: chats.live(chat.id) };
          writeFileSync(go, "");
        }
        if (event.type === "live" && event.live === null) { off(); resolve(seen); }
      });
      chats.send(repoBoard, chat.id, "what is the token?");
    });
    const partial = secret.slice(0, -1);
    assert.ok(first, "a live update arrived while the secret was half written");
    for (const view of [first.event, first.snapshot]) {
      assert.ok(holds(view, "The token is "), JSON.stringify(view));
      assert.ok(!holds(view, "secret-token"), `the half-written secret is held back: ${JSON.stringify(view)}`);
    }
    assert.ok(holds(events, "The token is [redacted]."), JSON.stringify(events));
    assert.ok(!holds(events, partial) && !holds(events, "secret-token"));
    const stored = board.listChatMessages(chat.id).at(-1)!;
    assert.equal(stored.body, "The token is [redacted].");
    assert.ok(!holds(stored.parts, "secret-token"), JSON.stringify(stored.parts));
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a webhook with a query is hidden whole, without its query, and as its bare token", () => {
  addWebhookSecret("https://discord.com/api/webhooks/77/query-secret-token-for-the-test?wait=true");
  assert.equal(redact("a https://discord.com/api/webhooks/77/query-secret-token-for-the-test?wait=true b"), "a [redacted] b");
  assert.equal(redact("a https://discord.com/api/webhooks/77/query-secret-token-for-the-test b"), "a [redacted] b");
  assert.equal(redact("token query-secret-token-for-the-test"), "token [redacted]");
});

test("a secret is hidden in each way a JSON writer spells it inside a string", () => {
  const secret = 'json "quoted" back\\slash/path\nline-é-for-the-test';
  addSecret(secret);
  const spellings = [
    secret,
    JSON.stringify(secret).slice(1, -1),
    JSON.stringify(secret).slice(1, -1).replaceAll("/", "\\/"),
    JSON.stringify(secret).slice(1, -1).replace("é", "\\u00e9"),
    JSON.stringify(secret).slice(1, -1).replaceAll("/", "\\/").replace("é", "\\u00e9"),
  ];
  for (const spelling of spellings) assert.equal(redact(`{"reason":"a ${spelling} b"}`), '{"reason":"a [redacted] b"}', spelling);
});

/** Every UTF-16 unit of `text` as a JSON \\uXXXX escape, as a writer that escapes everything spells it. */
const allEscaped = (text: string) => [...text].map(char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

test("reviewer output loses a secret however JSON escaped it, Go's <, > and & escapes included", () => {
  const secret = "go<output>&secret-for-the-test-é";
  addSecret(secret);
  const go = "go\\u003coutput\\u003e\\u0026secret-for-the-test-\\u00e9";
  for (const spelling of [secret, go, allEscaped(secret), JSON.stringify(secret).slice(1, -1)])
    assert.equal(redactOutput(`{"reason":"token ${spelling} here"}`), '{"reason":"token [redacted] here"}', spelling);
  assert.equal(redactOutput("a \\u0041 b \\ c"), "a \\u0041 b \\ c", "escapes that spell no secret are left as written");
  assert.equal(redactOutput(`ends with ${go.slice(0, 30)}`), "ends with [redacted]", "a long start of a secret the output ends on goes too");
});

test("reviewer output loses a secret that ends in a newline, before anything trims it", () => {
  const secret = "newline-ended-secret-for-the-test\n";
  addSecret(secret);
  assert.equal(redactOutput(`token ${secret}`).trim(), "token [redacted]");
  assert.equal(redactOutput(`{"token":${JSON.stringify(secret)}}`), '{"token":"[redacted]"}');
});

test("a reviewer's stream loses a secret split between chunks, mid-escape or past its cap, before the cap applies", () => {
  const secret = "split<stderr>secret-for-the-test";
  addSecret(secret);
  const escaped = secret.replace("<", "\\u003c").replace(">", "\\u003e");
  const cap = 4000;
  for (const at of [1, 7, 8, escaped.length - 1]) {
    const stream = redactingOutput();
    let kept = "";
    // The first chunk fills the cap and ends partway through the secret, inside an escape for some cuts; the second
    // alone would overflow the cap.
    for (const chunk of [`${"x".repeat(cap)}${escaped.slice(0, at)}`, `${escaped.slice(at)}${"y".repeat(cap - 20)}`]) kept = (kept + stream.write(chunk)).slice(-cap);
    kept = (kept + stream.end()).slice(-cap);
    assert.equal(kept, `${"x".repeat(10)}[redacted]${"y".repeat(cap - 20)}`, `cut at ${at}: the secret is one marker, nothing of it kept`);
  }
});

test("the reviewer's narration is redacted before Markdown is stripped, so a token with underscores stays hidden", () => {
  const token = "review_secret_token_for_the_test";
  addWebhookSecret(`https://discord.com/api/webhooks/5/${token}`);
  const progress = new ReviewProgress(0);
  progress.feed(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `Checked the hook. It posts to https://discord.com/api/webhooks/5/${token} with **care**.` }] } }));
  const text = progress.text(0);
  assert.match(text, /It posts to \[redacted\] with care\./, text);
  assert.ok(!text.includes("reviewsecret") && !text.includes(token), text);
});

test("a chat's tool input never shows a credential, live or saved, whichever field it is in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-tool-")), go = join(dir, "go");
  const secret = 'tool "quoted"\nsecret-value-for-the-test';
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(dir);
  try {
    addSecret(secret);
    const pi = script(join(dir, "pi"), [
      emit({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: `curl -H "${secret}" https://example.test` } }),
      emit({ type: "tool_execution_start", toolCallId: "b", toolName: "fetch", args: { headers: { authorization: secret } } }),
      waitFor(go),
      emit({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: false, result: { content: [{ type: "text", text: `sent ${secret}` }] } }),
      emit({ type: "tool_execution_end", toolCallId: "b", toolName: "fetch", isError: false, result: { content: [{ type: "text", text: "ok" }] } }),
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Done." } }),
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }),
      emit({ type: "agent_settled", aborted: false }),
    ].join("\n"));
    const chats = new Chats(board, { piBin: pi, sessionDir: join(dir, "sessions"), cli: "cli", env: process.env });
    const chat = board.createChat(repoBoard.id);
    let live: unknown;
    const events = await new Promise<ChatEvent[]>(resolve => {
      const seen: ChatEvent[] = [];
      const off = chats.subscribe(chat.id, event => {
        seen.push(structuredClone(event));
        if (!live && event.type === "live" && (event.live?.parts.length ?? 0) >= 2) { live = chats.live(chat.id); writeFileSync(go, ""); }
        if (event.type === "live" && event.live === null) { off(); resolve(seen); }
      });
      chats.send(repoBoard, chat.id, "call the api");
    });
    assert.ok(holds(live, "curl -H") && holds(live, "[redacted]"), JSON.stringify(live));
    const saved = board.listChatMessages(chat.id).at(-1)!.parts;
    assert.ok(holds(saved, "curl -H") && holds(saved, "sent [redacted]"), JSON.stringify(saved));
    for (const view of [live, events, saved]) assert.ok(!holds(view, "secret-value"), JSON.stringify(view));
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a chat topic and a close note are stored without a secret, and a topic is redacted before it is shortened", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-topic-")), token = "topic_secret_token_for_the_test", hook = `https://discord.com/api/webhooks/42/${token}`;
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(dir);
  try {
    addWebhookSecret(hook);
    const reply = [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: hook }] } }, { type: "agent_settled", aborted: false }].map(event => JSON.stringify(event)).join("\n");
    assert.equal(parseTopic(reply), "[redacted]", "the 48-character cap would otherwise keep most of the webhook");
    const chat = board.createChat(repoBoard.id);
    assert.equal(board.setChatTopic(chat.id, `About ${token}`)?.topic, "About [redacted]");
    const card = board.createCard({ repo: dir, title: "Close me", body: "" });
    board.closeReview(card.id, { reason: "other", note: `  Duplicate of the one posting to ${hook}` });
    assert.equal(board.listCardEvents(card.id).at(-1)?.closeNote, "Duplicate of the one posting to [redacted]");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a PR draft is redacted before its length caps, which would otherwise keep most of a secret", () => {
  const token = "draft_cap_secret_token_for_the_test", hook = `https://discord.com/api/webhooks/8/${token}`;
  addWebhookSecret(hook);
  // The body cap is 20,000 characters: it falls one character before the webhook's end.
  const body = `${"x".repeat(20_000 - hook.length + 1)}${hook} and more`;
  const reply = [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ title: `Post   to\n${hook}`, body }) }] } }, { type: "agent_settled", aborted: false }].map(event => JSON.stringify(event)).join("\n");
  const draft = parseDraftReply(reply);
  assert.equal(draft.title, "Post to [redacted]");
  assert.ok(draft.body.endsWith("[redacted] and more"), draft.body.slice(-80));
  assert.ok(!draft.body.includes(token.slice(0, -1)));
});

test("a finished agent review stores its details, requested changes, handoff and human checks without a secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-secrets-review-")), token = "review_job_secret_token_for_the_test";
  const board = new Board(join(dir, "board.sqlite"));
  try {
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    addWebhookSecret(`https://discord.com/api/webhooks/6/${token}`);
    const card = board.createCard({ repo: dir, title: "Review", body: "" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id); board.finish(run.id, "review");
    board.beginAutoReview(card.id, run.id);
    board.finishAutoReview(run.id, "needs_human", `Saw ${token}`, "", [{ severity: "blocker", category: "security", title: `Leaks ${token}`, why: `Logs ${token}`, fix: `Drop ${token}`, path: "a.ts" }], `Handoff ${token}`, { humanChecks: [`Rotate ${token}`] });
    const job = board.getAutoReviewJob(run.id)!;
    assert.deepEqual(JSON.parse(job.humanChecks), ["Rotate [redacted]"]);
    assert.ok(!JSON.stringify(job).includes(token), JSON.stringify(job));
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
