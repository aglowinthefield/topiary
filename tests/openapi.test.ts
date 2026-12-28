import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { api, type Endpoint } from "../server/contract.js";
import { checkIdempotencyKey, checkIndex, pullRequestLink, remoteLink, selectedCards } from "../server/board.js";
import { reviewCommentInput } from "../server/lifecycle.js";
import { Readable } from "node:stream";
import { type IncomingMessage, ServerResponse } from "node:http";
import { route, runRoute, type Route, type Method } from "../server/router.js";
import { approveRequest, logsAfter, mediaType, rootedPath, statsRange, suggestedPath, uploadName, uploadType } from "../server/schemas.js";
import { distinctUploads } from "../server/staged-uploads.js";
import { repoColors, repoIcons } from "../src/repo-appearance.js";
import { themeNames } from "../src/themes.js";

// docs/openapi.json tells a client what to send for a call to succeed, including the inputs a handler reads from the
// query string and the body fields it checks only after its lookups. The build fails when the file is stale, so these
// checks read the checked-in file, and judge example requests with a JSON Schema validator a client would use (Ajv,
// draft 2020-12 as OpenAPI 3.1 uses; Zod's own reader skips keywords such as an anyOf of required keys).
type Schema = Record<string, unknown> & { title?: string; description?: string; anyOf?: Schema[] };
type Parameter = { name: string; in: string; required: boolean; description?: string };
type Operation = {
  parameters?: Parameter[];
  requestBody?: { required: boolean; content: Record<string, { schema?: Schema }> };
};
const document = JSON.parse(readFileSync("docs/openapi.json", "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
};
const ajv = new Ajv2020({ strict: false });
ajv.addSchema(document, "openapi");
/** A JSON pointer into the document, from its path segments. */
const pointer = (...segments: (string | number)[]) =>
  `openapi#/${segments.map((part) => String(part).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
/** The validator for the schema at a pointer, compiled once. */
const compiled = new Map<string, (value: unknown) => boolean>();
const validator = (ref: string) => {
  if (!compiled.has(ref)) compiled.set(ref, ajv.compile({ $ref: ref }));
  return compiled.get(ref)!;
};
const docPath = (path: string) => path.replace(/:(\w+)/g, "{$1}");
const operation = (method: string, path: string) => document.paths[path][method];
const query = (method: string, path: string) =>
  Object.fromEntries(
    (operation(method, path).parameters ?? []).filter((item) => item.in === "query").map((item) => [item.name, item.required]),
  );
const bodyPointer = (method: string, path: string) => ["paths", path, method, "requestBody", "content", "application/json", "schema"];
const body = (method: string, path: string) => operation(method, path).requestBody!.content["application/json"].schema!;
/** Whether the documented request body schema accepts `value`. */
const accepts = (method: string, path: string, value: unknown) => validator(pointer(...bodyPointer(method, path)))(value);
/** Whether a server check takes `value`: it returns anything but false, and does not throw. */
const passes = (run: () => unknown) => {
  try {
    return run() !== false;
  } catch {
    return false;
  }
};
const emoji = "😀"; // Two UTF-16 code units, one code point.
const info = (document as unknown as { info: { description: string } }).info.description;

test("the contract documents every query parameter a handler reads, and which are required", () => {
  assert.deepEqual(query("get", "/api/repository-root"), { path: true });
  assert.deepEqual(query("get", "/api/logs"), { after: false });
  assert.deepEqual(query("get", "/api/path-suggestions"), { path: false });
  assert.deepEqual(query("get", "/api/stats"), { days: false, repo: false });
  assert.deepEqual(query("get", "/api/boards/{board}/cards/{card}/review"), { fingerprint: false });
  assert.deepEqual(query("get", "/api/boards/{board}/chats/{chat}/events"), { viewer: false, looking: false });
  assert.deepEqual(query("post", "/api/boards/{board}/uploads"), { name: true });
  assert.deepEqual(query("post", "/api/boards/{board}/cards/{card}/attachments"), { name: true, run: false });
});

type Key = keyof typeof api;
/**
 * A rule the document states only in a description, because JSON Schema cannot hold it: the server's verdict on the
 * example, the document's schema giving the other one, and the words in the description that state the rule.
 */
type Described = { value: unknown; server: boolean; rule: RegExp };
/**
 * Examples for one request. `alsoChecks` is the rest of what the server checks before any lookup, after the body schema and
 * the route's deferred `checks`: the static checks Board makes on what the handler passes it, through the same
 * functions. It refuses by throwing or by returning false.
 */
type Examples = { valid: unknown[]; invalid: unknown[]; described?: Described[]; alsoChecks?: (parsed: any) => unknown };
const shown = { url: "https://github.com/example/repo/pull/7", head: "b".repeat(40), method: "direct" };
const fingerprint = "a".repeat(64);
const icon = repoIcons[0],
  color = Object.keys(repoColors)[0];
const ids = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);
const cardSelection: Examples = {
  valid: [{ cardIds: ["c1"] }, { cardIds: ["c1", "c1"] }, { cardIds: ids(500) }, { cardIds: [...ids(500), "c0"] }],
  invalid: [{}, { cardIds: [] }, { cardIds: [1] }, { cardIds: "c1" }],
  described: [{ value: { cardIds: ids(501) }, server: false, rule: /1 to 500 card IDs; an ID listed twice counts once/ }],
  alsoChecks: (parsed) => selectedCards(parsed.cardIds),
};
/** A rooted path in each form the document gives; the drive and backslash forms are absolute on Windows only. */
const windowsPaths = ["C:\\code", "c:/code", "\\\\server\\share", "\\code"];
const pathRule = /a drive path such as C:\\\\code or one starting with \\\\ only on a Windows server/;
const rootedPaths = {
  valid: ["/home/me/code", "  /home/me/code  ", "~", "  ~ ", "~/code", "~\\code", ...(process.platform === "win32" ? windowsPaths : [])],
  invalid: ["", "   ", "code", "./code", "../code", "~code", "C:", "C:code"],
  described: process.platform === "win32" ? [] : windowsPaths.map((value) => ({ value, server: false, rule: pathRule })),
};
const repoPath: Examples = {
  valid: rootedPaths.valid.map((repo) => ({ repo })),
  invalid: [{}, { repo: 1 }, ...rootedPaths.invalid.map((repo) => ({ repo }))],
  described: rootedPaths.described.map(({ value, ...rest }) => ({ value: { repo: value }, ...rest })),
  alsoChecks: (parsed) => rootedPath(parsed.repo),
};
const longModel = "a".repeat(200);
const emptyOptions = ["defaults", 1, false, []];
const chatModel: Examples = {
  valid: [
    {},
    ...emptyOptions,
    { model: "anthropic/claude-sonnet-4-5", thinking: "high" },
    { model: "" },
    { model: "   " },
    { model: "  openai/gpt-5 " },
    { model: `   ${longModel}` },
    { model: `${longModel}\t\n` },
    { thinking: "" },
  ],
  invalid: [null, { model: "two words" }, { model: "-leading-dash" }, { model: `${longModel}a` }, { model: `  ${longModel}a ` }, { thinking: "loud" }, { model: 5 }],
};
const fingerprintOnly: Examples = { valid: [{ fingerprint }], invalid: [{}, { fingerprint: "not a fingerprint" }, { fingerprint: "A".repeat(64) }] };
const bodyText = /A JSON request body is at most 32,000 UTF-16 code units of text/;
const utf16 = (units: number) => new RegExp(`At most ${units} UTF-16 code units`);
/**
 * Valid and invalid request bodies for every route that reads one. Each example must get the same verdict from the
 * document and from the server's own checks: the route's body schema, then the checks its handler applies to the
 * parsed body (`checks`), then `alsoChecks`.
 */
const bodies: Partial<Record<Key, Examples>> = {
  "POST /api/push/subscriptions": {
    valid: [{ endpoint: "https://push.example/a", keys: { p256dh: "k", auth: "a" } }],
    invalid: [
      { endpoint: "http://push.example/a", keys: { p256dh: "k", auth: "a" } },
      { endpoint: "https://push.example/a" },
      { endpoint: `https://${"a".repeat(2000)}`, keys: { p256dh: "k", auth: "a" } },
      { endpoint: "https://push.example/a", keys: { p256dh: "k", auth: "a".repeat(101) } },
    ],
  },
  "DELETE /api/push/subscriptions": { valid: [{ endpoint: "https://push.example/a" }], invalid: [{}, { endpoint: 1 }] },
  "PATCH /api/settings": {
    valid: [
      { theme: themeNames[0] },
      { maxActiveAgents: 0 },
      { webhookUrl: "" },
      { density: "cozy", unknown: true },
      { agentModels: { work: { model: ` ${longModel} `, thinking: "high" }, review: {} } },
    ],
    invalid: [
      {},
      { unknown: true },
      { density: "huge" },
      { maxActiveAgents: -1 },
      { maxActiveAgents: 1.5 },
      { agentModels: { work: { model: "two words" } } },
      { agentModels: { work: { model: ` ${longModel}a` } } },
      { agentModels: { bogus: {} } },
      { agentModels: { work: { model: "a", extra: 1 } } },
    ],
    described: [{ value: { webhookUrl: "ftp://hooks.example" }, server: false, rule: /an http\(s\) URL without a username or password/ }],
  },
  "POST /api/telemetry/doctor": { valid: [{}, ...emptyOptions, { checks: "pi" }, { checks: ["pi", 1, "other"] }, { checks: Array(51).fill("pi") }], invalid: [null] },
  "POST /api/boards": repoPath,
  "PATCH /api/boards/:board": repoPath,
  "POST /api/boards/:board/pull-requests/:number/merge": {
    valid: [shown, { ...shown, method: "mergify" }, { ...shown, method: "trunk" }],
    invalid: [{ method: "direct", head: shown.head }, { url: shown.url, head: shown.head }, { url: shown.url, method: "direct" }, { ...shown, head: "abc123" }, { ...shown, method: "squash" }],
  },
  "PATCH /api/boards/:board/settings": {
    valid: [
      { icon, color },
      { runCostLimit: null },
      { runTimeoutMinutes: 60, runCostLimit: 5 },
      { autoPickupEnabled: true },
      { pickupDailyLimit: 3 },
      { autoPickupEnabled: true, autoPickupToggle: true, pickupDailyLimit: 3 },
      { autoPickupEnabled: false, autoPickupToggle: true },
      { autoReviewEnabled: true, verificationCommand: "npm test" },
      { staleReviewDays: 0 },
      { integration: "github-pr" },
      { mergeMethod: "trunk" },
      { mergeMethod: null },
      { remoteUrl: "" },
      { remoteUrl: "   " },
      { remoteUrl: "https://github.com/example/repo" },
      { remoteUrl: "  HTTP://example.com/repo.git \n" },
      { remoteUrl: `https://${"a".repeat(492)}` },
      { remoteUrl: `   http://${"a".repeat(493)}   ` },
    ],
    invalid: [
      {},
      { icon },
      { icon, color, staleReviewDays: 3 },
      { autoPickupEnabled: true, pickupDailyLimit: 3 },
      { autoPickupToggle: true, pickupDailyLimit: 3 },
      { autoPickupEnabled: true, autoPickupToggle: false },
      { pickupConcurrency: 9 },
      { integration: "svn" },
      { mergeMethod: "squash" },
      { mergeMethod: "direct", autoMergeEnabled: true },
      { verificationCommand: "npm test" },
      { nonsense: 1 },
      { remoteUrl: 7 },
      { remoteUrl: "ftp://example.com/repo" },
      { remoteUrl: "git@github.com:example/repo.git" },
      { remoteUrl: `https://${"a".repeat(493)}` },
      { remoteUrl: "https:" },
    ],
    described: [
      { value: { remoteUrl: "http://" }, server: false, rule: /as the WHATWG URL parser reads it/ },
      { value: { remoteUrl: `https://${emoji.repeat(247)}` }, server: false, rule: /at most 500 UTF-16 code units once trimmed/ },
      { value: { remoteUrl: "ht\ttps://example.com/repo" }, server: true, rule: /a tab or newline inside the scheme/ },
      { value: { remoteUrl: "\u0001https://example.com/repo" }, server: true, rule: /a control character before it/ },
    ],
    alsoChecks: (parsed) => !("remoteUrl" in parsed) || remoteLink(parsed.remoteUrl),
  },
  "POST /api/boards/:board/main/reset": { valid: [{ tip: "a".repeat(40) }], invalid: [{}, { tip: "abc" }, { tip: "g".repeat(40) }] },
  "POST /api/boards/:board/cards-seen": {
    valid: [{ cardIds: [] }, { cardIds: ["c1"] }],
    invalid: [{}, { cardIds: "c1" }, { cardIds: ids(5001) }],
  },
  "POST /api/boards/:board/resolve-create": {
    valid: [{ idempotencyKey: "k1" }],
    invalid: [{}, { idempotencyKey: null }, { idempotencyKey: "" }, { idempotencyKey: "   " }, { idempotencyKey: "k".repeat(201) }],
    // The handler requires the key the body schema leaves optional.
    alsoChecks: (parsed) => parsed.idempotencyKey != null,
  },
  "POST /api/boards/:board/cards/archive": cardSelection,
  "POST /api/boards/:board/cards/unarchive": cardSelection,
  "POST /api/boards/:board/cards/purge-attachments": cardSelection,
  "POST /api/boards/:board/chats": chatModel,
  "PATCH /api/boards/:board/chats/:chat": chatModel,
  "POST /api/boards/:board/chats/:chat/messages": {
    valid: [{ message: "What is on the board?" }, { message: " x " }],
    invalid: [{}, { message: "" }, { message: " \n\t " }, { message: "x".repeat(16001) }, { message: emoji.repeat(16001) }],
  },
  "POST /api/boards/:board/chats/:chat/view": {
    valid: [{ viewer: "tab-1", looking: true, revision: 1 }],
    invalid: [
      { viewer: "tab 1", looking: true, revision: 1 },
      { viewer: "tab-1", looking: true, revision: 0 },
      { viewer: "tab-1", revision: 1 },
    ],
  },
  "POST /api/boards/:board/cards": {
    valid: [
      { title: "T", body: "" },
      { title: "T", body: "", origin: ["other"] },
      { title: " Padded ", body: "b", priority: "high", source: "hermes" },
      { title: "T", body: "", priority: -100, idempotencyKey: "k1", dependsOn: ["c1"], triage: true, uploads: ["u1"] },
      { title: emoji.repeat(200), body: "", idempotencyKey: emoji.repeat(100) },
      { title: "T", body: "", source: "manuals" },
    ],
    invalid: [
      { title: "T" },
      { title: "", body: "" },
      { title: "   ", body: "" },
      { title: "x".repeat(201), body: "" },
      { title: emoji.repeat(201), body: "" },
      { title: "T", body: "x".repeat(16001) },
      { title: "T", body: "", priority: 101 },
      { title: "T", body: "", source: "manual" },
      { title: "T", body: "", source: "pr-comment" },
      { title: "T", body: "", source: "Not a source" },
      { title: "T", body: "", idempotencyKey: " " },
      { title: "T", body: "", dependsOn: "c1" },
      { title: "T", body: "", dependsOn: ["c 1"] },
      { title: "T", body: "", triage: "yes" },
      { title: "T", body: "", uploads: ["u1", "u1"] },
    ],
    // Board counts the key in UTF-16 code units.
    described: [{ value: { title: "T", body: "", idempotencyKey: emoji.repeat(101) }, server: false, rule: utf16(200) }],
    alsoChecks: (parsed) => {
      checkIdempotencyKey(parsed.idempotencyKey ?? null);
      return distinctUploads(parsed.uploads ?? []);
    },
  },
  "PATCH /api/boards/:board/cards/:card": {
    valid: [{ title: "T", body: "b" }, { title: "T", body: "b", from: "triage", checked: { title: "T", body: "" } }],
    invalid: [{ title: " ", body: "b" }, { title: "T", body: "b", from: "ready" }, { title: "T", body: "b", checked: { title: "T" } }],
  },
  "POST /api/boards/:board/cards/:card/human-checks": {
    valid: [
      { runId: "r1", revision: 1, index: 0, ticked: true },
      { runId: "r1", revision: 1, index: 3, ticked: false },
    ],
    invalid: [
      { runId: "r 1", revision: 1, index: 0, ticked: true },
      { runId: "r1", revision: 1.5, index: 0, ticked: true },
      { runId: "r1", revision: 1, index: 0 },
      { runId: "r1", revision: 1, index: -1, ticked: true },
      { runId: "r1", revision: 1, index: 1.5, ticked: true },
      { runId: "r1", revision: 1, index: 2 ** 53, ticked: true },
    ],
    alsoChecks: (parsed) => checkIndex(parsed.index),
  },
  "POST /api/boards/:board/cards/:card/dependencies": { valid: [{ dependsOn: "c1" }], invalid: [{}, { dependsOn: "c 1" }, { dependsOn: ["c1"] }] },
  "POST /api/boards/:board/cards/:card/discussion": {
    valid: [{ message: "Why?" }, { message: "", attachmentIds: ["a1"] }, { message: "Look", attachmentIds: [] }],
    invalid: [
      {},
      { message: "" },
      { message: "  " },
      { message: "", attachmentIds: [] },
      { attachmentIds: ["a1"] },
      { message: "x".repeat(4001) },
      { message: "", attachmentIds: ["a 1"] },
    ],
  },
  "POST /api/boards/:board/cards/:card/comments": {
    valid: [
      { fingerprint, path: "src/a.ts", line: 3, body: "Rename this" },
      { fingerprint, path: "", line: 0, body: "About the whole card" },
      { fingerprint, path: "", line: -4, body: "The line is ignored" },
      { fingerprint, path: "x".repeat(1000), line: 1, body: emoji.repeat(500) },
    ],
    invalid: [
      { fingerprint, path: "src/a.ts", line: 0, body: "Rename this" },
      { fingerprint, path: "src/a.ts", line: -1, body: "Rename this" },
      { fingerprint, path: "x".repeat(1001), line: 1, body: "Rename this" },
      { fingerprint, path: "src/a.ts", line: 3, body: "  " },
      { fingerprint, path: "src/a.ts", line: 1.5, body: "Rename this" },
      { fingerprint: "x", path: "src/a.ts", line: 3, body: "Rename this" },
      { fingerprint, path: "src/a.ts", line: 3, body: "x".repeat(4001) },
    ],
    described: [
      { value: { fingerprint, path: "src/a.ts", line: 3, body: emoji.repeat(2001) }, server: false, rule: utf16(4000) },
      { value: { fingerprint, path: emoji.repeat(501), line: 3, body: "Rename this" }, server: false, rule: utf16(1000) },
    ],
    // A comment without a path goes to Board with line 0, whatever line was sent.
    alsoChecks: (parsed) => reviewCommentInput(parsed.path, parsed.path === "" ? 0 : parsed.line, parsed.body),
  },
  "POST /api/boards/:board/cards/:card/request-changes": fingerprintOnly,
  "POST /api/boards/:board/cards/:card/pr-draft": fingerprintOnly,
  "POST /api/boards/:board/cards/:card/accept-findings": fingerprintOnly,
  "PUT /api/boards/:board/cards/:card/pull-request": {
    valid: [
      { url: "" },
      { url: "  " },
      { url: "https://github.com/example/repo/pull/7" },
      { url: " https://github.com/example/repo.js/pull/123456789/\n" },
    ],
    invalid: [
      {},
      { url: 7 },
      { url: "https://gitlab.com/example/repo/pull/7" },
      { url: "https://github.com/example/repo/issues/7" },
      { url: "https://github.com/example/repo/pull/1234567890" },
      { url: "github.com/example/repo/pull/7" },
      { url: "https://github.com/example/repo/pull/7 and more" },
    ],
    alsoChecks: (parsed) => pullRequestLink(parsed.url),
  },
  "POST /api/boards/:board/cards/:card/resolve": { valid: [{ acknowledged: true }], invalid: [{}, { acknowledged: false }] },
  "POST /api/boards/:board/cards/:card/close": {
    valid: [
      {},
      { reason: "duplicate" },
      { reason: "other", note: "Done by hand" },
      { note: "  " },
      { reason: null, note: null },
      { from: "triage" },
    ],
    invalid: [
      { note: "Done by hand" },
      { reason: null, note: "Done by hand" },
      { reason: "bogus" },
      { reason: "other", note: "x".repeat(501) },
      { from: "ready" },
    ],
  },
  "POST /api/boards/:board/cards/:card/status": {
    valid: [{ status: "ready" }, { status: "ready", withDependencies: true }, { status: "ready", withDependencies: "yes" }, { status: "done", from: "triage" }],
    invalid: [{}, { status: "running" }, { status: "ready", from: "ready" }],
  },
  "POST /api/loops/:loop": {
    valid: [{ action: "pause" }, { action: "run" }, { action: "schedule", schedule: "" }, { action: "save", hash: "a".repeat(64), text: "File 5" }],
    invalid: [{}, { action: "delete" }, { action: "schedule" }, { action: "schedule", schedule: "x".repeat(201) }, { action: "save", hash: "a", text: "" }, { action: "save", hash: "a".repeat(64), text: "x".repeat(30_001) }],
  },
};
/** Routes whose body rules depend on the board, so no one example has a single verdict; their own test follows. */
const boardDependent: Key[] = ["POST /api/boards/:board/cards/:card/approve"];

/** Feed known chunks through the production JSON reader without relying on TCP packet boundaries. */
async function readRoute(handler: Route, ...chunks: Buffer[]) {
  const req = Readable.from(chunks) as IncomingMessage;
  req.headers = { "content-type": "application/json" };
  return runRoute({ route: handler, params: {} }, req, new ServerResponse(req));
}

/** Use the route's body reader and schema, then its deferred and Board checks. */
function parityReader(key: Key, alsoChecks?: Examples["alsoChecks"]) {
  type Path = Key extends `${Method} ${infer P}` ? P : never;
  const [method, path] = key.split(" ") as [Method, Path];
  const endpoint: Endpoint = api[key];
  const handler = route(method, path, {}, async ({ body }) => {
    const parsed = await body();
    return Object.values(endpoint.checks ?? {}).every((check) => check.safeParse(parsed).success)
      && (!alsoChecks || passes(() => alsoChecks(parsed)));
  });
  return (value: unknown) => readRoute(handler, Buffer.from(JSON.stringify(value))).catch(() => false);
}

test("every request body the server checks has examples, and the document and the server agree on each", async () => {
  const withBody = (Object.keys(api) as Key[]).filter((key) => (api[key] as Endpoint).body && !boardDependent.includes(key));
  assert.equal(operation("post", "/api/boards/{board}/cards/{card}/start").requestBody, undefined, "start ignores the request body");
  assert.deepEqual(withBody.filter((key) => !bodies[key]), [], "Routes with a body but no parity examples");
  for (const [key, { valid, invalid, described = [], alsoChecks }] of Object.entries(bodies) as [Key, Examples][]) {
    const [method, path] = key.split(" "),
      at = docPath(path),
      lower = method.toLowerCase();
    const serverAccepts = parityReader(key, alsoChecks);
    const example = (value: unknown) => `${key} ${JSON.stringify(value).slice(0, 120)}`;
    for (const [examples, expected] of [[valid, true], [invalid, false]] as const)
      for (const value of examples) {
        assert.equal(await serverAccepts(value), expected, `server: ${example(value)}`);
        assert.equal(accepts(lower, at, value), expected, `document: ${example(value)}`);
      }
    for (const { value, server, rule } of described) {
      assert.equal(await serverAccepts(value), server, `server: ${example(value)}`);
      assert.equal(accepts(lower, at, value), !server, `document's schema: ${example(value)}`);
      assert.match(`${JSON.stringify(body(lower, at))} ${info}`, rule, `document's description: ${example(value)}`);
    }
  }
});

/**
 * Query parameters whose static rules the handler checks with a function from server/schemas.ts. Null is a parameter
 * left out. The server reads `days` and `after` with Number(); the document's pattern holds the decimal spellings and
 * its description the rest.
 */
const queries: { key: Key; name: string; server: (value: string | null) => unknown; valid: (string | null)[]; invalid: (string | null)[]; described: Described[] }[] = [
  {
    key: "GET /api/stats",
    name: "days",
    server: statsRange,
    valid: [null, "1", "30", "365", "1000", "3599", "3649", "3650", "all", "0030", " 30 ", "\t+30\n", "30.", "30.00", "0003650.0", "+0030.000"],
    invalid: ["", " ", "0", "000", "3651", "03651", "9999", "-1", "-30", "1.5", "30.01", "+", "week", "ALL", " all", "30 days", "3 0"],
    described: [
      { value: "3e1", server: true, rule: /exponent \(3e1\)/ },
      { value: "0x1e", server: true, rule: /hexadecimal \(0x1e\)/ },
      { value: "0b11110", server: true, rule: /binary and octal/ },
      { value: "30.0000000000000001", server: true, rule: /a decimal Number\(\) rounds to one/ },
      { value: "29.99999999999999999", server: true, rule: /a decimal Number\(\) rounds to one/ },
    ],
  },
  {
    key: "GET /api/logs",
    name: "after",
    server: logsAfter,
    valid: [null, "", "  ", "0", "42", "007", " 42 ", "+42", "42.0", "42.", "0.", ".0", "+.0", "-.0", "-0", "-00.00", "-0.", " -0 ", "9".repeat(308), "0".repeat(400), `000${"9".repeat(308)}`],
    invalid: ["-1", "-0.5", "-.5", "1.5", "x", "+", "-", ".", "+-0", "1 2", "9".repeat(309), "1e400", `2${"0".repeat(308)}`],
    described: [
      { value: "1e3", server: true, rule: /exponent \(3e1\)/ },
      { value: "0.99999999999999999", server: true, rule: /a decimal Number\(\) rounds to one/ },
      { value: `1${"0".repeat(308)}`, server: true, rule: /309 or more digits works while Number\(\) reads it as a finite number, up to and including Number\.MAX_VALUE/ },
      { value: BigInt(Number.MAX_VALUE).toString(), server: true, rule: /up to and including Number\.MAX_VALUE/ },
    ],
  },
  ...(["POST /api/boards/:board/uploads", "POST /api/boards/:board/cards/:card/attachments"] as const).map((key) => ({
    key,
    name: "name",
    server: uploadName,
    valid: ["shot.png", "x".repeat(255), " notes .txt", `${emoji.repeat(127)}a`],
    invalid: [null, "", "   ", "x".repeat(256), "é".repeat(256)],
    described: [{ value: emoji.repeat(128), server: false, rule: utf16(255) }],
  })),
  {
    key: "GET /api/repository-root",
    name: "path",
    // The handler then resolves the path on disk.
    server: rootedPath,
    valid: rootedPaths.valid,
    invalid: [null, ...rootedPaths.invalid],
    described: rootedPaths.described.map((item) => ({ ...item, rule: /a drive path such as C:\\code or one starting with \\ only on a Windows server/ })),
  },
  {
    key: "GET /api/path-suggestions",
    name: "path",
    server: suggestedPath,
    valid: [null, "", "/home/me", "x".repeat(1024), emoji.repeat(512)],
    invalid: ["x".repeat(1025)],
    described: [{ value: emoji.repeat(513), server: false, rule: utf16(1024) }],
  },
];

test("the document and the server agree on query parameters", () => {
  for (const { key, name, server, valid, invalid, described } of queries) {
    const [method, path] = key.split(" "),
      at = docPath(path),
      parameters = operation(method.toLowerCase(), at).parameters!,
      index = parameters.findIndex((item) => item.name === name && item.in === "query");
    const schema = validator(pointer("paths", at, method.toLowerCase(), "parameters", index, "schema"));
    const documented = (value: string | null) => (value === null ? !parameters[index].required : schema(value));
    const example = (value: string | null) => `${key} ?${name}=${JSON.stringify(value)?.slice(0, 40)}`;
    for (const [examples, expected] of [[valid, true], [invalid, false]] as const)
      for (const value of examples) {
        assert.equal(passes(() => server(value)), expected, `server: ${example(value)}`);
        assert.equal(documented(value), expected, `document: ${example(value)}`);
      }
    for (const { value, server: verdict, rule } of described) {
      assert.equal(passes(() => server(value as string)), verdict, `server: ${example(value as string)}`);
      assert.equal(documented(value as string), !verdict, `document's schema: ${example(value as string)}`);
      assert.match(parameters[index].description ?? "", rule, `document's description: ${example(value as string)}`);
    }
  }
});

test("the document says how it counts string lengths, and the most a JSON body may hold", () => {
  assert.match(info, /String lengths count Unicode code points, as JSON Schema does, except where a field says it counts UTF-16 code units/);
  assert.match(info, /at most 32,000 UTF-16 code units of text/);
});

test("Approve is documented per board, and agrees with the server's reading of the request on each", () => {
  const key = "POST /api/boards/:board/cards/:card/approve",
    path = docPath(key.split(" ")[1]);
  const branches = body("post", path).anyOf!;
  assert.deepEqual(
    branches.map((item) => item.description?.split(":")[0]),
    ["Local boards only", "Local boards only", "GitHub boards only", "GitHub boards only"],
  );
  /** The document's verdict for one kind of board: any branch written for it. */
  const documented = (prefix: string, value: unknown) =>
    branches.some((item, index) => item.description!.startsWith(prefix) && validator(pointer(...bodyPointer("post", path), "anyOf", index))(value));
  const { body: schema, checks } = api[key];
  const server = (integration: "local" | "github-pr", value: unknown) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) return false;
    let request: ReturnType<typeof approveRequest> | undefined;
    if (!passes(() => (request = approveRequest(integration, parsed.data, { review: (input) => checks.review.parse(input), pullRequest: (input) => checks.pullRequest.parse(input) }))))
      return false;
    // The handler then approves what the agent reviewer saw, which a GitHub board always refuses: a card the agent did
    // not approve is refused as such (tests/contract.test.ts sends one), and one it did because Integration.approve
    // refuses to merge a pull-request board locally.
    return !(integration === "github-pr" && request && "agentApproved" in request);
  };
  const text = { title: "Add the thing", body: "Why" };
  const boards = [
    {
      integration: "local" as const,
      prefix: "Local boards only",
      valid: [
        { agentApproved: true },
        { agentApproved: true, fingerprint: "ignored" },
        { fingerprint },
        { fingerprint, agentApproved: false },
        { fingerprint, title: "Ignored" },
        { fingerprint, title: 5, body: null },
      ],
      invalid: [{}, { agentApproved: false }, { agentApproved: "true" }, { fingerprint: "not a fingerprint" }, text],
    },
    {
      integration: "github-pr" as const,
      prefix: "GitHub boards only",
      valid: [{ fingerprint }, { fingerprint, ...text }, { fingerprint, agentApproved: false }, { fingerprint, title: "T", body: "", extra: 1 }],
      invalid: [
        {},
        { fingerprint: "not a fingerprint" },
        { fingerprint, title: text.title },
        { fingerprint, body: text.body },
        { fingerprint, title: "  ", body: "Why" },
        { fingerprint, title: null, body: null },
        { fingerprint, title: "x".repeat(251), body: "" },
        text,
        { agentApproved: true },
        { agentApproved: true, fingerprint },
      ],
    },
  ];
  for (const { integration, prefix, valid, invalid } of boards)
    for (const [examples, expected] of [[valid, true], [invalid, false]] as const)
      for (const value of examples) {
        assert.equal(server(integration, value), expected, `server on ${integration}: ${JSON.stringify(value)}`);
        assert.equal(documented(prefix, value), expected, `document for ${integration}: ${JSON.stringify(value)}`);
      }
});

test("the router counts the JSON body as decoded from its incoming chunks", async () => {
  const path = "/api/boards/:board/chats/:chat/messages";
  const handler = route("POST", path, {}, ({ body }) => body());
  const limit = { message: emoji.repeat(15993) };
  const over = { message: limit.message + emoji };
  for (const value of [limit, over]) assert.ok(accepts("post", docPath(path), value));
  const bytes = Buffer.from(JSON.stringify(limit));
  assert.deepEqual(await readRoute(handler, bytes), limit);
  const split = bytes.indexOf(emoji) + 2;
  await assert.rejects(readRoute(handler, bytes.subarray(0, split), bytes.subarray(split)), /Request too large/);
  await assert.rejects(readRoute(handler, Buffer.from(JSON.stringify(over))), /Request too large/);
  assert.match(info, bodyText);
  assert.match(info, /UTF-8 character split across chunks/);
});

test("repository paths are documented as a Git repository's top folder", () => {
  const repository = /the top folder of a Git repository, not a folder inside one/;
  assert.match(String((body("post", "/api/boards").properties as Record<string, Schema>).repo.description), repository);
  assert.match(operation("get", "/api/repository-root").parameters![0].description ?? "", repository);
});

test("both raw uploads take the file's own media type, and say the size limit and the Content-Type the server takes", () => {
  for (const path of ["/api/boards/{board}/uploads", "/api/boards/{board}/cards/{card}/attachments"]) {
    const upload = operation("post", path).requestBody!,
      description = (upload as { description?: string }).description ?? "";
    assert.deepEqual(Object.keys(upload.content), ["*/*"]);
    assert.match(description, /at most 1 GiB, sent with the file's own media type as Content-Type/);
    assert.ok(description.includes(`drops any parameters after a semicolon, lower-cases the rest and needs it to match ${mediaType.source}`));
  }
  // What the description says, as the server reads the header.
  assert.equal(uploadType("Image/PNG; charset=binary"), "image/png");
  assert.equal(uploadType(undefined), "application/octet-stream");
  assert.equal(uploadType(""), "application/octet-stream");
  for (const header of ["image", "image/png/x", "image/p ng", "text/plain,text/html"]) assert.equal(passes(() => uploadType(header)), false, header);
});

test("responses that are not JSON declare the media types they come as", () => {
  const types = (path: string) => Object.keys((operation("get", path) as { responses: Record<string, { content: object }> }).responses["200"].content);
  assert.deepEqual(types("/metrics"), ["text/plain; version=0.0.4"]);
  assert.deepEqual(types("/api/boards/{board}/cards/{card}/attachments/{attachment}"), [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/octet-stream",
  ]);
  assert.deepEqual(types("/api/boards/{board}/chats/{chat}/images/{hash}"), ["image/png", "image/jpeg", "image/gif", "image/webp"]);
  assert.deepEqual(types("/api/boards/{board}/sandbox/file"), ["text/plain", "image/png", "image/jpeg", "image/gif", "image/webp"]);
  assert.deepEqual(types("/api/boards/{board}/chats/{chat}/events"), ["text/event-stream"]);
});
