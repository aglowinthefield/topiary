// A reviewer finding and a checked criterion: the Verdict `findings` and `criteria` items of the UD contract
// (docs/contract/verdict.schema.json). The server checks reviewer output against them, and the server and the card view
// both read stored ones through `readFindings` and `readCriteria`.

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
 * its comment becomes `why`, and it has no severity, category, title or fix. A reviewer follow-up recorded before known
 * gaps replaced them is one too, with an empty path.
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
      // Read back as stored: `{path, comment}` from before severities, or a StoredFinding of that kind saved again.
      const old = (value ?? {}) as {
        path?: unknown;
        line?: unknown;
        comment?: unknown;
        why?: unknown;
      };
      const why = old.comment ?? old.why;
      return typeof old.path === "string" && typeof why === "string"
        ? [
            {
              path: old.path,
              why,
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

/** The same findings in the same order, such as a send-back that is exactly the card's fix list. */
export const sameFindings = (a: StoredFinding[], b: StoredFinding[]) =>
  JSON.stringify(a) === JSON.stringify(b);

const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

/** "Minor · Testing: title", or "" for a finding stored before findings had a severity. */
export function findingHeading(finding: StoredFinding): string {
  return finding.severity && finding.category && finding.title
    ? `${capital(finding.severity)} · ${capital(finding.category)}: ${finding.title}`
    : "";
}

const criterionVerdicts = [
  "met",
  "unmet",
  "needs-run",
  "after-deploy",
] as const;

/**
 * What a review checked and found: the Verdict `criteria` item of the UD contract. Its id is an acceptance criterion
 * (AC2), a fix-list item (Fix 3) or a persona invariant (runs/I1).
 */
export type CriterionCheck = {
  id: string;
  verdict: (typeof criterionVerdicts)[number];
  evidence: string;
};

/** `value` as a contract criterion, or null when the schema rejects it: only after-deploy may leave evidence empty. */
export function parseCriterion(value: unknown): CriterionCheck | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, verdict, evidence, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    !text(id) ||
    !criterionVerdicts.includes(verdict as CriterionCheck["verdict"]) ||
    typeof evidence !== "string" ||
    (verdict !== "after-deploy" && !evidence)
  )
    return null;
  return { id, verdict: verdict as CriterionCheck["verdict"], evidence };
}

/** Stored criteria (JSON) in the reviewer's order. Anything that is not a list of contract criteria reads as none. */
export function readCriteria(
  json: string | null | undefined,
): CriterionCheck[] {
  let list: unknown;
  try {
    list = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  return Array.isArray(list)
    ? list.flatMap((value) => parseCriterion(value) ?? [])
    : [];
}

/** The file and line a finding points at, as `path:line`. */
export const findingPlace = (finding: StoredFinding) =>
  `${finding.path}${finding.line ? `:${finding.line}` : ""}`;

/**
 * Findings as a numbered Markdown list for an agent or a pull request: heading and place, then why, then the fix. A
 * finding with no path (a reviewer follow-up recorded before known gaps) has no place.
 */
export function findingsMarkdown(findings: StoredFinding[]): string {
  const indent = (value: string) => value.trim().replace(/\n/g, "\n   ");
  return findings
    .map((finding, index) => {
      const heading = findingHeading(finding);
      const place = finding.path ? `\`${findingPlace(finding)}\`` : "";
      const head = heading
        ? `${index + 1}. ${heading}${place ? ` (${place})` : ""}\n   ${indent(finding.why)}`
        : `${index + 1}. ${place ? `${place}: ` : ""}${indent(finding.why)}`;
      return finding.fix ? `${head}\n   Fix: ${indent(finding.fix)}` : head;
    })
    .join("\n");
}
