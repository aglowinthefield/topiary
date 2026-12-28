import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { api, type Endpoint, type Media } from "../server/contract.js";
import { apiError } from "../shared/api.js";
import { fakeGh } from "./github-pr-fixture.js";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { killTree, spawnTree } from "../server/platform.js";

// Every route in the contract (server/contract.ts) is called against a test server, and each answer is checked against
// the schema the contract declares for its status: a success against its response schema, an error against apiError.
// Response objects are strict, so a field the server sends but the contract leaves out fails here too. Every route must
// answer a success at least once; states a run cannot reach quickly (an interrupted card, an approval in progress, an
// agent review's checklist, a spent daily start limit, a pending update) are seeded before the server starts.

type Key = keyof typeof api;
const commit = [
  "-c",
  "user.name=Contract",
  "-c",
  "user.email=contract@example.invalid",
  "commit",
  "-qm",
];
const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  writeFileSync(join(path, "README.md"), "contract\n");
  git(path, "add", ".");
  git(path, ...commit, "init");
}
const isMedia = (value: z.ZodType | Media): value is Media => "media" in value;
/** A response's Content-Type as the contract declares media types: without its charset, which is UTF-8 throughout. */
const mediaType = (response: Response) =>
  (response.headers.get("content-type") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !/^charset=/i.test(part))
    .join("; ");
// A 1x1 PNG, for attachments and chat images.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const plan =
  "```topiary-plan\n" +
  JSON.stringify([
    { id: "a", title: "Planned", body: "Planned work", dependsOn: [] },
  ]) +
  "\n```";
/**
 * The fake Pi. A work run (TOPIARY_RUN_ID is set) writes a file and reports it, reports a plan, or blocks until stopped.
 * A chat turn writes its first words, then connects to the test's gate socket and finishes its reply once the test
 * writes to it, so the test can read the reply while it is being written without waiting on time. Every other Pi call
 * (discussion, review, PR draft, topic, doctor) just settles.
 */
const fakePi = `#!/usr/bin/env node
const fs = require("node:fs"), net = require("node:net");
const args = process.argv.slice(2), prompt = args.join(" ");
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
const delta = text => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
const say = text => emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
const settle = () => emit({ type: "agent_settled", aborted: false });
if (args.includes("--session-dir")) {
  delta("The board has ");
  const gate = net.connect(Number(process.env.FAKE_CHAT_GATE), "127.0.0.1");
  gate.once("data", () => { gate.destroy(); delta("five cards."); say("The board has five cards."); settle(); });
} else if (process.env.TOPIARY_RUN_ID && prompt.includes("HANG-ME")) {
  emit({ type: "tool_execution_start", toolCallId: "t", toolName: "bash" });
  setInterval(() => {}, 1 << 30);
} else {
  if (process.env.TOPIARY_RUN_ID && prompt.includes("PLAN-ME")) say(${JSON.stringify(plan)});
  else if (process.env.TOPIARY_RUN_ID) { fs.writeFileSync("feature.txt", "work of " + process.env.TOPIARY_RUN_ID + "\\n"); say("Added feature.txt"); }
  settle();
}
`;
/** Writes a Node script as a command: an executable `#!` file, or on Windows a `.cmd` shim the server runs with Node. */
function nodeCommand(dir: string, name: string, source: string): string {
  if (process.platform !== "win32") {
    writeFileSync(join(dir, name), source, { mode: 0o755 });
    return join(dir, name);
  }
  writeFileSync(join(dir, `${name}.cjs`), source);
  writeFileSync(join(dir, `${name}.cmd`), `@node "%~dp0\\${name}.cjs" %*\r\n`);
  return join(dir, `${name}.cmd`);
}
/** Stops a process and waits for it to close; a server started with spawnTree is stopped with everything it started. */
async function stop(child: ChildProcess, tree = false) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  if (tree) killTree(child);
  else child.kill();
  await closed;
}

test("every route answers what the contract says", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-contract-"));
  // What the test starts, stopped in reverse order however it ends: passing, failing an assertion, or before the server
  // has started.
  const stops: (() => unknown)[] = [];
  try {
    const bin = join(home, "bin"),
      ghDir = join(home, "gh"),
      data = join(home, "data");
    mkdirSync(bin);
    mkdirSync(ghDir);
    const piBin = nodeCommand(bin, "pi", fakePi),
      ghBin = nodeCommand(bin, "gh", fakeGh);
    // The chat gate the fake Pi connects to; the test answers it to let a chat reply finish.
    const gate = createServer();
    let gateSocket: Socket | undefined;
    const gateTurn = new Promise<Socket>((resolve) =>
      gate.once("connection", (socket) => resolve((gateSocket = socket))),
    );
    gate.listen(0, "127.0.0.1");
    await once(gate, "listening");
    stops.push(() => {
      gateSocket?.destroy();
      gate.close();
    });
    // One open pull request, as gh sends it: nested objects carry more fields than the contract names.
    writeFileSync(
      join(ghDir, "prs.json"),
      JSON.stringify([
        {
          number: 7,
          title: "Outside change",
          url: "https://github.com/example/contract/pull/7",
          state: "OPEN",
          mergedAt: null,
          mergeCommit: null,
          headRefName: "outside",
          headRefOid: "7".repeat(40),
          isDraft: false,
          updatedAt: "2026-01-02T00:00:00Z",
          createdAt: "2026-01-01T00:00:00Z",
          author: {
            login: "someone",
            id: "U_1",
            is_bot: false,
            name: "Someone",
          },
          labels: [
            { id: "L_1", name: "bug", description: "", color: "d73a4a" },
          ],
          assignees: [{ id: "U_1", login: "someone", name: "Someone" }],
          additions: 3,
          deletions: 1,
          reviewDecision: "",
          mergeable: "MERGEABLE",
          statusCheckRollup: [],
        },
      ]),
    );
    const repos = Object.fromEntries(
      ["local", "renamed", "rename-target", "added", "seeded", "stopped"].map((name) => [
        name,
        join(home, name),
      ]),
    );
    for (const path of Object.values(repos)) gitRepo(path);
    // Each board's origin is a local bare repository, and the fake gh plays GitHub.
    const github = join(home, "github");
    gitRepo(github);
    for (const repo of [repos.local, github]) {
      const origin = `${repo}-origin.git`;
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
      git(repo, "remote", "add", "origin", origin);
      git(repo, "push", "-q", "origin", "main");
    }

    // A lab branch, for the Sandbox tab.
    git(repos.local, "checkout", "-q", "-b", "lab/a");
    mkdirSync(join(repos.local, "docs/lab"), { recursive: true });
    writeFileSync(join(repos.local, "docs/lab/a.md"), "# Night one\n\n![Seed](a.png)\n");
    writeFileSync(join(repos.local, "docs/lab/a.png"), png);
    writeFileSync(join(repos.local, "docs/lab/open.txt"), "http://127.0.0.1:9\n");
    writeFileSync(join(repos.local, "docs/lab/bad.md"), Buffer.from([0xff]));
    git(repos.local, "add", ".");
    git(repos.local, ...commit, "lab");
    git(repos.local, "checkout", "-q", "main");

    // The server runs from a checkout whose latest published release, as scripts/latest-release.mjs records it, is one
    // commit ahead, so it has an update to install. Its
    // scripts/update.sh installs nothing, so HEAD stays where the server started and no restart follows.
    const checkout = join(home, "checkout");
    gitRepo(checkout);
    writeFileSync(
      join(checkout, "package.json"),
      JSON.stringify({ name: "topiary", version: "0.0.0-contract" }),
    );
    mkdirSync(join(checkout, "scripts"));
    writeFileSync(join(checkout, "scripts", "update.sh"), "exit 0\n");
    git(checkout, "add", ".");
    git(checkout, ...commit, "Checkout");
    writeFileSync(join(checkout, "NEWS.md"), "news\n");
    git(checkout, "add", ".");
    git(checkout, ...commit, "Pending update");
    git(checkout, "update-ref", "refs/topiary/release", "HEAD");
    writeFileSync(
      join(checkout, ".git", "topiary-release.json"),
      JSON.stringify({ tag: "v0.0.1", commit: git(checkout, "rev-parse", "HEAD"), notes: "- News" }),
    );
    git(checkout, "reset", "-q", "--hard", "HEAD~1");

    // Seeded on their own board: a card whose run a restart cut off while its process was alive (holder, which the test
    // ends before resolving it), a Review card with an approval in progress, a Review card whose agent review left a
    // checklist for a person, and an automatic start that used up the board's daily limit of one.
    mkdirSync(data, { recursive: true });
    const holder = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      cwd: home,
      stdio: ["pipe", "ignore", "ignore"],
    });
    stops.push(() => stop(holder));
    const seeded = new Board(join(data, "topiary.sqlite"));
    const S = seeded.addRepo(repos.seeded, false).id;
    const seededCard = (title: string) =>
      seeded.createCard({
        title,
        body: `${title} body`,
        repo: repos.seeded,
        source: "contract",
      }).id;
    const inReview = (title: string) => {
      const id = seededCard(title),
        runId = seeded.claim(id).id;
      seeded.finish(runId, "review");
      return { id, runId };
    };
    seeded.setLimitsEnabled(S, true);
    seeded.setAutoPickup(S, true, 1, 1, null);
    const auto = seededCard("Automatic");
    seeded.finish(seeded.claim(auto, { kind: "pickup" }).id, "failed", "Seeded");
    const W = inReview("Approving");
    seeded.recordApproval(W.id, W.runId, "0".repeat(40));
    const HC = inReview("Checklist");
    const told = seeded.getRun(HC.runId)!;
    const storySecret = "invented-basil-and-peas";
    const sessions = join(home, ".pi", "agent", "sessions");
    mkdirSync(sessions, { recursive: true });
    const sessionFile = join(sessions, "seed.jsonl");
    writeFileSync(sessionFile, [
      { type: "session", id: told.sessionId },
      { type: "message", timestamp: told.startedAt, message: { role: "user", content: `Grow ${storySecret}` } },
    ].map(row => JSON.stringify(row)).join("\n"));
    seeded.recordSessionFile(told.id, sessionFile);
    // Interrupted attempts have a SQLite UTC finish with no zone.
    const finish = new Date(Date.parse(told.startedAt) + 600_000).toISOString().slice(0, 19);
    seeded.sqlite.prepare("UPDATE runs SET finishedAt=? WHERE id=?").run(finish.replace("T", " "), told.id);
    seeded.sqlite
      .prepare(
        "INSERT INTO auto_review_jobs(cardId, runId, state, startedAt) VALUES (?, ?, 'running', ?)",
      )
      .run(HC.id, HC.runId, new Date().toISOString());
    seeded.finishAutoReview(
      HC.runId,
      "approved",
      "Looks right",
      "",
      undefined,
      "",
      { humanChecks: ["Open it on a phone"] },
    );
    const I = seededCard("Interrupted");
    seeded.attach(seeded.claim(I).id, holder.pid!, home);
    // On a board of its own with auto-review on: a Review card whose agent review stopped without a verdict, on
    // unchanged work, so Review again is offered.
    const SR = seeded.addRepo(repos.stopped, false).id;
    seeded.setAutoReview(SR, true);
    seeded.sqlite
      .prepare("UPDATE boards SET autoReviewEnabledAt=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", SR);
    const RA = seeded.createCard({
      title: "Stopped review",
      body: "Stopped review body",
      repo: repos.stopped,
      source: "contract",
    }).id;
    const stoppedRun = seeded.claim(RA).id,
      stoppedTree = join(data, "worktrees", RA);
    git(repos.stopped, "worktree", "add", "-qb", `topiary/${RA}`, stoppedTree);
    seeded.attach(stoppedRun, process.pid, stoppedTree);
    writeFileSync(join(stoppedTree, "stopped.txt"), "work\n");
    seeded.finish(stoppedRun, "review");
    seeded.sqlite
      .prepare(
        "INSERT INTO auto_review_jobs(cardId, runId, state, startedAt) VALUES (?, ?, 'running', ?)",
      )
      .run(RA, stoppedRun, new Date().toISOString());
    seeded.finishAutoReview(
      stoppedRun,
      "needs_human",
      "The agent reviewer gave no usable verdict",
      new Integration(seeded, data).reviewFingerprint(seeded.getCard(RA)!),
      undefined,
      "The agent review stopped before a verdict",
      { noVerdict: true },
    );
    seeded.close();

    // The server's own TOPIARY_* settings only: a caller that is itself a Topiary run must not pass its run ID to the fake Pi.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("TOPIARY_"),
      ),
    );
    const identity = {
      GIT_AUTHOR_NAME: "Contract",
      GIT_AUTHOR_EMAIL: "contract@example.invalid",
      GIT_COMMITTER_NAME: "Contract",
      GIT_COMMITTER_EMAIL: "contract@example.invalid",
    };
    // No IPC channel: only a server started without the dev supervisor installs updates.
    const child = spawnTree(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        join(process.cwd(), "server", "index.ts"),
      ],
      {
        cwd: checkout,
        env: {
          ...inherited,
          ...identity,
          STORY_TEST_SECRET: storySecret,
          FAKE_CHAT_GATE: String((gate.address() as AddressInfo).port),
          TOPIARY_HOST: "",
          TOPIARY_ALLOWED_HOSTS: "",
          HOME: home,
          USERPROFILE: home,
          TOPIARY_DATA_DIR: data,
          TOPIARY_PORT: "0",
          TOPIARY_PI_BIN: piBin,
          TOPIARY_GH_BIN: ghBin,
          FAKE_GH_DIR: ghDir,
          TOPIARY_WT_BIN: "",
          TOPIARY_METRICS: "1",
          // Prints the same for the list and for one loop, whatever arguments follow.
          TOPIARY_LOOPS_COMMAND: "node -p process.env.LOOP_FACTS",
          LOOP_FACTS: JSON.stringify({
            loops: [],
            name: "tidy",
            about: "",
            schedule: "daily",
            zone: "UTC",
            paused: false,
            stopped: [],
            restarts: true,
            answers: "",
            ends: "",
            instructions: { path: "", text: "", hash: "", published: "" },
            limits: { path: "", text: "" },
            runs: [{ at: "2026-12-01T03:00:00Z", half: "", summary: "" }],
          }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    stops.push(() => stop(child, true));
    let output = "";
    // The server's log line says it is listening and names the port it took.
    await new Promise<void>((resolve, reject) => {
      child.stdout?.on("data", (chunk) => {
        output += chunk.toString();
        if (/listening on http/.test(output)) resolve();
      });
      child.stderr?.on("data", (chunk) => {
        output += chunk.toString();
      });
      child.once("exit", () =>
        reject(new Error(`Server exited before it started: ${output}`)),
      );
    });
    const port = /listening on http:\/\/[^:]+:(\d+)/.exec(output)?.[1];
    assert.ok(port, output);
    const base = `http://127.0.0.1:${port}`;

    const answered = new Map<Key, number[]>();
    type Call = {
      params?: Record<string, string>;
      query?: string;
      json?: unknown;
      raw?: { body: Blob | string; type: string };
    };
    /** Calls one route of the contract and checks the answer against the schema declared for its status. */
    async function hit(
      key: Key,
      call: Call = {},
      expected?: number,
    ): Promise<any> {
      const [method, pattern] = key.split(" ");
      const path = pattern.replace(/:(\w+)/g, (_, name: string) => {
        const value = call.params?.[name];
        if (value === undefined) throw new Error(`${key} needs :${name}`);
        return encodeURIComponent(value);
      });
      const body = call.raw
        ? { headers: { "Content-Type": call.raw.type }, body: call.raw.body }
        : call.json === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(call.json),
            };
      const response = await fetch(base + path + (call.query ?? ""), {
        method,
        ...body,
      });
      answered.set(key, [...(answered.get(key) ?? []), response.status]);
      const where = `${key} answered ${response.status}`;
      if (expected !== undefined && response.status !== expected)
        assert.fail(`${where}, expected ${expected}: ${await response.text()}`);
      if (response.status >= 400)
        return check(apiError, await response.json(), where);
      const declared = (api[key] as Endpoint).responses[response.status];
      assert.ok(declared, `${where}, a status the contract does not declare`);
      if (!isMedia(declared))
        return check(declared, await response.json(), where);
      const type = mediaType(response);
      assert.ok(
        declared.media.includes(type),
        `${where} with ${type}, not one of ${declared.media.join(", ")}`,
      );
      return { type, bytes: Buffer.from(await response.arrayBuffer()) };
    }
    function check(schema: z.ZodType, value: unknown, where: string) {
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        assert.fail(
          `${where} with a body its schema refuses:\n${z.prettifyError(parsed.error)}\n${JSON.stringify(value).slice(0, 2000)}`,
        );
      return value;
    }
    /** Reads a route without counting it, for waiting on a card's state. */
    const peek = async (path: string) =>
      (await fetch(base + path)).json() as Promise<any>;
    /** Waits until a card's latest run reached Review and nothing else is working on it. */
    async function reviewed(board: string, card: string, attempts: number) {
      while (true) {
        const [cards, runs] = await Promise.all([
          peek(`/api/boards/${board}/cards`),
          peek(`/api/boards/${board}/cards/${card}/runs`),
        ]);
        const item = cards.find((entry: { id: string }) => entry.id === card);
        if (
          runs.length === attempts &&
          runs[0].status === "review" &&
          item.status === "review" &&
          item.reviewWait === null
        )
          return runs[0];
        if (runs[0]?.status === "failed" || item.status === "failed")
          throw new Error(
            `Card ${card} failed: ${JSON.stringify(runs[0])}\n${output}`,
          );
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    // Server-wide routes. Metrics come as Prometheus text.
    const metrics = await hit("GET /metrics", {}, 200);
    assert.equal(metrics.type, "text/plain; version=0.0.4");
    assert.match(
      metrics.bytes.toString("utf8"),
      /^# TYPE topiary_info gauge$/m,
    );
    await hit("GET /api/status", {}, 200);
    await hit("GET /api/push/key", {}, 200);
    const subscription = {
      endpoint: "https://push.example/contract",
      keys: { p256dh: "k", auth: "a" },
    };
    await hit("POST /api/push/subscriptions", { json: subscription }, 201);
    await hit(
      "DELETE /api/push/subscriptions",
      { json: { endpoint: subscription.endpoint } },
      200,
    );
    await hit("POST /api/update", {}, 202);
    await hit("GET /api/logs", { query: "?after=0" }, 200);
    await hit("GET /api/settings", {}, 200);
    await hit("PATCH /api/settings", { json: { confirmRunStart: false } }, 200);
    await hit("POST /api/telemetry/doctor", { json: { checks: [] } }, 202);
    await hit("GET /api/doctor", {}, 200);
    await hit("GET /api/models", {}, 200);
    await hit(
      "GET /api/path-suggestions",
      { query: `?path=${encodeURIComponent(home + "/")}` },
      200,
    );
    await hit(
      "GET /api/repository-root",
      { query: `?path=${encodeURIComponent(repos.local)}` },
      200,
    );

    // Boards: a local one, a GitHub one and one to rename and remove.
    const L = (
      await hit("POST /api/boards", { json: { repo: repos.local } }, 201)
    ).id as string;
    const G = (await hit("POST /api/boards", { json: { repo: github } }, 201))
      .id as string;
    const R = (
      await hit("POST /api/boards", { json: { repo: repos.renamed } }, 201)
    ).id as string;
    // A body that fails its schema answers 400 with Zod's issues, which the shared error schema describes.
    const invalid = await hit(
      "POST /api/boards/:board/cards",
      { params: { board: L }, json: { title: 5, body: "" } },
      400,
    );
    assert.deepEqual(
      invalid.issues?.[0]?.path,
      ["title"],
      JSON.stringify(invalid),
    );
    // The agent reviewer starts on a 5-second timer; with it off, a run's card is the person's turn as soon as it reaches Review.
    for (const board of [L, G])
      await hit(
        "PATCH /api/boards/:board/settings",
        { params: { board }, json: { autoReviewEnabled: false } },
        200,
      );
    await hit(
      "PATCH /api/boards/:board/settings",
      {
        params: { board: G },
        json: { remoteUrl: "https://github.com/example/contract" },
      },
      200,
    );
    await hit(
      "PATCH /api/boards/:board/settings",
      { params: { board: G }, json: { integration: "github-pr" } },
      200,
    );
    await hit(
      "PATCH /api/boards/:board",
      { params: { board: R }, json: { repo: repos["rename-target"] } },
      200,
    );
    await hit("DELETE /api/boards/:board", { params: { board: R } }, 200);
    await hit(
      "POST /api/boards/:board/auto-pickup/reset-limit",
      { params: { board: S } },
      200,
    );
    await hit("POST /api/boards/:board/sync", { params: { board: G } }, 200);
    await hit(
      "GET /api/boards/:board/pull-requests",
      { params: { board: G } },
      200,
    );
    // The merge button posts the board's queue command; main has no queue config, so choose Trunk's.
    await hit(
      "PATCH /api/boards/:board/settings",
      { params: { board: G }, json: { mergeMethod: "trunk" } },
      200,
    );
    await hit(
      "POST /api/boards/:board/pull-requests/:number/merge",
      {
        params: { board: G, number: "7" },
        json: { url: "https://github.com/example/contract/pull/7", method: "trunk", head: "7".repeat(40) },
      },
      200,
    );

    // Cards: a create, its replay under the same key, and settling a lost reply.
    const cards = (board: string) => ({ params: { board } });
    const create = async (board: string, title: string, extra: object = {}) =>
      (
        await hit(
          "POST /api/boards/:board/cards",
          { ...cards(board), json: { title, body: `${title} body`, ...extra } },
          201,
        )
      ).id as string;
    const F = await create(L, "Feature", {
      idempotencyKey: "contract-feature",
    });
    await hit(
      "POST /api/boards/:board/cards",
      {
        ...cards(L),
        json: {
          title: "Feature",
          body: "Feature body",
          idempotencyKey: "contract-feature",
        },
      },
      200,
    );
    await hit(
      "POST /api/boards/:board/resolve-create",
      { ...cards(L), json: { idempotencyKey: "contract-feature" } },
      200,
    );
    const on = (board: string, card: string) => ({ params: { board, card } });
    await hit(
      "PATCH /api/boards/:board/cards/:card",
      { ...on(L, F), json: { title: "Feature", body: "Add a feature file" } },
      200,
    );
    await hit("GET /api/boards/:board/cards/:card/ready-check", on(L, F), 200);
    await hit(
      "POST /api/boards/:board/cards/:card/status",
      { ...on(L, F), json: { status: "ready" } },
      200,
    );
    const firstRun = await hit(
      "POST /api/boards/:board/cards/:card/start",
      on(L, F),
      202,
    );
    assert.equal(firstRun.cardId, F);
    // A second card adds the same file, so it conflicts with main once Feature merges.
    const F2 = await create(L, "Same file", { source: "contract" });
    await hit("POST /api/boards/:board/cards/:card/start", on(L, F2), 202);
    await reviewed(L, F, 1);
    // The conflict scan after Feature merges only visits cards in Review, so the second card must be there first.
    await reviewed(L, F2, 1);

    // Review: the diff, comments and a request for changes, which starts a second attempt.
    const { fingerprint } = await hit(
      "GET /api/boards/:board/cards/:card/review",
      { ...on(L, F), query: "?fingerprint=1" },
      200,
    );
    await hit("GET /api/boards/:board/cards/:card/review", on(L, F), 200);
    const comment = await hit(
      "POST /api/boards/:board/cards/:card/comments",
      {
        ...on(L, F),
        json: { fingerprint, path: "", line: 0, body: "Name it better" },
      },
      201,
    );
    await hit("GET /api/boards/:board/cards/:card/comments", on(L, F), 200);
    await hit(
      "DELETE /api/boards/:board/cards/:card/comments/:comment",
      { params: { board: L, card: F, comment: comment.id } },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/:card/comments",
      {
        ...on(L, F),
        json: { fingerprint, path: "", line: 0, body: "Name it better" },
      },
      201,
    );
    await hit(
      "POST /api/boards/:board/cards/:card/request-changes",
      { ...on(L, F), json: { fingerprint } },
      200,
    );
    await reviewed(L, F, 2);
    await hit("GET /api/boards/:board/cards/:card/runs", on(L, F), 200);
    await hit("GET /api/boards/:board/cards/:card/history", on(L, F), 200);
    await hit("GET /api/boards/:board/cards/:card/auto-review", on(L, F), 200);
    await hit(
      "GET /api/boards/:board/cards/:card/push-progress",
      on(L, F),
      200,
    );
    await hit("GET /api/boards/:board/cards/:card/approval", on(L, F), 200);
    await hit("GET /api/boards/:board/cards/:card/pr-draft", on(L, F), 200);
    await hit("GET /api/boards/:board/cards/:card/discussion", on(L, F), 200);
    await hit(
      "POST /api/boards/:board/cards/:card/discussion",
      { ...on(L, F), json: { message: "Why this name?" } },
      202,
    );
    const current = await hit(
      "GET /api/boards/:board/cards/:card/review",
      { ...on(L, F), query: "?fingerprint=1" },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/:card/approve",
      { ...on(L, F), json: { fingerprint: current.fingerprint } },
      200,
    );
    // With Feature merged, Topiary finds that the second card conflicts with main and starts a run to repair it.
    while (
      (await peek(`/api/boards/${L}/cards`)).find(
        (item: { id: string }) => item.id === F2,
      ).conflictRepairs === 0
    )
      await new Promise((resolve) => setImmediate(resolve));
    await reviewed(L, F2, 2);
    await hit(
      "GET /api/boards/:board/conflicts",
      { params: { board: L } },
      200,
    );
    await hit("DELETE /api/boards/:board/cards/:card/conflict", on(L, F2), 200);
    // Feature merged into local main only: publishing it opens a pull request, and then local main can go back to origin's.
    await hit(
      "PATCH /api/boards/:board/settings",
      {
        params: { board: L },
        json: { remoteUrl: "https://github.com/example/local" },
      },
      200,
    );
    assert.equal(
      (
        await hit(
          "GET /api/boards/:board/local-merges",
          { params: { board: L } },
          200,
        )
      ).cards.length,
      1,
    );
    await hit(
      "PATCH /api/boards/:board/settings",
      { params: { board: L }, json: { integration: "github-pr" } },
      200,
    );
    await hit("POST /api/boards/:board/cards/:card/publish", on(L, F), 200);
    await hit(
      "POST /api/boards/:board/main/reset",
      {
        params: { board: L },
        json: { tip: git(repos.local, "rev-parse", "main") },
      },
      200,
    );
    await hit(
      "PATCH /api/boards/:board/settings",
      { params: { board: L }, json: { integration: "local" } },
      200,
    );

    // The seeded states: a checklist ticked, an approval withdrawn, and an interrupted card resolved once its process ends.
    const [job] = await hit(
      "GET /api/boards/:board/cards/:card/auto-review",
      on(S, HC.id),
      200,
    );
    assert.deepEqual(JSON.parse(job.humanChecks), ["Open it on a phone"]);
    const ticked = await hit(
      "POST /api/boards/:board/cards/:card/human-checks",
      {
        ...on(S, HC.id),
        json: {
          runId: HC.runId,
          revision: job.humanChecksRevision,
          index: 0,
          ticked: true,
        },
      },
      200,
    );
    assert.equal(ticked.humanChecksTicked, "[0]");
    // A tick saved against the list's old revision is a structured conflict: a code the client acts on by reloading.
    const stale = await hit(
      "POST /api/boards/:board/cards/:card/human-checks",
      {
        ...on(S, HC.id),
        json: {
          runId: HC.runId,
          revision: job.humanChecksRevision,
          index: 0,
          ticked: false,
        },
      },
      409,
    );
    assert.equal(stale.code, "checklist_stale");
    await hit("POST /api/boards/:board/cards/:card/withdraw", on(S, W.id), 200);
    // Git cannot finish the snapshot until the same server answers a second request.
    // A synchronous snapshot would deadlock until the clean filter's failure timeout.
    writeFileSync(join(repos.stopped, ".git/info/attributes"), "stopped.txt filter=ping\n");
    git(repos.stopped, "config", "filter.ping.required", "true");
    git(repos.stopped, "config", "filter.ping.clean", `node -e 'fetch("${base}/api/boards",{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)process.exit(1);process.stdin.pipe(process.stdout)})'`);
    const [stopped] = await hit(
      "GET /api/boards/:board/cards/:card/auto-review",
      on(SR, RA),
      200,
    );
    assert.equal(stopped.reviewAgain, true);
    rmSync(join(repos.stopped, ".git/info/attributes"));
    const again = await hit(
      "POST /api/boards/:board/cards/:card/review-again",
      on(SR, RA),
      202,
    );
    assert.equal(again.reviewWait, "agent_review");
    assert.equal(
      (await peek(`/api/boards/${S}/cards`)).find(
        (item: { id: string }) => item.id === I,
      ).status,
      "interrupted",
    );
    await stop(holder);
    await hit(
      "POST /api/boards/:board/cards/:card/resolve",
      { ...on(S, I), json: { acknowledged: true } },
      200,
    );

    // A run that reports a plan and changes nothing: its plan becomes cards, and its findings are accepted.
    const P = await create(L, "PLAN-ME", { source: "contract" });
    await hit("POST /api/boards/:board/cards/:card/start", on(L, P), 202);
    await reviewed(L, P, 1);
    await hit("POST /api/boards/:board/cards/:card/create-plan", on(L, P), 201);
    const planned = await hit(
      "GET /api/boards/:board/cards/:card/review",
      { ...on(L, P), query: "?fingerprint=1" },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/:card/accept-findings",
      { ...on(L, P), json: { fingerprint: planned.fingerprint } },
      200,
    );

    const loop = { params: { loop: "tidy" } };
    await hit("GET /api/loops/:loop", loop, 200);
    await hit("GET /api/loops/:loop", { params: { loop: "--all" } }, 404);
    await hit("POST /api/loops/:loop", { ...loop, json: { action: "pause" } }, 200);
    await hit("POST /api/loops/:loop", { ...loop, json: { action: "delete" } }, 400);

    // A run that blocks until it is stopped, seen meanwhile in the running list, the card lists and the metrics.
    const H = await create(L, "HANG-ME", { source: "contract" });
    await hit("POST /api/boards/:board/cards/:card/start", on(L, H), 202);
    await hit("GET /api/running", {}, 200);
    await hit("GET /api/running/view", {}, 200);
    await hit("GET /api/cards", {}, 200);
    await hit("GET /metrics", {}, 200);
    await hit("POST /api/boards/:board/cards/:card/stop", on(L, H), 202);

    // A GitHub board's reviewed card: its pull request draft.
    const GC = await create(G, "GitHub feature", { source: "contract" });
    await hit("POST /api/boards/:board/cards/:card/start", on(G, GC), 202);
    await reviewed(G, GC, 1);
    const githubReview = await hit(
      "GET /api/boards/:board/cards/:card/review",
      { ...on(G, GC), query: "?fingerprint=1" },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/:card/pr-draft",
      { ...on(G, GC), json: { fingerprint: githubReview.fingerprint } },
      200,
    );
    // A GitHub board reads agentApproved: true as Approve all does, and refuses it: the card isn't agent-approved, and
    // an approved one would still not merge locally. tests/openapi.test.ts relies on this.
    const notApproved = await hit(
      "POST /api/boards/:board/cards/:card/approve",
      { ...on(G, GC), json: { agentApproved: true } },
      400,
    );
    assert.match(notApproved.error, /not agent-approved/);
    assert.equal(
      (await peek(`/api/boards/${G}/cards`)).find(
        (card: { id: string }) => card.id === GC,
      )?.status,
      "review",
    );

    // Dependencies, and a move to Ready that brings the card's dependency along.
    const D1 = await create(L, "Dependency"),
      D2 = await create(L, "Dependent");
    await hit(
      "POST /api/boards/:board/cards/:card/dependencies",
      { ...on(L, D2), json: { dependsOn: D1 } },
      200,
    );
    await hit(
      "GET /api/boards/:board/cards/:card/dependencies",
      on(L, D2),
      200,
    );
    const moved = await hit(
      "POST /api/boards/:board/cards/:card/status",
      { ...on(L, D2), json: { status: "ready", withDependencies: true } },
      200,
    );
    assert.equal(moved.length, 2);
    await hit(
      "DELETE /api/boards/:board/cards/:card/dependencies/:dependency",
      { params: { board: L, card: D2, dependency: D1 } },
      200,
    );
    await hit("DELETE /api/boards/:board/cards/:card/start", on(L, D2), 200);
    await hit(
      "PUT /api/boards/:board/cards/:card/pull-request",
      { ...on(L, D2), json: { url: "" } },
      200,
    );

    // Files: one staged for a new card, and one attached to a card, then read and removed.
    await hit(
      "POST /api/boards/:board/uploads",
      {
        params: { board: L },
        query: "?name=notes.txt",
        raw: { body: "notes", type: "text/plain" },
      },
      201,
    );
    // The same PNG bytes come back with different media types according to the stored upload type.
    for (const [name, bytes, sent, expected] of [
      ["shot.png", png, "image/png", "image/png"],
      ["shot.png", png, "application/octet-stream", "application/octet-stream"],
      ["notes.txt", Buffer.from("notes"), "text/plain", "application/octet-stream"],
    ] as const) {
      const file = await hit(
        "POST /api/boards/:board/cards/:card/attachments",
        { ...on(L, D1), query: `?name=${name}`, raw: { body: new Blob([bytes]), type: sent } },
        201,
      );
      await hit("GET /api/boards/:board/cards/:card/attachments", on(L, D1), 200);
      const params = { board: L, card: D1, attachment: file.id };
      const key = "/api/boards/:board/cards/:card/attachments/:attachment";
      const download = await hit(`GET ${key}`, { params }, 200);
      assert.equal(download.type, expected);
      assert.deepEqual(download.bytes, bytes);
      await hit(`DELETE ${key}`, { params }, 200);
    }

    // Closing, archiving and purging.
    await hit(
      "POST /api/boards/:board/cards/:card/close",
      { ...on(L, D1), json: { reason: "not-needed" } },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/archive",
      { params: { board: L }, json: { cardIds: [D1] } },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/purge-attachments",
      { params: { board: L }, json: { cardIds: [D1] } },
      200,
    );
    await hit(
      "POST /api/boards/:board/cards/unarchive",
      { params: { board: L }, json: { cardIds: [D1] } },
      200,
    );

    // Chats: the event stream carries the live turn first, then each saved message.
    const chat = (
      await hit(
        "POST /api/boards/:board/chats",
        { params: { board: L }, json: {} },
        201,
      )
    ).id as string;
    const C = { params: { board: L, chat } };
    await hit(
      "PATCH /api/boards/:board/chats/:chat",
      { ...C, json: { model: "openai/contract", thinking: "low" } },
      200,
    );
    await hit(
      "POST /api/boards/:board/chats/:chat/view",
      { ...C, json: { viewer: "contract-view", looking: true, revision: 1 } },
      200,
    );
    const stream = new AbortController();
    const events = await fetch(
      `${base}/api/boards/${L}/chats/${chat}/events?viewer=contract-stream`,
      { signal: stream.signal },
    );
    answered.set("GET /api/boards/:board/chats/:chat/events", [events.status]);
    assert.equal(events.status, 200);
    const stream200 = api["GET /api/boards/:board/chats/:chat/events"]
      .responses[200] as Media;
    assert.deepEqual([mediaType(events)], stream200.media);
    const declared = stream200.events!;
    const reader = events.body!.getReader(),
      seen: string[] = [];
    let buffered = "";
    const nextEvent = async (): Promise<{ type: string }> => {
      while (!buffered.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("The event stream ended");
        buffered += Buffer.from(value).toString();
      }
      const [frame] = buffered.split("\n\n", 1);
      buffered = buffered.slice(frame.length + 2);
      const line = frame.split("\n").find((item) => item.startsWith("data: "));
      if (!line) return nextEvent();
      const event = check(
        declared,
        JSON.parse(line.slice(6)),
        "a chat event",
      ) as { type: string };
      seen.push(event.type);
      return event;
    };
    assert.equal((await nextEvent()).type, "live");
    await hit(
      "POST /api/boards/:board/chats/:chat/messages",
      { ...C, json: { message: "What is on the board?" } },
      202,
    );
    // The reply as it is written; then, released, the saved reply and the chat (unread, as this stream is not looking).
    let event: any;
    do event = await nextEvent();
    while (!(event.type === "live" && event.live?.parts.length));
    assert.deepEqual(event.live.parts, [
      { type: "text", text: "The board has " },
    ]);
    (await gateTurn).end("go");
    let reply: any, update: any;
    while (!reply || !update) {
      event = await nextEvent();
      if (event.type === "message" && event.message.role === "agent")
        reply = event.message;
      if (event.type === "chat") update = event.chat;
    }
    stream.abort();
    assert.equal(reply.body, "The board has five cards.");
    assert.equal(update.unread, 1);
    await hit("GET /api/boards/:board/chats", { params: { board: L } }, 200);
    await hit("GET /api/boards/:board/chats/:chat", C, 200);
    await hit("POST /api/boards/:board/chats/:chat/stop", C, 200);
    // A chat image the agent published lives under the data directory, named by its hash.
    const hash = "b".repeat(64);
    mkdirSync(join(data, "chat-sessions", "images", chat), { recursive: true });
    writeFileSync(join(data, "chat-sessions", "images", chat, hash), png);
    const chatImage = await hit(
      "GET /api/boards/:board/chats/:chat/images/:hash",
      { params: { board: L, chat, hash } },
      200,
    );
    assert.equal(chatImage.type, "image/png");
    assert.ok(chatImage.bytes.equals(png));
    const empty = (
      await hit(
        "POST /api/boards/:board/chats",
        { params: { board: L }, json: {} },
        201,
      )
    ).id as string;
    await hit(
      "POST /api/boards/:board/chats/:chat/discard",
      { params: { board: L, chat: empty } },
      200,
    );
    await hit("DELETE /api/boards/:board/chats/:chat", C, 200);

    // The Sandbox tab: a journal, none on a board without a lab, an entry's text and its image.
    const lab = await hit("GET /api/boards/:board/sandbox", { params: { board: L } }, 200);
    assert.deepEqual(lab.entries.map((entry: { title: string }) => entry.title), ["Night one"]);
    assert.equal(lab.skipped.length, 1);
    assert.equal(await hit("GET /api/boards/:board/sandbox", { params: { board: G } }, 200), null);
    const labFile = (path: string, status: number) => hit("GET /api/boards/:board/sandbox/file", { params: { board: L }, query: `?branch=lab/a&path=${path}` }, status);
    assert.match((await labFile("docs/lab/a.md", 200)).bytes.toString(), /^# Night one/);
    const labImage = await labFile("docs/lab/a.png", 200);
    assert.equal(labImage.type, "image/png");
    assert.ok(labImage.bytes.equals(png));
    await labFile("docs/lab/../../README.md", 404);

    // Board-wide reads, now that the boards hold cards, runs and chats.
    const all = await hit("GET /api/boards/:board/cards", cards(L), 200);
    // With a key, the card it made as a contract TaskState.
    const feature = await hit(
      "GET /api/boards/:board/cards",
      { ...cards(L), query: "?key=contract-feature" },
      200,
    );
    assert.equal(feature.cardId, F);
    await hit(
      "GET /api/boards/:board/cards",
      { ...cards(L), query: "?key=no-such-key" },
      404,
    );
    await hit(
      "POST /api/boards/:board/cards-seen",
      {
        params: { board: L },
        json: { cardIds: all.map((item: { id: string }) => item.id) },
      },
      200,
    );
    await hit("GET /api/boards", {}, 200);
    await hit("GET /api/cards", {}, 200);
    const story = await hit("GET /api/runs/:run/story", { params: { run: told.id } }, 200);
    assert.equal(story.run.finishedAt, `${finish}.000Z`);
    assert.deepEqual([story.recorded, story.steps.length, story.steps[0]?.said], [true, 1, "Grow [redacted]"]);
    await hit("GET /api/runs/:run/story", { params: { run: "missing" } }, 404);
    assert.equal((await hit("GET /api/runs/:run/story/:step", { params: { run: told.id, step: "0" } }, 200)).said, "Grow [redacted]");
    await hit("GET /api/runs/:run/story/:step", { params: { run: told.id, step: "99" } }, 404);
    const nursery = await hit("GET /api/nursery", {}, 200);
    await hit("GET /api/nursery/:run", { params: { run: nursery[0].id } }, 200);
    await hit("GET /api/stats", { query: "?days=all" }, 200);
    await hit("GET /api/running", {}, 200);
    await hit("GET /api/running/view", {}, 200);

    // Every route was called, and all but the ones listed above answered a success.
    const missing = Object.keys(api).filter((key) => !answered.has(key as Key));
    assert.deepEqual(missing, [], "Routes the contract test never calls");
    const unsuccessful = Object.keys(api).filter(
      (key) => !answered.get(key as Key)!.some((status) => status < 400),
    );
    assert.deepEqual(unsuccessful, [], "Routes that never answered a success");
    assert.ok(
      readFileSync(join(ghDir, "comments.log"), "utf8").includes(
        "/trunk merge",
      ),
    );
  } finally {
    for (const item of stops.reverse()) await item();
    rmSync(home, { recursive: true, force: true });
  }
});
