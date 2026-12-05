// A reviewer finding: the Verdict `findings` item of the UD contract (docs/contract/verdict.schema.json). The server
// checks reviewer output against it, and the server and the card view both read stored findings through `readFindings`.

const severities = ["blocker", "major", "minor"] as const;
const categories = [
  "bug",
  "testing",
  "maintainability",
  "documentation",
  "security",
  "performance",
] as const;
const keys = ["category", "fix", "line", "path", "severity", "title", "why"];

export type Finding = {
  severity: (typeof severities)[number];
  category: (typeof categories)[number];
  title: string;
  why: string;
  fix: string;
  path: string;
  line?: number;
};
/**
 * A finding as stored. One from before findings had a severity was `{path, line, comment}`: it keeps its path and line,
 * its comment becomes `why`, and it has no severity, category, title or fix.
 */
export type StoredFinding = Pick<Finding, "path" | "why" | "line"> &
  Partial<Pick<Finding, "severity" | "category" | "title" | "fix">>;

/** The schema's `minLength: 1`: whitespace counts, as it does for every other contract reader. */
const text = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/** `value` as a contract finding, or null when the schema rejects it: a field missing, malformed or unknown. */
export function parseFinding(value: unknown): Finding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    Object.keys(item).some((key) => !keys.includes(key)) ||
    !severities.includes(item.severity as Finding["severity"]) ||
    !categories.includes(item.category as Finding["category"]) ||
    ![item.title, item.why, item.fix, item.path].every(text) ||
    (item.line !== undefined &&
      (!Number.isInteger(item.line) || (item.line as number) < 1))
  )
    return null;
  const { severity, category, title, why, fix, path, line } = item as Finding;
  return {
    severity,
    category,
    title,
    why,
    fix,
    path,
    ...(line === undefined ? {} : { line }),
  };
}

/** Blockers first, then major, then minor; a stable sort, so findings of one severity keep the reviewer's order. */
export function bySeverity<T extends Pick<StoredFinding, "severity">>(
  findings: T[],
): T[] {
  const rank = (item: T) =>
    item.severity ? severities.indexOf(item.severity) : severities.length;
  return [...findings].sort((a, b) => rank(a) - rank(b));
}

/** Stored findings (JSON), old rows included, blockers first. Text that is not a JSON array reads as none. */
export function readFindings(json: string | null | undefined): StoredFinding[] {
  let list: unknown;
  try {
    list = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return bySeverity(
    list.flatMap((value): StoredFinding[] => {
      const finding = parseFinding(value);
      if (finding) return [finding];
      const old = (value ?? {}) as {
        path?: unknown;
        line?: unknown;
        comment?: unknown;
      };
      return typeof old.path === "string" && typeof old.comment === "string"
        ? [
            {
              path: old.path,
              why: old.comment,
              ...(typeof old.line === "number" ? { line: old.line } : {}),
            },
          ]
        : [];
    }),
  );
}

/**
 * What the agent reviewer asked for in one review, blockers first: a send-back's changes, or a hand-off's requests
 * (kept out of `changes`, which counts toward the send-back limit). A review whose details are not a hand-off has none
 * of its own requests: a failed retry of a review keeps the earlier verdict's there.
 */
export function reviewFindings(review: {
  changes: string;
  requests?: string;
  details: string;
}): StoredFinding[] {
  return readFindings(
    review.changes ||
      (review.details.startsWith("Agent requested changes: ")
        ? review.requests
        : ""),
  );
}

const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

/** "Minor · Testing: title", or "" for a finding stored before findings had a severity. */
export function findingHeading(finding: StoredFinding): string {
  return finding.severity && finding.category && finding.title
    ? `${capital(finding.severity)} · ${capital(finding.category)}: ${finding.title}`
    : "";
}

/** The file and line a finding points at, as `path:line`. */
export const findingPlace = (finding: StoredFinding) =>
  `${finding.path}${finding.line ? `:${finding.line}` : ""}`;

/** Findings as a numbered Markdown list for an agent or a pull request: heading and place, then why, then the fix. */
export function findingsMarkdown(findings: StoredFinding[]): string {
  const indent = (value: string) => value.trim().replace(/\n/g, "\n   ");
  return findings
    .map((finding, index) => {
      const heading = findingHeading(finding);
      const head = heading
        ? `${index + 1}. ${heading} (\`${findingPlace(finding)}\`)\n   ${indent(finding.why)}`
        : `${index + 1}. \`${findingPlace(finding)}\`: ${indent(finding.why)}`;
      return finding.fix ? `${head}\n   Fix: ${indent(finding.fix)}` : head;
    })
    .join("\n");
}
