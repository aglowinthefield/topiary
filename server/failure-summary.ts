import { isProviderFailureKind, type ProviderFailureKind } from "./provider-failure.js";

const providerSummaries: Record<ProviderFailureKind, string> = {
  "invalid-history": "Session history rejected",
  "output-blocked": "Blocked by provider",
  billing: "Billing or quota",
  auth: "Provider auth failed",
  "invalid-request": "Provider rejected request",
  "rate-limit": "Rate limited",
  transient: "Provider or network error",
  unknown: "Provider request failed",
};

const KILL = /^(?:Pi exited \([^)]*\)|Worktrunk pre-start hooks stopped); (?:Topiary|Alice|Bakery) sent SIGTERM: ([^;]*)/;
const STDERR = "; stderr: ";
/** The worker leads a run's error with this when the run went over its cost limit, whatever else stopped it. */
const COST_LIMIT = /^Run cost limit of \$[\d.]+ exceeded: spent (\$[\d.]+)/;

/**
 * Why Topiary killed a run, from the line the worker writes when it does: "Pi exited (…); Topiary sent SIGTERM: <reason>"
 * ("Alice" or "Bakery" before the renames). That line leads the error, or follows the worker's cost-limit note or its
 * "[kind: description]; " note after a provider failure, and stderr comes after it. Provider text before it and stderr
 * after it are never read, so a quoted timeout or stop there does not count. Null when Topiary did not kill the run.
 */
function killReason(error: string | null | undefined): string | null {
  if (!error) return null;
  const exit = error.replace(new RegExp(`${COST_LIMIT.source}; `), "");
  const own = KILL.exec(exit);
  if (own || exit.startsWith("Pi exited (") || exit.startsWith("Worktrunk")) return own?.[1] ?? null;
  // A provider failure: the worker's exit line is the last one after a note, before the stderr that follows it.
  const firstNote = exit.indexOf("]; Pi exited (");
  if (firstNote < 0) return null;
  const stderr = exit.indexOf(STDERR, firstNote);
  const head = stderr < 0 ? exit : exit.slice(0, stderr);
  return KILL.exec(head.slice(head.lastIndexOf("]; Pi exited (") + 3))?.[1] ?? null;
}

/** True when the operator stopped the run, and Topiary killed it for them. */
export function isManualStop(error: string | null | undefined): boolean {
  return killReason(error) === "manual stop";
}

/**
 * True when Topiary killed the run at its run timeout, not for any other failure; the worker continues such a session. A
 * run that also went over its cost limit while it shut down counts as over its cost limit, so the next attempt starts afresh.
 */
export function isRunTimeout(error: string | null | undefined): boolean {
  return !!error && !COST_LIMIT.test(error) && /^\d+-minute run timeout$/.test(killReason(error) ?? "");
}

/**
 * `message` with `advice` added to its first line. A push error's later lines are the hook's output, which the card
 * shows as output, so advice appended at the end would land inside it.
 */
export function adviseOnFirstLine(message: string, advice: string): string {
  const [first, ...rest] = message.split("\n");
  return [`${first.replace(/\.$/, "")}. ${advice}`, ...rest].join("\n");
}

/**
 * Fits `text` in `max` characters by cutting its middle: the first line says what failed, and a command's output ends
 * with the failing check.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const first = text.split("\n", 1)[0].slice(0, Math.floor(max / 4));
  return `${first}\n…${text.slice(first.length - max + 2)}`;
}

/**
 * A few words on why a Failed card failed, for its board tile. Reads the latest run's error text (see the worker's
 * `finish` calls) and the PR state; the full text stays on the card's details. Null when nothing explains it.
 */
export function summarizeFailure(input: { error: string | null; failureKind: string | null; prState?: string | null }): string | null {
  const { error, failureKind } = input;
  // A Stop explains the card even when the stream also reported a provider failure; the run keeps that kind for Recover.
  if (isManualStop(error)) return "Stopped by hand";
  if (isProviderFailureKind(failureKind)) return providerSummaries[failureKind];
  if (!error) return input.prState === "CLOSED" ? "PR closed unmerged" : null;
  const overCost = error.match(COST_LIMIT);
  if (overCost) return `Over cost limit: ${overCost[1]} spent`;
  const timeout = killReason(error)?.match(/^(\d+)-minute run timeout$/);
  const stuck = error.match(/; stuck in ([\w-]+) for (\d+) min/);
  if (timeout && stuck && Number(stuck[2]) >= 1) return `Timed out: ${stuck[1]} ran ${stuck[2]} min`;
  if (timeout) return `Timed out after ${timeout[1]} min`;
  if (/Topiary sent SIGTERM: server received SIGTERM|^Server restarted while this run was active/.test(error)) return "Server restarted mid-run";
  if (/termination source unknown/.test(error)) return "Killed by unknown signal";
  if (error.startsWith("Worktrunk pre-start hooks")) return "Worktree setup failed";
  if (error.startsWith("Pi could not start")) return "Pi could not start";
  if (error.startsWith("Rebase onto origin/main conflicted")) return "Rebase conflict";
  if (/Provider request failed/.test(error)) return "Provider request failed";
  if (/Invalid Pi event stream/.test(error)) return "Garbled Pi output";
  const exit = error.match(/^Pi exited \((\w+)\)/);
  if (exit && exit[1] !== "0") return `Pi crashed (exit ${exit[1]})`;
  if (/no settlement event/.test(error)) return "Pi ended without finishing";
  const first = error.split(/[;\n]/)[0].trim();
  return first.length > 40 ? `${first.slice(0, 39)}…` : first || null;
}

/**
 * One line naming what a tool call was doing, for a killed run's error: a bash command, a file path, or the arguments.
 * Drops the worktree prefix agents repeat on every command and redacts values that look like secrets, since the error
 * reaches the webhook.
 */
export function describeToolCall(args: unknown, worktree?: string, redact = (text: string) => text): string {
  const fields = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const main = [fields.command, fields.path, fields.code].find(value => typeof value === "string") as string | undefined;
  // Known secrets go first, before the call is trimmed or cut, so no part of one is left. Structured arguments are
  // redacted string by string before JSON escapes the quotes or backslashes a secret may hold.
  const strings = (value: unknown): unknown => typeof value === "string" ? redact(value)
    : Array.isArray(value) ? value.map(strings)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), strings(item)]))
    : value;
  let text = main !== undefined ? redact(main) : args === undefined ? "" : JSON.stringify(strings(args)) ?? "";
  if (worktree) text = text.split(`cd ${worktree} && `).join("").split(`${worktree}/`).join("");
  text = text
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASS|KEY|URL|DSN|CREDENTIALS?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, "$1=<redacted>")
    .replace(/:\/\/[^\s/@:]+:[^\s/@]+@/g, "://<redacted>@")
    .replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}
