// A reviewer's Verdict and its findings, from the UD contract (docs/contract/verdict.schema.json). The server checks
// reviewer output against them, and the server and the card view both read stored findings through `readFindings`.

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

const verdicts = ["approve", "request_changes", "needs_human"] as const;
const criterionVerdicts = [
  "met",
  "unmet",
  "needs-run",
  "after-deploy",
] as const;

/** A criterion or invariant the reviewer judged, with the evidence that settles it. */
export type Criterion = {
  id: string;
  verdict: (typeof criterionVerdicts)[number];
  evidence: string;
};
/** A review of one task's change against its criteria, with findings outside them: the contract Verdict. */
export type Verdict = {
  contract: 1;
  verdict: (typeof verdicts)[number];
  reason: string;
  criteria: Criterion[];
  findings: Finding[];
};

/** `value` as a Verdict `criteria` item, or null when the schema rejects it. */
function parseCriterion(value: unknown): Criterion | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    Object.keys(item).some(
      (key) => !["id", "verdict", "evidence"].includes(key),
    ) ||
    !text(item.id) ||
    !criterionVerdicts.includes(item.verdict as Criterion["verdict"]) ||
    typeof item.evidence !== "string" ||
    (item.verdict !== "after-deploy" && !item.evidence)
  )
    return null;
  const { id, verdict, evidence } = item as Criterion;
  return { id, verdict, evidence };
}

/** Stored criteria (JSON) that are still contract criteria; text that is not a JSON array reads as none. */
export function readCriteria(json: string | null | undefined): Criterion[] {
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

/** Criteria as a Markdown list for an agent or a pull request: `- AC2 unmet: evidence`. */
export const criteriaMarkdown = (criteria: Criterion[]) =>
  criteria
    .map(
      (item) =>
        `- ${item.id} ${item.verdict}${item.evidence ? `: ${item.evidence.trim().replace(/\n/g, "\n  ")}` : ""}`,
    )
    .join("\n");

/**
 * `value` as a contract Verdict. Throws an error naming the first rule of the schema it breaks, never quoting the value,
 * so the message is safe to keep.
 */
export function parseVerdict(value: unknown): Verdict {
  const refuse = (rule: string): never => {
    throw new Error(`not a contract Verdict: ${rule}`);
  };
  if (!value || typeof value !== "object" || Array.isArray(value))
    refuse("it must be a JSON object");
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).find(
    (key) =>
      !["contract", "verdict", "reason", "criteria", "findings"].includes(key),
  );
  if (extra !== undefined) refuse("it has a field the contract does not name");
  if (item.contract !== 1) refuse("contract must be 1");
  if (!verdicts.includes(item.verdict as Verdict["verdict"]))
    refuse("verdict must be approve, request_changes or needs_human");
  if (!text(item.reason)) refuse("reason must be a non-empty string");
  if (!Array.isArray(item.criteria)) refuse("criteria must be a list");
  if (!Array.isArray(item.findings)) refuse("findings must be a list");
  const criteria = (item.criteria as unknown[]).map(
    (entry, index) =>
      parseCriterion(entry) ??
      refuse(
        `criterion ${index + 1} needs an id, a verdict of met, unmet, needs-run or after-deploy, and evidence unless it is after-deploy`,
      ),
  );
  const findings = (item.findings as unknown[]).map(
    (entry, index) =>
      parseFinding(entry) ??
      refuse(
        `finding ${index + 1} needs a severity, category, title, why, fix and path, and an optional line`,
      ),
  ) as Finding[];
  const verdict = item.verdict as Verdict["verdict"];
  if (
    verdict === "approve" &&
    criteria.some((criterion) => criterion.verdict === "unmet")
  )
    refuse("an unmet criterion rules out approve");
  if (
    verdict === "approve" &&
    findings.some((finding) => finding.severity === "blocker")
  )
    refuse("a blocker finding rules out approve");
  if (
    verdict !== "needs_human" &&
    criteria.some((criterion) => criterion.verdict === "needs-run")
  )
    refuse("a needs-run criterion means needs_human");
  return {
    contract: 1,
    verdict,
    reason: item.reason as string,
    criteria,
    findings,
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
