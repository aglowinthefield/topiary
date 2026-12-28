import type { SemanticTitleRules } from "../shared/api.js";
import { fenceRoles } from "../shared/fences.js";

/**
 * The semantic-PR title rules a repository enforces, read from its amannn/action-semantic-pull-request workflow,
 * a Semantic Pull Requests app config, or the target branch's `config/pr-title-policy.json`. Shared by the server
 * (which refuses a bad title before pushing) and the Approve dialog (which flags it while the operator edits).
 */
export type { SemanticTitleRules };

// amannn/action-semantic-pull-request's default types when the workflow lists none.
export const defaultSemanticTypes = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
];

// A marked operator TODO anywhere, or a TODO standing where text should be: opening a line (after any heading, list,
// checkbox or the creator icon), sentence, label or table cell. Prose that names the operator marker without code
// formatting counts too: holding that draft costs a look, and missing a real one publishes it.
const todo =
  /\bTODO ?\(operator\)|(?:^|[.:|])(?:[\s>*+#-]|\[[ xX]\]|\d+[.)]|🛠️)*TODO(?=\*{0,2}\s*(?:[:(|]|$))/u;

/** Says which lines of an agent's draft still wait on the operator, or "" when none do. Code is not read. */
export function draftBodyProblem(body: string): string {
  const lines = body.split("\n"),
    roles = fenceRoles(lines);
  const open = lines.filter(
    (line, i) =>
      roles[i] === null && todo.test(line.replace(/(`+)[^`]+\1/g, "``")),
  );
  return open.length
    ? `The description needs something from you: ${open
        .slice(0, 5)
        .map((line) => `"${line.trim().slice(0, 200)}"`)
        .join(", ")}`
    : "";
}

/** Returns why `title` would fail the semantic-PR check, or "" when it passes. */
export function semanticTitleProblem(
  title: string,
  rules: SemanticTitleRules,
): string {
  if (rules.invalid) return rules.invalid;
  // A pr-title-policy.json checker takes the title as is, a lower-case type, and a scope with some non-space in it.
  const match = rules.exactScope
    ? title.match(
        /^([a-z]+)(?:\(([^()\r\n]*[^()\s][^()\r\n]*)\))?!?: (\S[^\r\n]*)$/,
      )
    : title.trim().match(/^([\w-]+)(?:\(([^()]*)\))?(!)?: (\S.*)$/);
  const shape = rules.requireScope
    ? "type(scope): subject"
    : "type(scope): subject or type: subject";
  if (!match) return `Title must look like "${shape}"`;
  const [, type, scope] = match;
  if (rules.types.length && !rules.types.includes(type))
    return `Unknown type "${type}"; use one of ${rules.types.join(", ")}`;
  if (scope === undefined || !scope.trim()) {
    return rules.requireScope
      ? `A scope is required: "${shape}"`
      : scope === undefined
        ? ""
        : "Remove the empty parentheses or name a scope";
  }
  if (rules.scopes.length) {
    // The policy checker compares the scope whole, so "web,api" and " web " are not "web"; the action splits on commas.
    const unknown = (
      rules.exactScope ? [scope] : scope.split(",").map((item) => item.trim())
    ).find((item) => !rules.scopes.includes(item));
    if (unknown !== undefined)
      return `Unknown scope "${unknown}"; use one of ${rules.scopes.join(", ")}`;
  }
  return "";
}
