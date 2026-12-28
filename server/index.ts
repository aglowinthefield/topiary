import { dataDir as defaultDataDir } from "./data-dir.js";
import { Webhook, legacyWebhookVariables, webhookTarget } from "./webhook.js";
import { readyFlags } from "../src/card-lint.js";
import { command, finishTreeKills, runScope } from "./platform.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError, matchRoute, route, routeTable, runRoute } from "./router.js";
import type { PullRequestMerged } from "../shared/api.js";
import { approveRequest, boardSettingGroup, cardFields, logsAfter, rootedPath, statsRange, suggestedPath, uploadName, uploadType } from "./schemas.js";
import { chmodSync, closeSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { execFile } from "node:child_process";
import { blockingStats, execFileSync } from "./blocking.js";
import { homedir, hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { join, extname, resolve, sep } from "node:path";
import { approvalInProgress, Board, CardChangedError, DrainingError, RunLimitError, StaleChecklistError, type Card } from "./board.js";
import { LifecycleRefusal, queuedRefusal } from "./lifecycle.js";
import { buildStats, parseTime } from "./stats.js";
import { renderMetrics } from "./metrics.js";
import { turboCacheUsage } from "./turbo-summary.js";
import { PoisonedSessionError, Worker } from "./worker.js";
import { Integration, IntegrationConflictError } from "./integration.js";
import { OriginMain } from "./origin-main.js";
import { AutoReview, sendBackReason } from "./auto-review.js";
import { taskState } from "./task-state.js";
import { FinishedWorktrees, restoreWorktree } from "./finished-worktrees.js";
import { AutoPickup } from "./auto-pickup.js";
import { AutoPullRequest } from "./auto-pull-request.js";
import { discuss, discussionPrompt } from "./discuss.js";
import { Chats, writeTopic } from "./chat.js";
import { Sandbox } from "./sandbox.js";
import { Loops } from "./loops.js";
import { chatImagePath, publishChatImages, rasterType, rasterTypes } from "./chat-images.js";
import { draftPullRequest } from "./pr-draft.js";
import { Nursery } from "./nursery.js";
import { runningWork } from "./running.js";
import { runningView } from "../shared/card-state.js";
import { Readiness } from "./readiness.js";
import { createWithUploads, StagedUploads } from "./staged-uploads.js";
import { attachmentPath, attachmentsPrompt, removeAttachmentFiles, removeCardAttachmentFiles, safeFileName, storeUpload, sweepOrphanAttachments } from "./attachments.js";

import { PullRequestFeed } from "./pull-request-feed.js";
import { cardHistory } from "./card-history.js";
import { GitHub, GitHubSync, StaleMergeError, detectGithubIntegration, mergeMethodOf, mergePullRequest } from "./github.js";
import { githubRepo } from "./github-url.js";
import { acquireLock } from "./lock.js";
import { parseDiff } from "../src/diff-lines.js";
import { parseModelList, piModelArgs, validateAgentModels } from "../shared/agent-models.js";
import { LogBuffer } from "./logs.js";
import { Updates, installScript, promoteStagedUi, updateChannel } from "./updates.js";
import { PushNotifications } from "./push.js";
import { Telemetry, doctorCheck, errorType, runOutcome } from "./telemetry.js";
import { machineChecks, sharedRun } from "./doctor.js";
import { addEnvSecrets, addWebhookSecret, redactSessionText, redactValue } from "./secrets.js";

// Secret values in this environment are hidden from logs, stored transcripts and PR bodies. Agents, hooks and every
// other child inherit this environment, and none of them needs the webhook, so the legacy webhook variables leave the
// environment here.
const legacyWebhooks: Record<string, string | undefined> = Object.fromEntries(legacyWebhookVariables.map(name => [name, process.env[name]]));
for (const name of legacyWebhookVariables) delete process.env[name];
addEnvSecrets();
for (const url of Object.values(legacyWebhooks)) addWebhookSecret(url);

// The Logs view reads this process's console output from here.
const logs = new LogBuffer();
logs.captureConsole();
// The setup screen's checks. Requests share one run, since each run starts Pi and gh.
const doctorChecks = sharedRun(() => machineChecks(process.env, board.listBoards()));

const dataDir = defaultDataDir();
logs.persist(join(dataDir, "logs", "topiary.log"));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
chmodSync(dataDir, 0o700);
// Exclusive ownership of the local board; a lock left by a dead server is taken over.
const lockPath = join(dataDir, "server.lock");
const lock = acquireLock(lockPath);
if (promoteStagedUi(process.cwd())) console.log("Serving the UI built by the last update.");
let board: Board;
try { board = new Board(join(dataDir, "topiary.sqlite")); board.recoverAutoReviews(); board.fileConflictHotspots(); sweepOrphanAttachments(dataDir, board.allAttachmentKeys()); }
catch (error) { closeSync(lock); unlinkSync(lockPath); throw error; }
// A relative path in a binary setting is one from where the server started, as with TOPIARY_DATA_DIR (dataDir); agents,
// hooks and gh run elsewhere. A bare name still resolves from PATH.
const binSetting = (value: string) => /[\\/]/.test(value) ? resolve(value) : value;
const piBin = binSetting(process.env.TOPIARY_PI_BIN ?? "pi");
const wtBin = binSetting(process.env.TOPIARY_WT_BIN ?? "wt");
const staged = new StagedUploads(join(dataDir, "attachments", "uploads"));
// An upload nobody claims within a day was abandoned (its dialog closed). This frees its disk without waiting for a restart.
setInterval(() => staged.expire(), 3_600_000).unref();
/** Cards whose discussion reply is being written; one at a time per card. */
const discussing = new Set<string>();
// Worktrunk hooks run in new card worktrees when `wt` is installed. Set TOPIARY_WT_BIN="" to turn them off.
const port = Number(process.env.TOPIARY_PORT ?? 4317);
const bindHost = process.env.TOPIARY_HOST || "127.0.0.1";
// The chat agent drives the board through topiary, so it needs an address this server answers on.
const cliHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
const agentUrl = (to: number) => `http://${cliHost.includes(":") ? `[${cliHost}]` : cliHost}:${to}`;
// Agents read these when they start, so with TOPIARY_PORT=0 the bound port replaces 0 once the server listens.
const chatEnv = { ...process.env, TOPIARY_URL: agentUrl(port), TOPIARY_ALLOW_REMOTE: "1" };
const workEnv = { TOPIARY_URL: agentUrl(port), TOPIARY_ALLOW_REMOTE: "1" };
const chats = new Chats(board, {
  piBin, sessionDir: join(dataDir, "chat-sessions"), cli: `node ${join(import.meta.dirname, "..", "scripts", "topiary.mjs")}`,
  env: chatEnv,
  // Started only with a chat message, which a drain refuses; one already running counts toward the drain.
  topic: (repoBoard, message) => drained(writeTopic(piBin, repoBoard.repo, piModelArgs(board.agentModelFor(repoBoard.repo, "draft")), message)),
});
// Work agents save screenshots and other evidence as card attachments through the CLI, which finds this server through its environment.
const worker = new Worker(board, dataDir, piBin, wtBin, {
  cli: join(import.meta.dirname, "..", "scripts", "topiary.mjs"),
  env: workEnv,
});
worker.scope = runScope();
const integration = new Integration(board, dataDir);
integration.startHookFix = (op, hook) => worker.finishHookFailure(op, hook);
// A local card that conflicts with main (at Approve, or after another card merges) goes to Pi unattended, like a PR's conflict.
integration.startConflictRepair = (card, why) => worker.start(card, { kind: "conflict-repair", why });
// github-pr boards: the PR draft and the repository's hooks run when a run reaches Review, so Approve only pushes.
const readiness = new Readiness(board, integration, {
  draft: (card, run, onProgress, signal) => draftPullRequest({ card, run, worktree: run.worktree!, diff: chars => integration.draftDiff(card, chars), owner: githubRepo(board.boardForRepo(card.repo)?.remoteUrl)?.split("/")[0], folderFiles: (repo, ref) => github.folderFiles(repo, ref), piBin,
    models: piModelArgs(board.agentModelFor(card.repo, "draft")), onProgress, signal }),
  sendBack: (_card, error, op) => worker.finishHookFailure(op, "sha" in error
    ? { source: "push", sha: error.sha, output: error.output }
    : { source: "commit", sha: "", output: error.output }),
});
/** Approve's push on a github-pr board: skips the pre-push hook for a commit that passed it at Review. */
const openPullRequest = (card: Card, fingerprint: string, draft?: { title: string; body: string }, pushedBy?: "operator" | "ci-fix" | "agent-review" | "auto-pull-request", handoff?: string) =>
  integration.openPullRequest(card, fingerprint, github, draft, pushedBy, () => readiness.passedCommit(card.id), handoff);
board.onRun((event, run) => {
  if (event === "started") readiness.cancel(run.cardId);
  if (event === "finished" && run.worktree && board.boardForRepo(board.getCard(run.cardId)?.repo ?? "")?.sharedCaches.includes("turbo")) {
    const usage = turboCacheUsage(run.worktree, Date.parse(run.startedAt));
    if (usage) board.recordCacheUsage(run.id, usage);
  }
  const card = event === "finished" && run.status === "review" ? board.getCard(run.cardId) : undefined;
  if (card) integration.recordChangedFiles(card);
  if (card) setImmediate(() => readiness.prepare(board.getCard(card.id) ?? card));
});
// Review cards whose readiness a restart interrupted, or that reached Review before Topiary prepared it.
setImmediate(() => { for (const card of board.listCards().filter(item => item.status === "review")) readiness.prepare(card); });
// Runs that reached Review before the count was kept; one at a time so a big backlog does not hold the server up.
void (async () => {
  for (const card of board.listCards().filter(item => item.status === "review" && board.listRuns(item.id)[0]?.changedFiles === null)) {
    integration.recordChangedFiles(card);
    await new Promise(resolve => setImmediate(resolve));
  }
})();
/** Drafts a pull request title and body like the Approve dialog does. Takes minutes; callers recheck the card afterwards. */
async function draftForPullRequest(card: Card, fingerprint: string, lead: string): Promise<{ title: string; body: string }> {
  const run = board.listRuns(card.id)[0];
  if (!run?.worktree || integration.reviewFingerprint(card) !== fingerprint) throw new Error("Work changed before the pull request could be drafted");
  const draft = await readiness.pushDraft(card);
  if (draft.problem) throw new Error(`${lead}: ${draft.problem}. Use Open PR on the card`);
  return draft;
}
/** Automatic pushes in progress, by card, with when each started, for `topiary running`. */
const pushing = new Map<string, number>();
async function pushDrafted(card: Card, fingerprint: string, draft: { title: string; body: string }, pushedBy: "agent-review" | "auto-pull-request", handoff?: string): Promise<Card> {
  pushing.set(card.id, Date.now());
  try {
    const opened = await openPullRequest(card, fingerprint, draft, pushedBy, handoff);
    void githubSync.syncBoard(board.boardForRepo(card.repo)!.id);
    return opened;
  } finally { pushing.delete(card.id); }
}
// On a github-pr board an agent approval opens the PR (drafted like the Approve dialog's), and the card waits on GitHub.
const autoReview = new AutoReview(board, integration, piBin, card => worker.startWhenFree(card, { kind: "send-back", why: sendBackReason }),
  async (card, fingerprint) => {
    const draft = await draftForPullRequest(card, fingerprint, "Agent approved, but the pull request draft needs a person");
    // Drafting can take minutes; turning auto-review off meanwhile still stops the push, and a link to an external PR does too.
    const fresh = board.getCard(card.id);
    if (!board.boardForRepo(card.repo)?.autoReviewEnabled) throw new Error("Auto-review was disabled or its settings changed");
    if (!fresh || fresh.status !== "review" || fresh.prOverrideUrl) throw new Error("The card changed or was linked to a pull request during drafting");
    return pushDrafted(fresh, fingerprint, draft, "agent-review");
  });
// A github-pr board can open each card's pull request as soon as its run reaches Review. With auto-review on, it waits
// for the agent reviewer and then opens a draft for a card the reviewer left to a person.
const autoPullRequest = new AutoPullRequest(board, card => integration.reviewFingerprint(card),
  (card, fingerprint) => draftForPullRequest(card, fingerprint, "The pull request draft needs a person"),
  (card, fingerprint, draft, handoff) => pushDrafted(card, fingerprint, draft, "auto-pull-request", handoff));
// Local boards: whether each Done card's merge is on origin/main, read from the last fetch.
const originMain = new OriginMain(board);
const autoPickup = new AutoPickup(board, worker);
const finishedWorktrees = new FinishedWorktrees(board, dataDir);
// Only a hosted server (npm start) updates itself. Under the dev supervisor the checkout is someone's working copy.
// What this process is running: package.json's version plus the commit it started on (null outside a git checkout).
const version = (() => {
  let packageVersion = "unknown", commit: string | null = null, date: string | null = null;
  try { packageVersion = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version ?? packageVersion; } catch { /* keep unknown */ }
  try { [commit, date] = execFileSync("index.version.log", "git", ["-C", process.cwd(), "log", "-1", "--format=%h%x09%cI"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\t"); } catch { /* not a checkout */ }
  return { version: packageVersion, commit, date };
})();
// Usage telemetry is off unless TOPIARY_TELEMETRY_ENDPOINT is set and the operator turns it on in Settings. See docs/telemetry.md.
const telemetry = new Telemetry({ endpoint: process.env.TOPIARY_TELEMETRY_ENDPOINT, enabled: () => board.getSettings().telemetryEnabled, dataDir, version: version.version });
board.onRun((event, run) => {
  if (event === "started") { telemetry.count("topiary.runs.started"); return; }
  const outcome = runOutcome(run);
  if (outcome) telemetry.count(outcome);
});
integration.onDelivered = kind => telemetry.count(kind === "merge" ? "topiary.merges" : "topiary.pull_requests.opened");
const updates = process.send ? null : new Updates(process.cwd(), updateChannel(process.env.TOPIARY_UPDATE_CHANNEL), installScript(process.cwd()), () => startDrain(() => shutdown("SIGTERM")));
let updateTimer: NodeJS.Timeout | undefined;
// Browser notifications through Web Push, for browsers that turned them on in Settings. See server/push.ts.
const push = new PushNotifications(board, board.sqlite, dataDir);
// github-pr boards: `gh` resolves from PATH unless TOPIARY_GH_BIN names it. TOPIARY_GITHUB_SYNC_MS sets the per-board interval.
const github = new GitHub(binSetting(process.env.TOPIARY_GH_BIN || "gh"));
const pullFeed = new PullRequestFeed(board, github);
const sandbox = new Sandbox();
const loops = new Loops(process.env.TOPIARY_LOOPS_COMMAND);
const githubSync = new GitHubSync(board, dataDir, github, wtBin, Number(process.env.TOPIARY_GITHUB_SYNC_MS) || 60_000,
  (card, feedback) => worker.start(card, { kind: "rework", why: feedback?.source === "comment" ? "to make the changes requested on the pull request" : "to fix failing CI on the pull request", feedback }),
  // A CI fix's push counts toward a restart drain. Once one has begun no push starts, and the sync leaves the card for
  // the next server's, which pushes it.
  card => draining.on ? Promise.resolve() : drained(openPullRequest(card, integration.reviewFingerprint(card), undefined, "ci-fix")));
githubSync.onMerged = cardId => integration.updateDependents(cardId);
githubSync.onMainMoved = repo => integration.mainMoved(repo);
/** The machine-wide agent limit in force and how many agents run now, for Settings and the CLI. */
const agentSlots = () => { const { limit, active } = board.machineCapacity(); return { activeAgentsLimit: limit, activeAgents: active }; };
// Posts a message to the Settings webhook, or a legacy variable's, when a run finishes.
new Webhook(board, () => webhookTarget(board.getSettings(), legacyWebhooks));
for (const name of legacyWebhookVariables) if (legacyWebhooks[name]) console.warn(`${name} is deprecated and goes away in the next release. Paste the URL into Settings > Webhook with the Discord format instead.`);
// Remote hosting: TOPIARY_HOST sets the bind address; TOPIARY_ALLOWED_HOSTS lists extra hostnames (no port) accepted in Host and Origin.
const extraHosts = (process.env.TOPIARY_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
// Listing models can take seconds (Pi may refresh provider catalogs), so successes are cached
// and concurrent requests share one child. Failures are not cached; the UI just offers no suggestions.
let modelCache: { models: string[]; at: number } | undefined, modelRequest: Promise<{ models: string[]; error?: string }> | undefined;
function listModels(): Promise<{ models: string[]; error?: string }> {
  if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return Promise.resolve({ models: modelCache.models });
  return modelRequest ??= new Promise<{ models: string[]; error?: string }>(resolve => {
    execFile(...command(piBin, ["--list-models"]), { timeout: 20_000, maxBuffer: 4_000_000, encoding: "utf8" }, (error, stdout) => {
      modelRequest = undefined;
      if (error) { resolve({ models: [], error: `Could not list Pi models: ${error.killed ? "timed out" : error.message.split("\n")[0].slice(0, 300)}` }); return; }
      modelCache = { models: parseModelList(stdout), at: Date.now() };
      resolve({ models: modelCache.models });
    });
  });
}
/** Every error response is counted here, once: a caught exception by its class name, an explicit one by its status. */
function send(res: ServerResponse, status: number, payload: unknown, errorClass?: string) {
  if (status >= 400) telemetry.count("topiary.server.errors", { "error.type": errorClass ?? `Http${status}` });
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(payload));
}
/** The file name (?name=) and media type (Content-Type) of a raw upload. */
function uploadMeta(req: IncomingMessage) {
  const name = uploadName(new URL(req.url ?? "/", "http://localhost").searchParams.get("name"));
  return { name: safeFileName(name), type: uploadType(req.headers["content-type"]) };
}
function repoRoot(value: unknown) {
  const { input, path } = rootedPath(value);
  let root: string;
  try {
    root = realpathSync.native(path);
    const gitRoot = execFileSync("index.repoRoot.rev-parse", "git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (realpathSync.native(gitRoot) !== root) throw new Error("Not a Git repository root");
  } catch { throw new Error(`Repository path is not an existing Git repository root: ${input}`); }
  return root;
}
function extraOrigin(origin: string): boolean {
  try { const u = new URL(origin); return (u.protocol === "http:" || u.protocol === "https:") && extraHosts.includes(u.hostname.toLowerCase()); } catch { return false; }
}
/** The board a route names, or 404. */
function boardOf(id: string) {
  const item = board.getBoard(id);
  if (!item) throw new HttpError(404, "Board not found");
  return item;
}
/** The run a route names, or 404. */
function runOf(id: string) {
  const item = board.getRun(id);
  if (!item) throw new HttpError(404, "Run not found");
  return item;
}
/** The card a route names on its board, or 404. A card's attachments, comments and dependencies answer the card's 404 for a missing board too. */
function cardOf(params: { board: string; card: string }, boardMissing = "Board not found") {
  const repoBoard = board.getBoard(params.board), item = board.getCard(params.card);
  if (!repoBoard) throw new HttpError(404, boardMissing);
  if (!item || item.repo !== repoBoard.repo) throw new HttpError(404, "Card not found on this board");
  return { repoBoard, item };
}
function chatOf(params: { board: string; chat: string }) {
  const repoBoard = boardOf(params.board), chat = board.getChat(params.chat);
  if (!chat || chat.boardId !== repoBoard.id) throw new HttpError(404, "Chat not found on this board");
  return { repoBoard, chat };
}
function attachmentOf(params: { board: string; card: string; attachment: string }) {
  const { item } = cardOf(params, "Card not found on this board"), attachment = board.getAttachment(item.id, params.attachment);
  if (!attachment) throw new HttpError(404, "Attachment not found");
  return attachment;
}
/** Every visible board's cards, as Today lists them: removed boards and archived cards stay out. */
function visibleCards(boards = board.listBoards()) {
  const repos = new Set(boards.map(item => item.repo));
  return board.listCards().filter(card => repos.has(card.repo) && card.status !== "archived");
}
/** The scheduler's work on every board: what runs now and what waits for a slot. */
const nursery = new Nursery(board.sqlite);
const running = () => runningWork(board, { runs: worker.activeRuns(), reviews: autoReview.inProgress, drafts: readiness.drafts(), opening: autoPullRequest.inProgress, pushing });
/** Title, body and an optional priority, as a card create or edit takes them. */
function cardInput({ title, body: text, priority }: z.output<typeof cardFields>) {
  return { title, body: text, ...(priority !== undefined ? { priority } : {}) };
}

// Every route in the API contract (server/contract.ts) with its handler. A path that matches no entry answers 404.
const routes = routeTable([
  // Prometheus metrics for the operator's own monitoring; off unless TOPIARY_METRICS=1. See docs/metrics.md.
  route("GET", "/metrics", { disabled: () => process.env.TOPIARY_METRICS === "1" ? undefined : "Metrics are off. Set TOPIARY_METRICS=1 to serve them." }, ({ res }) => {
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
    const work = [...board.runsGoingNow(worker.activeRunIds), ...autoReview.activeWork, ...readiness.activeWork];
    res.end(renderMetrics(board.statsInput(), { runs: worker.activeCount, reviews: autoReview.activeCount, pullRequests: autoPullRequest.activeCount, work }, version.version, blockingStats()));
  }),
  route("GET", "/api/status", {}, ({ res }) => {
    // The cards behind the runs still going, so the update notice can say what it is waiting for.
    const cardIds = new Set<string>();
    if (draining.on) {
      for (const runId of worker.activeRunIds) { const run = board.getRun(runId); if (run) cardIds.add(run.cardId); }
      for (const cardId of autoReview.activeCardIds) cardIds.add(cardId);
    }
    const cards = [...cardIds].flatMap(id => { const card = board.getCard(id); return card ? [{ id: card.id, title: card.title, repo: card.repo }] : []; });
    send(res, 200, { hostname: hostname().split(".")[0], ...agentSlots(), draining: draining.on, activeRuns: drainCount(), cards, updates: updates?.state ?? null, ...version });
  }),
  route("GET", "/api/push/key", {}, ({ res }) => send(res, 200, { publicKey: push.publicKey() })),
  route("POST", "/api/push/subscriptions", {}, async ({ res, body }) => { push.subscribe(await body()); send(res, 201, { ok: true }); }),
  route("DELETE", "/api/push/subscriptions", {}, async ({ res, body }) => { push.unsubscribe((await body()).endpoint); send(res, 200, { ok: true }); }),
  route("POST", "/api/update", {}, ({ res }) => {
    if (!updates) throw new Error("Only a server started with npm start installs updates");
    void updates.apply();
    send(res, 202, updates.state);
  }),
  route("GET", "/api/logs", {}, ({ res, query }) => {
    send(res, 200, { startedAt: logs.startedAt, entries: logs.since(logsAfter(query.get("after"))) });
  }),
  // telemetryAvailable is false without an endpoint, and then the UI hides the toggle.
  route("GET", "/api/settings", {}, ({ res }) => send(res, 200, { ...board.getSettings(), telemetryAvailable: telemetry.available, ...agentSlots() })),
  route("PATCH", "/api/settings", {}, async ({ res, body }) => {
    const input = await body();
    // Turning it off forgets what was gathered, so turning it on again starts from zero.
    if (input.telemetryEnabled === false) telemetry.discard();
    if (input.telemetryEnabled === true && !telemetry.available) throw new Error("Telemetry needs TOPIARY_TELEMETRY_ENDPOINT to be set");
    // validateAgentModels fills the phases the request left out, as Board stores every phase.
    const { agentModels, ...rest } = input;
    if (rest.webhookUrl && rest.webhookUrl !== board.getSettings().webhookUrl) await worker.prepareWebhook(rest.webhookUrl);
    send(res, 200, { ...board.updateSettings({ ...rest, agentModels: agentModels && validateAgentModels(agentModels) }), telemetryAvailable: telemetry.available, ...agentSlots() });
  }),
  // `topiary doctor` runs in another process, so it reports its failed check names here. Unknown names are ignored.
  route("POST", "/api/telemetry/doctor", {}, async ({ res, body }) => {
    const { checks } = await body();
    if (Array.isArray(checks)) for (const name of checks.slice(0, 50)) { const check = doctorCheck(name); if (check) telemetry.count("topiary.doctor.failures", { "doctor.check": check }); }
    send(res, 202, { ok: true });
  }),
  // The setup screen's checks: the tools and data directory on this server's machine, with a fix for each failure.
  route("GET", "/api/doctor", {}, async ({ res }) => send(res, 200, await doctorChecks())),
  route("GET", "/api/models", {}, async ({ res }) => send(res, 200, await listModels())),
  route("GET", "/api/path-suggestions", {}, ({ res, query }) => {
    const input = suggestedPath(query.get("path"));
    if (!/^(\/|~[\\/]|[A-Za-z]:[\\/])/.test(input)) { send(res, 200, []); return; }
    const slash = Math.max(input.lastIndexOf("/"), process.platform === "win32" ? input.lastIndexOf("\\") : -1);
    const separator = input[slash];
    const parent = input.slice(0, slash + 1);
    const prefix = input.slice(slash + 1);
    const directory = /^~[\\/]/.test(parent) ? join(homedir(), parent.slice(2)) : parent;
    let suggestions: string[] = [];
    try {
      suggestions = readdirSync(directory, { withFileTypes: true })
        .filter(entry => {
          if (!entry.name.startsWith(prefix) || (!prefix.startsWith(".") && entry.name.startsWith("."))) return false;
          if (entry.isDirectory()) return true;
          try { return entry.isSymbolicLink() && statSync(join(directory, entry.name)).isDirectory(); }
          catch { return false; }
        })
        .map(entry => parent + entry.name + separator)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 20);
    } catch { /* Missing or unreadable directories have no suggestions. */ }
    send(res, 200, suggestions);
  }),
  route("GET", "/api/repository-root", {}, ({ res, query }) => {
    const root = repoRoot(query.get("path"));
    // Card worktrees start from HEAD, so the UI refuses a repository with no commit yet and says how to make one.
    let hasCommit = true;
    try { execFileSync("index.repo-check.rev-parse", "git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: "ignore" }); } catch { hasCommit = false; }
    send(res, 200, { root, hasCommit });
  }),
  route("GET", "/api/boards", {}, ({ res }) => {
    const counts = board.cardCounts(), fresh = board.newCardCounts(), unread = board.chatUnreadCounts();
    send(res, 200, board.listBoards().map(item => ({ ...item, cardCounts: counts[item.repo] ?? {}, newCards: fresh[item.repo] ?? 0, chatUnread: unread[item.id] ?? 0 })));
  }),
  route("POST", "/api/boards", {}, async ({ res, body }) => {
    const root = repoRoot((await body()).repo);
    if (board.listBoards().some(item => item.repo === root)) throw new Error("Repository already has a board");
    const added = board.addRepo(root);
    send(res, 201, (await detectGithubIntegration(board, added.id, github, true)) ?? added);
  }),
  route("GET", "/api/cards", {}, ({ res }) => { send(res, 200, worker.withLive(visibleCards())); }),
  route("GET", "/api/nursery", {}, async ({ res }) => send(res, 200, await nursery.runs())),
  route("GET", "/api/nursery/:run", {}, async ({ res, params }) => send(res, 200, await nursery.trail(params.run))),
  route("GET", "/api/running", {}, ({ res }) => { send(res, 200, running()); }),
  route("GET", "/api/running/view", {}, ({ res }) => {
    const boards = board.listBoards();
    send(res, 200, { ...runningView(running(), visibleCards(boards), boards), loops: loops.view() });
  }),
  route("GET", "/api/loops/:loop", {}, async ({ res, params }) => send(res, 200, await loops.detail(params.loop))),
  route("POST", "/api/loops/:loop", {}, async ({ res, params, body }) => send(res, 200, await loops.act(params.loop, await body()))),
  route("GET", "/api/stats", {}, ({ res, query }) => {
    const days = statsRange(query.get("days"));
    const repo = query.get("repo");
    const visible = new Set(board.listBoards().map(item => item.repo));
    if (repo && !visible.has(repo)) throw new HttpError(404, "Board not found");
    const input = board.statsInput({ churn: true });
    // Removed boards stay out, like the Today view.
    send(res, 200, buildStats({ runs: input.runs.filter(item => visible.has(item.repo)), reviews: input.reviews.filter(item => visible.has(item.repo)), cards: input.cards.filter(item => visible.has(item.repo)), closes: input.closes.filter(item => visible.has(item.repo)), interventions: input.interventions?.filter(item => visible.has(item.repo)) }, { days, repo }));
  }),
  route("PATCH", "/api/boards/:board", {}, async ({ res, params, body }) => { const item = boardOf(params.board); send(res, 200, board.renameBoard(item.id, repoRoot((await body()).repo))); }),
  route("DELETE", "/api/boards/:board", {}, ({ res, params }) => { board.archiveBoard(boardOf(params.board).id); send(res, 200, { ok: true }); }),
  route("POST", "/api/boards/:board/pull-requests/:number/merge", {}, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    let merged: PullRequestMerged;
    try { merged = await mergePullRequest(board, github, repoBoard, params.number, await body()); }
    catch (error) { throw error instanceof StaleMergeError ? new HttpError(409, error.message) : error; }
    // Whatever happened, the page's next load shows the pull request as it is now.
    finally { await pullFeed.refresh(repoBoard.id).catch(() => {}); }
    send(res, 200, merged);
  }),
  route("GET", "/api/boards/:board/pull-requests", {}, async ({ res, params }) => {
    const repoBoard = boardOf(params.board);
    // Served from the background feed; only the first view of a repository waits for GitHub.
    const stored = pullFeed.get(repoBoard.id);
    if (!stored) await pullFeed.refresh(repoBoard.id);
    else if (Date.now() - stored.at > 15_000) void pullFeed.refresh(repoBoard.id).catch(() => {});
    const pulls = pullFeed.get(repoBoard.id)?.pulls ?? [];
    // Each PR carries the card it belongs to, so the page can link back to the board.
    const cards = board.listCards(repoBoard.repo).filter(card => card.prNumber && card.status !== "archived");
    send(res, 200, pulls.map(pr => {
      const card = cards.find(item => item.prNumber === pr.number);
      return { ...pr, card: card ? { id: card.id, title: card.title, status: card.status, prChecks: card.prChecks ?? null } : null };
    }));
  }),
  route("POST", "/api/boards/:board/auto-pickup/reset-limit", {}, ({ res, params }) => send(res, 200, board.resetAutoPickupLimit(boardOf(params.board).id))),
  route("POST", "/api/boards/:board/sync", {}, async ({ res, params }) => {
    const repoBoard = boardOf(params.board);
    if (repoBoard.integration !== "github-pr") throw new HttpError(400, "Only pull-request boards sync with GitHub");
    await githubSync.syncBoard(repoBoard.id);
    send(res, 200, board.getBoard(repoBoard.id));
  }),
  route("PATCH", "/api/boards/:board/settings", {}, async ({ res, params, body }) => {
    // The schema has already checked that the request names one group of settings, complete and unmixed.
    const repoBoard = boardOf(params.board), input = await body();
    switch (boardSettingGroup(input)) {
      case "runLimits": send(res, 200, board.setRunLimits(repoBoard.id, { timeoutMinutes: input.runTimeoutMinutes, costLimit: input.runCostLimit })); return;
      // Board checks the icon and color again for its other callers.
      case "appearance": send(res, 200, board.setAppearance(repoBoard.id, input.icon!, input.color!)); return;
      case "agentModels": send(res, 200, board.setAgentModels(repoBoard.id, input.agentModels)); return;
      case "integration": {
        const updated = board.setIntegration(repoBoard.id, input.integration);
        if (updated.integration === "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, updated); return;
      }
      case "remoteUrl": {
        const updated = board.setRemoteUrl(repoBoard.id, input.remoteUrl!);
        // A new GitHub remote picks the integration mode from whether its main only accepts pull requests.
        const detected = updated.githubMainProtected === null ? await detectGithubIntegration(board, updated.id, github, true) : updated;
        if (detected?.integration === "github-pr" && repoBoard.integration !== "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, detected ?? updated); return;
      }
      case "pickup": send(res, 200, board.setAutoPickup(repoBoard.id, input.autoPickupEnabled, input.pickupConcurrency, input.pickupDailyLimit, input.pickupCostBudget)); return;
      case "sharedCaches": send(res, 200, board.setSharedCaches(repoBoard.id, input.sharedCaches)); return;
      case "pushMainAfterMerge": send(res, 200, board.setPushMainAfterMerge(repoBoard.id, input.pushMainAfterMerge!)); return;
      case "autoPullRequest":
        if (input.autoPullRequestEnabled && repoBoard.integration !== "github-pr") throw new Error("Automatic pull requests need a board that integrates through GitHub pull requests");
        send(res, 200, board.setAutoPullRequest(repoBoard.id, input.autoPullRequestEnabled!)); return;
      case "autoMerge": send(res, 200, board.setAutoMerge(repoBoard.id, input.autoMergeEnabled!)); return;
      case "mergeMethod": {
        const updated = board.setMergeMethod(repoBoard.id, input.mergeMethod ?? null);
        // Back to detection: read main's config now, so the settings show what it says.
        if (!updated.mergeMethodChosen) await mergeMethodOf(board, github, updated).catch(() => {});
        send(res, 200, board.getBoard(updated.id)); return;
      }
      case "diffLimits": send(res, 200, board.setAutoReviewDiffLimits(repoBoard.id, { maxFiles: input.autoReviewMaxFiles, maxPatchChars: input.autoReviewMaxPatchChars })); return;
      case "staleReviewDays": send(res, 200, board.setStaleReviewDays(repoBoard.id, input.staleReviewDays)); return;
      case "reviewerSendBackLimit": send(res, 200, board.setReviewerSendBackLimit(repoBoard.id, input.reviewerSendBackLimit!)); return;
      case "limits": send(res, 200, board.setLimitsEnabled(repoBoard.id, input.limitsEnabled!)); return;
      case "autoReviewConcurrency": send(res, 200, board.setAutoReviewConcurrency(repoBoard.id, input.autoReviewConcurrency!)); return;
      // Older clients still send the removed verificationCommand alongside; it is ignored.
      case "autoReview": send(res, 200, board.setAutoReview(repoBoard.id, input.autoReviewEnabled!)); return;
    }
  }),
  route("GET", "/api/runs/:run/story", {}, async ({ res, params }) => {
    const run = runOf(params.run), card = board.getCard(run.cardId);
    if (!card) throw new HttpError(404, "Run not found");
    const { id, attempt, status, agent, startedAt, finishedAt, cost, error } = run;
    const { summary } = await nursery.story(run);
    const end = parseTime(finishedAt);
    send(res, 200, { ...redactValue({
      run: { id, attempt, status, agent: redactSessionText(agent), startedAt, finishedAt: end === null ? null : new Date(end).toISOString(),
        cost, error: error && redactSessionText(error) },
      card: { id: card.id, title: redactSessionText(card.title), repo: card.repo, board: board.boardForRepo(card.repo)?.id ?? null },
    }), ...summary });
  }),
  route("GET", "/api/runs/:run/story/:step", {}, async ({ res, params }) => {
    const { detail } = await nursery.story(runOf(params.run), params.step);
    if (!detail) throw new HttpError(404, "Step not found");
    send(res, 200, detail);
  }),
  route("GET", "/api/boards/:board/sandbox", {}, async ({ res, params }) => send(res, 200, await sandbox.journal(boardOf(params.board).repo))),
  route("GET", "/api/boards/:board/sandbox/file", {}, async ({ res, params, query }) => {
    const file = await sandbox.file(boardOf(params.board).repo, query.get("branch") ?? "", query.get("path") ?? "");
    if (!file) throw new HttpError(404, "File not found");
    res.writeHead(200, { "Content-Type": file.type, "Content-Length": file.bytes.length, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Cache-Control": "no-cache" });
    res.end(file.bytes);
  }),
  // Done cards Topiary merged into local main whose work is not on origin/main, offered as "Publish as PR".
  route("GET", "/api/boards/:board/local-merges", {}, async ({ res, params }) => send(res, 200, await integration.localMerges(boardOf(params.board).repo))),
  route("POST", "/api/boards/:board/main/reset", {}, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board), { tip } = await body();
    refuseWhileDraining();
    const main = await drained(integration.resetLocalMain(repoBoard.repo, tip));
    if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
    send(res, 200, { main });
  }),
  // Opening the Kanban view: marks the board's new cards seen and returns their ids for the visit's highlight.
  route("POST", "/api/boards/:board/cards-seen", {}, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    send(res, 200, { cardIds: board.markCardsSeen(repoBoard.id, (await body()).cardIds) });
  }),
  route("GET", "/api/boards/:board/conflicts", {}, ({ res, params }) => send(res, 200, board.listMergeFailures(boardOf(params.board).repo))),
  // A client whose create reply was lost settles that create before it sends an edited draft: { card } is the card the
  // key made, or null once the key is closed, so a late request under it makes no card (409 card_changed).
  route("POST", "/api/boards/:board/resolve-create", {}, async ({ res, params, body }) => {
    const key = (await body()).idempotencyKey ?? null;
    if (key === null) throw new Error("Send the idempotencyKey of the create to settle");
    // Looked up after the body arrives, so a board renamed meanwhile is settled under its new path. An archived board
    // keeps its cards, so it can still answer for one.
    const repoBoard = board.getBoard(params.board, true);
    if (!repoBoard) throw new HttpError(404, "Board not found");
    const card = board.resolveIdempotencyKey(repoBoard.repo, key);
    send(res, 200, { card: card && worker.withLive(originMain.annotate(repoBoard, [card]))[0] });
  }),
  // Files for a card that doesn't exist yet. The new-card dialog uploads them here, then one create claims them by ID,
  // so the card is made with its files in its lane by a single request that its idempotency key makes safe to repeat.
  route("POST", "/api/boards/:board/uploads", {}, async ({ req, res, params }) => {
    const repoBoard = boardOf(params.board), { name, type } = uploadMeta(req), id = randomUUID();
    const size = await storeUpload(req, staged.path(id, name));
    staged.add({ id, repo: repoBoard.repo, name, type, size });
    send(res, 201, { id, name, type, size });
  }),
  // Attachments stream as the raw request body (name in ?name=, type in Content-Type), never through JSON. A work agent's
  // `topiary attach` adds ?run= from TOPIARY_RUN_ID so the Review tab can show that run's own files.
  route("GET", "/api/boards/:board/cards/:card/attachments", {}, ({ res, params }) => send(res, 200, board.listAttachments(cardOf(params, "Card not found on this board").item.id))),
  route("POST", "/api/boards/:board/cards/:card/attachments", {}, async ({ req, res, params, query }) => {
    const { item: card } = cardOf(params, "Card not found on this board");
    const { name: cleanName, type } = uploadMeta(req), id = randomUUID();
    const size = await storeUpload(req, attachmentPath(dataDir, { cardId: card.id, id, name: cleanName }));
    try { send(res, 201, board.addAttachment({ id, cardId: card.id, name: cleanName, type, size, runId: query.get("run") })); }
    catch (error) { removeAttachmentFiles(dataDir, { cardId: card.id, id }); throw error; }
  }),
  route("GET", "/api/boards/:board/cards/:card/attachments/:attachment", {}, ({ res, params }) => {
    const attachment = attachmentOf(params), file = attachmentPath(dataDir, attachment);
    if (!existsSync(file)) throw new HttpError(404, "The attachment's file is missing from disk");
    // Only raster images render inline; anything else (SVG, HTML) downloads so an upload cannot run script on this origin.
    const inline = (rasterTypes as readonly string[]).includes(attachment.type);
    res.writeHead(200, { "Content-Type": inline ? attachment.type : "application/octet-stream", "Content-Length": attachment.size, "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" });
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }),
  route("DELETE", "/api/boards/:board/cards/:card/attachments/:attachment", {}, ({ res, params }) => {
    const attachment = attachmentOf(params);
    board.deleteAttachment(attachment.cardId, attachment.id); removeAttachmentFiles(dataDir, attachment); send(res, 200, { ok: true });
  }),
  route("DELETE", "/api/boards/:board/cards/:card/comments/:comment", {}, ({ res, params }) => { board.deleteReviewComment(cardOf(params, "Card not found on this board").item.id, params.comment); send(res, 200, { ok: true }); }),
  route("DELETE", "/api/boards/:board/cards/:card/dependencies/:dependency", {}, ({ res, params }) => send(res, 200, board.removeDependency(cardOf(params, "Card not found on this board").item.id, params.dependency))),
  route("POST", "/api/boards/:board/cards/archive", {}, async ({ res, params, body }) => send(res, 200, board.setArchived(boardOf(params.board).repo, (await body()).cardIds, true))),
  route("POST", "/api/boards/:board/cards/unarchive", {}, async ({ res, params, body }) => send(res, 200, board.setArchived(boardOf(params.board).repo, (await body()).cardIds, false))),
  route("POST", "/api/boards/:board/cards/purge-attachments", {}, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    const purged = board.purgeAttachments(repoBoard.repo, (await body()).cardIds);
    for (const item of purged) removeCardAttachmentFiles(dataDir, item.cardId);
    send(res, 200, purged);
  }),
  route("GET", "/api/boards/:board/chats/:chat/images/:hash", {}, ({ res, params }) => {
    const chat = board.getChat(params.chat);
    if (!chat || chat.boardId !== params.board || !board.getBoard(params.board)) throw new HttpError(404, "Image not found");
    const file = chatImagePath(join(dataDir, "chat-sessions"), chat.id, params.hash);
    if (!existsSync(file)) throw new HttpError(404, "Image not found");
    const bytes = readFileSync(file), type = rasterType(bytes);
    if (!type) throw new HttpError(404, "Image not found");
    res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=3600" });
    res.end(bytes);
  }),
  route("GET", "/api/boards/:board/chats", {}, ({ res, params }) => send(res, 200, board.listChats(boardOf(params.board).id).map(chat => ({ ...chat, pending: chats.live(chat.id) !== null })))),
  route("POST", "/api/boards/:board/chats", {}, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board), { model, thinking } = await body();
    send(res, 201, model === undefined && thinking === undefined ? board.createChat(repoBoard.id) : board.createChat(repoBoard.id, "", { model, thinking }));
  }),
  route("GET", "/api/boards/:board/chats/:chat", {}, ({ res, params }) => {
    const { repoBoard, chat } = chatOf(params);
    const publish = (text: string) => publishChatImages(text, join(dataDir, "chat-sessions"), chat.id, repoBoard.id, repoBoard.repo);
    const messages = board.listChatMessages(chat.id).map(message => message.role !== "agent" ? message : ({ ...message, body: publish(message.body), parts: message.parts.map(part => part.type === "text" ? { ...part, text: publish(part.text) } : part) }));
    send(res, 200, { chat, messages, live: chats.live(chat.id) });
  }),
  route("DELETE", "/api/boards/:board/chats/:chat", {}, ({ res, params }) => { chats.delete(chatOf(params).chat.id); send(res, 200, { ok: true }); }),
  route("PATCH", "/api/boards/:board/chats/:chat", {}, async ({ res, params, body }) => {
    const { chat } = chatOf(params), { model, thinking } = await body();
    send(res, 200, board.setChatModel(chat.id, { model, thinking }));
  }),
  route("POST", "/api/boards/:board/chats/:chat/messages", {}, async ({ res, params, body }) => {
    const { repoBoard, chat } = chatOf(params), { message } = await body();
    refuseWhileDraining();
    send(res, 202, chats.send(repoBoard, chat.id, message.trim()));
  }),
  // Automatic cleanup of an abandoned empty chat; unlike DELETE it refuses when a message was saved or a reply is running.
  route("POST", "/api/boards/:board/chats/:chat/discard", {}, ({ res, params }) => send(res, 200, { discarded: chats.discardIfEmpty(chatOf(params).chat.id) })),
  route("POST", "/api/boards/:board/chats/:chat/stop", {}, ({ res, params }) => { chats.stop(chatOf(params).chat.id); send(res, 200, { ok: true }); }),
  // A browser view says whether the operator is looking at this chat; looking marks it read.
  route("POST", "/api/boards/:board/chats/:chat/view", {}, async ({ res, params, body }) => {
    const { chat } = chatOf(params), { viewer, looking, revision } = await body();
    // Only a view with an open event stream counts; a late update from a closed one is ignored, and `known`
    // tells the browser to reconnect.
    send(res, 200, { ok: true, known: chats.view(chat.id, viewer, looking, revision) });
  }),
  // Server-sent events: the live reply as it is written, and each message once saved.
  route("GET", "/api/boards/:board/chats/:chat/events", {}, ({ req, res, params, query }) => {
    const chatId = chatOf(params).chat.id;
    // The stream registers its view (an id per stream) and whether it is looking before the browser sees it open,
    // so a turn finishing right after is judged correctly and the view's later updates are accepted. The view ends
    // with the stream.
    const viewer = query.get("viewer"), viewing = viewer && /^[\w-]{1,64}$/.test(viewer) ? viewer : null;
    const write = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const unsubscribe = chats.subscribe(chatId, write), ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.once("close", () => { unsubscribe(); clearInterval(ping); if (viewing) chats.unview(chatId, viewing); });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
    write({ type: "live", live: chats.live(chatId) });
    if (viewing && !res.destroyed) chats.watch(chatId, viewing, query.get("looking") === "1");
  }),
  route("GET", "/api/boards/:board/cards", {}, ({ res, params, query }) => {
    const repoBoard = boardOf(params.board), key = query.get("key");
    if (key === null) return send(res, 200, worker.withLive(originMain.annotate(repoBoard, board.listCards(repoBoard.repo))));
    const state = taskState(board, repoBoard.repo, key);
    if (!state) throw new HttpError(404, `No card on this board has the key ${JSON.stringify(key)}`);
    send(res, 200, state);
  }),
  route("POST", "/api/boards/:board/cards", {}, async ({ res, params, body, check }) => {
    boardOf(params.board);
    const input = await body(), key = input.idempotencyKey ?? null;
    // Looked up again now the body is here: the board may have been renamed or removed while it arrived.
    const target = boardOf(params.board);
    // A repeated key returns the board's existing card unchanged, whatever its status, before the new card's fields are checked.
    const existing = key === null ? undefined : board.getCardByIdempotencyKey(target.repo, key);
    if (existing) { send(res, 200, existing); return; }
    const { dependsOn, triage, uploads: uploadIds } = check("created", input);
    const uploads = staged.take(uploadIds ?? [], target.repo);
    send(res, 201, createWithUploads(board, staged, dataDir, { ...cardInput(input), repo: target.repo, idempotencyKey: key, dependsOn: dependsOn ?? [], origin: input.origin === "ui" ? "ui" : "api", source: input.source, triage }, uploads));
  }),
  route("PATCH", "/api/boards/:board/cards/:card", {}, async ({ res, params, body }) => {
    const { repoBoard, item } = cardOf(params), input = await body();
    send(res, 200, board.updateCard(item.id, { ...cardInput(input), repo: repoBoard.repo, from: input.from, checked: input.checked }));
  }),
  route("GET", "/api/boards/:board/cards/:card/runs", {}, ({ res, params }) => send(res, 200, board.listRunsWithKinds(cardOf(params).item.id))),
  route("GET", "/api/boards/:board/cards/:card/auto-review", {}, async ({ res, params }) => {
    const { item } = cardOf(params), again = (await integration.reviewAgainJob(item))?.runId;
    send(res, 200, board.listAutoReviewJobs(item.id).map(job => ({ ...job, reviewAgain: job.runId === again })));
  }),
  route("POST", "/api/boards/:board/cards/:card/review-again", {}, async ({ res, params }) => send(res, 202, await integration.reviewAgain(cardOf(params).item))),
  route("POST", "/api/boards/:board/cards/:card/human-checks", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params), { runId, revision, index, ticked } = await body();
    send(res, 200, board.tickHumanCheck(item.id, runId, revision, index, ticked));
  }),
  route("GET", "/api/boards/:board/cards/:card/history", {}, ({ res, params }) => { const { item } = cardOf(params); send(res, 200, cardHistory(item, board.listCardEvents(item.id), board.listRuns(item.id), board.listAutoReviewJobs(item.id))); }),
  route("GET", "/api/boards/:board/cards/:card/push-progress", {}, ({ res, params }) => send(res, 200, integration.pushProgress(cardOf(params).item.id))),
  route("GET", "/api/boards/:board/cards/:card/approval", {}, ({ res, params }) => send(res, 200, { pending: board.approvalPending(cardOf(params).item.id) })),
  route("GET", "/api/boards/:board/cards/:card/review", {}, async ({ res, params, query }) => {
    const { item } = cardOf(params);
    if (board.held(item.id)) throw new Error(approvalInProgress);
    // Read before the await: an attempt claimed meanwhile is not the one this diff shows.
    const reviewedRun = board.listRuns(item.id)[0];
    const { files, ...state } = await integration.reviewWithPullRequest(item, !query.has("fingerprint"));
    if (query.has("fingerprint")) { send(res, 200, state); return; }
    if (reviewedRun) board.recordChangedFiles(reviewedRun.id, files.length);
    send(res, 200, { ...state, files });
  }),
  // What the UI shows before a Triage card moves to Ready, for the CLI to print. Advice only: /status never checks it.
  route("GET", "/api/boards/:board/cards/:card/ready-check", {}, ({ res, params }) => send(res, 200, { flags: readyFlags(cardOf(params).item) })),
  route("GET", "/api/boards/:board/cards/:card/dependencies", {}, ({ res, params }) => send(res, 200, board.listDependencies(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/dependencies", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    send(res, 200, board.addDependency(item.id, (await body()).dependsOn));
  }),
  route("GET", "/api/boards/:board/cards/:card/discussion", {}, ({ res, params }) => { const { item } = cardOf(params); send(res, 200, { messages: board.listDiscussion(item.id), pending: discussing.has(item.id) }); }),
  route("POST", "/api/boards/:board/cards/:card/discussion", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id, { message, attachmentIds } = await body();
    if (discussing.has(id)) throw new Error("The agent is still answering the previous message");
    refuseWhileDraining();
    const history = board.listDiscussion(id), run = board.listRuns(id)[0];
    const saved = board.addDiscussionMessage(id, "user", message.trim(), attachmentIds);
    const files = attachmentsPrompt(dataDir, board.listAttachments(id));
    discussing.add(id);
    void drained(discuss({ prompt: discussionPrompt(item, run, history, message.trim() || "(see the attached files)", files), cwd: run?.worktree ?? item.repo, piBin, models: piModelArgs(board.agentModelFor(item.repo, "work")) }))
      .then(reply => board.addDiscussionMessage(id, "agent", reply), error => board.addDiscussionMessage(id, "error", error instanceof Error ? error.message : String(error)))
      .finally(() => discussing.delete(id));
    send(res, 202, saved);
  }),
  route("GET", "/api/boards/:board/cards/:card/comments", {}, ({ res, params }) => send(res, 200, board.listReviewComments(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/comments", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id, input = await body();
    // Refused before the snapshot: it runs `git add`, and Approve may be running this card's clean filters right now.
    if (board.approvalPending(id)) throw new Error(approvalInProgress);
    const diff = integration.review(item);
    if (diff.fingerprint !== input.fingerprint) throw new Error("Work changed since review; refresh the diff before commenting");
    if (input.path === "") { send(res, 201, board.addReviewComment(id, board.listRuns(id)[0].id, diff.fingerprint, "", 0, "context", "", input.body)); return; }
    const line = parseDiff(diff.files.find(file => file.path === input.path)?.patch ?? "")[input.line - 1];
    if (!line || line.kind === "meta") throw new Error("Comment on a code line in the current diff");
    const run = board.listRuns(id)[0];
    send(res, 201, board.addReviewComment(id, run.id, diff.fingerprint, input.path, input.line, line.kind, line.code, input.body, line.newLine ?? line.oldLine ?? null));
  }),
  route("POST", "/api/boards/:board/cards/:card/request-changes", {}, async ({ res, params, body }) => {
    const { fingerprint } = await body();
    const { item } = cardOf(params), id = item.id;
    if (board.approvalPending(id)) throw new Error(approvalInProgress);
    if (integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before requesting changes");
    const comments = board.requestChanges(id, board.listRuns(id)[0].id, fingerprint);
    // Start the next attempt now so the feedback reaches Pi without a separate move to Ready.
    // Same guard as /start: while the pushed PR waits on GitHub, a revision must not run beside it. The comments stay requested for the next run.
    if (item.reviewWait === "github") board.noteCard(id, "Changes are requested, but the pushed pull request is waiting on GitHub, so no new attempt started. Move the card to Ready once the checks finish to send Pi your feedback.");
    // No run starts while a dependency is unfinished (runs/I1); the comments stay requested for the next run.
    else if (item.blocked) board.noteCard(id, "Changes are requested, but this card waits on unfinished cards, so no new attempt started. Move it to Ready to send Pi your feedback; it can start once they are Done.");
    else if (draining.on) board.queueStart(id, "requested-changes");
    else {
      try { await worker.startWhenFree(board.getCard(id)!, { kind: "requested-changes" }); }
      catch (error) {
        // At a run limit the attempt waits for a slot, as automatic work does; AutoPickup starts it once a run finishes.
        if (error instanceof RunLimitError) {
          board.queueStart(id, "requested-changes", { why: "with your requested changes" });
          board.noteCard(id, "Changes requested; the next attempt starts when a run slot frees.");
        } else {
          const message = error instanceof Error ? error.message : String(error);
          board.noteCard(id, `Changes are requested, but Topiary could not start the new attempt: ${message}. Move the card to Ready to send Pi your feedback.`);
        }
      }
    }
    send(res, 200, comments);
  }),
  route("DELETE", "/api/boards/:board/cards/:card/conflict", {}, ({ res, params }) => { board.clearMergeFailure(cardOf(params).item.id); send(res, 200, { ok: true }); }),
  route("POST", "/api/boards/:board/cards/:card/start", {}, async ({ res, params }) => {
    const { item } = cardOf(params), id = item.id;
    if (item.reviewWait === "github") throw new Error("Waiting on GitHub CI; start another attempt once the checks finish");
    // During a restart drain, remember the start and replay it once the new server is up. Every start brings the
    // card's work up to date with main first (see `Worker.catchUp`).
    if (draining.on) { board.queueStart(id, "person"); send(res, 202, { queued: true, cardId: id }); return; }
    send(res, 202, await worker.startWhenFree(item, { kind: "person" }));
  }),
  route("DELETE", "/api/boards/:board/cards/:card/start", {}, ({ res, params }) => send(res, 200, { cancelled: board.cancelQueuedStart(cardOf(params).item.id) })),
  route("GET", "/api/boards/:board/cards/:card/pr-draft", {}, ({ res, params }) => { const { progress, hooks } = readiness.status(cardOf(params).item.id); send(res, 200, { ...progress, hooks }); }),
  route("POST", "/api/boards/:board/cards/:card/pr-draft", {}, async ({ res, params, body, check }) => {
    const { repoBoard, item } = cardOf(params), input = await body();
    if (repoBoard.integration !== "github-pr") throw new Error("This board merges locally; it opens no pull request");
    // The body is read before the fingerprint is taken, so work that changes while the request arrives is still caught.
    const { fingerprint } = check("github", input);
    if (board.approvalPending(item.id)) throw new Error(approvalInProgress);
    if (integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before approving");
    refuseWhileDraining();
    const draft = await drained(readiness.draft(item));
    send(res, 200, { ...draft, hooks: readiness.status(item.id).hooks });
  }),
  route("POST", "/api/boards/:board/cards/:card/approve", {}, async ({ res, params, body, check }) => {
    const { repoBoard, item } = cardOf(params), input = await body();
    // Approve merges or pushes, which a restart would cut off; refused before anything starts.
    refuseWhileDraining();
    // Approve all (the UI and `topiary approve-approved`) approves each card on what the agent reviewer saw, not a diff
    // the person opened. The board and card are read again after the body: either can change while it arrives.
    const request = approveRequest(repoBoard.integration, input, { review: value => check("review", value), pullRequest: value => check("pullRequest", value) });
    if ("agentApproved" in request) {
      if (!board.getBoard(repoBoard.id) || board.getCard(item.id)?.repo !== repoBoard.repo) { send(res, 404, { error: "Card not found on this board" }); return; }
      send(res, 200, await integration.approveAgentApproved(item.id)); return;
    }
    const { fingerprint, draft } = request;
    if (repoBoard.integration === "github-pr") {
      // The Approve dialog sends its draft as both fields; with neither, the PR uses the draft Topiary prepared.
      const card = await drained(openPullRequest(item, fingerprint, draft));
      void githubSync.syncBoard(repoBoard.id);
      send(res, 200, card); return;
    }
    send(res, 200, await integration.approve(item, fingerprint));
  }),
  route("POST", "/api/boards/:board/cards/:card/create-plan", {}, ({ res, params }) => send(res, 201, board.createPlanCards(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/accept-findings", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    send(res, 200, integration.acceptFindings(item, (await body()).fingerprint));
  }),
  route("POST", "/api/boards/:board/cards/:card/publish", {}, async ({ res, params }) => {
    const { repoBoard, item } = cardOf(params);
    refuseWhileDraining();
    const result = await drained(integration.publishLocalMerge(item, github));
    void githubSync.syncBoard(repoBoard.id);
    send(res, 200, result);
  }),
  route("PUT", "/api/boards/:board/cards/:card/pull-request", {}, async ({ res, params, body }) => {
    const { repoBoard, item } = cardOf(params);
    const card = board.setPullRequestOverride(item.id, (await body()).url);
    if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
    send(res, 200, card);
  }),
  route("POST", "/api/boards/:board/cards/:card/withdraw", {}, ({ res, params }) => send(res, 200, integration.withdraw(cardOf(params).item))),
  route("POST", "/api/boards/:board/cards/:card/resolve", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    await body();
    send(res, 200, board.resolveInterrupted(item.id));
  }),
  // Both optional: skipping the reason, or sending no body at all, still closes the card.
  route("POST", "/api/boards/:board/cards/:card/close", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params), { reason, note, from } = await body();
    send(res, 200, await board.lifecycle.whenFree(item.id, "close", () => board.closeReview(item.id, { reason: reason ?? undefined, note: note ?? undefined, from })));
  }),
  route("POST", "/api/boards/:board/cards/:card/status", {}, async ({ res, params, body }) => {
    const { item } = cardOf(params), { status, withDependencies, from } = await body();
    // Draft comments go to Pi with the move, so they must be on the work as it is now (delivery/I2).
    const run = status === "ready" && item.status === "review" ? board.listRuns(item.id)[0] : undefined;
    const fingerprint = run && board.hasDraftReviewComments(item.id, run.id) ? integration.reviewFingerprint(item) : undefined;
    // Drag-to-Ready also brings the Triage cards this one waits on; the reply lists every card that moved, this one first.
    if (withDependencies === true && status === "ready" && !from) { send(res, 200, board.moveToReadyWithDependencies(item.id, fingerprint)); return; }
    const moved = board.setStatus(item.id, status, undefined, { from, fingerprint });
    // A card reopened straight to Review needs its worktree for review and Approve, which a finished card lost.
    if (moved.status === "review" && !existsSync(join(dataDir, "worktrees", moved.id)) && !restoreWorktree(moved.repo, dataDir, moved.id))
      board.noteCard(moved.id, `Reopened, but Topiary could not check out topiary/${moved.id} again; restore its worktree before reviewing`);
    send(res, 200, moved);
  }),
  route("POST", "/api/boards/:board/cards/:card/stop", {}, ({ res, params }) => {
    const run = board.listRuns(cardOf(params).item.id)[0];
    if (!run) throw new Error("No run to stop");
    worker.stop(run.id); send(res, 202, { ok: true });
  }),
]);
const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host?.split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "topiary.localhost" && !extraHosts.includes(host?.toLowerCase() ?? "")) { send(res, 403, { error: "Local access only" }); return; }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      // The dev proxy preserves the public Host, which can differ from the internal listening port.
      if (origin && !extraOrigin(origin) && ![`http://${req.headers.host}`, "http://127.0.0.1:5173", "http://localhost:5173", `http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://topiary.localhost:${port}`].includes(origin)) { send(res, 403, { error: "Origin rejected" }); return; }
    }
    const matched = matchRoute(routes, req.method, path);
    if (matched) { await runRoute(matched, req, res); return; }
    if (path.startsWith("/api/")) { send(res, 404, { error: "Not found" }); return; }
    if (req.method !== "GET") { send(res, 405, { error: "Method not allowed" }); return; }
    // Dev runs the UI on Vite (5173); a built dist here goes stale and looks like the app. Serve it only on request.
    if (process.env.TOPIARY_SERVE_UI !== "1") { send(res, 404, { error: "This is the Topiary API. Open the UI on http://127.0.0.1:5173, or set TOPIARY_SERVE_UI=1 to serve the built dist here." }); return; }
    const dist = resolve("dist");
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    const target = file.startsWith(dist + sep) && existsSync(file) ? file : join(dist, "index.html");
    if (!existsSync(target)) { send(res, 404, { error: "Run npm run dev or npm run build" }); return; }
    const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    res.writeHead(200, { "Content-Type": mime[extname(target)] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(readFileSync(target));
  } catch (error) {
    if (error instanceof HttpError) {
      if (!error.issues) { send(res, error.status, { error: error.message }); return; }
      // A request that failed a schema is logged and counted like the thrown check it replaced, so the Logs view and
      // telemetry's error series read as before.
      console.debug(`${req.method} ${req.url} -> ${error.status}: ${error.message}`);
      send(res, error.status, { error: error.message, issues: error.issues }, "Error");
      return;
    }
    if (error instanceof IntegrationConflictError) {
      send(res, 409, { code: error.code, error: error.message, cardId: error.cardId, files: error.files, details: error.details }, errorType(error));
      return;
    }
    if (error instanceof StaleChecklistError) { send(res, 409, { code: "checklist_stale", error: error.message }, errorType(error)); return; }
    if (error instanceof CardChangedError) { send(res, 409, { code: "card_changed", error: error.message }, errorType(error)); return; }
    if (error instanceof PoisonedSessionError) { send(res, 409, { code: "session_rejected", error: error.message, cardId: error.cardId, runId: error.runId }, errorType(error)); return; }
    const message = error instanceof Error ? error.message : "Unknown error";
    const status = /not found/i.test(message) ? 404 : 400;
    console.debug(`${req.method} ${req.url} -> ${status}: ${message}`);
    send(res, status, { error: message }, errorType(error));
  }
});
server.on("error", (error) => { board.close(); closeSync(lock); unlinkSync(lockPath); console.error(error); process.exitCode = 1; });
// Card runs the last server left running carry on: follow the live ones again, finish the ones that ended while it was
// down, and mark the rest Interrupted. After every run listener above is registered, so a finish here notifies them.
worker.reattach();
// TOPIARY_PORT=0 takes any free port; the log line and the supervisor's message name the one bound.
server.listen(port, bindHost, () => { const bound = (server.address() as { port: number }).port; chatEnv.TOPIARY_URL = workEnv.TOPIARY_URL = agentUrl(bound); console.log(`Topiary listening on http://${bindHost}:${bound}`); process.send?.({ type: "listening", port: bound }); autoReview.start(); autoPickup.start(); finishedWorktrees.start(); telemetry.start(); push.start();
  autoPullRequest.start(); githubSync.start(); pullFeed.start();
  if (updates) {
    // UI-only updates install on their own. Ones that restart the server do too while nothing a restart waits for is
    // going (card runs in their shims outlive it); otherwise they wait for the button. Work started during the install
    // is drained as usual.
    const idle = () => !draining.on && drainCount() === 0;
    void updates.poll(idle());
    updateTimer = setInterval(() => void updates.poll(idle()), 30_000);
  }
  // Starts queued while the previous server drained for a restart.
  // Each keeps the intent it was queued with (P10), and a wait (a dependency, a PR waiting on GitHub, a run limit, a
  // competing push) moves it to AutoPickup's slot queue with that intent. One whose card left the statuses its intent
  // starts from is dropped silently.
  for (const cardId of board.listDrainQueuedStarts()) {
    void board.lifecycle.whenFree(cardId, "claim", () => {
      const facts = board.lifecycle.facts(cardId), kind = facts?.queued?.kind;
      if (draining.on || shuttingDown || !facts || !kind) return;
      const why = "from a start queued during the last restart", refusal = queuedRefusal(facts, kind);
      if (typeof refusal === "string") { board.cancelQueuedStart(cardId); return; }
      if (refusal || board.worktreeHeld(cardId)) { board.deferDrainStart(cardId, why); return; }
      try { worker.start(board.getCard(cardId)!, { kind, why, fromQueue: true }); }
      catch (error) {
        if (error instanceof DrainingError) return;
        if (error instanceof LifecycleRefusal && error.wait) { board.deferDrainStart(cardId, why); return; }
        const message = error instanceof Error ? error.message : String(error);
        board.cancelQueuedStart(cardId);
        board.noteCard(cardId, `A start queued during the last restart could not run: ${message}`);
        console.error(`Queued start for card ${cardId} failed: ${message}`);
      }
    }).catch(error => console.error(`Queued start for card ${cardId} failed: ${String(error)}`));
  }
  // Boards whose GitHub main was never checked (added before this check existed, or gh was unavailable) are checked
  // once per start. This only records protection, which stops local Approve; it never changes a board's mode.
  for (const item of board.listBoards().filter(item => item.githubMainProtected === null && item.remoteUrl))
    void detectGithubIntegration(board, item.id, github, false).catch(error => console.error(`GitHub main check for ${item.repo}: ${error}`));
});
// Set once the dev supervisor asks for a drain. /api/status reports it so the UI can say a restart is coming.
const draining = { on: false };
/**
 * Chat topics, card discussion replies, pull request drafts someone asked for, CI fix pushes and the operator's
 * Git work (Approve, Publish, local main reset) in progress, which a restart waits for.
 */
const inFlight = new Set<Promise<unknown>>();
/** Counts `work` toward the drain until it settles. Call `refuseWhileDraining` first, in the same synchronous step. */
function drained<T>(work: Promise<T>): Promise<T> {
  inFlight.add(work);
  void work.catch(() => {}).finally(() => inFlight.delete(work));
  return work;
}
function refuseWhileDraining() {
  if (draining.on) throw new Error("Topiary is restarting to load code changes; try again after the restart");
}
/** Work a planned restart waits for. Card runs whose shim outlives the server are not among it. */
function drainCount() { return worker.blockingCount + autoReview.activeCount + autoPullRequest.activeCount + chats.active + readiness.activeCount + integration.activeApproves + inFlight.size; }
let shuttingDown = false;
const shutdown = (signal: "SIGINT" | "SIGTERM" | "SIGBREAK" | "SIGHUP") => {
  // A second signal (systemctl restart after an update already began shutdown) must not close the database twice.
  if (shuttingDown) return;
  shuttingDown = true;
  // Open keep-alive and event-stream connections would keep the process alive, and their requests would hit a closed database.
  server.close(); server.closeAllConnections(); clearInterval(updateTimer); push.stop(); autoPickup.shutdown(); pullFeed.shutdown(); chats.shutdown(); loops.shutdown();
  // No new runs from here on: a push refused by a hook would otherwise start a fix run after the workers were stopped. The refusal stays recorded for the next start.
  worker.stopStarts(); void Promise.all([githubSync.shutdown(), autoReview.shutdown(), autoPullRequest.drain(), integration.drain(), finishedWorktrees.drain()]).then(() => worker.shutdown(`server received ${signal}`, true)).then(finishTreeKills).then(() => telemetry.shutdown()).then(() => { board.close(); closeSync(lock); unlinkSync(lockPath); if (process.connected) process.disconnect(); process.exit(); }); };
// The dev supervisor (scripts/dev-server.mjs) asks for a drain before reloading code, so integrating one card into
// this checkout does not kill other work. Card runs outlive the restart in their own shims and the next server
// reattaches to them, so the drain waits for agent reviews, automatic and operator pull request work, chat and
// discussion replies, and only those card runs a restart would end (in Worktrunk hooks, every run on Windows, and
// under a systemd service where systemd-run scopes don't work).
const startDrain = (onDrained: () => void) => {
  if (draining.on) return;
  draining.on = true;
  autoPickup.shutdown();
  process.send?.({ type: "draining", activeRuns: drainCount() });
  // New work of each kind is refused from here on, so each settles once.
  // GitHub can still read PRs during a drain. Shutdown above waits for worktree removals before releasing the lock.
  void Promise.all([integration.drain(), worker.drain(), autoReview.drain(), autoPullRequest.drain(), chats.drain(), readiness.drain(), finishedWorktrees.drain(), Promise.allSettled(inFlight)]).then(onDrained);
};
process.on("message", (message: unknown) => {
  const type = (message as { type?: unknown } | null)?.type;
  // Windows has no SIGTERM to send: killing a process there is abrupt, so the parent asks over IPC instead.
  if (type === "shutdown") shutdown("SIGTERM");
  if (type === "drain") startDrain(() => process.send?.({ type: "drained" }));
});
// Without the supervisor (npm start under systemd or launchd), SIGUSR2 drains and then exits so the service manager
// restarts the server with whatever is on disk. `topiary service restart` sends it to this process alone.
process.on("SIGUSR2", () => { console.log("Update requested: draining active runs, then exiting."); startDrain(() => shutdown("SIGTERM")); });
process.once("SIGINT", () => shutdown("SIGINT")); process.once("SIGTERM", () => shutdown("SIGTERM"));
// Windows never delivers SIGTERM. Ctrl+Break arrives as SIGBREAK and closing the console window as SIGHUP, so those
// run the same graceful shutdown; a service wrapper can also send the "shutdown" IPC message above.
if (process.platform === "win32") for (const signal of ["SIGBREAK", "SIGHUP"] as const) process.once(signal, () => shutdown(signal));
