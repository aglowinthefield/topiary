// Turns a run of any length into about thirty seconds. Each step gets a share of the time that grows with the square
// root of how long it really took, so a forty-minute test run is noticed but not sat through.
import type { RunStory, StoryCall, StoryStep } from "../../shared/run-story.js";
import { endOf, firstSentences, startOf, type Activity } from "./reading.js";
import type { Moment } from "./moments.js";

interface Beat {
  step: number;
  /** Seconds into the time-lapse. */
  from: number;
  /** When the reply is done and its calls begin. */
  acts: number;
  to: number;
  startedAt: number;
  endedAt: number;
}
interface Touch {
  t: number;
  file: number;
  changed: boolean;
}
interface Weather {
  t: number;
  check: string;
  passed: boolean;
}
interface Caption {
  t: number;
  step: number;
  text: string;
  source: "said" | "thought" | "note";
}
export interface Playback {
  length: number;
  beats: Beat[];
  touches: Touch[];
  weather: Weather[];
  captions: Caption[];
}

/** Calls that ran side by side play one after another, so each gets its visit. */
const callShare = (call: StoryCall) => 0.25 + Math.sqrt(call.ms / 1000) * 0.3;

export function playbackOf(story: RunStory, moments: Moment[]): Playback {
  const { steps } = story;
  const shares = steps.map((step) => {
    if (step.type === "extra") return 0;
    return Math.min(
      6,
      0.35 + Math.sqrt(Math.max(0, endOf(step) - startOf(step)) / 1000) * 0.3,
    );
  });
  const whole = shares.reduce((sum, share) => sum + share, 0) || 1;
  const length = Math.min(30, Math.max(8, steps.length * 0.9));
  const beats: Beat[] = [];
  const touches: Touch[] = [];
  const weather: Weather[] = [];
  let at = 0;
  steps.forEach((step, position) => {
    const time = (shares[position] / whole) * length;
    const calls = step.calls;
    const callTime = calls.length ? time * 0.7 : 0;
    const beat: Beat = {
      step: position,
      from: at,
      acts: at + time - callTime,
      to: at + time,
      startedAt: startOf(step),
      endedAt: endOf(step),
    };
    beats.push(beat);
    at += time;
    // A file grows once for each reply that read it and once for each that changed it, as its tally counts.
    const grown = new Set<string>();
    for (const [call, from, to] of callTimes(step, beat)) {
      const seen = [...new Set([...call.changes, ...call.looks])];
      seen.forEach((file, index) => {
        const changed = call.changes.includes(file);
        if (grown.has(`${file}${changed}`)) return;
        grown.add(`${file}${changed}`);
        touches.push({
          t: from + ((to - from) * (index + 0.5)) / seen.length,
          file,
          changed,
        });
      });
      if (call.kind === "check" && call.passed !== null)
        weather.push({ t: to, check: call.check, passed: call.passed });
    }
  });
  return {
    length,
    beats,
    touches: touches.sort((a, b) => a.t - b.t),
    weather,
    captions: captionsOf(story, beats, moments, length),
  };
}

function callTimes(
  step: StoryStep,
  beat: Beat,
): [call: StoryCall, from: number, to: number][] {
  const whole = step.calls.reduce((sum, call) => sum + callShare(call), 0);
  let at = beat.acts;
  return step.calls.map((call) => {
    const from = at;
    at += (callShare(call) / whole) * (beat.to - beat.acts);
    return [call, from, at];
  });
}

/** Lines the agent wrote, far enough apart to read as they pass: those at a moment first, then the longer ones. */
function captionsOf(
  story: RunStory,
  beats: Beat[],
  moments: Moment[],
  length: number,
): Caption[] {
  const weights = new Map(
    moments.map((moment) => [moment.step, moment.weight]),
  );
  const options = story.steps
    .flatMap((step, position): (Caption & { weight: number })[] => {
      const note = step.type === "note";
      // The brief itself opens with ids and rules; the agent's own first line says more.
      if ((step.type !== "turn" && !note) || (note && position === 0))
        return [];
      const words = step.said || step.thought;
      if (!words) return [];
      const text = firstSentences(words, 170);
      return [
        {
          t: beats[position].from,
          step: position,
          text,
          source: note ? "note" : step.said ? "said" : "thought",
          weight:
            (position === 1 ? 50 : 0) +
            (weights.get(position) ?? 0) +
            (step.said ? 3 : 0) +
            Math.min(2, text.length / 60),
        },
      ];
    })
    .sort((a, b) => b.weight - a.weight);
  const apart = Math.max(1.6, length / 14);
  const chosen: Caption[] = [];
  for (const { weight: _, ...option } of options)
    if (chosen.every((other) => Math.abs(other.t - option.t) >= apart))
      chosen.push(option);
  return chosen.sort((a, b) => a.t - b.t);
}

const lastAt = <T>(items: T[], reached: (item: T) => boolean) => {
  let low = 0,
    high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reached(items[middle])) low = middle + 1;
    else high = middle;
  }
  return items[low - 1] as T | undefined;
};
export const beatAt = (playback: Playback, t: number) =>
  lastAt(playback.beats, (beat) => beat.from <= t) ?? playback.beats[0];
export const captionAt = (playback: Playback, t: number) =>
  lastAt(playback.captions, (caption) => caption.t <= t);
export const weatherAt = (playback: Playback, t: number) =>
  lastAt(playback.weather, (item) => item.t <= t);

/** The real time a second of the time-lapse shows. */
export function realTime(playback: Playback, t: number): number {
  const beat = beatAt(playback, t);
  if (!beat) return 0;
  const share =
    beat.to > beat.from
      ? Math.min(1, (t - beat.from) / (beat.to - beat.from))
      : 1;
  return beat.startedAt + (beat.endedAt - beat.startedAt) * share;
}
/** The second of the time-lapse that shows a real time. */
export function lapseTime(playback: Playback, at: number): number {
  const beat = lastAt(playback.beats, (item) => item.startedAt <= at);
  if (!beat) return 0;
  const real = beat.endedAt - beat.startedAt;
  const share = real > 0 ? Math.min(1, (at - beat.startedAt) / real) : 0;
  return beat.from + (beat.to - beat.from) * share;
}

export interface Doing {
  activity: Activity | "think" | "pack" | "wait";
  file: number | null;
  step: number;
  /** The command under way, or empty while it writes its reply. */
  label: string;
}
/** A command this long is something to wait for, whatever it is. */
const waitMs = 20_000;

/** What the agent was doing at a second of the time-lapse, and the file it was at. */
export function doingAt(story: RunStory, playback: Playback, t: number): Doing {
  const beat = beatAt(playback, t);
  const step = beat && story.steps[beat.step];
  const idle: Doing = {
    activity: "think",
    file: null,
    step: beat?.step ?? 0,
    label: "",
  };
  if (!step) return idle;
  if (step.type === "pack") return { ...idle, activity: "pack" };
  if (step.type === "turn" && !step.calls.length)
    return { ...idle, activity: "say" };
  const current = callTimes(step, beat).find(
    ([, from, to]) => t >= from && t < to,
  );
  if (!current) return idle;
  const [call, from, to] = current;
  const seen = [...new Set([...call.changes, ...call.looks])];
  const share = (t - from) / Math.max(0.001, to - from);
  const file = seen.length
    ? seen[Math.min(seen.length - 1, Math.floor(share * seen.length))]
    : null;
  return { ...idle, ...callDoing(call, file), file };
}

function callDoing(
  call: StoryCall,
  file: number | null,
): Pick<Doing, "activity" | "label"> {
  return {
    label: call.label,
    activity:
      file !== null && call.changes.includes(file)
        ? "change"
        : call.ms > waitMs
          ? "wait"
          : call.kind,
  };
}

/** What a run still going is doing now, given its story as of now: its open call, or its next reply. */
export function doingNow(story: RunStory): Doing {
  const step = story.steps.length - 1;
  const call = story.steps[step]?.calls.find((item) => item.open);
  if (!call) return { activity: "think", file: null, step, label: "" };
  const file = call.changes[0] ?? call.looks[0] ?? null;
  return { step, file, ...callDoing(call, file) };
}
