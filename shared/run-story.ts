// One run told step by step, read from the session file Pi keeps (server/run-story.ts). Everything here is recorded
// or read straight from a command's text. Guesses about what a pattern means belong in src/timelapse/moments.ts.
import { z } from "zod";

/**
 * What a call did, by its tool or its command: read something, changed something, ran a check (tests, types, lint,
 * build), handed work to a helper agent, or ran anything else.
 */
const callKind = z.enum(["look", "change", "check", "help", "run"]);
export type CallKind = z.infer<typeof callKind>;

const storyCall = z.strictObject({
  tool: z.string(),
  kind: callKind,
  /** The command or path on one line, cut to fit a row. */
  label: z.string(),
  /** Names a check whatever its options, so two runs of it can be compared; empty for other calls. */
  check: z.string(),
  startedAt: z.string(),
  ms: z.number(),
  /** The tool reported an error, or the command exited with one. */
  failed: z.boolean(),
  /** A check's result, from its exit code or its printed tally; null when neither says. */
  passed: z.boolean().nullable(),
  /** The call has no result yet, or the run ended first. */
  open: z.boolean(),
  /** Indexes into the story's files. */
  looks: z.array(z.number()),
  changes: z.array(z.number()),
  added: z.number(),
  removed: z.number(),
  /** An edit that put back the text an earlier edit replaced, or a Git command that discards or shelves work. */
  undoes: z.boolean(),
});
export type StoryCall = z.infer<typeof storyCall>;

const storyStep = z.strictObject({
  id: z.number(),
  /** `turn` is one model reply with its calls; `note` is a message to the agent; `pack` is its context being summarised; `extra` is spending outside a turn. */
  type: z.enum(["turn", "note", "pack", "extra"]),
  startedAt: z.string(),
  /** How long the model took to reply, without its calls. */
  ms: z.number(),
  /** What the agent wrote, or the message it got, cut short; the step's detail has the rest. */
  said: z.string(),
  /** The thinking notes the session kept, cut short. */
  thought: z.string(),
  cost: z.number(),
  /** The step's cost by kind of token. */
  spent: z.strictObject({
    /** Context read again from the cache. */
    remembered: z.number(),
    /** Context sent for the first time, or again after the cache expired. */
    taken: z.number(),
    /** Thinking, words and commands. */
    written: z.number(),
  }),
  /** Tokens in the context this step was sent. */
  context: z.number(),
  /** Those not served from the cache. */
  fresh: z.number(),
  calls: z.array(storyCall),
  error: z.string().nullable(),
});
export type StoryStep = z.infer<typeof storyStep>;

export const runStory = z.strictObject({
  run: z.strictObject({
    id: z.string(),
    attempt: z.number(),
    status: z.string(),
    agent: z.string(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    cost: z.number().nullable(),
    error: z.string().nullable(),
  }),
  card: z.strictObject({
    id: z.string(),
    title: z.string(),
    repo: z.string(),
    board: z.string().nullable(),
  }),
  /** False when the session file is gone, so there are no steps to show. */
  recorded: z.boolean(),
  partial: z.boolean(),
  files: z.array(
    z.strictObject({
      /** From the repository's root, or the full path outside it. */
      path: z.string(),
      outside: z.boolean(),
    }),
  ),
  steps: z.array(storyStep),
});
export type RunStory = z.infer<typeof runStory>;

/** Everything one step holds, for reading in full. */
export const storyStepDetail = z.strictObject({
  said: z.string(),
  thought: z.string(),
  calls: z.array(z.strictObject({ input: z.string(), output: z.string() })),
  /** Some text was over the limit and is cut. */
  cut: z.boolean(),
});
export type StoryStepDetail = z.infer<typeof storyStepDetail>;
