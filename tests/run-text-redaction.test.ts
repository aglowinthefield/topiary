import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeToolCall } from "../server/failure-summary.js";
import { reviewerVerdict } from "../server/auto-review.js";
import { parseDraftReply } from "../server/pr-draft.js";
import { fetchOriginBestEffortAsync } from "../server/origin.js";
import { initialPiStreamState, reducePiEvent } from "../server/pi-events.js";
import { addSecret, redact } from "../server/secrets.js";

// Each case puts a known secret across the point where the text is cut, so cutting before redacting would keep its start.
const token = "runtext-secret-4f8a2c91d7e6b350";
addSecret(token);
const context = { now: 0, worktree: "/work", redact };
const assertNoPart = (text: string) => {
  assert.ok(!text.includes(token.slice(0, 6)), `no start of the secret in ${JSON.stringify(text.slice(-120))}`);
  assert.match(text, /redacted/);
};

test("a provider error cut for the transcript is redacted before it is cut", () => {
  const message = { role: "assistant", stopReason: "error", errorMessage: `${"e".repeat(990)}${token}`, content: [] };
  const { effects } = reducePiEvent(initialPiStreamState(), { type: "message_end", message }, context);
  const appended = effects.flatMap(effect => effect.type === "append" ? [effect.text] : []).join("");
  assertNoPart(appended);
});

test("the agent label is made from a redacted provider and model", () => {
  const message = { role: "assistant", provider: "acme", model: `${"m".repeat(70)}${token}` };
  const { effects } = reducePiEvent(initialPiStreamState(), { type: "message_start", message }, context);
  const label = effects.flatMap(effect => effect.type === "recordAgent" ? [effect.label] : []).join("");
  assertNoPart(label);
});

test("a tool call's detail for a stuck or timed-out run is redacted before it is cut", () => {
  assertNoPart(describeToolCall({ command: `echo ${"x".repeat(180)} ${token}` }, "/work", redact));
});

test("structured tool arguments are redacted before JSON escapes a secret's quotes", () => {
  // JSON writes the quote as \", so redacting the serialized arguments would miss this secret and keep its start.
  const quoted = 'quoted"secret-91c4e7a2b5';
  addSecret(quoted);
  const detail = describeToolCall({ headers: { authorization: quoted }, [quoted]: 1, pad: "p".repeat(150) }, "/work", redact);
  assert.ok(!detail.includes("quoted"), detail);
  assert.match(detail, /redacted/);
});

test("a reply's provider error is named by its kind, never quoted, in each caller's error", () => {
  const settle = `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: `${"e".repeat(490)}${token}`, content: [] } })}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\n`;
  for (const parse of [reviewerVerdict, parseDraftReply]) {
    const error = (() => { try { parse(settle); } catch (caught) { return (caught as Error).message; } return ""; })();
    assert.match(error, /the provider failed: provider error$/);
    assert.ok(!error.includes("eeee") && !error.includes(token.slice(0, 6)), error);
  }
  // A reply that is not JSON is never quoted in the agent review's error, so no cut can keep part of a secret in it.
  const notJson = `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `${"t".repeat(290)}${token}` }] } })}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\n`;
  assert.throws(() => reviewerVerdict(notJson), /^Error: Agent review reply was not a JSON object$/);
});

test("a failed fetch's warning is redacted before it is cut", async () => {
  const repo = mkdtempSync(join(tmpdir(), "topiary-cut-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    // Git prints "fatal: '<remote>'". A relative remote puts the token at byte 490 regardless of TMPDIR.
    const remote = `${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(80)}${token}`;
    execFileSync("git", ["-C", repo, "remote", "add", "origin", remote]);
    const warning = await fetchOriginBestEffortAsync(repo);
    assert.ok(warning);
    assertNoPart(warning);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
