// d2 of docs/lifecycle.md: only server/lifecycle.ts writes an input in "Every input and its owner". The scan reads every SQL
// string in the server, shared code and scripts, outside the owner and the migrations, and fails on a write to an input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import ts from "typescript";
import { Board } from "../server/board.js";
import { readFacts } from "../server/lifecycle.js";

const root = join(import.meta.dirname, "..");
const usage = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cost"];

/** Tables whose every row and column is the owner's. */
const owned = new Set([
  "approvals", "auto_pull_requests", "ci_feedback", "external_integrations", "hook_fix_runs", "merge_failures", "push_intents",
  "queued_starts", "repair_merges", "review_comments",
]);
/**
 * Tables the owner creates and deletes rows in, where only the listed columns may be written elsewhere ("These stay plain
 * writes outside the owner"). Every other column, including one added later, is the owner's.
 */
const mixed: Record<string, Set<string>> = {
  cards: new Set([
    // Card content and notes GitHub sync reads back, which cannot change the stage.
    "title", "body", "priority", "updatedAt", "unseen", "repo", "fixList", "knownGaps", "knownGapsPending", "createdCardIds",
    "reviewThreadsPending", "autoMergeRefusal", "conflictRepairMain", "prError", "prStatusComment",
  ]),
  runs: new Set([
    "changedFiles", // switches reviewAction, never the stage
    "output", "heldOutput", "report", "pid", "pidStart", "worktree", "lastActivityAt", "eventsOffset", "followState", "sessionFile",
    "stuck", "turns", "agent", "cacheTasks", "cacheHits", "cacheSavedMs", ...usage,
  ]),
  auto_review_jobs: new Set(["details", "agent", "humanChecksTicked", "humanChecksRevision", "handoffPending", ...usage]),
};
/** Tables a stage or guard reads that stay plain writes: board configuration (rule N6) and scheduling or content markers. */
const exempt = new Set(["boards", "card_dependencies", "conflict_hotspot_card_files"]);
/** Interpolated SET lists outside the owner, by the expression interpolated, and the columns each writes. */
const interpolated: Record<string, string[]> = { usageUpdate: usage };
/** The mixed tables' plain-write columns, lower-cased, since SQLite matches column names in any case. */
const sharedColumns = Object.fromEntries(Object.entries(mixed).map(([table, columns]) => [table, new Set([...columns].map(column => column.toLowerCase()))]));

type Token = { kind: "word" | "name" | "string" | "hole" | "punct"; text: string };
type Part = string | ts.Node;
const hole = "\u0000";

/**
 * Each SQL candidate in a source file: a string or template literal, or a `+` chain holding one, as tokens. A template's
 * `${expr}` and a chain's other operands become one `hole` token carrying their source, and are scanned in turn.
 */
function literals(source: string, file: string): { line: number; tokens: Token[] }[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: { line: number; tokens: Token[] }[] = [];
  const parts = (node: ts.Node): Part[] | undefined => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap(span => [span.expression, span.literal.text])];
    if (ts.isParenthesizedExpression(node)) return parts(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = parts(node.left), right = parts(node.right);
      if (left || right) return [...(left ?? [node.left]), ...(right ?? [node.right])];
    }
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    const pieces = parts(node);
    if (!pieces) { ts.forEachChild(node, visit); return; }
    const holes = pieces.filter(part => typeof part !== "string");
    const text = pieces.map(part => typeof part === "string" ? part : hole).join("");
    found.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, tokens: tokenize(text, holes.map(node => node.getText(sf))) });
    holes.forEach(visit);
  };
  visit(sf);
  return found;
}

/** SQL tokens: words, quoted names ("x", `x`, [x]) unquoted, string values, holes and punctuation. Comments are dropped. */
function tokenize(text: string, holes: string[]): Token[] {
  const tokens: Token[] = [];
  let next = 0;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === hole) { tokens.push({ kind: "hole", text: holes[next++] }); i++; }
    else if (/\s/.test(c)) i++;
    else if (text.startsWith("--", i)) i = text.includes("\n", i) ? text.indexOf("\n", i) : text.length;
    else if (text.startsWith("/*", i)) i = text.includes("*/", i + 2) ? text.indexOf("*/", i + 2) + 2 : text.length;
    else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let value = "", j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === hole) next++;
        if (text[j] !== close) value += text[j];
        else if (close !== "]" && text[j + 1] === close) { value += close; j++; }
        else break;
      }
      tokens.push({ kind: c === "'" ? "string" : "name", text: value });
      i = j + 1;
    } else {
      const word = /^[A-Za-z_][\w$]*/.exec(text.slice(i))?.[0];
      tokens.push(word ? { kind: "word", text: word } : { kind: "punct", text: c });
      i += word?.length ?? 1;
    }
  }
  return tokens;
}

const keyword = (token: Token | undefined, ...words: string[]) => token?.kind === "word" && words.includes(token.text.toUpperCase());
const named = (token: Token | undefined) => token?.kind === "word" || token?.kind === "name";
const punct = (token: Token | undefined, text: string) => token?.kind === "punct" && token.text === text;

/** The table named at `i`, lower-cased as SQLite compares it and without a schema, and the index after it. */
function tableAt(tokens: Token[], i: number): { table: string; next: number } | undefined {
  if (tokens[i]?.kind === "hole") return { table: `<\${${tokens[i].text}}>`, next: i + 1 };
  if (!named(tokens[i])) return undefined;
  if (punct(tokens[i + 1], ".") && named(tokens[i + 2])) return { table: tokens[i + 2].text.toLowerCase(), next: i + 3 };
  return { table: tokens[i].text.toLowerCase(), next: i + 1 };
}

/** The columns a SET clause starting at `i` assigns, split on commas outside parentheses, up to its end at depth 0. */
function assigned(tokens: Token[], i: number): string[] {
  const assignments: Token[][] = [[]];
  for (let depth = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (depth === 0 && (punct(token, ";") || punct(token, ")") || keyword(token, "WHERE", "FROM", "RETURNING", "ORDER", "LIMIT"))) break;
    if (punct(token, "(")) depth++;
    if (punct(token, ")")) depth--;
    if (depth === 0 && punct(token, ",")) assignments.push([]);
    else assignments.at(-1)!.push(token);
  }
  return assignments.flatMap(([first, ...rest]) => {
    if (named(first) && punct(rest[0], "=")) return [first.text];
    if (punct(first, "(")) {
      const close = rest.findIndex(token => punct(token, ")"));
      const names = rest.slice(0, close);
      if (close >= 0 && punct(rest[close + 1], "=") && names.every((token, k) => k % 2 ? punct(token, ",") : named(token))) return names.filter(named).map(token => token.text);
    }
    if (first?.kind === "hole" && !rest.length && interpolated[first.text]) return interpolated[first.text];
    return [`<${[first, ...rest].filter(Boolean).map(token => token.kind === "hole" ? `\${${token.text}}` : token.text).join(" ")}>`];
  });
}

/** Every write to a lifecycle input in one source file, as "line: statement". SQL keywords and names match in any case. */
function inputWrites(source: string, file: string): string[] {
  const input = (table: string) => owned.has(table) || !!mixed[table] || table.startsWith("<");
  const writes: string[] = [];
  for (const { line, tokens } of literals(source, file)) {
    for (let i = 0; i < tokens.length; i++) {
      let at: number | undefined;
      if (keyword(tokens[i], "INSERT", "REPLACE")) {
        const into = keyword(tokens[i], "INSERT") && keyword(tokens[i + 1], "OR") ? i + 3 : i + 1;
        if (keyword(tokens[into], "INTO")) at = into + 1;
      } else if (keyword(tokens[i], "DELETE") && keyword(tokens[i + 1], "FROM")) at = i + 2;
      if (at !== undefined) {
        const target = tableAt(tokens, at);
        if (target && input(target.table)) writes.push(`${line}: insert or delete ${target.table}`);
        continue;
      }
      if (!keyword(tokens[i], "UPDATE")) continue;
      let j = keyword(tokens[i + 1], "OR") ? i + 3 : i + 1;
      if (keyword(tokens[j], "SET")) continue; // an upsert's DO UPDATE SET, which its INSERT already answers for
      const target = tableAt(tokens, j);
      if (!target || !input(target.table)) continue;
      j = target.next + (keyword(tokens[target.next], "AS") ? 1 : 0);
      if (!keyword(tokens[j], "SET") && named(tokens[j]) && keyword(tokens[j + 1], "SET")) j++;
      if (!keyword(tokens[j], "SET")) continue;
      if (!mixed[target.table]) { writes.push(`${line}: update ${target.table}`); continue; }
      for (const column of assigned(tokens, j + 1))
        if (!sharedColumns[target.table].has(column.toLowerCase())) writes.push(`${line}: update ${target.table}.${column}`);
    }
  }
  return writes;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && /\.(ts|tsx|mjs|js)$/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name));
}

test("d2: only server/lifecycle.ts writes a lifecycle input; migrations are the other exception", () => {
  const files = ["server", "shared", "scripts"].flatMap(dir => sources(join(root, dir)))
    .map(path => relative(root, path).replaceAll("\\", "/"))
    .filter(path => path !== "server/lifecycle.ts" && !path.startsWith("server/migrations/"));
  assert.ok(files.includes("server/board.ts"), "the scan reads the Board");
  const outside = files.flatMap(path => inputWrites(readFileSync(join(root, path), "utf8"), path).map(write => `${path}:${write}`));
  assert.deepEqual(outside, []);
});

test("d2: the scan fails on a write elsewhere in any SQL spelling, and passes plain writes", () => {
  // Each line of source, and what the scan reports for it.
  const cases: [string, string[]][] = [
    [`db.prepare("UPDATE cards SET status='done', updatedAt=? WHERE id=?").run(now, id);`, ["update cards.status"]],
    [`db.prepare(\`UPDATE runs SET output=?,\n  retryScheduled=CASE WHEN failureKind='x' THEN 1 ELSE 0 END WHERE id=?\`).run(id);`, ["update runs.retryScheduled"]],
    [`db.prepare("INSERT OR IGNORE INTO runs(id) VALUES (?)").run(id);`, ["insert or delete runs"]],
    [`db.prepare("DELETE FROM queued_starts WHERE cardId=?").run(id);`, ["insert or delete queued_starts"]],
    [`db.prepare(\`UPDATE auto_review_jobs SET \${other} WHERE runId=?\`).run(id);`, ["update auto_review_jobs.<${other}>"]],
    [`db.prepare("UPDATE approvals SET merged=1 WHERE cardId=?").run(id);`, ["update approvals"]],
    // Lower-case keywords, quoted and qualified names, and keywords inside values or subqueries.
    [`db.prepare("update cards set status='done' where id=?").run(id);`, ["update cards.status"]],
    [`db.prepare('UPDATE "cards" SET status=\\'done\\' WHERE id=?').run(id);`, ["update cards.status"]],
    [`db.prepare("UPDATE cards SET title='WHERE', status='done' WHERE id=?").run(id);`, ["update cards.status"]],
    [`db.prepare("UPDATE cards SET body=(SELECT body FROM cards WHERE id=?), status='done' WHERE id=?").run(id, id);`, ["update cards.status"]],
    [`db.prepare("UPDATE main.[cards] AS c SET \`prState\`=?, Body=? WHERE id=?").run(state, body, id);`, ["update cards.prState"]],
    [`db.prepare("UPDATE OR IGNORE Cards c SET (status, body) = (?, ?) WHERE id=?").run(status, body, id);`, ["update cards.status"]],
    [`db.prepare("UPDATE cards SET /* status=1, */ body=? -- , status=2\\n WHERE id=?").run(body, id);`, []],
    [`db.prepare("insert into \\"runs\\"(id) values (?); delete from [queued_starts] where cardId=?").run(id);`, ["insert or delete runs", "insert or delete queued_starts"]],
    [`db.prepare("REPLACE INTO approvals(cardId) VALUES (?)").run(id);`, ["insert or delete approvals"]],
    // A statement split over a + chain is read whole, and an operand it cannot read is an unknown column.
    [`db.prepare("UPDATE cards SET " + columns + " WHERE id=?").run(id);`, ["update cards.<${columns}>"]],
    [`db.prepare("UPDATE cards " + "SET status=? WHERE id=?").run(id);`, ["update cards.status"]],
    [`db.prepare(\`DELETE FROM \${table} WHERE id=?\`).run(id);`, ["insert or delete <${table}>"]],
    // Plain writes the owner shares, and SQL that writes nothing: none of these is reported.
    [`db.prepare("UPDATE cards SET prError=?, body=COALESCE(?, body) WHERE id=?").run(error, body, id);`, []],
    [`db.prepare(\`UPDATE runs SET \${usageUpdate} WHERE id=? AND status='running'\`).run(id);`, []],
    [`db.prepare("INSERT INTO pr_readiness(runId) VALUES (?) ON CONFLICT(runId) DO UPDATE SET data=excluded.data").run(id);`, []],
    [`db.prepare("update boards set integration=? where id=?").run(mode, id);`, []],
    [`db.prepare("SELECT replace(title, 'UPDATE cards SET status=1', '') FROM cards WHERE status='done'").all();`, []],
    [`throw new Error("Could not update the card's status");`, []],
  ];
  let line = 1;
  const expected = cases.flatMap(([code, writes]) => { const at = line; line += code.split("\n").length; return writes.map(write => `${at}: ${write}`); });
  assert.deepEqual(inputWrites(cases.map(([code]) => code).join("\n"), "fixture.ts"), expected);
  // The owner's own source, read the same way, is full of these writes, so a scanner that read nothing would fail here.
  const owner = inputWrites(readFileSync(join(root, "server/lifecycle.ts"), "utf8"), "server/lifecycle.ts").map(write => write.replace(/^\d+: /, ""));
  for (const write of ["insert or delete cards", "insert or delete runs", "update cards.status", "update runs.status", "update auto_review_jobs.interruptions",
    "update auto_review_jobs.state", "insert or delete queued_starts", "insert or delete repair_merges", "insert or delete ci_feedback", "update push_intents"])
    assert.ok(owner.includes(write), `the scan sees the owner's ${write}`);
});

test("d2: every table readFacts reads is classified, and every listed table and column exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-d2-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const board = new Board(join(dir, "board.sqlite"));
  try {
    board.addRepo(repo, false);
    const card = board.createCard({ repo, title: "Read", body: "" });
    const read = new Set<string>();
    board.sqlite.setAuthorizer((action, table) => { if (action === 20 && table) read.add(table); return 0; }); // SQLITE_READ
    try { readFacts(board.sqlite, card.id); } finally { board.sqlite.setAuthorizer(null); }
    assert.ok(read.has("cards") && read.has("queued_starts"), "the authorizer saw the facts query");
    assert.deepEqual([...read].filter(table => !owned.has(table) && !mixed[table] && !exempt.has(table)), []);
    const columns = (table: string) => (board.sqlite.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(row => row.name);
    for (const table of [...owned, ...exempt, ...Object.keys(mixed)]) assert.ok(columns(table).length, `${table} exists`);
    for (const [table, shared] of Object.entries(mixed)) assert.deepEqual([...shared].filter(column => !columns(table).includes(column)), [], `${table} has every listed column`);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("d2: purging an archived card's attachments notes it in the card's history", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-d2-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const board = new Board(join(dir, "board.sqlite"));
  try {
    board.addRepo(repo, false);
    const card = board.createCard({ repo, title: "Purged", body: "" });
    board.setStatus(card.id, "done");
    board.setArchived(repo, [card.id], true);
    board.sqlite.prepare("INSERT INTO attachments(id, cardId, messageId, name, type, size, createdAt, runId) VALUES ('a', ?, NULL, 'a.txt', 'text/plain', 3, '', NULL)").run(card.id);
    board.purgeAttachments(repo, [card.id]);
    assert.deepEqual(board.listCardEvents(card.id).map(event => [event.toStatus, event.reason]), [
      ["done", "Marked done without a run"],
      ["archived", "Archived"],
      [null, "Purged 1 attachment (3 bytes); this cannot be undone"],
    ]);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});
