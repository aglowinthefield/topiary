import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgentModels } from "../shared/agent-models.js";
import { Board } from "../server/board.js";
import { startServer } from "./server.js";

/** Settings without the machine's live agent count and core-dependent limit, which the agents test checks. */
function prefs(data: Record<string, unknown>) {
  const { activeAgents, activeAgentsLimit, ...rest } = data;
  assert.equal(typeof activeAgents, "number");
  assert.equal(typeof activeAgentsLimit, "number");
  return rest;
}

test("repository boards expand home paths, inherit roots, and isolate cards", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-api-"));
  const alpha = join(home, "code", "alpha"), beta = join(home, "code", "beta"), gamma = join(home, "code", "gamma");
  mkdirSync(alpha, { recursive: true }); mkdirSync(beta); mkdirSync(gamma);
  mkdirSync(join(home, "code", "alpine"));
  mkdirSync(join(alpha, "subfolder"));
  for (const repo of [alpha, beta, gamma]) execFileSync("git", ["init", "-q", repo]);
  const { child, port, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    // /api/status reports package.json's version and the short Git commit the server started on.
    const status = (await request("/status")).data;
    assert.equal(status.version, JSON.parse(readFileSync("package.json", "utf8")).version);
    assert.equal(status.commit, execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim());
    assert.equal("sha" in status, false);
    // The dev supervisor preserves the public Host while the API listens on an internal port.
    for (const [host, origin, expected] of [
      ["127.0.0.1:4317", "http://127.0.0.1:4317", 200],
      ["localhost:4317", "http://localhost:4317", 200],
      ["topiary.localhost:49000", "http://topiary.localhost:49000", 200],
      ["127.0.0.1:4317", "http://127.0.0.1:5173", 200],
      ["127.0.0.1:4317", "http://127.0.0.1:49000", 403],
      ["127.0.0.1:4317", "https://untrusted.example", 403],
      ["127.0.0.1:4317", "null", 403],
      ["untrusted.example:4317", "http://untrusted.example:4317", 403],
    ] as const) {
      // Node fetch replaces Host with the URL's port; use HTTP to model the supervisor's forwarded headers.
      const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const req = httpRequest(`${url}/api/settings`, {
          method: "PATCH", headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
        }, res => {
          let body = "";
          res.on("data", chunk => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ confirmRunStart: false }));
      });
      assert.equal(response.status, expected, `${host} with Origin ${origin}: ${response.body}`);
      if (expected === 403)
        assert.equal(JSON.parse(response.body).error, host.startsWith("untrusted.") ? "Local access only" : "Origin rejected");
    }
    // Windows has no POSIX mode bits; the data directory is private through the user profile's ACL.
    if (process.platform !== "win32") assert.equal(statSync(join(home, "data")).mode & 0o777, 0o700);
    // The Logs view: the server's own output, including a debug line for each failed request.
    assert.equal((await request("/logs?after=x")).status, 400);
    const logs = (await request("/logs")).data as { startedAt: string; entries: { seq: number; level: string; message: string }[] };
    assert.ok(logs.entries.some(entry => entry.level === "info" && entry.message === `Topiary listening on http://127.0.0.1:${port}`));
    assert.ok(logs.entries.some(entry => entry.level === "debug" && entry.message === "GET /api/logs?after=x -> 400: after must be a whole number"));
    assert.deepEqual((await request(`/logs?after=${logs.entries.at(-1)!.seq}`)).data.entries, []);
    assert.deepEqual((await request("/path-suggestions?path=~%2Fcode%2Fal")).data, ["~/code/alpha/", "~/code/alpine/"]);
    assert.deepEqual((await request(`/path-suggestions?path=${encodeURIComponent(join(home, "code") + "/al")}`)).data, ["alpha", "alpine"].map(name => `${join(home, "code")}/${name}/`));
    assert.deepEqual((await request("/path-suggestions?path=~%2Fcode%2Falpha%2F")).data, ["~/code/alpha/subfolder/"]);
    assert.deepEqual((await request("/path-suggestions?path=code%2Fal")).data, []);
    assert.deepEqual((await request("/path-suggestions?path=~%2Fmissing%2Fa")).data, []);
    assert.equal((await request(`/repository-root?path=${encodeURIComponent("~/code/alpha")}`)).data.root, realpathSync.native(alpha));
    assert.equal((await request(`/repository-root?path=${encodeURIComponent("~/code/alpine")}`)).status, 400);
    assert.equal((await request(`/repository-root?path=${encodeURIComponent("~/code")}`)).status, 400);
    assert.equal((await request(`/repository-root?path=${encodeURIComponent("~/code/alpha/subfolder")}`)).status, 400);
    assert.equal((await request(`/path-suggestions?path=${"a".repeat(1025)}`)).status, 400);
    assert.deepEqual(prefs((await request("/settings")).data), { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.equal((await request("/settings", "PATCH", { confirmRunStart: "false" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { notifyOnReview: "true" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { webhookUrl: "ftp://example.com/hook" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { webhookFormat: "slack" })).status, 400);
    const withPassword = await request("/settings", "PATCH", { webhookUrl: "https://user:hunter2@example.com/hook" });
    assert.equal(withPassword.status, 400);
    assert.match(JSON.stringify(withPassword.data), /without a username or password/);
    assert.doesNotMatch(JSON.stringify(withPassword.data), /hunter2/);
    const webhook = (data: any) => ({ webhookUrl: data.webhookUrl, webhookFormat: data.webhookFormat });
    assert.deepEqual(webhook((await request("/settings", "PATCH", { webhookUrl: "https://example.com/hook", webhookFormat: "discord" })).data), { webhookUrl: "https://example.com/hook", webhookFormat: "discord" });
    assert.deepEqual(webhook((await request("/settings", "PATCH", { webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false })).data), { webhookUrl: "", webhookFormat: "json" });
    assert.equal((await request("/settings", "PATCH", { cardDetailsLayout: "drawer" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { theme: "unknown" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { density: "spacious" })).status, 400);
    assert.equal((await request("/settings", "PATCH", { density: "compact" })).data.density, "compact");
    assert.equal((await request("/settings", "PATCH", { density: "default" })).data.density, "default");
    assert.deepEqual(prefs((await request("/settings", "PATCH", { confirmRunStart: true })).data), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.deepEqual(prefs((await request("/settings", "PATCH", { notifyOnReview: true })).data), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "dialog", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.deepEqual(prefs((await request("/settings", "PATCH", { cardDetailsLayout: "side" })).data), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.deepEqual(prefs((await request("/settings", "PATCH", { theme: "compline" })).data), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "compline", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.deepEqual(prefs((await request("/settings", "PATCH", { theme: "light" })).data), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "light", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    assert.deepEqual(prefs((await request("/settings")).data), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "light", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, telemetryAvailable: false, maxActiveAgents: 0 });
    const beforeAdd = new Date().toISOString();
    assert.equal((await request("/boards", "POST", { repo: "~/code/alpha" })).status, 201);
    const addedAt = new Date().toISOString();
    const first = (await request("/boards")).data[0];
    assert.equal(first.repo, realpathSync.native(alpha));
    assert.deepEqual([first.icon, first.color], ["juniper", "violet"]);
    assert.equal(first.autoReviewEnabled, true, "a new board starts with auto-review on");
    assert.ok(first.autoReviewEnabledAt && first.autoReviewEnabledAt >= beforeAdd && first.autoReviewEnabledAt <= addedAt, "auto-review is on from when the board was added");
    assert.equal(first.autoPickupEnabled, false);
    assert.equal(first.pickupConcurrency, 2);
    assert.equal(first.pickupDailyLimit, 6);
    assert.equal(first.autoPickupStarts, 0);
    assert.equal(first.autoPickupNextAt, null);
    assert.equal((await request("/boards", "POST", { repo: alpha })).status, 400);
    assert.equal((await request("/boards", "POST", { repo: "code/beta" })).status, 400);
    assert.equal((await request("/boards", "POST", { repo: "~/code/alpine" })).status, 400);
    const second = (await request("/boards", "POST", { repo: beta })).data;
    // Board chats: new ones default to the cheap chat model; the picker switches a chat's model and thinking.
    const chat = (await request(`/boards/${second.id}/chats`, "POST", {})).data;
    assert.deepEqual([chat.model, chat.thinking], ["openai/gpt-6.1-sol", "low"]);
    const picked = (await request(`/boards/${second.id}/chats`, "POST", { model: "anthropic/claude-sonnet-4-5", thinking: "high" })).data;
    assert.deepEqual([picked.model, picked.thinking], ["anthropic/claude-sonnet-4-5", "high"]);
    const switched = (await request(`/boards/${second.id}/chats/${chat.id}`, "PATCH", { model: "openai/gpt-6.1-sol", thinking: "minimal" })).data;
    assert.deepEqual([switched.id, switched.model, switched.thinking], [chat.id, "openai/gpt-6.1-sol", "minimal"]);
    assert.equal((await request(`/boards/${second.id}/chats/${chat.id}`, "PATCH", { model: "has space", thinking: "low" })).status, 400);
    assert.equal((await request(`/boards/${second.id}/chats`)).data.find((item: { id: string }) => item.id === chat.id).thinking, "minimal");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { icon: "unknown", color: "coral" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { icon: "cedar", color: "red; background:url(x)" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { icon: "cedar" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { icon: "cedar", color: "coral", limitsEnabled: true })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { icon: "croissant", color: "coral" })).status, 400, "the pastry icons are retired");
    const appearance = await request(`/boards/${first.id}/settings`, "PATCH", { icon: "cedar", color: "coral" });
    assert.equal(appearance.status, 200);
    assert.deepEqual([appearance.data.icon, appearance.data.color], ["cedar", "coral"]);
    assert.deepEqual([(await request("/boards")).data.find((item: { id: string }) => item.id === first.id).icon,
      (await request("/boards")).data.find((item: { id: string }) => item.id === second.id).color], ["cedar", "violet"]);
    assert.equal(first.remoteUrl, "");
    for (const remoteUrl of ["javascript:alert(1)", "github.com/owner/repo", `https://example.com/${"x".repeat(500)}`, 42])
      assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { remoteUrl })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { remoteUrl: "https://github.com/o/r", limitsEnabled: true })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { remoteUrl: " https://github.com/o/r " })).data.remoteUrl, "https://github.com/o/r");
    assert.deepEqual((await request("/boards")).data.map((item: { id: string; remoteUrl: string }) => [item.id, item.remoteUrl]).sort(),
      [[first.id, "https://github.com/o/r"], [second.id, ""]].sort());
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { remoteUrl: "" })).data.remoteUrl, "");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { runTimeoutMinutes: 45, runCostLimit: 3 })).data.runTimeoutMinutes, 45);
    const refusedLimits = await request(`/boards/${first.id}/settings`, "PATCH", { runTimeoutMinutes: 90, runCostLimit: -1 });
    assert.equal(refusedLimits.status, 400);
    assert.match(refusedLimits.data.error, /Per-run cost limit must be off or between/);
    const keptLimits = (await request("/boards")).data.find((item: { id: string }) => item.id === first.id);
    assert.deepEqual([keptLimits.runTimeoutMinutes, keptLimits.runCostLimit], [45, 3], "a refused cost limit leaves the timeout unchanged too");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { runTimeoutMinutes: 60, limitsEnabled: true })).status, 400, "run limits are set apart from other settings");
    const pickupBefore = (await request("/boards")).data.find((item: { id: string }) => item.id === first.id).pickupConcurrency;
    const mixed = await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: false, pickupConcurrency: pickupBefore === 3 ? 2 : 3, runCostLimit: -1 });
    assert.equal(mixed.status, 400, "auto pickup ignores extra fields, so run limits are checked first");
    const afterMixed = (await request("/boards")).data.find((item: { id: string }) => item.id === first.id);
    assert.deepEqual([afterMixed.pickupConcurrency, afterMixed.runCostLimit, afterMixed.runTimeoutMinutes], [pickupBefore, 3, 45], "a refused mixed request changes neither setting");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoCollapseEmptySwimlanes: true })).status, 400, "the removed setting is refused");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", {})).status, 400);
    assert.equal((await request(`/boards/missing/settings`, "PATCH", { limitsEnabled: true })).status, 404);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoReviewEnabled: "yes" })).status, 400);
    const off = (await request(`/boards/${second.id}/settings`, "PATCH", { autoReviewEnabled: false })).data;
    assert.deepEqual([off.autoReviewEnabled, off.autoReviewEnabledAt], [false, null], "the per-board toggle still turns auto-review off");
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoReviewEnabled: true, limitsEnabled: true })).status, 400);
    const auto = await request(`/boards/${first.id}/settings`, "PATCH", { autoReviewEnabled: true });
    assert.equal(auto.status, 200);
    assert.equal(auto.data.autoReviewEnabled, true);
    assert.equal("verificationCommand" in auto.data, false);
    assert.ok(auto.data.autoReviewEnabledAt);
    const otherBefore = (await request("/boards")).data.find((item: { id: string }) => item.id === second.id);
    assert.equal(otherBefore.autoReviewEnabled, false);
    // An older client still sends the removed verification command; it is ignored.
    const otherAuto = await request(`/boards/${second.id}/settings`, "PATCH", { autoReviewEnabled: true, verificationCommand: "npm run check:beta" });
    assert.equal(otherAuto.data.autoReviewEnabled, true);
    const firstAfter = (await request("/boards")).data.find((item: { id: string }) => item.id === first.id);
    assert.equal(firstAfter.autoReviewEnabled, true);
    assert.deepEqual((await request(`/boards/${first.id}/cards/nonexistent/auto-review`)).status, 404);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoReviewEnabled: false })).data.autoReviewEnabled, false);
    const otherAfter = (await request("/boards")).data.find((item: { id: string }) => item.id === second.id);
    assert.equal(otherAfter.autoReviewEnabled, true);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 0 })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 5 })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: "yes" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 2, pickupDailyLimit: -1 })).status, 400);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 2, pickupDailyLimit: 100 })).status, 400);
    const unlimited = await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: false, autoPickupToggle: true, pickupConcurrency: 2, pickupDailyLimit: 0 });
    assert.equal(unlimited.status, 200);
    assert.equal(unlimited.data.pickupDailyLimit, 0);
    assert.equal(unlimited.data.autoPickupNextAt, null);
    const pickup = await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 2, pickupDailyLimit: 99 });
    assert.equal(pickup.data.autoPickupEnabled, true);
    assert.equal(pickup.data.pickupDailyLimit, 99);
    assert.equal(typeof pickup.data.autoPickupEnabledAt, "string");
    // A limit-only edit on an enabled board keeps the time pickup was turned on, which bounds the account check.
    const capped = (await request(`/boards/${first.id}/settings`, "PATCH", { pickupDailyLimit: 50 })).data;
    assert.deepEqual([capped.pickupDailyLimit, capped.autoPickupEnabled, capped.autoPickupEnabledAt, capped.autoPickupError], [50, true, pickup.data.autoPickupEnabledAt, ""]);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { pickupDailyLimit: 99 })).data.pickupDailyLimit, 99);
    assert.equal((await request(`/boards/${first.id}/auto-pickup/reset-limit`, "POST")).status, 400);
    assert.equal((await request(`/boards/missing/auto-pickup/reset-limit`, "POST")).status, 404);
    assert.equal((await request(`/boards/${first.id}/settings`, "PATCH", { autoPickupEnabled: false, autoPickupToggle: true, pickupConcurrency: 2 })).data.pickupDailyLimit, 99);
    execFileSync("git", ["-C", alpha, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
    const card = (await request(`/boards/${first.id}/cards`, "POST", { title: "Alpha", body: "No Pi" })).data;
    assert.equal(card.repo, realpathSync.native(alpha));
    assert.equal(card.status, "triage");
    assert.equal(card.priority, 0, "new cards default to Normal");
    for (const priority of ["critical", "HIGH", 101, -101, 0.5, null])
      assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Bad", body: "", priority })).data.error, /Priority must be a whole number from -100 to 100/);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "No Pi", priority: "bogus" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "No Pi", priority: "high" })).data.priority, 50);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "No Pi", priority: 80 })).data.priority, 80);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "Edited" })).data.priority, 80, "omitting priority on edit keeps it");
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "No Pi", priority: 0 })).data.priority, 0);
    assert.equal(card.idempotencyKey, null);
    const keyed = await request(`/boards/${first.id}/cards`, "POST", { title: "Keyed", body: "", idempotencyKey: "script-1" });
    assert.equal(keyed.status, 201);
    const repeated = await request(`/boards/${first.id}/cards`, "POST", { title: "Keyed again", body: "", idempotencyKey: "script-1" });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.id, keyed.data.id);
    assert.equal(repeated.data.title, "Keyed");
    assert.equal((await request(`/boards/${second.id}/cards`, "POST", { title: "Beta keyed", body: "", idempotencyKey: "script-1" })).status, 201);
    assert.equal((await request(`/boards/${first.id}/cards`, "POST", { title: "Long", body: "", idempotencyKey: "k".repeat(201) })).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards`, "POST", { title: "Blank", body: "", idempotencyKey: " " })).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards`, "POST", { title: "Number", body: "", idempotencyKey: 7 })).status, 400);
    assert.equal(card.source, "api", "a caller that names no source is recorded as api");
    assert.equal(keyed.data.source, "api");
    for (const source of ["Hermes", "", "a b", 7, "x".repeat(41)])
      assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Bad", body: "", source })).data.error, /Source must be a lower-case name/);
    for (const source of ["manual", "plan", "sentinel", "pr-comment"])
      assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Claimed", body: "", source })).data.error, /set by Topiary itself/);
    assert.match((await request(`/boards/${first.id}/cards/${card.id}/start`, "POST")).data.error, /Move.*Ready/);
    assert.deepEqual((await request(`/boards/${first.id}/cards/${card.id}/runs`)).data, []);
    assert.deepEqual(await request(`/boards/${first.id}/cards/${card.id}/push-progress`), { status: 200, data: null }, "card details poll push progress");
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/status`, "POST", { status: "running" })).status, 400);
    // The check the CLI prints before Ready reads the card's current text and never blocks the move itself.
    const readyCheck = async () => ((await request(`/boards/${first.id}/cards/${card.id}/ready-check`)).data.flags as { rule: string }[]).map(flag => flag.rule);
    assert.deepEqual(await readyCheck(), ["no-acceptance"]);
    await request(`/boards/${first.id}/cards/${card.id}`, "PATCH", { title: "Alpha", body: "Verify on a physical iPhone.\n\n## Acceptance\n- It works.", priority: 0 });
    assert.deepEqual(await readyCheck(), ["person-only"]);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/status`, "POST", { status: "ready" })).data.status, "ready");
    assert.deepEqual(await readyCheck(), [], "only Triage cards are checked");
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/status`, "POST", { status: "triage" })).data.status, "triage");
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/status`, "POST", { status: "ready" })).data.status, "ready");
    assert.equal((await request(`/boards/${first.id}/cards/archive`, "POST", { cardIds: [card.id] })).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards/archive`, "POST", { cardIds: "nope" })).status, 400);
    const finished = (await request(`/boards/${first.id}/cards`, "POST", { title: "Finished", body: "" })).data;
    assert.equal((await request(`/boards/${first.id}/cards/${finished.id}/status`, "POST", { status: "done" })).data.status, "done");
    assert.equal((await request(`/boards/${second.id}/cards/archive`, "POST", { cardIds: [finished.id] })).status, 404);
    assert.equal((await request(`/boards/${first.id}/cards/archive`, "POST", { cardIds: [finished.id] })).data[0].status, "archived");
    assert.equal((await request(`/boards/${first.id}/cards/unarchive`, "POST", { cardIds: [finished.id] })).data[0].status, "done");
    assert.equal((await request(`/boards/${first.id}/cards/archive`, "POST", { cardIds: [finished.id] })).data[0].status, "archived");
    assert.deepEqual((await request(`/boards/${first.id}/cards/${card.id}/runs`)).data, []);
    assert.deepEqual((await request(`/boards/${second.id}/cards`)).data.map((item: { title: string }) => item.title), ["Beta keyed"]);
    // Today reads every board at once and leaves archived cards out.
    const everyTitle = async () => (await request("/cards")).data.map((item: { title: string }) => item.title).sort();
    assert.deepEqual(await everyTitle(), ["Alpha", "Beta keyed", "Keyed"]);
    assert.equal((await request(`/boards/${second.id}/cards/${card.id}/runs`)).status, 404);
    assert.equal((await request(`/boards/${second.id}/cards/${card.id}/start`, "POST")).status, 404);
    assert.equal((await request(`/boards/${second.id}/cards/${card.id}/approve`, "POST")).status, 404);
    assert.equal((await request(`/boards/${second.id}/cards/${card.id}/review`)).status, 404);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/review`)).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards/${card.id}/approve`, "POST")).status, 400);
    // Approve all approves each card on the agent's review; a card the agent did not approve is refused.
    const notApproved = await request(`/boards/${first.id}/cards/${card.id}/approve`, "POST", { agentApproved: true });
    assert.equal(notApproved.status, 400);
    assert.match(notApproved.data.error, /not agent-approved/);
    assert.ok((await request(`/boards/${first.id}/cards`)).data.some((item: { id: string }) => item.id === card.id));
    assert.equal((await request(`/boards/${first.id}`, "PATCH", { repo: beta })).status, 400);
    // A client settles a create whose reply it lost; a key that made no card is closed.
    const settle = async (boardId: string, idempotencyKey: string) => (await request(`/boards/${boardId}/resolve-create`, "POST", { idempotencyKey })).data.card as { id: string; title: string } | null;
    assert.equal(await settle(first.id, "ui:before-rename"), null);
    const moved = await request(`/boards/${first.id}`, "PATCH", { repo: "~/code/gamma" });
    assert.equal(moved.data.repo, realpathSync.native(gamma));
    assert.equal(moved.status, 200);
    assert.deepEqual([moved.data.icon, moved.data.color], ["cedar", "coral"]);
    assert.equal((await request(`/boards/${first.id}/cards`)).data[0].repo, realpathSync.native(gamma));
    // The closed key moved with the board, so the late create under it is still refused.
    const lateAfterRename = await request(`/boards/${first.id}/cards`, "POST", { title: "Late after rename", body: "", origin: "ui", idempotencyKey: "ui:before-rename" });
    assert.deepEqual([lateAfterRename.status, lateAfterRename.data.code], [409, "card_changed"]);
    assert.equal(await settle(first.id, "ui:before-rename"), null, "and made no card");
    assert.equal((await request(`/boards/${first.id}`, "DELETE")).status, 200);
    assert.equal((await request(`/boards/${first.id}/cards`)).status, 404);
    assert.equal((await settle(first.id, "script-1"))?.title, "Keyed", "a removed board keeps its cards, so it still settles a create");
    assert.deepEqual(await everyTitle(), ["Beta keyed"]);
    assert.equal((await request("/boards")).data.length, 1);
    const restored = await request("/boards", "POST", { repo: gamma });
    assert.equal(restored.data.id, first.id);
    assert.equal(restored.data.autoReviewEnabled, false, "re-adding an existing board keeps its auto-review setting");
    assert.deepEqual([restored.data.icon, restored.data.color], ["cedar", "coral"]);
    assert.ok((await request(`/boards/${first.id}/cards`)).data.some((item: { id: string }) => item.id === card.id));
    // Close without merging takes an optional reason from a fixed list, and a note only alongside one.
    const dropped = (await request(`/boards/${first.id}/cards`, "POST", { title: "Dropped", body: "" })).data;
    assert.match((await request(`/boards/${first.id}/cards/${dropped.id}/close`, "POST", { reason: "boring" })).data.error, /reason must be one of duplicate, wrong-approach/);
    assert.match((await request(`/boards/${first.id}/cards/${dropped.id}/close`, "POST", { note: "why" })).data.error, /A note needs a reason/);
    assert.equal((await request(`/boards/${first.id}/cards/${dropped.id}/close`, "POST", { note: "x".repeat(501), reason: "other" })).status, 400);
    assert.equal((await request(`/boards/${first.id}/cards/${dropped.id}/close`, "POST", { reason: "superseded", note: "Replaced by the new importer" })).data.status, "done");
    assert.equal((await request(`/boards/${first.id}/cards/${dropped.id}/history`)).data.at(-1).detail, "Reason: Superseded\nReplaced by the new importer");
    assert.deepEqual((await request(`/stats?days=30`)).data.closeReasons, [{ reason: "superseded", count: 1 }]);
    // A POST with no body and no Content-Type, as older clients send, still closes without a reason; a body must be JSON.
    const bare = (await request(`/boards/${first.id}/cards`, "POST", { title: "Bare", body: "" })).data;
    const raw = (body?: string, type?: string) => fetch(`${url}/api/boards/${first.id}/cards/${bare.id}/close`, { method: "POST", headers: type ? { "Content-Type": type } : undefined, body });
    assert.equal((await raw("reason=duplicate", "text/plain")).status, 400);
    assert.equal((await raw("{nope", "application/json")).status, 400);
    assert.equal((await raw("[]", "application/json")).status, 400);
    const closedBare = await raw();
    assert.equal(closedBare.status, 200);
    assert.equal((await closedBare.json()).status, "done");
    assert.deepEqual((await request(`/stats?days=30`)).data.closeReasons, [{ reason: "superseded", count: 1 }, { reason: "", count: 1 }]);
    // A card starts in Ready unless it is a follow-up or its caller asks for Triage.
    const create = async (input: object) => { const { source, status } = (await request(`/boards/${first.id}/cards`, "POST", { title: "New", body: "", ...input })).data; return [source, status]; };
    assert.deepEqual(await create({}), ["api", "triage"], "a caller that does not say who it is has not decided anything");
    assert.deepEqual(await create({ idempotencyKey: "hermes:lane" }), ["hermes", "ready"]);
    assert.deepEqual(await create({ origin: "ui" }), ["ui", "ready"]);
    assert.deepEqual(await create({ source: "hermes" }), ["hermes", "ready"]);
    assert.deepEqual(await create({ source: "follow-up", idempotencyKey: "follow-up:lane:0" }), ["follow-up", "triage"]);
    assert.deepEqual(await create({ origin: "ui", triage: true }), ["ui", "triage"]);
    assert.deepEqual(await create({ source: "cli", triage: false }), ["cli", "ready"]);
    assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Bad", body: "", triage: "yes" })).data.error, /triage must be true or false/);
    // The new-card dialog uploads its files first, then one keyed create claims them; a replay returns the same card.
    const stage = async (boardId: string, text: string) =>
      (await (await fetch(`${url}/api/boards/${boardId}/uploads?name=notes.txt`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: text })).json()).id as string;
    const keyedFiles = { title: "With files", body: "", origin: "ui", idempotencyKey: "ui:files", uploads: [await stage(first.id, "notes")] };
    const withFiles = await request(`/boards/${first.id}/cards`, "POST", keyedFiles);
    assert.deepEqual([withFiles.status, withFiles.data.status], [201, "ready"], "a card made with its files starts in its lane");
    const replay = await request(`/boards/${first.id}/cards`, "POST", keyedFiles);
    assert.deepEqual([replay.status, replay.data.id, replay.data.status], [200, withFiles.data.id, "ready"], "a replay after a lost reply returns the first card and its lane");
    const files = (await request(`/boards/${first.id}/cards/${withFiles.data.id}/attachments`)).data as { id: string; name: string; size: number }[];
    assert.deepEqual(files.map(file => [file.name, file.size]), [["notes.txt", 5]]);
    assert.equal(await (await fetch(`${url}/api/boards/${first.id}/cards/${withFiles.data.id}/attachments/${files[0].id}`)).text(), "notes");
    // Naming an upload twice is refused without using it up, so the corrected create still gets the file.
    const twice = await stage(first.id, "twice");
    assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Twice", body: "", uploads: [twice, twice] })).data.error, /more than once/);
    const corrected = await request(`/boards/${first.id}/cards`, "POST", { title: "Corrected", body: "", uploads: [twice] });
    assert.equal(corrected.status, 201);
    assert.deepEqual((await request(`/boards/${first.id}/cards/${corrected.data.id}/attachments`)).data.map((file: { size: number }) => file.size), [5]);
    // An upload is claimed once, only by a card on its own board, and a refused create makes no card.
    assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Reused", body: "", uploads: keyedFiles.uploads })).data.error, /not waiting on this board/);
    assert.match((await request(`/boards/${second.id}/cards`, "POST", { title: "Elsewhere", body: "", uploads: [await stage(first.id, "x")] })).data.error, /not waiting on this board/);
    assert.match((await request(`/boards/${first.id}/cards`, "POST", { title: "Bad uploads", body: "", uploads: "u1" })).data.error, /uploads must be an array/);
    const titles = [...(await request(`/boards/${first.id}/cards`)).data, ...(await request(`/boards/${second.id}/cards`)).data].map((card: { title: string }) => card.title);
    assert.deepEqual(titles.filter(title => ["Reused", "Elsewhere", "Bad uploads", "Twice"].includes(title)), []);
    // A file that can't be moved onto the card makes no card, so no Ready card can start without a file it names.
    const uploads = join(home, "data", "attachments", "uploads");
    const lost = await stage(first.id, "lost");
    rmSync(join(uploads, lost), { recursive: true });
    const missing = await request(`/boards/${first.id}/cards`, "POST", { title: "Missing file", body: "", origin: "ui", idempotencyKey: "ui:missing", uploads: [lost] });
    assert.equal(missing.status, 400);
    assert.equal(await settle(first.id, "ui:missing"), null, "no card was made");
    // Once the card is made, an upload folder that can't be removed doesn't take its file back.
    const stuck = await stage(first.id, "stuck");
    chmodSync(uploads, 0o500);
    try {
      const made = await request(`/boards/${first.id}/cards`, "POST", { title: "Stuck folder", body: "", origin: "ui", idempotencyKey: "ui:stuck", uploads: [stuck] });
      assert.deepEqual([made.status, made.data.status], [201, "ready"]);
      const [kept] = (await request(`/boards/${first.id}/cards/${made.data.id}/attachments`)).data as { id: string }[];
      assert.equal(await (await fetch(`${url}/api/boards/${first.id}/cards/${made.data.id}/attachments/${kept.id}`)).text(), "stuck", "the Ready card has its file");
    } finally { chmodSync(uploads, 0o700); }
    // A client whose reply was lost settles the create before sending an edited draft: it gets the card the key made,
    // on that key's board only.
    assert.equal((await settle(first.id, "ui:files"))?.id, withFiles.data.id);
    assert.equal(await settle(second.id, "ui:files"), null, "keys belong to one board");
    assert.match((await request(`/boards/${first.id}/resolve-create`, "POST", {})).data.error, /Send the idempotencyKey/);
    // The original create is still on its way when the retry settles its key: the key is closed, so it makes no card.
    let finish!: () => void;
    const late = new Promise<{ status: number; data: { code?: string } }>((resolve, reject) => {
      const req = httpRequest(`${url}/api/boards/${first.id}/cards`, { method: "POST", headers: { "Content-Type": "application/json" } }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, data: JSON.parse(text) }));
      });
      req.on("error", reject);
      req.write('{"title": "Late original", "body": "", ');
      finish = () => req.end('"origin": "ui", "idempotencyKey": "ui:late"}');
    });
    assert.equal(await settle(first.id, "ui:late"), null, "the original hasn't made its card yet");
    finish();
    assert.deepEqual([(await late).status, (await late).data.code], [409, "card_changed"]);
    assert.equal(await settle(first.id, "ui:late"), null);
    assert.equal((await request(`/boards/${first.id}/cards`)).data.some((card: { title: string }) => card.title === "Late original"), false);
    assert.equal((await request(`/boards/${first.id}/cards`, "POST", { title: "Typed", body: "", origin: "ui" })).data.source, "ui");
    assert.equal((await request(`/boards/${first.id}/cards`, "POST", { title: "Agent", body: "", source: "hermes" })).data.source, "hermes");
    const followUp = (await request(`/boards/${first.id}/cards`, "POST", { title: "Follow-up", body: "", source: "follow-up", idempotencyKey: "follow-up:run:0" })).data;
    assert.equal(followUp.source, "follow-up");
    // Follow-up decisions are conditional on Triage: once dropped, a stale Start or plan rewrite gets 409 and changes nothing.
    assert.equal((await request(`/boards/${first.id}/cards/${followUp.id}/close`, "POST", { reason: "not-needed", from: "triage" })).data.status, "done");
    const staleStart = await request(`/boards/${first.id}/cards/${followUp.id}/status`, "POST", { status: "ready", from: "triage" });
    assert.deepEqual([staleStart.status, staleStart.data.code], [409, "card_changed"]);
    assert.equal((await request(`/boards/${first.id}/cards/${followUp.id}`, "PATCH", { title: "Plan", body: "", from: "triage" })).status, 409);
    assert.match((await request(`/boards/${first.id}/cards/${followUp.id}/status`, "POST", { status: "ready", from: "ready" })).data.error, /from must be triage/);
    assert.match((await request(`/boards/${first.id}/cards/${followUp.id}/close`, "POST", { from: "triage", followUp: "Follow-up" })).data.error, /followUp must hold the follow-up's key and the title/);
    // A follow-up renamed after its row was drawn: Start and Drop sent under the old title get 409 and leave it in Triage.
    const renamed = (await request(`/boards/${first.id}/cards`, "POST", { title: "Run the backfill", body: "", source: "follow-up", idempotencyKey: "follow-up:run:1" })).data;
    assert.equal((await request(`/boards/${first.id}/cards/${renamed.id}`, "PATCH", { title: "Run the backfill on staging first", body: "" })).status, 200);
    const shownRow = { from: "triage", followUp: { key: "follow-up:run:1", title: "Run the backfill" } };
    const renamedStart = await request(`/boards/${first.id}/cards/${renamed.id}/status`, "POST", { status: "ready", ...shownRow });
    const renamedDrop = await request(`/boards/${first.id}/cards/${renamed.id}/close`, "POST", { reason: "not-needed", ...shownRow });
    assert.deepEqual([renamedStart.status, renamedStart.data.code, renamedDrop.status, renamedDrop.data.code], [409, "card_changed", 409, "card_changed"]);
    const afterRename = (await request(`/boards/${first.id}/cards`)).data.find((card: { id: string }) => card.id === renamed.id);
    assert.deepEqual([afterRename.status, afterRename.title], ["triage", "Run the backfill on staging first"]);
    // A plan rewrite names the text it was based on; an edit made since then wins.
    const staleText = await request(`/boards/${first.id}/cards/${followUp.id}`, "PATCH", { title: "Plan", body: "", checked: { title: "Older", body: "" } });
    assert.deepEqual([staleText.status, staleText.data.code], [409, "card_changed"]);
    assert.match((await request(`/boards/${first.id}/cards/${followUp.id}`, "PATCH", { title: "Plan", body: "", checked: "Follow-up" })).data.error, /checked must hold the title and body/);
    assert.equal((await request(`/boards/${first.id}/cards/${followUp.id}`, "PATCH", { title: "Plan", body: "", checked: { title: "Follow-up", body: "" } })).data.title, "Plan");
    const db = new DatabaseSync(join(home, "data", "topiary.sqlite"));
    try {
      for (const attempt of [1, 2]) {
        db.prepare("INSERT INTO runs(id,cardId,attempt,status,sessionId) VALUES (?,?,?,'review','session')").run(`run-${attempt}`, followUp.id, attempt);
        await request(`/boards/${first.id}/cards`, "POST", { title: `Later ${attempt}`, body: "", source: "follow-up", idempotencyKey: `follow-up:run-${attempt}:0` });
      }
    } finally { db.close(); }
    const found = await request(`/boards/${first.id}/cards/${followUp.id}/follow-ups?runId=run-2&runId=run-1`);
    assert.deepEqual(found.data.map((item: { title: string }) => item.title), ["Later 2", "Later 1"]);
    assert.match((await request(`/boards/${first.id}/cards/${followUp.id}/follow-ups?runId=nope`)).data.error, /runId must name one of this card's runs/);
  } catch (error) {
    // A reset connection says nothing about why the server went away, so keep what it printed and how it ended.
    throw new Error(`${error instanceof Error ? error.stack : error}\nserver exit=${child.exitCode} signal=${child.signalCode} stderr: ${output()}`, { cause: error });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("Pi model settings validate per phase and the model list comes from pi --list-models", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-api-models-"));
  const repo = join(home, "repo"), fakePi = join(home, "pi-fake"), calls = join(home, "calls.txt");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(fakePi, `#!/bin/sh
echo "$@" >> '${calls}'
[ -f '${home}/fail' ] && { echo "billing error" >&2; exit 1; }
printf '%s\\n' 'provider      model              context  max-out  thinking  images' 'anthropic     claude-sonnet-4-5  200K     64K      yes       yes' 'openai-codex  gpt-5.5            400K     128K     yes       yes'
`);
  chmodSync(fakePi, 0o755);
  const { child, url } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    writeFileSync(join(home, "fail"), "");
    const failed = await request("/models");
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.data.models, []);
    assert.match(failed.data.error, /Could not list Pi models/);
    rmSync(join(home, "fail"));
    assert.deepEqual((await request("/models")).data, { models: ["anthropic/claude-sonnet-4-5", "openai-codex/gpt-5.5"] });
    assert.deepEqual((await request("/models")).data.models.length, 2);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["--list-models", "--list-models"], "successful lists are cached");

    for (const agentModels of [{ work: { model: "--help", thinking: "" } }, { work: { model: "a b" } }, { review: { thinking: "huge" } }, { deploy: {} }, "anthropic/x"])
      assert.equal((await request("/settings", "PATCH", { agentModels })).status, 400, JSON.stringify(agentModels));
    const global = { work: { model: "anthropic/claude-sonnet-4-5", thinking: "medium" }, conflict: { model: "", thinking: "" }, review: { model: "", thinking: "high" }, draft: { model: "", thinking: "" } };
    assert.deepEqual((await request("/settings", "PATCH", { agentModels: global })).data.agentModels, global);
    const board = (await request("/boards", "POST", { repo })).data;
    assert.deepEqual(board.agentModels, emptyAgentModels());
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { agentModels: {}, limitsEnabled: true })).status, 400);
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { agentModels: { conflict: { model: "-x" } } })).status, 400);
    const updated = await request(`/boards/${board.id}/settings`, "PATCH", { agentModels: { conflict: { model: " openai-codex/gpt-5.5 ", thinking: "xhigh" } } });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.data.agentModels, { ...emptyAgentModels(), conflict: { model: "openai-codex/gpt-5.5", thinking: "xhigh" } });
    assert.deepEqual((await request("/boards")).data.find((item: { id: string }) => item.id === board.id).agentModels, updated.data.agentModels);
    assert.deepEqual((await request("/settings")).data.agentModels, global);
    assert.equal((await request("/settings", "PATCH", { agentModels: { retry: { model: "anthropic/claude-opus-4-1" } } })).status, 400);
    const ladder = await request(`/boards/${board.id}/settings`, "PATCH", { agentModels: { retry: { model: "anthropic/claude-opus-4-1", thinking: "" } } });
    assert.equal(ladder.status, 200);
    assert.deepEqual(ladder.data.agentModels, { ...emptyAgentModels(), retry: { model: "anthropic/claude-opus-4-1", thinking: "" } });
    assert.equal("retry" in (await request(`/boards/${board.id}/settings`, "PATCH", { agentModels: { retry: { model: "", thinking: "" } } })).data.agentModels, false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("POST start while the server drains answers 202 queued and does not start a run", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-drain-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const { child, url } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Queued", body: "" })).data;
    assert.equal((await request(`/boards/${board.id}/cards/${card.id}/status`, "POST", { status: "ready" })).data.status, "ready");
    // With no active runs the drain finishes at once, and the server keeps serving until it is restarted.
    const drained = new Promise<void>(resolve => child.on("message", message => { if ((message as { type?: string }).type === "drained") resolve(); }));
    child.send({ type: "drain" });
    await drained;
    assert.equal((await request("/status")).data.draining, true);
    const started = await request(`/boards/${board.id}/cards/${card.id}/start`, "POST");
    assert.deepEqual(started, { status: 202, data: { queued: true, cardId: card.id } });
    assert.deepEqual((await request(`/boards/${board.id}/cards/${card.id}/runs`)).data, [], "no run starts during the drain");
    assert.equal((await request(`/boards/${board.id}/cards/${card.id}/start`, "POST")).status, 202, "queueing twice is harmless");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("card lists report the live tool and turn of a running card, and null once it finishes", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-live-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  // Starts a turn and a tool, then holds until the test creates the release file, then settles.
  const release = join(home, "release"), fakePi = join(home, "fake-pi");
  const event = (value: unknown) => `echo '${JSON.stringify(value)}'`;
  writeFileSync(fakePi, `#!/bin/sh
${event({ type: "turn_start" })}
${event({ type: "tool_execution_start", toolCallId: "a", toolName: "read" })}
${event({ type: "tool_execution_start", toolCallId: "b", toolName: "bad name!" })}
while [ ! -e '${release}' ]; do sleep 0.05; done
${event({ type: "turn_end" })}
${event({ type: "agent_settled", aborted: false })}
`);
  chmodSync(fakePi, 0o755);
  const { child, url } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Live", body: "" })).data;
    const lists = async () => [
      (await request("/cards")).data.find((item: { id: string }) => item.id === card.id),
      (await request(`/boards/${board.id}/cards`)).data.find((item: { id: string }) => item.id === card.id),
    ];
    assert.equal((await request(`/boards/${board.id}/cards/${card.id}/status`, "POST", { status: "ready" })).data.status, "ready");
    for (const item of await lists()) assert.equal(item.live, null, "a card that has not run reports null");
    assert.equal((await request(`/boards/${board.id}/cards/${card.id}/start`, "POST")).status, 202);
    const until = Date.now() + 10_000;
    let running = await lists();
    while (running[0].live?.tool !== "tool" && Date.now() < until) { await new Promise(resolve => setTimeout(resolve, 50)); running = await lists(); }
    for (const item of running) {
      assert.equal(item.status, "running");
      // The latest tool wins, and a name that fails the worker's check falls back to "tool".
      assert.deepEqual([item.live?.tool, item.live?.turn], ["tool", 1]);
      assert.ok(!Number.isNaN(Date.parse(item.live.since)));
    }
    const working = (await request("/running")).data;
    assert.deepEqual(working.map((item: { kind: string; cardId: string; boardId: string; repo: string; title: string; tool: string; queued: boolean }) => [item.kind, item.cardId, item.boardId, item.repo, item.title, item.tool, item.queued]),
      [["run", card.id, board.id, board.repo, "Live", "tool", false]], "running lists the run with its latest tool");
    assert.ok(!Number.isNaN(Date.parse(working[0].startedAt)));
    writeFileSync(release, "");
    const done = Date.now() + 10_000;
    let finished = await lists();
    while (finished[0].status === "running" && Date.now() < done) { await new Promise(resolve => setTimeout(resolve, 50)); finished = await lists(); }
    for (const item of finished) { assert.equal(item.status, "review"); assert.equal(item.live, null); }
    assert.deepEqual((await request("/running")).data, [], "a finished run leaves the list");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("requesting changes starts the next attempt at once and sends the comments to Pi", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-reqchanges-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const log = join(home, "prompts.log"), fakePi = join(home, "fake-pi");
  writeFileSync(fakePi, `#!/bin/sh
echo "$@" >> '${log}'
echo '${JSON.stringify({ type: "agent_settled", aborted: false })}'
`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    // An agent review claiming attempt 1 first would refuse the next attempt; this test is about a person's request.
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { autoReviewEnabled: false })).status, 200);
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Rework", body: "" })).data;
    const base = `/boards/${board.id}/cards/${card.id}`;
    await request(`${base}/status`, "POST", { status: "ready" });
    assert.equal((await request(`${base}/start`, "POST")).status, 202);
    const wait = async (attempts: number, status: string) => {
      const until = Date.now() + 15_000;
      while (Date.now() < until) {
        const runs = (await request(`${base}/runs`)).data as { status: string }[];
        if (runs.length === attempts && runs[0].status === status) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Expected ${attempts} attempts, latest ${status}: ${output()}`);
    };
    await wait(1, "review");
    const fingerprint = (await request(`${base}/review?fingerprint=1`)).data.fingerprint;
    assert.equal((await request(`${base}/comments`, "POST", { fingerprint, path: "", line: 0, body: "please rename the helper" })).status, 201);
    assert.equal((await request(`${base}/request-changes`, "POST", { fingerprint })).status, 200);
    await wait(2, "review");
    assert.match(readFileSync(log, "utf8"), /please rename the helper/);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * Serves a board at a 1-run limit: each title in `reviewed` has one attempt in Review, and a "Blocker" run holds the only
 * slot until `release()`. The fake Pi logs every prompt to `prompts()`.
 */
async function atRunLimit(reviewed: string[], scenario: (server: {
  request: (path: string, method?: string, input?: unknown) => Promise<{ status: number; data: any }>;
  cards: { id: string; base: string }[];
  boardId: string;
  db: DatabaseSync;
  release: () => void;
  prompts: () => string;
  until: (what: string, check: () => Promise<boolean>) => Promise<void>;
  runs: (base: string) => Promise<{ id: string; status: string }[]>;
  listed: (id: string) => Promise<{ reviewWait: string | null; startQueuedForSlot: boolean }>;
  history: (base: string) => Promise<string[]>;
  requestChanges: (base: string, comment: string) => Promise<void>;
}) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "topiary-reqlimit-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const log = join(home, "prompts.log"), release = join(home, "release"), fakePi = join(home, "fake-pi");
  writeFileSync(log, "");
  writeFileSync(fakePi, `#!/bin/sh
echo "$@" >> '${log}'
case "$*" in *Blocker*) while [ ! -f '${release}' ]; do sleep 0.05; done;; esac
echo '${JSON.stringify({ type: "agent_settled", aborted: false })}'
`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  let db: DatabaseSync | undefined;
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const boardId = (await request("/boards", "POST", { repo })).data.id as string;
    // These tests are about the run limit. Auto-review checks every 5 seconds, and on a slow machine a check lands while
    // the cards wait in Review and hands each one to a person, which hides "waiting on GitHub".
    assert.equal((await request(`/boards/${boardId}/settings`, "PATCH", { autoReviewEnabled: false })).status, 200);
    const until = async (what: string, check: () => Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${output()}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    const runs = async (base: string) => (await request(`${base}/runs`)).data as { id: string; status: string }[];
    const started = async (title: string) => {
      const card = (await request(`/boards/${boardId}/cards`, "POST", { title, body: "" })).data as { id: string };
      const base = `/boards/${boardId}/cards/${card.id}`;
      await request(`${base}/status`, "POST", { status: "ready" });
      assert.equal((await request(`${base}/start`, "POST")).status, 202);
      return { id: card.id, base };
    };
    const cards = [];
    for (const title of reviewed) {
      const card = await started(title);
      await until(`${title} to reach review`, async () => (await runs(card.base))[0]?.status === "review");
      cards.push(card);
    }
    const blocker = await started("Blocker");
    await until("the blocker to run", async () => (await runs(blocker.base))[0]?.status === "running");
    assert.equal((await request(`/boards/${boardId}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 1 })).status, 200);
    db = new DatabaseSync(join(home, "data", "topiary.sqlite"));
    await scenario({
      request, cards, boardId, db, until, runs,
      release: () => writeFileSync(release, ""),
      prompts: () => readFileSync(log, "utf8"),
      listed: async id => ((await request(`/boards/${boardId}/cards`)).data as { id: string; reviewWait: string | null; startQueuedForSlot: boolean }[]).find(item => item.id === id)!,
      history: async base => ((await request(`${base}/history`)).data as { text: string }[]).map(entry => entry.text),
      requestChanges: async (base, comment) => {
        const fingerprint = (await request(`${base}/review?fingerprint=1`)).data.fingerprint;
        assert.equal((await request(`${base}/comments`, "POST", { fingerprint, path: "", line: 0, body: comment })).status, 201);
        assert.equal((await request(`${base}/request-changes`, "POST", { fingerprint })).status, 200);
      },
    });
  } finally {
    db?.close(); // An open handle keeps board.sqlite locked on Windows.
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
}

test("requesting changes at the run limit queues the next attempt, which starts with the comments once a slot frees", async () => {
  await atRunLimit(["Rework"], async ({ cards: [card], release, prompts, until, runs, listed, history, requestChanges }) => {
    await requestChanges(card.base, "please rename the helper");
    assert.equal((await listed(card.id)).startQueuedForSlot, true, "the attempt waits for a slot");
    assert.equal((await listed(card.id)).reviewWait, "rerun_queued", "it is not the person's turn");
    assert.equal((await runs(card.base)).length, 1, "no attempt starts while the board is full");
    assert.ok((await history(card.base)).includes("Changes requested; the next attempt starts when a run slot frees."));
    assert.ok(!(await history(card.base)).some(text => /could not start the new attempt/.test(text)));

    release();
    await until("the queued attempt to reach review", async () => { const latest = await runs(card.base); return latest.length === 2 && latest[0].status === "review"; });
    assert.match(prompts(), /please rename the helper/);
    assert.ok((await history(card.base)).some(text => /Attempt 2 started with your requested changes/.test(text)));
    assert.equal((await listed(card.id)).startQueuedForSlot, false);
  });
});

test("a queued attempt for requested changes does not start while the card's pushed PR waits on GitHub", async () => {
  // "Witness" is queued after "Rework", so once Witness starts, auto pickup has passed over Rework with a free slot.
  await atRunLimit(["Rework", "Witness"], async ({ cards: [card, witness], boardId, db, release, prompts, until, runs, listed, requestChanges, history }) => {
    db.prepare("UPDATE boards SET integration='github-pr' WHERE id=?").run(boardId);
    // The pushed PR failed its checks, so it is not waiting on GitHub and changes can be requested.
    db.prepare("UPDATE cards SET prState='OPEN', prChecks='failing', prPushedRunId=? WHERE id=?").run((await runs(card.base))[0].id, card.id);
    assert.equal((await listed(card.id)).reviewWait, null);
    await requestChanges(card.base, "please rename the helper");
    await requestChanges(witness.base, "witness comment");
    assert.equal((await listed(card.id)).reviewWait, "rerun_queued");

    // The checks run again on GitHub: the PR waits there, and that shows over the queued rerun.
    db.prepare("UPDATE cards SET prChecks='pending' WHERE id=?").run(card.id);
    assert.equal((await listed(card.id)).reviewWait, "github");
    release();
    await until("the witness's queued attempt to start", async () => (await runs(witness.base)).length === 2);
    assert.equal((await runs(card.base)).length, 1, "no attempt starts beside the PR waiting on GitHub");
    assert.equal((await listed(card.id)).startQueuedForSlot, true, "the attempt stays queued");
    assert.deepEqual(db.prepare("SELECT state, body FROM review_comments WHERE cardId=?").all(card.id).map(row => ({ ...row })), [{ state: "requested", body: "please rename the helper" }], "the comments stay requested");
    assert.doesNotMatch(prompts(), /please rename the helper/);

    // The checks fail again: the PR no longer waits, so the queued attempt starts. (It then fails to fetch the PR
    // branch, since this repository has no origin; the test above covers the comments reaching Pi.)
    db.prepare("UPDATE cards SET prChecks='failing' WHERE id=?").run(card.id);
    await until("the queued attempt to start", async () => (await history(card.base)).includes("Attempt 2 started with your requested changes"));
    assert.equal((await listed(card.id)).startQueuedForSlot, false);
  });
});

test("requesting changes while waiting on GitHub or an unfinished dependency keeps the comments and starts nothing, even during a drain", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-reqwait-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const fakePi = join(home, "fake-pi");
  writeFileSync(fakePi, `#!/bin/sh\necho '${JSON.stringify({ type: "agent_settled", aborted: false })}'\n`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  let db: DatabaseSync | undefined;
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    // This fixture models a pushed PR waiting on CI. A review handoff would put it back in the person's hands.
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { autoReviewEnabled: false })).data.autoReviewEnabled, false);
    const toReview = async (title: string) => {
      const card = (await request(`/boards/${board.id}/cards`, "POST", { title, body: "" })).data;
      const base = `/boards/${board.id}/cards/${card.id}`;
      await request(`${base}/status`, "POST", { status: "ready" });
      assert.equal((await request(`${base}/start`, "POST")).status, 202);
      const until = Date.now() + 15_000;
      while ((await request(`${base}/runs`)).data[0]?.status !== "review") {
        if (Date.now() > until) throw new Error(`Run did not reach review: ${output()}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return { card, base };
    };
    db = new DatabaseSync(join(home, "data", "topiary.sqlite"));
    const cards = [];
    for (const title of ["Open", "Merged", "Open while draining", "Merged while draining"]) cards.push(await toReview(title));
    const late = await toReview("Late dependency");
    db!.prepare("UPDATE boards SET integration='github-pr' WHERE id=?").run(board.id);
    // GitHub holds a pushed PR whose checks have not failed, and a merged PR until the merge reaches origin/main.
    const requestWhileWaiting = async ({ card, base }: { card: { id: string }; base: string }, wait: "open" | "merged") => {
      if (wait === "merged") db!.prepare("UPDATE cards SET prState='MERGED' WHERE id=?").run(card.id);
      else db!.prepare("UPDATE cards SET prState='OPEN', prChecks='pending', prPushedRunId=(SELECT id FROM runs WHERE cardId=? ORDER BY attempt DESC LIMIT 1) WHERE id=?").run(card.id, card.id);
      const listed = async () => ((await request(`/boards/${board.id}/cards`)).data as { id: string; reviewWait: string; startQueued: boolean }[]).find(item => item.id === card.id)!;
      assert.equal((await listed()).reviewWait, "github");
      const fingerprint = (await request(`${base}/review?fingerprint=1`)).data.fingerprint;
      assert.equal((await request(`${base}/comments`, "POST", { fingerprint, path: "", line: 0, body: "rename it" })).status, 201);
      const result = await request(`${base}/request-changes`, "POST", { fingerprint });
      assert.equal(result.status, 200);
      assert.equal(result.data.filter((item: { state: string }) => item.state === "requested").length, 1, "the comment is kept as requested");
      // The route claims before it replies, so a run it started would already be listed.
      assert.equal((await request(`${base}/runs`)).data.length, 1, "no new attempt starts");
      assert.equal((await listed()).startQueued, false, "nothing is queued for later");
      assert.ok((await request(`${base}/history`)).data.some((entry: { text: string }) => /waiting on GitHub/.test(entry.text)));
    };
    await requestWhileWaiting(cards[0], "open");
    await requestWhileWaiting(cards[1], "merged");
    const drained = new Promise<void>(resolve => child.on("message", message => { if ((message as { type?: string }).type === "drained") resolve(); }));
    child.send({ type: "drain" });
    await drained;
    await requestWhileWaiting(cards[2], "open");
    await requestWhileWaiting(cards[3], "merged");

    // The server has the headers, but cannot decide whether to start until it has the whole request.
    const fingerprint = (await request(`${late.base}/review?fingerprint=1`)).data.fingerprint;
    assert.equal((await request(`${late.base}/comments`, "POST", { fingerprint, path: "", line: 0, body: "Keep this feedback" })).status, 201);
    const pending = httpRequest(`${url}/api${late.base}/request-changes`, { method: "POST", headers: { Expect: "100-continue", "Content-Type": "application/json" } });
    const continued = once(pending, "continue");
    pending.flushHeaders();
    await continued;
    try {
      assert.equal((await request(`${late.base}/dependencies`, "POST", { dependsOn: cards[0].card.id })).status, 200);
      const result = once(pending, "response");
      pending.end(JSON.stringify({ fingerprint }));
      const [response] = await result;
      response.resume();
      assert.equal(response.statusCode, 200);
    } finally { pending.destroy(); }
    assert.equal((await request(`${late.base}/comments`)).data[0].state, "requested");
    assert.equal((await request(`${late.base}/runs`)).data.length, 1);
    assert.equal((await request(`/boards/${board.id}/cards`)).data.find((card: { id: string }) => card.id === late.card.id).startQueued, false);
    assert.ok((await request(`${late.base}/history`)).data.some((entry: { text: string }) => /unfinished cards/.test(entry.text)));
  } finally {
    db?.close(); // An open handle keeps board.sqlite locked on Windows.
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("comments and requested changes on a stale snapshot are refused and change nothing, whether the work or its base moved (delivery/I2)", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-stale-review-"));
  const repo = join(home, "code", "alpha"), data = join(home, "data");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  mkdirSync(repo, { recursive: true }); mkdirSync(join(data, "worktrees"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", "README.md"); git(repo, "commit", "-qm", "initial");
  // The card waits in Review before the server starts, so the test needs no run to finish.
  const seed = new Board(join(data, "topiary.sqlite")), repoBoard = seed.addRepo(repo);
  seed.setAutoReview(repoBoard.id, false);
  const card = seed.createCard({ repo, title: "Rework", body: "" });
  seed.setStatus(card.id, "ready");
  const run = seed.claim(card.id), worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  seed.attach(run.id, process.pid, worktree);
  seed.finish(run.id, "review");
  seed.close();
  // Startup reconciliation's background `git status` must not take this fixture's index while the test writes it.
  const { child, url } = await startServer({ GIT_OPTIONAL_LOCKS: "0", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: join(home, "no-pi"), TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const base = `/boards/${repoBoard.id}/cards/${card.id}`;
    const comments = async () => ((await request(`${base}/comments`)).data as { body: string; state: string }[]).map(item => `${item.state}:${item.body}`).sort();
    const listed = async () => ((await request(`/boards/${repoBoard.id}/cards`)).data as { id: string; startQueued: boolean }[]).find(item => item.id === card.id)!;
    // The fingerprint covers the run, the merge base with main and the work's tree. Each case changes one of the last two.
    const work = () => ({ tree: git(worktree, "rev-parse", "HEAD^{tree}"), status: git(worktree, "status", "--porcelain"), base: git(worktree, "merge-base", "main", "HEAD") });
    const cases: { what: string; prepare?: () => void; change: () => void; moved: "tree" | "base" }[] = [
      { what: "the base moved", moved: "base",
        // The card adds a file main then adds too, so merging main moves the base and leaves the tree as it was.
        prepare: () => { writeFileSync(join(worktree, "other.txt"), "other\n"); git(worktree, "add", "other.txt"); git(worktree, "commit", "-qm", "card adds other.txt"); },
        change: () => {
          writeFileSync(join(repo, "other.txt"), "other\n"); git(repo, "add", "other.txt"); git(repo, "commit", "-qm", "main adds other.txt");
          git(worktree, "merge", "-q", "--no-edit", "main");
        } },
      { what: "the work changed", moved: "tree", change: () => writeFileSync(join(worktree, "README.md"), "original\nedited after the review\n") },
    ];
    const drafts: string[] = [];
    for (const { what, prepare, change, moved } of cases) {
      prepare?.();
      const fingerprint = (await request(`${base}/review?fingerprint=1`)).data.fingerprint as string;
      assert.equal((await request(`${base}/comments`, "POST", { fingerprint, path: "", line: 0, body: `before: ${what}` })).status, 201, what);
      drafts.push(`draft:before: ${what}`);
      const before = work();
      change();
      const after = work();
      if (moved === "base") assert.deepEqual({ tree: after.tree, status: after.status, baseMoved: after.base !== before.base }, { tree: before.tree, status: before.status, baseMoved: true }, "only the base moved");
      else assert.deepEqual({ base: after.base, statusChanged: after.status !== before.status }, { base: before.base, statusChanged: true }, "only the work changed");
      const comment = await request(`${base}/comments`, "POST", { fingerprint, path: "", line: 0, body: `after: ${what}` });
      assert.deepEqual({ status: comment.status, error: comment.data.error }, { status: 400, error: "Work changed since review; refresh the diff before commenting" }, what);
      const requested = await request(`${base}/request-changes`, "POST", { fingerprint });
      assert.deepEqual({ status: requested.status, error: requested.data.error }, { status: 400, error: "Work changed since review; refresh the diff before requesting changes" }, what);
      // The routes refuse before they write, so nothing is left to wait for.
      assert.deepEqual(await comments(), [...drafts].sort(), `${what}: no comment written or requested`);
      assert.equal((await request(`${base}/runs`)).data.length, 1, `${what}: no attempt started`);
      assert.equal((await listed()).startQueued, false, `${what}: none queued`);
    }
    assert.ok(!((await request(`${base}/history`)).data as { text: string }[]).some(entry => /Changes requested/.test(entry.text)));
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("changing the daily limit, budget or concurrency of pickup paused on an account failure keeps it off with its reason", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-pickup-paused-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  // Every run is refused for a bad API key, which pauses pickup for the whole board.
  const fakePi = join(home, "fake-pi"), errorMessage = '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
  writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage } })}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fakePi, 0o755);
  const { child, url, output } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    for (const title of ["Bad key", "Waiting"]) {
      const card = (await request(`/boards/${board.id}/cards`, "POST", { title, body: "" })).data;
      await request(`/boards/${board.id}/cards/${card.id}/status`, "POST", { status: "ready" });
    }
    assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", { autoPickupEnabled: true, autoPickupToggle: true, pickupConcurrency: 1 })).data.autoPickupEnabled, true);
    const current = async () => (await request("/boards")).data.find((item: { id: string }) => item.id === board.id);
    const until = Date.now() + 60_000;
    let paused = await current();
    while (paused.autoPickupEnabled) {
      if (Date.now() > until) throw new Error(`Pickup did not pause: ${output()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
      paused = await current();
    }
    assert.match(paused.autoPickupError, /authentication or billing/);
    const pauseFields = (item: Record<string, unknown>) => ({ autoPickupEnabled: item.autoPickupEnabled, autoPickupEnabledAt: item.autoPickupEnabledAt, autoPickupError: item.autoPickupError,
      pickupDailyLimit: item.pickupDailyLimit, limitsEnabled: item.limitsEnabled });
    // An older client resends the toggle it last polled, from before the pause, with the limit it changes.
    for (const rejected of [{ autoPickupEnabled: true, pickupConcurrency: 1, pickupDailyLimit: 4 }, { autoPickupToggle: true, pickupDailyLimit: 4 },
      { autoPickupEnabled: true, autoPickupToggle: false, pickupDailyLimit: 4 }, { autoPickupEnabled: true, autoPickupToggle: true, pickupDailyLimit: 100 },
      // The marker never rides along with another setting, and the toggle never drops one.
      { autoPickupToggle: true, limitsEnabled: !paused.limitsEnabled },
      { autoPickupEnabled: true, autoPickupToggle: true, limitsEnabled: !paused.limitsEnabled }]) {
      assert.equal((await request(`/boards/${board.id}/settings`, "PATCH", rejected)).status, 400, JSON.stringify(rejected));
      assert.deepEqual(pauseFields(await current()), pauseFields(paused), `${JSON.stringify(rejected)} changes nothing`);
    }
    for (const [patch, key, value] of [[{ pickupDailyLimit: 4 }, "pickupDailyLimit", 4], [{ pickupCostBudget: 5 }, "pickupCostBudget", 5], [{ pickupConcurrency: 2 }, "pickupConcurrency", 2]] as const) {
      const updated = await request(`/boards/${board.id}/settings`, "PATCH", patch);
      assert.equal(updated.status, 200, JSON.stringify(updated.data));
      assert.equal(updated.data[key], value);
      assert.equal(updated.data.autoPickupEnabled, false, `${key} does not turn pickup back on`);
      assert.equal(updated.data.autoPickupEnabledAt, null);
      assert.equal(updated.data.autoPickupError, paused.autoPickupError, `${key} keeps the reason pickup paused`);
    }
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("a person ticks the reviewer's checks over HTTP and reads them back from the run's review", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-checks-"));
  const repo = join(home, "code", "alpha");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  const { child, url } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data") });
  let db: DatabaseSync | undefined;
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const board = (await request("/boards", "POST", { repo })).data;
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Checked by hand", body: "" })).data;
    const base = `/boards/${board.id}/cards/${card.id}`;
    // A finished agent review of the card's run that left two checks for a person.
    db = new DatabaseSync(join(home, "data", "topiary.sqlite"));
    db.prepare(`INSERT INTO auto_review_jobs(cardId, runId, state, details, startedAt, finishedAt, humanChecks, humanChecksRevision)
      VALUES (?, 'run-1', 'needs_human', 'Agent requested human review: look', '2026-01-01', '2026-01-01', ?, 3)`).run(card.id, JSON.stringify(["Check dark mode", "Check light mode"]));
    const ticked = await request(`${base}/human-checks`, "POST", { runId: "run-1", revision: 3, index: 1, ticked: true });
    assert.equal(ticked.status, 200, JSON.stringify(ticked.data));
    assert.equal(ticked.data.humanChecksTicked, "[1]");
    const [job] = (await request(`${base}/auto-review`)).data;
    assert.equal(job.humanChecksTicked, "[1]", "the tick is kept on the run");
    assert.equal(job.humanChecksRevision, 4, "the save moved the revision on");
    // A save made on the list as it was before the last save is refused, so the client reloads.
    const stale = await request(`${base}/human-checks`, "POST", { runId: "run-1", revision: 3, index: 0, ticked: true });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, "checklist_stale");
    assert.match(stale.data.error, /checklist changed/);
    assert.equal((await request(`${base}/human-checks`, "POST", { runId: "run-1", index: 0, ticked: true })).status, 400, "a tick must name its checklist");
    assert.equal((await request(`${base}/human-checks`, "POST", { runId: "run-1", revision: 4, index: 5, ticked: true })).status, 400);
    assert.deepEqual((({ humanChecksTicked, humanChecksRevision }) => ({ humanChecksTicked, humanChecksRevision }))((await request(`${base}/auto-review`)).data[0]),
      { humanChecksTicked: "[1]", humanChecksRevision: 4 }, "refused saves change nothing");
    const next = await request(`${base}/human-checks`, "POST", { runId: "run-1", revision: 4, index: 0, ticked: true });
    assert.equal(next.status, 200);
    assert.equal(next.data.humanChecksTicked, "[0,1]");
  } finally {
    db?.close(); // An open handle keeps the database locked on Windows.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});
