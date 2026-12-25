// Finds the points in a run worth stopping at. Each says how it is known: `record` is a fact in the session file,
// `words` quotes the agent, and `pattern` is a guess from the shape of the record that can be wrong.
import type { RunStory, StoryStep } from "../../shared/run-story.js";
import {
  endOf,
  fileName,
  firstSentences,
  plainWords,
  span,
  startOf,
  tallyFiles,
  tokens,
} from "./reading.js";

export type Basis = "record" | "words" | "pattern";
export const basisLabels: Record<Basis, string> = {
  record: "Recorded",
  words: "Its words",
  pattern: "A guess",
};
export interface Moment {
  key: string;
  /** Position in the story's steps. */
  step: number;
  at: number;
  title: string;
  detail: string;
  /** The detail is quoted from the agent. */
  quoted?: boolean;
  basis: Basis;
  tone: "neutral" | "danger" | "warning" | "success" | "pen";
  /** Higher is shown first when there are too many. */
  weight: number;
}

const markers: {
  title: string;
  tone: Moment["tone"];
  weight: number;
  pattern: RegExp;
}[] = [
  {
    title: "Owned up to a slip",
    tone: "warning",
    weight: 8,
    pattern:
      /\b(my (own )?(mistake|fault|bug|error|slip)\b|I('d| had)? (missed|misread|forgot|overlooked|broke|misjudged)\b|I was wrong|for the wrong reason|I shouldn't have|(matched|killed) its own|raced, so)/i,
  },
  {
    title: "Named a cause",
    tone: "pen",
    weight: 9,
    pattern:
      /\b(root cause (is|was)|the (real|actual|true) (cause|culprit|bug|reason|problem|issue)|(that's|this is) a real bug|(that's|that is|this is|which is) (why|the bug|the cause|the culprit)|that explains|found (it\b|the (bug|cause|culprit|problem))|turns out|caused by)/i,
  },
  {
    title: "Changed course",
    tone: "pen",
    weight: 6,
    pattern:
      /(^|[.!?] )(Actually,|On second thought|Scratch that|Better:|Simpler:|I('ve| have) (just )?reali[sz]ed|I just reali[sz]ed|I('m| am) (dropping|switching|reverting|backing out|starting over))/i,
  },
];

/** The sentence a marker was found in. */
function sentenceAround(text: string, at: number): string {
  const before = Math.max(
    ...[". ", "! ", "? "].map((end) => text.lastIndexOf(end, at)),
  );
  return firstSentences(text.slice(before < 0 ? 0 : before + 2), 200);
}

export function findMoments(story: RunStory): Moment[] {
  const { steps, files } = story;
  const found: Moment[] = [];
  const add = (
    step: number,
    kind: string,
    moment: Omit<Moment, "step" | "key" | "at"> & { at?: number },
  ) =>
    found.push({
      at: startOf(steps[step]),
      ...moment,
      step,
      key: `${kind}-${steps[step].id}`,
    });
  const start = steps.length ? startOf(steps[0]) : 0;

  // The file it went on to change most, when it first came up, and the first change of all.
  const inRepo = tallyFiles(story).filter((file) => !file.outside);
  const most = [...inRepo].sort((a, b) => b.changes - a.changes)[0];
  if (most && most.changes > 1)
    add(most.first, "main-file", {
      title: `First came to ${fileName(most.path)}`,
      detail: `It changed this file in ${most.changes} replies, more than any other.`,
      basis: "record",
      tone: "success",
      weight: 7,
    });
  const firstChange = steps.findIndex((step) =>
    step.calls.some((call) =>
      call.changes.some((file) => !files[file].outside),
    ),
  );
  if (firstChange > 0) {
    const file = steps[firstChange].calls
      .flatMap((call) => call.changes)
      .find((index) => !files[index].outside)!;
    add(firstChange, "first-change", {
      title: "Made its first change",
      detail: `${fileName(files[file].path)}, ${span(startOf(steps[firstChange]) - start)} in. Until then it only read and ran things.`,
      basis: "record",
      tone: "success",
      weight: 6,
    });
  }

  // Failing checks in a row, and the pass that ended them.
  let failing: { step: number; check: string; at: number }[] = [];
  const closeStreak = (passed?: { step: number; check: string }) => {
    if (failing.length >= 3) {
      const [first] = failing,
        last = failing.at(-1)!;
      const names = [...new Set(failing.map((item) => item.check))];
      add(first.step, "stuck", {
        title: `May have been stuck: ${failing.length} failing checks`,
        detail: `${names.slice(0, 2).join(" and ")}${names.length > 2 ? ` and ${names.length - 2} more` : ""}, over ${span(last.at - first.at)}, before any of them passed.`,
        basis: "pattern",
        tone: "danger",
        weight: 10 + failing.length,
      });
    }
    if (failing.length && passed)
      add(passed.step, "green", {
        title:
          failing.length === 1
            ? "Fixed a failing check"
            : `Checks passed again after ${failing.length} failures`,
        detail: passed.check,
        basis: "record",
        tone: "success",
        weight: 3 + failing.length,
      });
    failing = [];
  };
  steps.forEach((step, position) => {
    for (const call of step.calls) {
      if (call.kind !== "check" || call.passed === null) continue;
      if (!call.passed)
        failing.push({
          step: position,
          check: call.check,
          at: Date.parse(call.startedAt),
        });
      // Another check passing says nothing about the one that failed.
      else if (failing.some((item) => item.check === call.check))
        closeStreak({ step: position, check: call.check });
    }
  });
  closeStreak();

  // The longest wait on one command.
  let slowest: { step: number; ms: number; label: string } | undefined;
  steps.forEach((step, position) => {
    for (const call of step.calls)
      if (call.ms > (slowest?.ms ?? 60_000))
        slowest = { step: position, ms: call.ms, label: call.label };
  });
  if (slowest)
    add(slowest.step, "wait", {
      title: `Waited ${span(slowest.ms)} for one command`,
      detail: slowest.label.slice(0, 120),
      basis: "record",
      tone: "neutral",
      weight: 4 + Math.min(4, slowest.ms / 300_000),
    });

  // Context sent again because the cache had gone. The price of a cached token comes from this run's other replies.
  const cached = steps.filter(
    (step) => step.type === "turn" && step.context - step.fresh > 5000,
  );
  const readRate = cached.length
    ? cached.reduce((sum, step) => sum + step.spent.remembered, 0) /
      cached.reduce((sum, step) => sum + step.context - step.fresh, 0)
    : 0;
  let previous: StoryStep | undefined;
  steps.forEach((step, position) => {
    if (step.type === "pack") previous = undefined;
    if (step.type !== "turn" || !step.context) return;
    if (previous) {
      const again =
        Math.min(previous.context, step.context) - (step.context - step.fresh);
      const extra = step.fresh
        ? again * (step.spent.taken / step.fresh - readRate)
        : 0;
      if (again > 20_000 && extra > 0.05) {
        const gap = startOf(step) - (startOf(previous) + previous.ms);
        add(position, "cold", {
          title: `Paid about $${extra.toFixed(2)} to send the same context again`,
          detail: `${tokens(again)} tokens were no longer cached${gap > 240_000 ? `, ${span(gap)} after its last reply` : ""}.`,
          basis: "record",
          tone: "warning",
          weight: 4 + extra * 5,
        });
      }
    }
    previous = step;
  });

  const turns = steps
    .map((step, position) => ({ step, position }))
    .filter(({ step }) => step.type === "turn");
  const cost = turns.reduce((sum, { step }) => sum + step.cost, 0);
  const dearest = [...turns].sort((a, b) => b.step.cost - a.step.cost)[0];
  if (dearest && turns.length > 5 && dearest.step.cost > cost * 0.08)
    add(dearest.position, "dearest", {
      title: `Its dearest reply, $${dearest.step.cost.toFixed(2)}`,
      detail: `${Math.round((dearest.step.cost / cost) * 100)}% of the run's cost, for ${tokens(dearest.step.fresh)} new tokens read${dearest.step.ms > 20_000 ? ` and ${span(dearest.step.ms)} of writing` : ""}.`,
      basis: "record",
      tone: "neutral",
      weight: 4,
    });

  let undone = 0;
  steps.forEach((step, position) => {
    if (step.error)
      add(position, "error", {
        title: "A reply failed",
        detail: step.error,
        basis: "record",
        tone: "danger",
        weight: 7,
      });
    if (step.type === "pack")
      add(position, "pack", {
        title: "Summarised its own context",
        detail: `${tokens(step.context)} tokens became a summary. Details from before this point may be gone from it.`,
        basis: "record",
        tone: "neutral",
        weight: 5,
      });
    if (step.type === "note" && position > 0) {
      const text = plainWords(step.said);
      const stuck = /^Topiary: you seem stuck/i.test(text);
      add(position, "note", {
        title: stuck ? "Topiary told it that it seemed stuck" : "Got a message",
        detail: firstSentences(text, 180),
        basis: "record",
        tone: stuck ? "danger" : "neutral",
        weight: stuck ? 14 : text.startsWith("Topiary:") ? 5 : 2,
      });
    }
    const helpers = step.calls.filter(
      (call) => call.kind === "help" && call.tool === "subagent",
    );
    if (helpers.length)
      add(position, "help", {
        title:
          helpers.length > 1
            ? `Called ${helpers.length} helpers`
            : "Called a helper",
        detail: firstSentences(helpers[0].label, 140),
        basis: "record",
        tone: "neutral",
        weight: 3,
      });
    const undo = step.calls.find((call) => call.undoes);
    if (undo && undone++ < 6)
      add(position, "undo", {
        title:
          undo.tool === "bash"
            ? "Shelved or discarded work with Git"
            : "Put back what an earlier edit had replaced",
        detail: undo.label.slice(0, 140),
        basis: "record",
        tone: "warning",
        weight: 5,
      });
    if (step.type !== "turn") return;
    for (const text of [step.said, step.thought]) {
      const plain = plainWords(text);
      const marker = markers
        .map((item) => ({ ...item, match: item.pattern.exec(plain) }))
        .find((item) => item.match);
      if (!marker) continue;
      add(position, "said", {
        title: marker.title,
        detail: sentenceAround(plain, marker.match!.index),
        quoted: true,
        basis: "words",
        tone: marker.tone,
        // What it told its reader is worth more than a passing thought.
        weight: marker.weight - (text === step.said ? 0 : 2),
      });
      break;
    }
  });

  const last = turns.at(-1);
  if (last && !last.step.calls.length && last.step.said && story.run.finishedAt)
    add(last.position, "end", {
      title: "Finished with a report",
      detail: firstSentences(last.step.said, 220),
      quoted: true,
      basis: "words",
      tone: "success",
      weight: 20,
      at: endOf(last.step),
    });
  return found.sort((a, b) => a.at - b.at || a.step - b.step);
}

/** The moments to show first: the weightiest, spread out so that no two of one kind crowd the rest out. */
export function pickMoments(all: Moment[], count: number): Moment[] {
  const kinds = new Map<string, number>();
  const scored = [...all]
    .sort((a, b) => b.weight - a.weight)
    .map((moment) => {
      const kind = moment.key.replace(/-\d+$/, "") + moment.title.slice(0, 20);
      const seen = kinds.get(kind) ?? 0;
      kinds.set(kind, seen + 1);
      return { moment, score: moment.weight - seen * 3 };
    });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((item) => item.moment)
    .sort((a, b) => a.at - b.at || a.step - b.step);
}
