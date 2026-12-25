// Sums a run's steps up in plain figures, and names what the agent was doing in each. Everything here is counted from
// the record; patterns that might mean something are in moments.ts.
import type { CallKind, RunStory, StoryStep } from "../../shared/run-story.js";

/** The lanes of the time strip. A reply is filed under the most telling thing it did. */
export const activities = [
  { id: "look", label: "Reading" },
  { id: "change", label: "Changing" },
  { id: "check", label: "Checking" },
  { id: "run", label: "Commands" },
  { id: "help", label: "Helpers" },
  { id: "say", label: "Writing back" },
] as const;
export type Activity = (typeof activities)[number]["id"];

const telling: CallKind[] = ["change", "check", "help", "run", "look"];
export function activityOf(step: StoryStep): Activity {
  return (
    telling.find((kind) => step.calls.some((call) => call.kind === kind)) ??
    "say"
  );
}

export const startOf = (step: { startedAt: string }) =>
  Date.parse(step.startedAt);
/** When a step's last call had returned. A call still open counts from its start. */
export const endOf = (step: StoryStep) =>
  Math.max(
    startOf(step) + step.ms,
    ...step.calls.map((call) => Date.parse(call.startedAt) + call.ms),
  );

/** Milliseconds covered by any of the spans, so commands that ran side by side count once. */
function covered(spans: [from: number, to: number][]): number {
  let total = 0,
    reached = 0;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (to <= reached) continue;
    total += to - Math.max(from, reached);
    reached = to;
  }
  return total;
}

export interface FileTally {
  index: number;
  path: string;
  outside: boolean;
  /** Replies whose commands named it, and those that changed it. */
  looks: number;
  changes: number;
  added: number;
  removed: number;
  first: number;
}

export interface Tally {
  start: number;
  end: number;
  replying: number;
  running: number;
  checks: number;
  checksFailed: number;
  spent: { remembered: number; taken: number; written: number };
  /** What helpers, context summaries and cache upkeep cost. Topiary's figure for a run leaves these out. */
  extra: number;
  cost: number;
  files: FileTally[];
}

/** A run still going, with its open calls counted up to now. */
export function asOf(story: RunStory, now: number): RunStory {
  if (story.run.finishedAt || story.partial) return story;
  return {
    ...story,
    steps: story.steps.map((step) =>
      step.calls.some((call) => call.open)
        ? {
            ...step,
            calls: step.calls.map((call) =>
              call.open && story.run.status === "running"
                ? { ...call, ms: Math.max(0, now - Date.parse(call.startedAt)) }
                : call,
            ),
          }
        : step,
    ),
  };
}

export function tallyRun(story: RunStory, now = Date.now()): Tally {
  const { steps } = story;
  const start = story.run.startedAt
    ? Date.parse(story.run.startedAt)
    : steps[0]
      ? startOf(steps[0])
      : now;
  const end = story.run.finishedAt
    ? Date.parse(story.run.finishedAt)
    : Math.max(
        start,
        story.run.status === "running" && !story.partial ? now : 0,
        ...steps.map(endOf),
      );
  const turns = steps.filter((step) => step.type === "turn");
  const calls = turns.flatMap((step) => step.calls);
  const checks = calls.filter((call) => call.kind === "check");
  const spent = { remembered: 0, taken: 0, written: 0 };
  for (const step of turns) {
    spent.remembered += step.spent.remembered;
    spent.taken += step.spent.taken;
    spent.written += step.spent.written;
  }
  return {
    start,
    end,
    replying: turns.reduce((sum, step) => sum + step.ms, 0),
    running: covered(
      calls.map((call) => {
        const from = Date.parse(call.startedAt);
        return [from, from + call.ms];
      }),
    ),
    checks: checks.length,
    checksFailed: checks.filter((call) => call.passed === false).length,
    spent,
    cost: turns.reduce((sum, step) => sum + step.cost, 0),
    extra: steps.reduce(
      (sum, step) => (step.type === "turn" ? sum : sum + step.cost),
      0,
    ),
    files: tallyFiles(story),
  };
}

/** The files a run named, in the order it came to them. */
export function tallyFiles({ files, steps }: RunStory): FileTally[] {
  const tallies = new Map<number, FileTally>();
  const tally = (index: number, step: number) => {
    let found = tallies.get(index);
    if (!found) {
      found = {
        index,
        ...files[index],
        looks: 0,
        changes: 0,
        added: 0,
        removed: 0,
        first: step,
      };
      tallies.set(index, found);
    }
    return found;
  };
  steps.forEach((step, position) => {
    for (const file of new Set(step.calls.flatMap((call) => call.looks)))
      tally(file, position).looks++;
    for (const file of new Set(step.calls.flatMap((call) => call.changes)))
      tally(file, position).changes++;
    // A call that edits several files gives one line count for them all, so only single-file calls are counted.
    for (const call of step.calls)
      if (call.changes.length === 1) {
        const file = tally(call.changes[0], position);
        file.added += call.added;
        file.removed += call.removed;
      }
  });
  return [...tallies.values()];
}

export const fileName = (path: string) =>
  path.slice(path.lastIndexOf("/") + 1) || path;

export function span(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "under 1s";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10 && seconds % 60) return `${minutes}m ${seconds % 60}s`;
  if (minutes < 60) return `${Math.round(seconds / 60)}m`;
  const rounded = Math.round(seconds / 60);
  return rounded % 60
    ? `${Math.floor(rounded / 60)}h ${rounded % 60}m`
    : `${rounded / 60}h`;
}
export const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const tokens = (count: number) =>
  count < 1000
    ? `${count}`
    : count < 1_000_000
      ? `${Math.round(count / 1000)}k`
      : `${(count / 1_000_000).toFixed(1)}M`;
export const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${count === 1 ? word : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`}`;

/** Markdown marks and line breaks taken out, for a quote on one line. */
export const plainWords = (text: string) =>
  text
    .replace(/```[^]*?(```|$)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|^#+ |`)/gm, "")
    .replace(/(^|\s)\*(\S[^*]*)\*/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();

/** The first whole sentences that fit, or a cut at a word. */
export function firstSentences(text: string, max: number): string {
  const plain = plainWords(text);
  if (plain.length <= max) return plain;
  const window = plain.slice(0, max);
  // A dot inside `0.5` or `board.ts` ends nothing: a sentence ends before a space.
  const stop = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
  );
  return stop > max * 0.35
    ? window.slice(0, stop + 1)
    : `${window.slice(0, window.lastIndexOf(" "))}…`;
}
