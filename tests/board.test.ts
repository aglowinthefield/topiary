import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, CardChangedError } from "../server/board.js";
import { cardHistory } from "../server/card-history.js";
import { reportFromOutput } from "../server/migrations/00000000T0000-baseline.js";
import { emptyAgentModels, validateAgentModels } from "../shared/agent-models.js";
import { DatabaseSync } from "node:sqlite";
import { insertCard, preMigrationDatabase } from "./pre-migration.js";
import type { Finding } from "../shared/findings.js";

test("a follow-up decision sent from Triage changes nothing once the card has left Triage", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    // A stale Start (and its plan rewrite) cannot reopen a follow-up someone already dropped.
    const dropped = board.createCard({ title: "Drop me", body: "", repo: dir, idempotencyKey: "follow-up:run-1:0" });
    assert.equal(board.closeReview(dropped.id, { reason: "not-needed", from: "triage" }).status, "done");
    assert.throws(() => board.setStatus(dropped.id, "ready", undefined, { from: "triage" }), CardChangedError);
    assert.throws(() => board.updateCard(dropped.id, { title: "Plan it", body: "", repo: dir, from: "triage" }), CardChangedError);
    assert.equal(board.getCard(dropped.id)!.status, "done");
    assert.equal(board.getCard(dropped.id)!.title, "Drop me");
    // A plan rewrite based on text that has since been edited is refused, even while the card is still in Triage.
    const edited = board.createCard({ title: "Edit me", body: "old", repo: dir, idempotencyKey: "follow-up:run-1:2" });
    board.updateCard(edited.id, { title: "Edit me", body: "newer", repo: dir });
    assert.throws(() => board.updateCard(edited.id, { title: "Plan: Edit me", body: "plan old", repo: dir, from: "triage", checked: { title: "Edit me", body: "old" } }), CardChangedError);
    assert.equal(board.getCard(edited.id)!.body, "newer");
    assert.equal(board.updateCard(edited.id, { title: "Plan: Edit me", body: "plan newer", repo: dir, from: "triage", checked: { title: "Edit me", body: "newer" } }).body, "plan newer");
    // A stale Drop cannot close a follow-up that has already run.
    const ran = board.createCard({ title: "Run me", body: "", repo: dir, idempotencyKey: "follow-up:run-1:1" });
    assert.equal(board.setStatus(ran.id, "ready", undefined, { from: "triage" }).status, "ready");
    board.finish(board.claim(ran.id).id, "review");
    assert.throws(() => board.closeReview(ran.id, { reason: "not-needed", from: "triage" }), CardChangedError);
    assert.equal(board.getCard(ran.id)!.status, "review");
    // The run's follow-ups include archived ones, and not those of a run whose id merely starts the same way.
    board.setArchived(dir, [dropped.id], true);
    board.createCard({ title: "Other run", body: "", repo: dir, idempotencyKey: "follow-up:run-10:0" });
    board.createCard({ title: "Look-alike", body: "", repo: dir, idempotencyKey: "follow-up:run-1:other:0" });
    board.createCard({ title: "No index", body: "", repo: dir, idempotencyKey: "follow-up:run-1:" });
    assert.deepEqual(board.listFollowUps(dir, "run-1").map(card => [card.id, card.status]).sort(), [[dropped.id, "archived"], [ran.id, "review"], [edited.id, "triage"]].sort());
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a follow-up row's Start or Drop changes nothing once its card was renamed, or when it names another follow-up", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const card = board.createCard({ title: "Run the backfill", body: "", repo: dir, idempotencyKey: "follow-up:run-1:0" });
    board.updateCard(card.id, { title: "Run the backfill on staging first", body: "", repo: dir });
    const shown = { key: "follow-up:run-1:0", title: "Run the backfill" };
    assert.throws(() => board.setStatus(card.id, "ready", undefined, { from: "triage", followUp: shown }), CardChangedError);
    assert.throws(() => board.closeReview(card.id, { reason: "not-needed", from: "triage", followUp: shown }), CardChangedError);
    const otherRow = { key: "follow-up:run-1:1", title: "Run the backfill on staging first" };
    assert.throws(() => board.closeReview(card.id, { reason: "not-needed", from: "triage", followUp: otherRow }), CardChangedError);
    assert.equal(board.getCard(card.id)!.status, "triage");
    // Under the title it has now, the decision goes through.
    assert.equal(board.setStatus(card.id, "ready", undefined, { from: "triage", followUp: { ...shown, title: "Run the backfill on staging first" } }).status, "ready");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("manual cards persist and only one active attempt may be claimed", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const card = board.createCard({ title: "Fix the feed", body: "Reproduce first", repo: dir });
    assert.equal(board.listCards()[0]?.title, "Fix the feed");
    assert.equal(card.status, "triage");
    assert.throws(() => board.claim(card.id), /Move.*Ready/);
    assert.equal(board.listRuns(card.id).length, 0);
    assert.equal(board.setStatus(card.id, "ready").status, "ready");
    const run = board.claim(card.id);
    assert.equal(run.attempt, 1);
    assert.throws(() => board.claim(card.id), /active run/);
    board.finish(run.id, "failed", "Worker exited");
    assert.equal(board.claim(card.id).attempt, 2);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only Done cards on the same board archive, atomically, and restore to Done", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const [a, b, open] = ["A", "B", "Open"].map(title => board.createCard({ title, body: "", repo: dir }));
    const other = board.createCard({ title: "Other", body: "", repo: join(dir, "other") });
    for (const card of [a, b, other]) board.setStatus(card.id, "done");
    assert.throws(() => board.setArchived(dir, [a.id, open.id], true), /Only Done/);
    assert.throws(() => board.setArchived(dir, [a.id, other.id], true), /not found on this board/);
    assert.throws(() => board.setArchived(dir, [], true), /between 1 and 500/);
    assert.equal(board.getCard(a.id)?.status, "done", "a rejected batch changes nothing");
    assert.deepEqual(board.setArchived(dir, [a.id, b.id, a.id], true).map(card => card.status), ["archived", "archived"]);
    assert.throws(() => board.setStatus(a.id, "ready"), /Restore this archived card/);
    assert.throws(() => board.claim(a.id), /Restore this archived card/);
    assert.throws(() => board.setArchived(dir, [a.id], true), /Only Done/);
    assert.equal(board.setArchived(dir, [a.id], false)[0].status, "done");
    assert.throws(() => board.setArchived(dir, [a.id], false), /Only archived/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("existing Ready cards stay Ready when the database opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), first = new Board(path);
    const card = first.createCard({ title: "Already approved", body: "", repo: dir });
    first.close();
    const legacy = new DatabaseSync(path);
    legacy.prepare("UPDATE cards SET status='ready' WHERE id=?").run(card.id);
    legacy.close();
    const upgraded = new Board(path);
    assert.equal(upgraded.getCard(card.id)?.status, "ready");
    assert.equal(upgraded.claim(card.id).attempt, 1);
    upgraded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an idempotency key returns the board's existing card, in any status", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const board = new Board(join(dir, "board.sqlite")), other = join(dir, "other");
    const first = board.createCard({ title: "Nightly", body: "", repo: dir, idempotencyKey: "nightly-1" });
    assert.equal(first.idempotencyKey, "nightly-1");
    const again = board.createCard({ title: "Changed title", body: "x", repo: dir, idempotencyKey: "nightly-1" });
    assert.equal(again.id, first.id);
    assert.equal(again.title, "Nightly");
    board.setStatus(first.id, "done");
    board.setArchived(dir, [first.id], true);
    assert.equal(board.createCard({ title: "Nightly", body: "", repo: dir, idempotencyKey: "nightly-1" }).id, first.id, "archived cards still match");
    const elsewhere = board.createCard({ title: "Nightly", body: "", repo: other, idempotencyKey: "nightly-1" });
    assert.notEqual(elsewhere.id, first.id, "another board can reuse the key");
    const plain = [board.createCard({ title: "Plain", body: "", repo: dir }), board.createCard({ title: "Plain", body: "", repo: dir })];
    assert.notEqual(plain[0].id, plain[1].id);
    assert.equal(plain[0].idempotencyKey, null);
    assert.equal(board.listCards(dir).length, 3);
    assert.throws(() => board.createCard({ title: "Long", body: "", repo: dir, idempotencyKey: "k".repeat(201) }), /1 to 200/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("older card tables gain a nullable idempotency key with a per-board unique index", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE cards (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL)");
    legacy.prepare("INSERT INTO cards VALUES ('old', 'Old', '', ?, 'triage', 'manual', '2025-01-01', '2025-01-01')").run(dir);
    legacy.close();
    const board = new Board(path);
    assert.equal(board.getCard("old")?.idempotencyKey, null);
    const keyed = board.createCard({ title: "New", body: "", repo: dir, idempotencyKey: "k" });
    board.close();
    const raw = new DatabaseSync(path);
    assert.throws(() => raw.prepare("INSERT INTO cards(id, title, body, repo, status, source, idempotencyKey, createdAt, updatedAt) VALUES ('dup', 'Dup', '', ?, 'triage', 'manual', 'k', '', '')").run(dir), /UNIQUE/);
    raw.close();
    assert.ok(keyed.id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a card records where it came from, and older cards get the source their key prefix names", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite");
    const board = new Board(path);
    assert.equal(board.createCard({ title: "Typed", body: "", repo: dir, origin: "ui" }).source, "ui");
    assert.equal(board.createCard({ title: "Script", body: "", repo: dir }).source, "api");
    assert.equal(board.createCard({ title: "Agent", body: "", repo: dir, source: "hermes" }).source, "hermes");
    assert.equal(board.createCard({ title: "Old Hermes", body: "", repo: dir, idempotencyKey: "hermes:t_new" }).source, "hermes", "a key prefix stands in for a missing source");
    assert.equal(board.createCard({ title: "CLI", body: "", repo: dir, idempotencyKey: "plan:x:y", source: "cli" }).source, "cli", "an explicit source wins over the key");
    board.close();
    const legacy = join(dir, "legacy.sqlite"), raw = preMigrationDatabase(legacy);
    const keys = ["hermes:t_1", "plan:card:a", "follow-up:run:0", "sentinel:4:abc:def", "request:issues/comments:9", "topiary-local-1234", "nightly-1", null];
    const ids = keys.map((idempotencyKey, index) => { insertCard(raw, { id: `legacy-${index}`, repo: dir, idempotencyKey }); return `legacy-${index}`; });
    raw.exec("PRAGMA user_version = 1");
    raw.close();
    const migrated = new Board(legacy);
    assert.deepEqual(ids.map(id => migrated.getCard(id)!.source), ["hermes", "plan", "follow-up", "sentinel", "pr-comment", "manual", "manual", "manual"]);
    migrated.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("job cards left by the removed sentinels are archived once, keeping their old status in history", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite");
    const raw = preMigrationDatabase(path);
    raw.exec("ALTER TABLE cards ADD COLUMN sentinelId TEXT; PRAGMA user_version = 2");
    const ids = ["fix", "request", "linked", "plain"], [fix, request, linked, plain] = ids;
    insertCard(raw, { id: fix, repo: dir, status: "review", idempotencyKey: "sentinel:4:abc:def" });
    insertCard(raw, { id: request, repo: dir, status: "failed", idempotencyKey: "request:c1" });
    insertCard(raw, { id: linked, repo: dir, status: "done" });
    raw.prepare("UPDATE cards SET sentinelId='sentinel-1' WHERE id=?").run(linked);
    insertCard(raw, { id: plain, repo: dir, status: "review", idempotencyKey: "plan:x:y" });
    raw.close();
    const migrated = new Board(path);
    assert.deepEqual(ids.map(id => migrated.getCard(id)!.status), ["archived", "archived", "archived", "review"]);
    assert.equal(migrated.listCardEvents(fix).at(-1)?.fromStatus, "review");
    migrated.close();
    const restore = new DatabaseSync(path);
    restore.prepare("UPDATE cards SET status='review' WHERE id=?").run(fix);
    restore.close();
    const reopened = new Board(path);
    assert.equal(reopened.getCard(fix)!.status, "review", "the migration runs once, so a card restored afterwards stays restored");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("settings default to notifications off and persist across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), first = new Board(path);
    assert.deepEqual(first.getSettings(), { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(first.updateSettings({ confirmRunStart: true }), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.equal(first.updateSettings({ density: "cozy" }).density, "cozy");
    assert.equal(first.updateSettings({ showCardModels: true }).showCardModels, true);
    assert.equal(first.updateSettings({ showCardModels: false }).showCardModels, false);
    assert.equal(first.updateSettings({ density: "default" }).density, "default");
    assert.deepEqual(first.updateSettings({ cardDetailsLayout: "side" }), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "side", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(first.updateSettings({ theme: "compline", notifyOnReview: true }), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "compline", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    first.close();
    const second = new Board(path);
    assert.deepEqual(second.getSettings(), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "compline", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(second.updateSettings({ theme: "light" }), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "light", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(second.updateSettings({ theme: "default" }), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("existing settings databases gain the Default theme without losing preferences", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-theme-migration-"));
  try {
    const path = join(dir, "board.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY, confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL)");
    legacy.exec("INSERT INTO settings VALUES (1, 1, 'side')");
    legacy.close();
    const board = new Board(path);
    assert.deepEqual(board.getSettings(), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "side", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A settings table as the Discord-only Topiary left it. */
function legacyWebhookDatabase(dir: string, discordWebhookUrl: string) {
  const path = join(dir, "board.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL DEFAULT 'dialog', theme TEXT NOT NULL DEFAULT 'default', discordWebhookUrl TEXT NOT NULL DEFAULT '')");
  legacy.prepare("INSERT INTO settings(id, confirmRunStart, discordWebhookUrl) VALUES (1, 0, ?)").run(discordWebhookUrl);
  legacy.close();
  return path;
}

test("a blank legacy Discord webhook leaves the general webhook empty in JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-webhook-migration-"));
  try {
    const board = new Board(legacyWebhookDatabase(dir, ""));
    assert.deepEqual([board.getSettings().webhookUrl, board.getSettings().webhookFormat], ["", "json"]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a saved Discord webhook moves over in Discord format, and survives a rollback and a re-upgrade", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-webhook-migration-"));
  try {
    const path = legacyWebhookDatabase(dir, "https://discord.com/api/webhooks/1/a");
    const upgraded = new Board(path);
    assert.deepEqual([upgraded.getSettings().webhookUrl, upgraded.getSettings().webhookFormat], ["https://discord.com/api/webhooks/1/a", "discord"]);
    upgraded.updateSettings({ webhookUrl: "https://example.com/hook", webhookFormat: "json" });
    upgraded.close();
    // An older Topiary still reads and writes its own column.
    const rolledBack = new DatabaseSync(path);
    assert.equal((rolledBack.prepare("SELECT discordWebhookUrl FROM settings WHERE id=1").get() as { discordWebhookUrl: string }).discordWebhookUrl, "https://discord.com/api/webhooks/1/a");
    rolledBack.exec("UPDATE settings SET discordWebhookUrl='https://discord.com/api/webhooks/2/b' WHERE id=1");
    rolledBack.close();
    const reupgraded = new Board(path);
    assert.deepEqual([reupgraded.getSettings().webhookUrl, reupgraded.getSettings().webhookFormat], ["https://example.com/hook", "json"]);
    reupgraded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Compline database can save Light without losing its preferences", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-theme-upgrade-"));
  try {
    const path = join(dir, "board.sqlite");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL, theme TEXT NOT NULL DEFAULT 'default' CHECK(theme IN ('default', 'compline'))); INSERT INTO settings VALUES (1, 1, 'side', 'compline')");
    old.close();
    const board = new Board(path);
    assert.deepEqual(board.getSettings(), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "side", theme: "compline", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(board.updateSettings({ theme: "light" }), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "side", theme: "light", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    board.close();
    const reopened = new Board(path);
    assert.equal(reopened.getSettings().theme, "light");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a database from before Hearth can save it without losing density or models", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-hearth-upgrade-"));
  try {
    const path = join(dir, "board.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL, theme TEXT NOT NULL DEFAULT 'default' CHECK(theme IN ('default', 'compline', 'light')), notifyOnReview INTEGER NOT NULL DEFAULT 0, agentModels TEXT NOT NULL DEFAULT '{}', density TEXT NOT NULL DEFAULT 'default');
      INSERT INTO settings VALUES (1, 1, 'side', 'light', 1, '{}', 'cozy');`);
    old.close();
    const board = new Board(path);
    assert.deepEqual(board.updateSettings({ theme: "hearth" }), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "hearth", density: "cozy", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    board.close();
    const reopened = new Board(path);
    assert.equal(reopened.getSettings().theme, "hearth");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an older Dark preference maps to the unchanged Default palette", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-dark-upgrade-"));
  try {
    const path = join(dir, "board.sqlite");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL, theme TEXT NOT NULL DEFAULT 'dark' CHECK(theme IN ('dark', 'light'))); INSERT INTO settings VALUES (1, 1, 'side', 'dark')");
    old.close();
    const board = new Board(path);
    assert.deepEqual(board.getSettings(), { confirmRunStart: true, notifyOnReview: false, cardDetailsLayout: "side", theme: "default", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.equal(board.updateSettings({ theme: "compline" }).theme, "compline");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review comments remain on their original snapshot and feedback persists until a new reviewed run", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-feedback-"));
  try {
    const path = join(dir, "board.sqlite"), board = new Board(path);
    const card = board.createCard({ title: "Review", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const first = board.claim(card.id);
    board.finish(first.id, "review");
    const fingerprint = "a".repeat(64);
    const comment = board.addReviewComment(card.id, first.id, fingerprint, "src/app.ts", 12, "add", "const next = 1;", "Please handle null", 42);
    assert.equal(board.listReviewComments(card.id)[0]?.id, comment.id);
    assert.equal(board.listReviewComments(card.id)[0]?.fileLine, 42);
    const stale = board.addReviewComment(card.id, first.id, "b".repeat(64), "src/app.ts", 8, "remove", "old", "Old draft");
    assert.throws(() => board.requestChanges(card.id, first.id, fingerprint), /Remove draft comments on older diffs/);
    assert.equal(board.hasDraftReviewComments(card.id, first.id), true);
    board.deleteReviewComment(card.id, stale.id);
    assert.throws(() => board.requestChanges(card.id, first.id, "b".repeat(64)), /current diff|comments/i);
    assert.deepEqual([board.getCard(card.id)?.attempts, board.getCard(card.id)?.reviewRounds], [1, 0]);
    board.requestChanges(card.id, first.id, fingerprint);
    assert.equal(board.getCard(card.id)?.reviewRounds, 1);
    assert.equal(board.hasDraftReviewComments(card.id, first.id), false);
    assert.equal(board.hasRequestedChanges(card.id, first.id), true);
    assert.deepEqual(board.getFeedbackForRun(card.id).map(item => item.body), ["Please handle null"]);
    assert.throws(() => board.addReviewComment(card.id, first.id, fingerprint, "src/app.ts", 14, "add", "x", "More"), /already requested/i);
    const retry = board.claim(card.id);
    assert.deepEqual(board.getFeedbackForRun(card.id).map(item => item.id), [comment.id]);
    board.finish(retry.id, "failed");
    assert.deepEqual(board.getFeedbackForRun(card.id).map(item => item.id), [comment.id]);
    const next = board.claim(card.id);
    board.finish(next.id, "review");
    assert.deepEqual(board.getFeedbackForRun(card.id), []);
    assert.deepEqual([board.listCards(dir)[0]?.attempts, board.listCards(dir)[0]?.reviewRounds], [3, 1]);
    assert.equal(board.listReviewComments(card.id)[0]?.runId, first.id);
    board.close();
    const reopened = new Board(path);
    assert.equal(reopened.listReviewComments(card.id)[0]?.body, "Please handle null");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("repository boards retain cards and keep attempted work in its original repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), first = new Board(path);
    const alpha = join(dir, "alpha"), beta = join(dir, "beta");
    first.addRepo(alpha);
    first.addRepo(beta);
    const card = first.createCard({ title: "Alpha work", body: "", repo: alpha });
    first.createCard({ title: "Beta work", body: "", repo: beta });
    assert.deepEqual(first.listRepos(), [alpha, beta]);
    assert.deepEqual(first.listCards(alpha).map(item => item.title), ["Alpha work"]);
    assert.deepEqual(first.listCards(beta).map(item => item.title), ["Beta work"]);
    first.setStatus(card.id, "ready");
    const run = first.claim(card.id);
    first.finish(run.id, "failed");
    assert.throws(() => first.updateCard(card.id, { title: "Moved", body: "", repo: beta }), /repository/i);
    first.close();
    const second = new Board(path);
    assert.deepEqual(second.listRepos(), [alpha, beta]);
    assert.deepEqual(second.listCards(alpha).map(item => item.title), ["Alpha work"]);
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("existing boards gain default appearance without losing settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-appearance-upgrade-"));
  const path = join(dir, "board.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0, autoCollapseEmptySwimlanes INTEGER NOT NULL DEFAULT 0)");
    legacy.prepare("INSERT INTO boards(id, repo, autoCollapseEmptySwimlanes) VALUES (?, ?, 1)").run("old", dir);
    legacy.close();
    const board = new Board(path);
    assert.deepEqual([board.getBoard("old")?.icon, board.getBoard("old")?.color, board.getBoard("old")?.remoteUrl], ["juniper", "violet", ""]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("boards on a retired icon move to a current one once, and new boards start on the first", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-appearance-retired-"));
  const path = join(dir, "board.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT 'sprinkle_donut'); PRAGMA user_version = 4");
    const add = legacy.prepare("INSERT INTO boards(id, repo, icon) VALUES (?, ?, ?)");
    const boards = [["donut", "sprinkle_donut"], ["latte", "iced_latte"], ["odd", "pretzel"], ["smile", "topiary_smile"], ["calm", "topiary_calm"], ["gasp", "topiary_gasp"], ["kept", "larch"]];
    for (const [id, icon] of boards) add.run(id, join(dir, id), icon);
    legacy.close();
    const board = new Board(path);
    assert.deepEqual(boards.map(([id]) => board.getBoard(id)?.icon), ["juniper", "chamomile", "juniper", "juniper", "cypress", "spruce", "larch"]);
    assert.equal(board.addRepo(join(dir, "new")).icon, "juniper", "the table's old default is not used");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("repository appearance is independent, survives restart, and stays with an archived board", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-appearance-"));
  const path = join(dir, "board.sqlite");
  try {
    const board = new Board(path);
    const first = board.addRepo(join(dir, "first"));
    const second = board.addRepo(join(dir, "second"));
    assert.equal(first.icon, "juniper");
    assert.equal(first.color, "violet");
    assert.deepEqual([second.icon, second.color], ["juniper", "violet"]);
    assert.deepEqual([board.setAppearance(first.id, "cedar", "coral").icon, board.getBoard(first.id)?.color], ["cedar", "coral"]);
    assert.deepEqual([board.getBoard(second.id)?.icon, board.getBoard(second.id)?.color], ["juniper", "violet"]);
    assert.equal(board.setRemoteUrl(first.id, "https://github.com/o/first").remoteUrl, "https://github.com/o/first");
    assert.throws(() => board.setRemoteUrl(first.id, "file:///etc/passwd"), /http/);
    assert.equal(board.getBoard(second.id)?.remoteUrl, "");
    board.archiveBoard(first.id);
    board.close();
    const reopened = new Board(path);
    assert.deepEqual([reopened.addRepo(join(dir, "first")).icon, reopened.getBoard(first.id)?.color], ["cedar", "coral"]);
    assert.equal(reopened.getBoard(first.id)?.remoteUrl, "https://github.com/o/first");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("edit a board before attempts and remove it without deleting cards", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), oldRoot = join(dir, "wrong"), root = join(dir, "repo");
    const board = new Board(path);
    const old = board.addRepo(oldRoot);
    const card = board.createCard({ title: "Keep this card", body: "", repo: oldRoot });
    assert.equal(board.renameBoard(old.id, root).repo, root);
    assert.equal(board.getCard(card.id)?.repo, root);
    assert.deepEqual(board.listCards(oldRoot), []);
    board.archiveBoard(old.id);
    assert.deepEqual(board.listBoards(), []);
    assert.equal(board.getCard(card.id)?.title, "Keep this card");
    board.close();
    const reopened = new Board(path);
    assert.deepEqual(reopened.listBoards(), []);
    assert.equal(reopened.addRepo(root).id, old.id);
    assert.equal(reopened.listCards(root)[0]?.id, card.id);
    reopened.setStatus(card.id, "ready");
    const run = reopened.claim(card.id);
    reopened.finish(run.id, "review");
    assert.throws(() => reopened.renameBoard(old.id, oldRoot), /attempt/);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cannot remove a board while a run is active or interrupted", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), repo = join(dir, "repo");
    const board = new Board(path), item = board.addRepo(repo);
    const card = board.createCard({ title: "In progress", body: "", repo });
    board.setStatus(card.id, "ready");
    board.claim(card.id);
    assert.throws(() => board.archiveBoard(item.id), /running or interrupted/);
    board.close();
    const restarted = new Board(path);
    assert.throws(() => restarted.archiveBoard(item.id), /running or interrupted/);
    restarted.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("existing cards become repository boards without losing runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), repo = join(dir, "repo");
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE cards (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), attempt INTEGER NOT NULL, status TEXT NOT NULL, pid INTEGER, worktree TEXT, sessionId TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', error TEXT, startedAt TEXT NOT NULL, finishedAt TEXT, UNIQUE(cardId, attempt));`);
    legacy.prepare("INSERT INTO cards VALUES (?, 'Before migration', '', ?, 'review', 'manual', '2026-01-01', '2026-01-01')").run("old-card", repo);
    legacy.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, output, startedAt) VALUES ('old-run', 'old-card', 1, 'review', 'old-session', ?, '2026-01-01')").run("\nTurn 1: read ×1\nTurn 3: bash ×1\n");
    legacy.close();
    const board = new Board(path);
    assert.deepEqual(board.listRepos(), [repo]);
    const migrated = board.boardForRepo(repo)!;
    assert.deepEqual([migrated.autoReviewEnabled, migrated.autoReviewEnabledAt], [false, null], "a board backfilled from old cards keeps auto-review off");
    assert.equal(board.listCards(repo)[0]?.id, "old-card");
    assert.equal(board.listCards(repo)[0]?.priority, 0, "cards from before priorities migrate to Normal");
    assert.equal(board.listRuns("old-card")[0]?.sessionId, "old-session");
    assert.equal(board.listCards(repo)[0]?.turns, 3);
    assert.equal(board.listCards(repo)[0]?.turnsIncomplete, 1);
    assert.equal(board.listRuns("old-card")[0]?.cost, null, "pre-usage attempts show no recorded cost");
    assert.equal(board.listRuns("old-card")[0]?.inputTokens, null);
    assert.equal(board.listCards(repo)[0]?.cost, null);
    const next = board.claim("old-card");
    assert.equal(board.getRun(next.id)?.cost, 0, "new attempts start recording at zero");
    board.recordUsage(next.id, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.5 });
    assert.equal(board.listCards(repo)[0]?.cost, 0.5);
    assert.equal(board.listCards(repo)[0]?.usageIncomplete, 1);
    board.completeTurn(next.id);
    board.completeTurn(next.id);
    assert.equal(board.listCards(repo)[0]?.turns, 5);
    board.finish(next.id, "review");
    board.close();
    const reopened = new Board(path);
    assert.deepEqual(reopened.listRepos(), [repo]);
    assert.equal(reopened.listCards(repo)[0]?.turns, 5);
    assert.equal(reopened.listCards(repo)[0]?.turnsIncomplete, 1);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("older approval tables gain prepared merge columns without losing pending approvals", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), legacy = preMigrationDatabase(path);
    const closed = { id: "closed" }, pending = { id: "pending" }, pendingRun = { id: "run-pending" };
    insertCard(legacy, { id: closed.id, repo: dir, status: "done" });
    insertCard(legacy, { id: pending.id, repo: dir, status: "review" });
    for (const id of [closed.id, pending.id]) legacy.prepare("INSERT INTO runs(id, cardId, attempt, status, sessionId, startedAt, finishedAt, changedFiles) VALUES (?, ?, 1, 'review', 's', '2026-10-01', '2026-10-01', 1)").run(`run-${id}`, id);
    legacy.exec("DROP TABLE approvals; CREATE TABLE approvals (cardId TEXT PRIMARY KEY, runId TEXT NOT NULL, candidate TEXT NOT NULL)");
    legacy.prepare("INSERT INTO approvals VALUES (?, ?, ?)").run(pending.id, pendingRun.id, "old-commit");
    legacy.close();

    const upgraded = new Board(path);
    assert.equal(upgraded.setStatus(closed.id, "ready").status, "review");
    assert.deepEqual({ ...upgraded.getApproval(pending.id) }, { cardId: pending.id, runId: pendingRun.id, candidate: "old-commit", preparedHead: null, merged: 0 });
    upgraded.close();
    const reopened = new Board(path);
    assert.equal(reopened.getApproval(pending.id)?.candidate, "old-commit");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("existing repository boards gain removal support on upgrade", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite"), repo = join(dir, "repo");
    const item = { id: "b1" }, legacy = preMigrationDatabase(path);
    legacy.exec("DROP TABLE boards; CREATE TABLE boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE)");
    legacy.prepare("INSERT INTO boards(id, repo) VALUES (?, ?)").run(item.id, repo);
    legacy.close();
    const reopened = new Board(path);
    assert.equal(reopened.getBoard(item.id)?.repo, repo);
    assert.equal(reopened.getBoard(item.id)?.pickupDailyLimit, 6);
    assert.equal(reopened.getBoard(item.id)?.autoPickupStarts, 0);
    assert.equal(reopened.getBoard(item.id)?.autoPickupNextAt, null);
    reopened.close();
    const persisted = new Board(path);
    persisted.archiveBoard(item.id);
    assert.deepEqual(persisted.listBoards(), []);
    persisted.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("restart keeps a run whose Pi process is still running interrupted until it is gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  const pi = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { cwd: dir, stdio: "ignore" });
  try {
    const path = join(dir, "board.sqlite");
    const first = new Board(path);
    const card = first.createCard({ title: "A ticket", body: "", repo: dir });
    first.setStatus(card.id, "ready");
    first.attach(first.claim(card.id).id, pi.pid!, dir);
    first.close();
    const second = new Board(path);
    second.recoverInterruptedRuns();
    assert.equal(second.getCard(card.id)?.status, "interrupted");
    assert.equal(second.isStartQueued(card.id), false);
    assert.throws(() => second.claim(card.id), /interrupted/);
    assert.throws(() => second.resolveInterrupted(card.id), /may still be running/);
    pi.kill();
    await once(pi, "exit");
    assert.equal(second.resolveInterrupted(card.id).status, "failed");
    assert.equal(second.claim(card.id).attempt, 2);
    second.close();
  } finally { pi.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test("restart releases a run whose Pi process is gone and starts it again once", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite");
    const first = new Board(path);
    // A PID no process has, and on Linux a live PID (this test's) whose directory isn't the run's worktree.
    const pids = [4_194_305, ...(process.platform === "linux" ? [process.pid] : [])];
    const cards = pids.map(pid => {
      const card = first.createCard({ title: `PID ${pid}`, body: "", repo: dir });
      first.setStatus(card.id, "ready");
      first.attach(first.claim(card.id).id, pid, join(dir, "worktree"));
      return card;
    });
    first.close();
    const second = new Board(path);
    second.recoverInterruptedRuns();
    for (const card of cards) {
      assert.equal(second.getCard(card.id)?.status, "failed", card.title);
      assert.equal(second.listRuns(card.id)[0]?.status, "interrupted");
      assert.match(second.listCardEvents(card.id).at(-1)?.reason ?? "", /process is gone, so the card was released/);
    }
    // The retry waits for a run slot rather than replaying straight away like a start queued during a drain.
    assert.deepEqual(second.listDrainQueuedStarts(), []);
    assert.deepEqual(second.listSlotQueuedStarts().map(item => [item.card.id, item.why]), cards.map(card => [card.id, "after a server restart cut off attempt 1"]));
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a second interruption in a row leaves the card in Failed without starting it again", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const path = join(dir, "board.sqlite");
    const board = new Board(path);
    const card = board.createCard({ title: "A ticket", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    board.claim(card.id);
    board.recoverInterruptedRuns();
    assert.deepEqual(board.listSlotQueuedStarts().map(item => item.card.id), [card.id]);
    assert.equal(board.claim(card.id).attempt, 2);
    board.recoverInterruptedRuns();
    assert.equal(board.getCard(card.id)?.status, "failed");
    assert.equal(board.isStartQueued(card.id), false);
    assert.match(board.listCardEvents(card.id).at(-1)?.reason ?? "", /second attempt in a row/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("card counts are grouped by repository and status", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const other = join(dir, "other");
    const [a] = ["A", "B"].map(title => board.createCard({ title, body: "", repo: dir }));
    board.setStatus(a!.id, "ready");
    board.createCard({ title: "C", body: "", repo: other });
    assert.deepEqual(board.cardCounts(), { [dir]: { triage: 1, ready: 1 }, [other]: { triage: 1 } });
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("older databases gain inheriting Pi model settings; repository overrides resolve before global defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-models-"));
  const path = join(dir, "board.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL, cardDetailsLayout TEXT NOT NULL, theme TEXT NOT NULL DEFAULT 'default' CHECK(theme IN ('default', 'compline', 'light')), notifyOnReview INTEGER NOT NULL DEFAULT 0);
      INSERT INTO settings VALUES (1, 1, 'side', 'light', 1);`);
    legacy.prepare("INSERT INTO boards(id, repo) VALUES (?, ?)").run("old", dir);
    legacy.close();
    const board = new Board(path);
    assert.deepEqual(board.getSettings(), { confirmRunStart: true, notifyOnReview: true, cardDetailsLayout: "side", theme: "light", density: "default", showCardModels: false, agentModels: emptyAgentModels(), webhookUrl: "", webhookFormat: "json", telemetryEnabled: false, maxActiveAgents: 0 });
    assert.deepEqual(board.getBoard("old")?.agentModels, emptyAgentModels());
    assert.deepEqual(board.agentModelFor(dir, "work"), { model: "", thinking: "" });
    assert.throws(() => board.updateSettings({ agentModels: { work: { model: "--version", thinking: "" } } as never }), /model must be/);
    assert.throws(() => board.setAgentModels("old", { work: { thinking: "maximal" } }), /thinking must be/);
    assert.throws(() => board.setAgentModels("old", { merge: {} }), /Unknown agent phase/);
    assert.throws(() => board.setAgentModels("missing", {}), /Board not found/);
    board.updateSettings({ agentModels: validateAgentModels({ work: { model: "anthropic/claude-sonnet-4-5", thinking: "medium" }, review: { model: "openai-codex/gpt-5.5" } }) });
    board.setAgentModels("old", { work: { model: "openai-codex/gpt-5.5" }, review: { thinking: "high" }, draft: { model: "anthropic/claude-haiku-4-5", thinking: "off" } });
    const other = board.addRepo(join(dir, "other"));
    board.close();
    const reopened = new Board(path);
    assert.deepEqual(reopened.agentModelFor(dir, "work"), { model: "openai-codex/gpt-5.5", thinking: "medium" });
    assert.deepEqual(reopened.agentModelFor(dir, "conflict"), { model: "", thinking: "" });
    assert.deepEqual(reopened.agentModelFor(dir, "review"), { model: "openai-codex/gpt-5.5", thinking: "high" });
    assert.deepEqual(reopened.agentModelFor(dir, "draft"), { model: "anthropic/claude-haiku-4-5", thinking: "off" });
    assert.deepEqual(reopened.agentModelFor(other.repo, "draft"), { model: "", thinking: "" });
    assert.deepEqual(reopened.agentModelFor(other.repo, "work"), { model: "anthropic/claude-sonnet-4-5", thinking: "medium" });
    assert.equal(reopened.getSettings().theme, "light");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("older transcripts yield the text after the last turn summary as the report", () => {
  assert.equal(reportFromOutput("Starting Pi.\n\nTurn 1: bash ×1\nNarration.\nTurn 2: read ×2\nworktree: 1 changed file (a.ts)\n**Answer:** yes\n\n- a\n"), "**Answer:** yes\n\n- a");
  assert.equal(reportFromOutput("No tools were used."), null);
  assert.equal(reportFromOutput("Turn 1: bash ×1\n"), null);
});

test("a Review card closes to Done without merging and Reopen brings it back", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const card = board.createCard({ title: "Drop me", body: "", repo: dir });
    assert.equal(board.closeReview(card.id).status, "done");
    assert.equal(board.setStatus(card.id, "ready").status, "ready");
    board.setStatus(card.id, "ready");
    board.finish(board.claim(card.id).id, "review");
    assert.equal(board.getCard(card.id)?.status, "review");
    assert.equal(board.closeReview(card.id).status, "done");
    assert.throws(() => board.closeReview(card.id), /Only Triage, Ready, Failed and Review/);
    assert.equal(board.setStatus(card.id, "ready").status, "review");
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a general review comment needs no line and alone is enough to request changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-general-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const card = board.createCard({ title: "Review", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "review");
    const fingerprint = "a".repeat(64);
    assert.throws(() => board.addReviewComment(card.id, run.id, fingerprint, "", 5, "context", "", "bad"), /Invalid review comment/);
    const general = board.addReviewComment(card.id, run.id, fingerprint, "", 0, "context", "", "Split this into two cards");
    assert.equal(general.path, "");
    board.requestChanges(card.id, run.id, fingerprint);
    assert.deepEqual(board.getFeedbackForRun(card.id).map(item => item.body), ["Split this into two cards"]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a card whose latest report ends with a topiary-plan block is plan-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-plan-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const card = board.createCard({ title: "Plan it", body: "", repo: dir });
    assert.equal(board.getCard(card.id)!.planOnly, false);
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.recordReport(run.id, "Summary\n\n```topiary-plan\n[]\n```");
    board.finish(run.id, "review");
    assert.equal(board.getCard(card.id)!.planOnly, true);
    board.setStatus(card.id, "ready");
    const next = board.claim(card.id);
    board.recordReport(next.id, "Implemented it.");
    assert.equal(board.getCard(card.id)!.planOnly, false);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("new cards start in Ready unless they are follow-ups or ask for Triage", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-lane-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const cases: [Partial<Parameters<Board["createCard"]>[0]>, string, string][] = [
      [{ origin: "ui" }, "ui", "ready"],
      [{}, "api", "triage"],
      [{ source: "cli" }, "cli", "ready"],
      [{ source: "hermes" }, "hermes", "ready"],
      [{ idempotencyKey: "hermes:42" }, "hermes", "ready"],
      [{ source: "follow-up" }, "follow-up", "triage"],
      [{ idempotencyKey: "follow-up:run-1:0" }, "follow-up", "triage"],
      [{ origin: "ui", triage: true }, "ui", "triage"],
      [{ source: "cli", triage: true }, "cli", "triage"],
      [{ source: "hermes", triage: true }, "hermes", "triage"],
    ];
    for (const [input, source, status] of cases) {
      const card = board.createCard({ title: "T", body: "", repo: dir, ...input });
      assert.deepEqual([card.source, card.status], [source, status], JSON.stringify(input));
    }
    // A card created in Ready never moved there: its history has a note and no status change. A real move still records one.
    const events = (id: string) => board.listCardEvents(id).map(event => `${event.fromStatus}>${event.toStatus}: ${event.reason}`);
    const ready = board.createCard({ title: "From Hermes", body: "", repo: dir, source: "hermes" });
    assert.deepEqual(events(ready.id), ["null>null: Created in Ready: cards from hermes skip Triage"]);
    const moved = board.createCard({ title: "Unsure", body: "", repo: dir, triage: true });
    assert.deepEqual(events(moved.id), []);
    board.setStatus(moved.id, "ready");
    assert.deepEqual(events(moved.id), ["triage>ready: Moved to Ready"]);
    assert.deepEqual(cardHistory(board.getCard(ready.id)!, board.listCardEvents(ready.id), [], []).map(entry => [entry.from, entry.to, entry.text]),
      [[null, null, "Card created"], [null, null, "Created in Ready: cards from hermes skip Triage"]]);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("creating cards from a plan records their ids and refuses a second set", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-plan-"));
  try {
    const board = new Board(join(dir, "board.sqlite"));
    const card = board.createCard({ title: "Plan it", body: "", repo: dir });
    assert.throws(() => board.createPlanCards(card.id), /no plan report/);
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    const plan = [{ id: "a", title: "First", body: "Do a" }, { id: "b", title: "Second", body: "Do b", dependsOn: ["a"] }];
    board.recordReport(run.id, `Plan\n\n\`\`\`topiary-plan\n${JSON.stringify(plan)}\n\`\`\``);
    board.finish(run.id, "review");
    assert.equal(board.getCard(card.id)!.createdCardIds, null);
    const done = board.createPlanCards(card.id);
    assert.equal(done.createdCardIds?.length, 2);
    const [first, second] = done.createdCardIds!.map(id => board.getCard(id)!);
    assert.equal(first.title, "First");
    assert.deepEqual([first.source, second.source], ["plan", "plan"]);
    assert.deepEqual([first.status, second.status], ["ready", "ready"], "accepting the plan decided its tasks");
    assert.deepEqual(second.dependsOn, [first.id]);
    assert.equal(second.blocked, true, "the second task waits on the first");
    assert.throws(() => board.createPlanCards(card.id), /already created/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the four old priority levels move to their numeric values once", () => {
  const path = join(mkdtempSync(join(tmpdir(), "topiary-priority-")), "board.db");
  const repo = "/tmp/priority-repo";
  const db = preMigrationDatabase(path);
  const ids = [-1, 0, 1, 2].map(priority => { insertCard(db, { id: `p${priority}`, repo, priority }); return `p${priority}`; });
  db.exec("PRAGMA user_version = 0");
  db.close();
  const migrated = new Board(path);
  assert.deepEqual(ids.map(id => migrated.getCard(id)?.priority), [-10, 0, 50, 100]);
  migrated.updateCard(ids[0], { title: "p-1", body: "", repo, priority: 1 });
  assert.equal(new Board(path).getCard(ids[0])?.priority, 1, "a later start does not migrate again");
});

test("a card counts the agent reviewer's send-backs only while its board has auto-review on", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const repoBoard = board.addRepo(dir);
    const card = board.createCard({ title: "Send me back", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    assert.equal(board.getCard(card.id)!.reviewerSendBacks, 0);
    const review = (changes?: Finding[]) => {
      const run = board.claim(card.id);
      board.finish(run.id, "review");
      board.beginAutoReview(card.id, run.id);
      board.finishAutoReview(run.id, "needs_human", changes ? "Sent back to the implementer: fix it" : "Needs you", "f".repeat(64), changes);
    };
    review([{ severity: "blocker", category: "bug", title: "Broken", why: "It breaks.", fix: "fix", path: "a.ts" }]);
    review();
    assert.equal(board.getCard(card.id)!.reviewerSendBacks, 1, "a hand-off without changes is not a send-back");
    assert.equal(board.reviewerSendBacks(card.id), 1);
    board.setAutoReview(repoBoard.id, false);
    assert.equal(board.getCard(card.id)!.reviewerSendBacks, null);
    assert.equal(board.listCards(dir)[0].reviewerSendBacks, null);
    assert.equal(board.reviewerSendBacks(card.id), 1, "the loop guard still counts with auto-review off");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
