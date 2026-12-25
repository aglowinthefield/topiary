// Reads what a shell command does from its text alone: which files it opens or changes, and whether it is a check.
// It never runs anything and never looks at the disk, since the run may be long over. It misses what a script does
// inside, so callers say "named in the command", not "opened".
import type { CallKind } from "../shared/run-story.js";

export type CommandReading = { kind: CallKind; check: string; looks: string[]; changes: string[]; undoes: boolean };

const readers = new Set(["cat", "sed", "rg", "grep", "ls", "find", "head", "tail", "wc", "less", "awk", "cut", "sort", "uniq", "diff", "tree", "stat", "file", "jq", "which", "cmp", "column", "tr", "nl", "bat", "fd", "eza", "pwd", "echo", "printf", "test", "[", "true", "date", "xxd", "du"]);
const gitReads = new Set(["diff", "log", "show", "status", "grep", "blame", "ls-files", "ls-tree", "rev-parse", "merge-base", "cat-file", "branch", "reflog", "shortlog", "describe", "rev-list", "for-each-ref", "worktree", "remote", "config"]);
const packageRunners = new Set(["npm", "pnpm", "yarn", "bun"]);
const checkScript = /^(test|tests|lint|check|checks|typecheck|type-check|types|build|verify|e2e|ci|format:check|fmt:check)([:_-].*)?$/;
const checkers = new Set(["vitest", "jest", "tsc", "tsrs", "tsgo", "oxlint", "eslint", "pytest", "mypy", "ruff", "biome", "playwright", "knip", "semgrep", "shellcheck", "swiftlint", "stylelint", "clippy"]);
/** Commands that run another command, and how many of their own words come first. */
const wrappers: Record<string, number> = { timeout: 1, env: 0, time: 0, nice: 0, nohup: 0, npx: 0, bunx: 0, exec: 0, command: 0, sudo: 0, xargs: 0, "": 0 };

type Segment = { words: string[]; writesTo: string[] };

/** The command without its heredoc bodies, and those bodies with the line that opened each. */
function takeHeredocs(command: string): { shell: string; bodies: { opener: string; text: string }[] } {
  const bodies: { opener: string; text: string }[] = [], kept: string[] = [], lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const opener = lines[i];
    for (const [, , tag] of opener.matchAll(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/g)) {
      const from = i + 1;
      let end = from;
      while (end < lines.length && lines[end].trim() !== tag) end++;
      bodies.push({ opener, text: lines.slice(from, end).join("\n") });
      i = end;
    }
  }
  return { shell: kept.join("\n"), bodies };
}

/** Splits shell text into its simple commands, honouring quotes. Substitutions and loops stay as words, which is close enough to find paths. */
function segments(shell: string): Segment[] {
  const found: Segment[] = [];
  let current: Segment = { words: [], writesTo: [] }, word = "", inWord = false, quote = "", toFile = false;
  const endWord = () => {
    if (!inWord) return;
    if (toFile) { current.writesTo.push(word); toFile = false; } else current.words.push(word);
    word = ""; inWord = false;
  };
  const endSegment = () => { endWord(); toFile = false; if (current.words.length || current.writesTo.length) found.push(current); current = { words: [], writesTo: [] }; };
  for (let i = 0; i < shell.length; i++) {
    const c = shell[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"') word += shell[++i] ?? "";
      else word += c;
    } else if (c === "'" || c === '"') { quote = c; inWord = true; }
    else if (c === "\\") { if (shell[i + 1] === "\n") i++; else { word += shell[++i] ?? ""; inWord = true; } }
    else if (c === "#" && !inWord) { while (i + 1 < shell.length && shell[i + 1] !== "\n") i++; }
    else if (c === ">") {
      if (/^\d$|^&$/.test(word)) { word = ""; inWord = false; }
      endWord();
      while (shell[i + 1] === ">") i++;
      if (shell[i + 1] === "&") { i++; while (/\d|-/.test(shell[i + 1] ?? "")) i++; } else toFile = true;
    }
    else if (";|\n()".includes(c)) endSegment();
    else if (c === "&" && shell[i + 1] === "&") { i++; endSegment(); }
    else if (c === "&" && shell[i + 1] !== ">") endSegment();
    else if (/\s/.test(c)) endWord();
    else { word += c; inWord = true; }
  }
  endSegment();
  return found;
}

/** A word that names one file: it has an extension or a known bare name, and no pattern or variable. */
function isFile(word: string): boolean {
  // Route files may hold `$id` or `[id]`; a leading `$` is a variable whose value the text doesn't say.
  if (word.length > 300 || /[*?{}`<>|\s"'()=,;]|^\$/.test(word)) return false;
  if (/^(https?|git|ssh):|^-|^\.+$|^\d+(\.\d+)*$|\/\//.test(word)) return false;
  if (/(^|\/)(Makefile|Dockerfile|LICENSE|Justfile|\.nvmrc|\.gitignore|\.env[\w.]*)$/.test(word)) return true;
  // A bare "name.ext" needs a known extension, or "foo.bar" in a jq filter would grow a plant.
  return word.includes("/") ? /\/[^/]*\.[a-zA-Z]\w{0,9}$|^[^/]*\/.*\.[a-zA-Z]\w{0,9}$/.test(word) : knownExtension.test(word);
}
const knownExtension = /^[\w.@$-]+\.(tsx?|jsx?|mjs|cjs|mts|cts|json|jsonc|md|mdx|css|scss|html?|ya?ml|toml|py|sh|sql|swift|rs|go|rb|java|kt|txt|csv|svg|png|jpe?g|lock|log|xml|plist|graphql|prisma|astro|vue|svelte)$/;

const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);

function unwrap(words: string[]): string[] {
  let start = 0;
  for (let guard = 0; guard < 8; guard++) {
    while (start < words.length && (/^[A-Za-z_]\w*=/.test(words[start]) || ["if", "then", "do", "else", "while", "until", "!", "{", "time"].includes(words[start]))) start++;
    const name = base(words[start] ?? "");
    if (start >= words.length || !Object.hasOwn(wrappers, name)) break;
    start++;
    while (words[start]?.startsWith("-")) start++;
    start += wrappers[name];
  }
  return words.slice(start);
}

/** The check a command runs, named by its tool and first target, or "" when it is not a check. */
function checkName(words: string[]): string {
  const [head, ...rest] = [base(words[0] ?? ""), ...words.slice(1)], plain = rest.filter(word => !word.startsWith("-"));
  const target = plain.find(word => /\.(test|spec|db-test)\.|\/tests?\//.test(word));
  const named = (name: string) => target ? `${name} ${base(target)}` : name;
  if (packageRunners.has(head)) {
    // `pnpm --filter web test`: the script is the first plain word that names a check.
    const script = plain.filter(word => word !== "run" && word !== "exec").slice(0, 3).find(word => checkScript.test(word) || checkers.has(word));
    return script ? named(`${head} ${script}`) : "";
  }
  if (head === "turbo") { const task = plain.find(word => checkScript.test(word)); return task ? `turbo ${task}` : ""; }
  if (head === "node" || head === "tsx") return rest.includes("--test") ? named("node --test") : "";
  if ((head === "oxfmt" || head === "prettier") && rest.some(word => word === "--check" || word === "-c" || word === "-l")) return `${head} --check`;
  if (head === "cargo" || head === "go" || head === "swift" || head === "make" || head === "xcodebuild") { const task = plain.find(word => /^(test|check|clippy|build|vet|lint)$/.test(word)); return task ? `${head} ${task}` : ""; }
  if (head === "vite" || head === "astro") return plain[0] === "build" ? `${head} build` : "";
  if (head === "git") return rest[0] === "diff" && rest.includes("--check") ? "git diff --check" : "";
  return checkers.has(head) ? named(head) : "";
}

const maxSource = 16_384;
const scriptWrites = /\bopen\([^)\n]*,\s*['"][wa]b?['"]|\.write_text\(|\bwriteFileSync\(|\bwriteFile\(|Bun\.write\(|\btools\.(edit|write)\(/;
/** String literals in a script that are given to a file call or a variable named like a path. */
const scriptPath = /(?:\bopen\(|\bPath\(|\breadFileSync\(|\bwriteFileSync\(|\bwriteFile\(|\breadFile\(|\b(?:p|f|fn|fp|path|file|filename|src|dst|target)\w{0,2}\s*[=:])\s*(?:\w+\s*\+\s*)?r?['"`]([^'"`\n]{2,300})['"`]/g;

/** What a script given inline does to files: it reads the ones it names, and changes them if it writes at all. */
export function readScript(text: string): { looks: string[]; changes: string[] } {
  text = text.slice(0, maxSource);
  const paths = [...new Set([...text.matchAll(scriptPath)].map(match => match[1]).filter(isFile))];
  return scriptWrites.test(text) ? { looks: [], changes: paths } : { looks: paths, changes: [] };
}

export function readCommand(command: string): CommandReading {
  const { shell, bodies } = takeHeredocs(command.slice(0, maxSource));
  const looks = new Set<string>(), changes = new Set<string>();
  let check = "", undoes = false, ran = false, help = false, folder = "";
  const inFolder = (path: string) => !folder || /^[/~]/.test(path) ? path : `${folder.replace(/\/$/, "")}/${path.replace(/^\.\//, "")}`;
  for (const { words: raw, writesTo } of segments(shell)) {
    for (const path of writesTo) if (isFile(path)) changes.add(inFolder(path));
    const words = unwrap(raw), head = base(words[0] ?? ""), rest = words.slice(1), files = rest.filter(isFile).map(inFolder);
    if (!head) continue;
    if (head === "cd") { if (rest[0] && !/[$`]/.test(rest[0])) folder = /^[/~]/.test(rest[0]) ? rest[0] : inFolder(rest[0]); folder = folder.slice(0, 1024); continue; }
    const name = checkName(words);
    if (name) { check ||= name; continue; }
    if (head === "sed" && rest.some(word => /^(-[a-zA-Z]*i|--in-place)/.test(word)) || head === "tee" || head === "rm" || head === "touch") for (const file of files) changes.add(file);
    else if (head === "mv" || head === "cp") { const to = files.at(-1); if (to && files.length > 1) { changes.add(to); if (head === "mv") changes.add(files[0]); } }
    else if (head === "git") {
      const verb = rest.find(word => !word.startsWith("-") && !word.includes("/")) ?? "";
      if (verb === "restore" && !rest.includes("--staged") || verb === "checkout" && rest.includes("--") || verb === "reset" && rest.includes("--hard") || verb === "stash" && !/^(list|show|pop|apply|drop)$/.test(rest[rest.indexOf("stash") + 1] ?? "")) { undoes = true; for (const file of files) changes.add(file); }
      else if (gitReads.has(verb)) for (const file of files) looks.add(file.replace(/^[\w./~^-]+:/, ""));
      else ran = true;
    } else if (readers.has(head)) for (const file of files) looks.add(file);
    else if (head === "pi" || head === "claude" || head === "codex") help = true;
    else if (!["done", "fi", "for", "case", "esac", "}", "export", "set", "mkdir", "sleep", "wait", "rmdir", "break", "exit", "return"].includes(head)) { ran = true; for (const file of files) looks.add(file); }
  }
  for (const { opener, text } of bodies) {
    // `cat > file <<E` was counted from its redirect. Only a script's own text says what else it touches.
    if (!/\b(python3?|node|tsx|bun|ruby|deno)\b/.test(opener)) continue;
    const script = readScript(text);
    for (const file of script.looks) looks.add(inFolder(file));
    for (const file of script.changes) changes.add(inFolder(file));
    if (script.changes.length || script.looks.length) ran = false;
  }
  for (const [, script] of shell.matchAll(/\b(?:python3?|node)\s+(?:-c|-e)\s+(['"][^]*)/g)) for (const file of readScript(script).changes) changes.add(inFolder(file));
  for (const file of changes) looks.delete(file);
  // Scratch output is not a change to anything that lasts.
  const lasting = [...changes].filter(path => !/^\/(tmp|dev|var\/tmp)\//.test(path)), seen = [...looks].filter(path => !/^\/(dev|proc)\//.test(path));
  return { kind: check ? "check" : lasting.length || undoes ? "change" : help ? "help" : ran ? "run" : "look", check, looks: seen, changes: lasting, undoes };
}

/** Prefer a final, standalone tally to the shell's status. Test titles and log messages are not tallies. */
export function checkPassed(output: string, failed: boolean | undefined, command: string): boolean | null {
  if (command.length >= maxSource) return null; // A clipped command may have more segments.
  const parts = segments(takeHeredocs(command).shell);
  // A single label cannot tell us which of several checks produced the tally.
  if (parts.length > 1 && parts.filter(part => checkName(unwrap(part.words))).length !== 1) return null;
  const lines = output.replace(/\u001b\[[\d;]*m/g, "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    const failures = /^(?:[#ℹ]\s*)?fail(?:ed|ures?)?:?\s+(\d+)$/i.exec(line)
      ?? /^(?:Found (?:\d+ warnings? and )?)?(\d+) (?:failed|failures?|errors?|issues?)\.?$/i.exec(line);
    if (failures) return Number(failures[1]) === 0;
    if (/^all (tests|checks) passed[.!]?$/i.test(line)) return true;
  }
  // Another command in a chain or pipeline can determine the exit status.
  if (parts.length !== 1 || parts[0].words[0] === "!" || typeof failed !== "boolean") return null;
  return !failed;
}
